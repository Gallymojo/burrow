"""Finds services Burrow could show but has no source for yet.

Runs only when asked for from Settings. It looks at the devices already on the map and asks each
one, on the usual ports, the question every product answers without a login ("what are you?").
Nothing is signed in to and nothing is changed. UniFi itself is not looked for: without it there
is no device list to go through.
"""
import asyncio
import ipaddress

import httpx

from .util import host_of, resolve

CONCURRENCY = 48
CONNECT_TIMEOUT = 1.2


async def _pve(client, base):
    r = await client.get(base + "/api2/json/version")
    return "pve-api-daemon" in r.headers.get("server", "").lower()


async def _dsm(client, base):
    r = await client.get(base + "/webapi/query.cgi",
                         params={"api": "SYNO.API.Info", "version": 1, "method": "query", "query": "SYNO.API.Auth"})
    j = r.json()
    return bool(j.get("success")) and "SYNO.API.Auth" in (j.get("data") or {})


async def _portainer(client, base):
    for path in ("/api/system/status", "/api/status"):   # newer, then older releases
        r = await client.get(base + path)
        if r.status_code == 200 and "Version" in r.json() and "InstanceID" in r.json():
            return True
    return False


async def _vim(client, base):
    r = await client.get(base + "/sdk/vimServiceVersions.xml")
    return r.status_code == 200 and "urn:vim25" in r.text


# In order of preference: the first hit per type and device wins (https before http).
PROBES = [
    ("proxmox", "https", 8006, _pve),
    ("synology", "https", 5001, _dsm),
    ("synology", "http", 5000, _dsm),
    ("portainer", "https", 9443, _portainer),
    ("portainer", "http", 9000, _portainer),
    ("esxi", "https", 443, _vim),
]
PLATFORM_OF = {"proxmox": "proxmox", "synology": "synology", "esxi": "esxi"}   # source type -> platform on the map


def _private(ip):
    try:
        return ipaddress.ip_address(ip).is_private
    except ValueError:
        return False


def _key(found):
    return f"{found['type']}|{found.get('url') or found.get('host')}"


def _source_ip_ports(sources):
    """(type, ip) of every configured source, so they are not offered again."""
    have = set()
    for s in sources:
        host = host_of(s["url"]) if s.get("url") else s.get("host")
        ip = resolve(host) if host else None
        if ip:
            have.add((s.get("type"), ip))
    return have


def _targets(nodes):
    """(node, type, scheme, port, check) for everything worth asking."""
    out = []
    for n in nodes:
        ip = n.get("ip")
        if not ip or not _private(ip) or n.get("kind") == "group" or n.get("online") is False:
            continue
        for kind, scheme, port, check in PROBES:
            out.append((n, kind, scheme, port, check))
    # A Portainer published on an unusual port shows up in a container list we already have.
    by_id = {n["id"]: n for n in nodes}
    for n in nodes:
        for p in n.get("platforms", []):
            for w in p.get("workloads", []):
                image = (w.get("detail") or "").lower()
                if "portainer/portainer" not in image or w.get("status") != "running":
                    continue
                host = by_id.get(n["id"])
                for port in w.get("ports") or []:
                    public, _, private = port.partition(":")
                    scheme = {"9443": "https", "9000": "http"}.get(private)
                    if scheme and host.get("ip") and public.isdigit() and int(public) not in (9000, 9443):
                        out.append((host, "portainer", scheme, int(public), _portainer))
    return out


async def _open(ip, port):
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(ip, port), CONNECT_TIMEOUT)
    except (OSError, asyncio.TimeoutError):
        return False
    writer.close()
    return True


async def scan(nodes, sources, dismissed=(), client=None, is_open=_open):
    """Returns (found, devices looked at). `found` is a list of ready-to-fill source suggestions."""
    have = _source_ip_ports(sources)
    targets = [t for t in _targets(nodes)
               if (t[1], t[0]["ip"]) not in have
               and not any(p.get("platform") == PLATFORM_OF.get(t[1]) for p in t[0].get("platforms", []))]
    own = client is None
    client = client or httpx.AsyncClient(verify=False, timeout=httpx.Timeout(5, connect=2), follow_redirects=False)
    sem = asyncio.Semaphore(CONCURRENCY)

    async def ask(target):
        node, kind, scheme, port, check = target
        async with sem:
            try:
                if not await is_open(node["ip"], port) or not await check(client, f"{scheme}://{node['ip']}:{port}"):
                    return None
            except (httpx.HTTPError, ValueError, TypeError, AttributeError):
                return None
        return target

    try:
        hits = [h for h in await asyncio.gather(*(ask(t) for t in targets)) if h]
    finally:
        if own:
            await client.aclose()

    found, seen = [], set()
    for node, kind, scheme, port, _ in sorted(hits, key=lambda h: targets.index(h)):
        if (kind, node["ip"]) in seen:
            continue
        seen.add((kind, node["ip"]))
        item = {"type": kind, "name": node.get("name") or node["ip"], "ip": node["ip"]}
        if kind == "esxi":
            item["host"] = node["ip"]
        else:
            item["url"] = f"{scheme}://{node['ip']}:{port}"
        item["key"] = _key(item)
        found.append(item)
    hidden = [f for f in found if f["key"] in dismissed]
    found = [f for f in found if f["key"] not in dismissed]
    found.sort(key=lambda f: (f["type"], [int(x) for x in f["ip"].split(".")] if "." in f["ip"] else [0]))
    return found, len({t[0]["ip"] for t in targets}), len(hidden)
