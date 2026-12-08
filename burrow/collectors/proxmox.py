import asyncio
import re
import time

import httpx

from ..util import find_macs, host_of, resolve

_LXC_IP = re.compile(r"ip=(\d{1,3}(?:\.\d{1,3}){3})")
CONFIG_TTL = 600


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

    async def _get(self, path):
        r = await self.client.get(f"{self.url}/api2/json{path}")
        r.raise_for_status()
        return r.json()["data"]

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
        for n in pve_nodes:
            ip = node_ip.get(n["node"]) or (resolve(host_of(self.url)) if len(pve_nodes) == 1 else None)
            hosts[n["node"]] = {
                "platform": "proxmox", "name": n["node"], "url": self.url,
                "match": {"ips": [ip] if ip else [], "names": [n["node"]]},
                "stats": {
                    "online": n.get("status") == "online",
                    "cpu": round(n.get("cpu", 0) * 100, 1), "cpus": n.get("maxcpu"),
                    "mem_used": n.get("mem"), "mem_max": n.get("maxmem"), "uptime": n.get("uptime"),
                    "disk_used": n.get("disk"), "disk_max": n.get("maxdisk"),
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
            })
        return {"nodes": [], "hosts": list(hosts.values())}
