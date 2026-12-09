import asyncio
import time

import httpx

from ..util import host_of, resolve


LOOP_WINDOW = 900    # a container that starts this many times within this long keeps restarting
LOOP_STARTS = 3
UNHEALTHY_FOR = 300  # a failing health check has to last this long before it counts
_UNIT = {"second": 1, "minute": 60, "hour": 3600, "day": 86400, "week": 604800, "month": 2592000, "year": 31536000}


def up_seconds(status):
    """Docker's "Up 14 seconds" / "Up About a minute" / "Up 3 hours (healthy)" as seconds; None when it is not up."""
    words = (status or "").split()
    if not words or words[0] != "Up":
        return None
    words = [w for w in words[1:] if w not in ("About", "Less", "than")]
    if len(words) < 2:
        return None
    n = 1 if words[0] in ("a", "an") else int(words[0]) if words[0].isdigit() else None
    unit = _UNIT.get(words[1].rstrip("s"))
    return n * unit if n is not None and unit else None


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
        self.disk = {}  # endpoint id -> {"at", "used", "free", "task"}: Docker's disk use, measured now and then
        self.seen = {}  # (endpoint id, container name) -> {"started", "starts", "sick"}: for spotting restart loops

    def _trouble(self, endpoint_id, name, state, status, now=None):
        """Says when a container keeps restarting, or its health check has been failing for a while.

        A restart loop is easy to miss: between crashes the container counts as running, so it never
        shows as stopped. Each poll works out when the container last started; a start later than the
        one already known is a new one."""
        now = now or time.time()
        rec = self.seen.setdefault((endpoint_id, name), {"started": None, "starts": [], "sick": None})
        rec["at"] = now
        up = up_seconds(status)
        started = now if state == "restarting" else now - up if up is not None else None
        if started is not None:
            fresh = state == "restarting" or up < 120       # older than that, Docker rounds too much to tell
            slack = 15 if state == "restarting" or up < 60 else 75   # "About a minute" is only that exact
            if rec["started"] is None:
                rec["started"] = started                     # first sight of it: not a restart
            elif fresh and started - rec["started"] > slack:
                rec["started"] = started
                rec["starts"].append(now)
        rec["starts"] = [t for t in rec["starts"] if now - t < LOOP_WINDOW]
        rec["sick"] = (rec["sick"] or now) if "(unhealthy)" in (status or "") else None
        rec["looping"] = len(rec["starts"]) >= (LOOP_STARTS - 1 if rec.get("looping") else LOOP_STARTS)   # slow loops must not flicker
        if rec["looping"]:
            return {"what": "restarting", "times": len(rec["starts"])}
        if rec["sick"] and now - rec["sick"] >= UNHEALTHY_FOR:
            return {"what": "unhealthy", "since": int(rec["sick"])}
        return None

    async def _get(self, path):
        r = await self.client.get(f"{self.url}/api{path}")
        r.raise_for_status()
        return r.json()

    async def act(self, ref, what):
        """Auto-fix: starts or restarts one container. The only thing Burrow ever changes through Portainer."""
        path = f"/endpoints/{ref['endpoint']}/docker/containers/{ref['container']}/" + ("restart?t=30" if what == "restart" else "start")
        r = await self.client.post(f"{self.url}/api{path}", timeout=90)
        if r.status_code != 304:      # 304: it was already running
            r.raise_for_status()

    async def can_act(self, ref):
        return None                   # Portainer has no way to ask; the first real fix will tell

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
        for key in [k for k, r in self.seen.items() if k[0] == ep["Id"] and time.time() - r.get("at", 0) > LOOP_WINDOW]:
            del self.seen[key]
        for c in containers:
            labels = c.get("Labels") or {}
            name = (c.get("Names") or ["?"])[0].lstrip("/")
            nets = ((c.get("NetworkSettings") or {}).get("Networks") or {}).values()
            ports = sorted({
                f"{p['PublicPort']}:{p['PrivatePort']}" for p in c.get("Ports") or [] if p.get("PublicPort")
            })
            host["workloads"].append({
                "id": c["Id"][:12], "name": name, "type": "container",
                "status": c.get("State", "unknown"), "detail": c.get("Image"), "note": c.get("Status"),
                "group": labels.get("com.docker.compose.project") or labels.get("com.docker.stack.namespace"),
                "ports": ports,
                "macs": [n["MacAddress"] for n in nets if n.get("MacAddress")],
                "ips": [n["IPAddress"] for n in nets if n.get("IPAddress")],
                "ref": {"endpoint": ep["Id"], "container": c["Id"]},
                "trouble": self._trouble(ep["Id"], name, c.get("State"), c.get("Status")),
                "logs": f"{self.url}/#!/{ep['Id']}/docker/containers/{c['Id']}/logs",
            })
        if self.cfg.get("stats", True):
            running = [w for w in host["workloads"] if w["status"] == "running"]
            await asyncio.gather(*(self._stats(ep["Id"], w) for w in running))
            live = {w["id"] for w in host["workloads"]}
            self.prev = {k: v for k, v in self.prev.items() if k[0] != ep["Id"] or k[1] in live}
            host["stats"]["cpu"] = round(sum(w.get("cpu") or 0 for w in running), 1) if any("cpu" in w for w in running) else None
            host["stats"]["mem_used"] = sum(w.get("mem_used") or 0 for w in running)
        try:
            info = await self._get(f"/endpoints/{ep['Id']}/docker/info")
            host["stats"].update(cpus=info.get("NCPU"), mem_max=info.get("MemTotal"), version=info.get("ServerVersion"))
        except (httpx.HTTPError, ValueError):
            pass
        d = self.disk.setdefault(ep["Id"], {"at": 0})
        if time.time() - d["at"] > 900 and not d.get("task"):
            d["task"] = asyncio.create_task(self._disk(ep["Id"]))   # can take a while: never holds up the poll
        if d.get("used") is not None:
            host["stats"].update(docker_disk=d["used"], docker_free=d["free"])
        return host

    async def _disk(self, endpoint_id):
        """How much disk Docker's images, volumes, containers and build cache take, and how much of it nothing uses."""
        d = self.disk[endpoint_id]
        try:
            r = await self.client.get(f"{self.url}/api/endpoints/{endpoint_id}/docker/system/df", timeout=120)
            r.raise_for_status()
            df = r.json()
            images, volumes = df.get("Images") or [], df.get("Volumes") or []
            cache, containers = df.get("BuildCache") or [], df.get("Containers") or []
            vol = lambda v: max(0, (v.get("UsageData") or {}).get("Size") or 0)
            d["used"] = ((df.get("LayersSize") or 0) + sum(vol(v) for v in volumes)
                         + sum(c.get("SizeRw") or 0 for c in containers) + sum(b.get("Size") or 0 for b in cache))
            d["free"] = (sum(max(0, (i.get("Size") or 0) - max(0, i.get("SharedSize") or 0)) for i in images if not i.get("Containers"))
                         + sum(vol(v) for v in volumes if (v.get("UsageData") or {}).get("RefCount") == 0)
                         + sum(b.get("Size") or 0 for b in cache if not b.get("InUse")))
        except (httpx.HTTPError, ValueError, TypeError):
            pass
        d.update(at=time.time(), task=None)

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
