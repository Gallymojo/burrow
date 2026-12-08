import httpx

from ..util import host_of, resolve


class Synology:
    type = "synology"

    def __init__(self, cfg):
        self.cfg = cfg
        self.url = cfg["url"].rstrip("/")
        self.name = cfg.get("name") or host_of(self.url)
        self.sid = None
        self.client = httpx.AsyncClient(verify=cfg.get("verify_ssl", False), timeout=20)

    async def _raw(self, **params):
        r = await self.client.get(f"{self.url}/webapi/entry.cgi", params=params)
        r.raise_for_status()
        return r.json()

    async def _login(self):
        j = await self._raw(api="SYNO.API.Auth", version=6, method="login", format="sid", session="burrow",
                            account=self.cfg["username"], passwd=self.cfg["password"])
        if not j.get("success"):
            raise RuntimeError(f"DSM login failed (code {j.get('error', {}).get('code')})")
        self.sid = j["data"]["sid"]

    async def _call(self, api, method, version=1, **params):
        """Returns data, or None if this API isn't available (e.g. package not installed)."""
        if not self.sid:
            await self._login()
        j = await self._raw(api=api, method=method, version=version, _sid=self.sid, **params)
        if not j.get("success") and j.get("error", {}).get("code") in (105, 106, 107, 119):
            await self._login()
            j = await self._raw(api=api, method=method, version=version, _sid=self.sid, **params)
        self.code = None if j.get("success") else j.get("error", {}).get("code")
        return j.get("data") if j.get("success") else None

    async def collect(self):
        workloads = []
        docker = await self._call("SYNO.Docker.Container", "list", limit=-1, offset=0, type="all")
        docker_error = None
        if docker is None:
            docker_error = {
                102: "Container Manager is not installed on this NAS",
                103: "this DSM version does not offer the container list API",
                105: "this DSM user is not allowed to see containers (add it to the administrators group)",
            }.get(self.code, f"DSM error code {self.code}")
        for c in (docker or {}).get("containers", []):
            workloads.append({
                "id": str(c.get("id", c.get("name")))[:12], "name": c.get("name", "?"), "type": "container",
                "status": c.get("status", "unknown"), "detail": c.get("image"), "macs": [], "ips": [],
            })
        vmm = await self._call("SYNO.Virtualization.API.Guest", "list")
        for g in (vmm or {}).get("guests", []):
            workloads.append({
                "id": str(g.get("guest_id", g.get("guest_name"))), "name": g.get("guest_name", "?"), "type": "vm",
                "status": g.get("status", "unknown"), "cpus": g.get("vcpu_num"),
                "macs": [n["mac"] for n in g.get("vnics", []) if n.get("mac")], "ips": [],
            })
        stats = {"online": True}
        if docker_error:
            stats["error"] = docker_error
        # The NAS's own MAC addresses, so it lands on the right map device even when the
        # network controller has no IP for it.
        macs = []
        net = await self._call("SYNO.Core.System", "info", type="network")
        for nif in (net or {}).get("nif", []):
            if nif.get("mac"):
                macs.append(nif["mac"])
        util = await self._call("SYNO.Core.System.Utilization", "get")
        if util:
            cpu, mem = util.get("cpu", {}), util.get("memory", {})
            stats["cpu"] = cpu.get("user_load", 0) + cpu.get("system_load", 0)
            stats["mem_pct"] = mem.get("real_usage")
        ip = resolve(host_of(self.url))
        return {"nodes": [], "hosts": [{
            "platform": "synology", "name": self.name, "url": self.url,
            "match": {"macs": macs, "ips": [ip] if ip else [], "names": [self.name]},
            "stats": stats, "workloads": workloads,
        }]}
