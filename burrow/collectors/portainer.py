import asyncio

import httpx

from ..util import host_of, resolve


class Portainer:
    type = "portainer"

    def __init__(self, cfg):
        self.cfg = cfg
        self.url = cfg["url"].rstrip("/")
        self.client = httpx.AsyncClient(
            verify=cfg.get("verify_ssl", False), timeout=20, headers={"X-API-Key": cfg["api_key"]},
        )
        self.sem = asyncio.Semaphore(8)
        self.prev = {}  # (endpoint id, container id) -> (cpu total, system total) from the last poll

    async def _get(self, path):
        r = await self.client.get(f"{self.url}/api{path}")
        r.raise_for_status()
        return r.json()

    def _host_ip(self, ep):
        override = (self.cfg.get("endpoints") or {}).get(ep.get("Name"))
        if override:
            return override
        url = ep.get("URL") or ""
        if url.startswith("tcp://"):
            return resolve(host_of(url))
        if url.startswith("unix://") or url.startswith("npipe://"):
            return resolve(host_of(self.url))  # the local socket: same box as Portainer itself
        return resolve(host_of(ep.get("PublicURL") or "")) if ep.get("PublicURL") else None

    async def _endpoint(self, ep):
        ip = self._host_ip(ep)
        host = {
            "platform": "docker", "name": ep.get("Name") or f"endpoint {ep['Id']}",
            "url": f"{self.url}/#!/{ep['Id']}/docker/containers",
            "match": {"ips": [ip] if ip else [], "names": [ep.get("Name")]},
            "stats": {"online": ep.get("Status") == 1}, "workloads": [],
        }
        if ep.get("Status") != 1:
            return host
        try:
            containers = await self._get(f"/endpoints/{ep['Id']}/docker/containers/json?all=true")
        except httpx.HTTPError as e:
            host["stats"]["error"] = str(e)
            return host
        for c in containers:
            labels = c.get("Labels") or {}
            nets = ((c.get("NetworkSettings") or {}).get("Networks") or {}).values()
            ports = sorted({
                f"{p['PublicPort']}:{p['PrivatePort']}" for p in c.get("Ports") or [] if p.get("PublicPort")
            })
            host["workloads"].append({
                "id": c["Id"][:12], "name": (c.get("Names") or ["?"])[0].lstrip("/"), "type": "container",
                "status": c.get("State", "unknown"), "detail": c.get("Image"), "note": c.get("Status"),
                "group": labels.get("com.docker.compose.project") or labels.get("com.docker.stack.namespace"),
                "ports": ports,
                "macs": [n["MacAddress"] for n in nets if n.get("MacAddress")],
                "ips": [n["IPAddress"] for n in nets if n.get("IPAddress")],
            })
        if self.cfg.get("stats", True):
            running = [w for w in host["workloads"] if w["status"] == "running"]
            await asyncio.gather(*(self._stats(ep["Id"], w) for w in running))
            live = {w["id"] for w in host["workloads"]}
            self.prev = {k: v for k, v in self.prev.items() if k[0] != ep["Id"] or k[1] in live}
        return host

    async def _stats(self, endpoint_id, w):
        """CPU and memory for one container.

        Asks Docker for a single sample (one-shot), which answers at once; without it Docker waits
        a second or two per container to take two samples. CPU is then the change since our own
        previous poll, so it is missing on the first poll after start.
        """
        try:
            async with self.sem:
                s = await self._get(
                    f"/endpoints/{endpoint_id}/docker/containers/{w['id']}/stats?stream=false&one-shot=true")
            cpu, pre = s.get("cpu_stats") or {}, s.get("precpu_stats") or {}
            now = (cpu.get("cpu_usage", {}).get("total_usage", 0), cpu.get("system_cpu_usage", 0))
            key = (endpoint_id, w["id"])
            before = self.prev.get(key)
            if before is None and pre.get("system_cpu_usage"):
                # an older Docker that ignores one-shot still sends its own earlier sample
                before = (pre.get("cpu_usage", {}).get("total_usage", 0), pre["system_cpu_usage"])
            if now[1]:
                self.prev[key] = now
            if before:
                d_cpu, d_sys = now[0] - before[0], now[1] - before[1]
                if d_sys > 0 and d_cpu >= 0:
                    # percent of the whole host, so bars are comparable with VMs
                    w["cpu"] = round(100 * d_cpu / d_sys, 1)
            mem = s.get("memory_stats") or {}
            if mem.get("usage"):
                w["mem_used"] = mem["usage"] - (mem.get("stats") or {}).get("inactive_file", 0)
                w["mem_max"] = mem.get("limit")
        except (httpx.HTTPError, ValueError, TypeError):
            pass

    async def collect(self):
        endpoints = [e for e in await self._get("/endpoints") if e.get("Type") in (1, 2, 4)]
        return {"nodes": [], "hosts": list(await asyncio.gather(*(self._endpoint(e) for e in endpoints)))}
