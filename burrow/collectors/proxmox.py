import asyncio
import re
import time
from urllib.parse import quote

import httpx

from ..util import find_macs, host_of, resolve

_LXC_IP = re.compile(r"ip=(\d{1,3}(?:\.\d{1,3}){3})")
CONFIG_TTL = 600
NO_TEMP_TTL = 900   # how long a host that gave no temperature is left alone


def cpu_temp(metrics):
    """The processor's temperature from Netdata's sensor charts: the whole-chip reading if there is one, else the hottest core."""
    whole, cores = [], []
    for name, chart in (metrics or {}).items():
        low = name.lower()
        if not low.startswith("sensors.temperature_") or not low.endswith("_input"):
            continue
        if not any(chip in low for chip in ("coretemp", "k10temp", "zenpower", "cpu_thermal", "cpu-thermal")):
            continue
        values = [d.get("value") for d in (chart.get("dimensions") or {}).values() if isinstance(d.get("value"), (int, float))]
        if values:
            (whole if any(k in low for k in ("package", "tctl", "tdie")) else cores).append(max(values))
    found = whole or cores
    return round(max(found)) if found and 0 < max(found) < 150 else None


class Proxmox:
    type = "proxmox"

    def __init__(self, cfg):
        self.url = cfg["url"].rstrip("/")
        self.client = httpx.AsyncClient(
            verify=cfg.get("verify_ssl", False), timeout=20,
            headers={"Authorization": f"PVEAPIToken={cfg['token_id']}={cfg['token_secret']}"},
        )
        self.sem = asyncio.Semaphore(6)
        self.cache = {}  # (node, vmid) -> (fetched_at, macs, ips)
        self.pause = 2   # seconds between looks at a running task
        self.no_temp = {}  # host address -> when it last gave no temperature
        self.plain = httpx.AsyncClient(timeout=3)

    async def _temp(self, ip):
        """Proxmox does not report temperatures. If the host also runs Netdata, its sensor readings are read from there."""
        if not ip or time.time() - self.no_temp.get(ip, 0) < NO_TEMP_TTL:
            return None
        try:
            r = await self.plain.get(f"http://{ip}:19999/api/v1/allmetrics", params={"format": "json", "filter": "sensors.temperature_*_input"})
            r.raise_for_status()
            temp = cpu_temp(r.json())
        except Exception:
            temp = None
        if temp is None:
            self.no_temp[ip] = time.time()
        return temp

    async def _get(self, path):
        r = await self.client.get(f"{self.url}/api2/json{path}")
        r.raise_for_status()
        return r.json()["data"]

    # ----- auto-fix: the only things Burrow ever changes on a Proxmox host -----
    async def _post(self, path, **params):
        r = await self.client.post(f"{self.url}/api2/json{path}", data=params or None)
        r.raise_for_status()
        return r.json()["data"]

    async def _done(self, node, upid, within):
        """Waits for a Proxmox task to end, and raises if it ended badly or not in time."""
        until = time.time() + within
        while time.time() < until:
            t = await self._get(f"/nodes/{node}/tasks/{quote(str(upid), safe='')}/status")
            if t.get("status") == "stopped":
                if t.get("exitstatus") != "OK":
                    raise RuntimeError(f"Proxmox could not do it: {t.get('exitstatus')}")
                return
            await asyncio.sleep(self.pause)
        raise TimeoutError()

    async def act(self, ref, what):
        """Starts a guest, or restarts one: a clean shutdown (switched off if it will not go), then a start."""
        base = f"/nodes/{ref['node']}/{ref['kind']}/{ref['vmid']}/status"
        if what == "restart":
            await self._done(ref["node"], await self._post(f"{base}/shutdown", forceStop=1, timeout=90), 150)
        await self._done(ref["node"], await self._post(f"{base}/start"), 120)

    async def can_act(self, ref):
        """None if the login may start and stop this guest, otherwise what to change. Asks; changes nothing."""
        try:
            perms = await self._get(f"/access/permissions?path=/vms/{ref['vmid']}")
        except httpx.HTTPError:
            return None          # could not ask: the first real fix will tell
        if any("VM.PowerMgmt" in (v or {}) for v in (perms or {}).values()):
            return None
        return ("The Proxmox login Burrow uses may look but not start or stop this guest. In Proxmox, go to Datacenter → "
                f"Permissions → Add → API Token Permission, choose path /vms/{ref['vmid']}, Burrow's token and the role PVEVMUser. "
                "If the token has Privilege Separation switched off, give the role to its user instead.")

    async def _nics(self, g):
        """MACs (and static LXC IPs) from the guest config; this is how guests are matched to map devices."""
        key = (g["node"], g["vmid"])
        hit = self.cache.get(key)
        if hit and time.time() - hit[0] < CONFIG_TTL:
            return hit[1], hit[2]
        macs, ips = [], []
        try:
            async with self.sem:
                conf = await self._get(f"/nodes/{g['node']}/{g['type']}/{g['vmid']}/config")
            for k, v in conf.items():
                if re.fullmatch(r"net\d+", k):
                    macs += find_macs(str(v))
                    ips += _LXC_IP.findall(str(v))
        except httpx.HTTPError:
            pass
        self.cache[key] = (time.time(), macs, ips)
        return macs, ips

    async def collect(self):
        resources = await self._get("/cluster/resources")
        try:
            status = await self._get("/cluster/status")
        except httpx.HTTPError:
            status = []
        node_ip = {s["name"]: s.get("ip") for s in status if s.get("type") == "node"}
        pve_nodes = [r for r in resources if r["type"] == "node"]
        guests = [r for r in resources if r["type"] in ("qemu", "lxc") and not r.get("template")]
        nics = await asyncio.gather(*(self._nics(g) for g in guests))

        hosts = {}
        ip_of = {n["node"]: node_ip.get(n["node"]) or (resolve(host_of(self.url)) if len(pve_nodes) == 1 else None) for n in pve_nodes}
        temps = dict(zip(ip_of, await asyncio.gather(*(self._temp(ip) for ip in ip_of.values()))))
        for n in pve_nodes:
            ip = ip_of[n["node"]]
            hosts[n["node"]] = {
                "platform": "proxmox", "name": n["node"], "url": self.url,
                "match": {"ips": [ip] if ip else [], "names": [n["node"]]},
                "stats": {
                    "online": n.get("status") == "online",
                    "cpu": round(n.get("cpu", 0) * 100, 1), "cpus": n.get("maxcpu"),
                    "mem_used": n.get("mem"), "mem_max": n.get("maxmem"), "uptime": n.get("uptime"),
                    "disk_used": n.get("disk"), "disk_max": n.get("maxdisk"), "temp": temps.get(n["node"]),
                },
                "workloads": [],
            }
        for g, (macs, ips) in zip(guests, nics):
            if g["node"] not in hosts:
                continue
            hosts[g["node"]]["workloads"].append({
                "id": str(g["vmid"]), "name": g.get("name") or str(g["vmid"]),
                "type": "vm" if g["type"] == "qemu" else "lxc", "status": g.get("status", "unknown"),
                "cpu": round(g.get("cpu", 0) * 100, 1), "cpus": g.get("maxcpu"),
                "mem_used": g.get("mem"), "mem_max": g.get("maxmem"), "uptime": g.get("uptime"),
                "detail": f"ID {g['vmid']}", "macs": macs, "ips": ips,
                "ref": {"node": g["node"], "kind": g["type"], "vmid": g["vmid"]},
            })
        return {"nodes": [], "hosts": list(hosts.values())}
