"""Finds services Burrow could show but has no source for yet.

Runs only when asked for from Settings. It goes through every address on the networks the map's
devices sit on (not only the devices themselves), finds what is listening on the common web ports
and on every port a known container publishes, and asks each one the question every product answers
without a login ("what are you?"). Nothing is signed in to and nothing is changed. UniFi itself is
not looked for: without it there are no networks to go through.
"""
import asyncio
import ipaddress
from collections import Counter

import httpx

from .util import host_of, resolve

SOCKETS = 256            # connection attempts in flight
PORT_DEADLINE = 12       # seconds to work out what one open port is, however it behaves
REQUESTS = 24            # identity questions in flight
MAX_NETWORKS = 8         # /24s swept, busiest first
ALIVE_PORTS = (80, 443, 22, 445, 8006, 5000)   # enough to tell that an unlisted address is in use
WEB_PORTS = (80, 443, 81, 444, 3000, 4443, 5000, 5001, 5443, 7443, 8000, 8001, 8006, 8080, 8081, 8088, 8089,
             8090, 8443, 8444, 8843, 8888, 9000, 9001, 9002, 9090, 9443, 9444, 10000, 10443, 19000, 19443)
USUAL = {"proxmox": (8006,), "synology": (5001, 5000), "portainer": (9443, 9000), "esxi": (443,)}
PLATFORM_OF = {"proxmox": "proxmox", "synology": "synology", "esxi": "esxi"}   # source type -> platform on the map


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


CHECKS = (("synology", _dsm), ("portainer", _portainer), ("esxi", _vim))


async def identify(client, ip, port):
    """(type, scheme) of the service on an open port, or None."""
    for scheme in ("https", "http"):
        base = f"{scheme}://{ip}:{port}"
        try:
            r = await client.get(base + "/")
        except httpx.HTTPError:
            continue        # wrong scheme for this port, or not a web server
        if "pve-api-daemon" in r.headers.get("server", "").lower():
            return "proxmox", scheme
        for kind, check in CHECKS:
            try:
                if await check(client, base):
                    return kind, scheme
            except (httpx.HTTPError, ValueError, TypeError, AttributeError):
                pass
        return None
    return None


class _Patient:
    """Asks a second time when a question times out: a box busy with the sweep is slow, not absent."""

    def __init__(self, client):
        self.client = client

    async def get(self, *args, **kwargs):
        try:
            return await self.client.get(*args, **kwargs)
        except httpx.TimeoutException:
            return await self.client.get(*args, **kwargs)


async def probe(ip, port, timeout=1.0):
    """True: open. False: refused, so something is at that address. None: no answer."""
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(ip, port), timeout)
    except ConnectionRefusedError:
        return False
    except (OSError, asyncio.TimeoutError):
        return None
    writer.close()
    return True


def _private(ip):
    try:
        a = ipaddress.ip_address(ip)
    except (ValueError, TypeError):
        return False
    return a.version == 4 and a.is_private and not a.is_loopback and not a.is_link_local


def _plan(nodes):
    """What to look at: names for known addresses, the networks to sweep, extra ports per address."""
    names, extra, known = {}, {}, set()
    for n in nodes:
        ip = n.get("ip")
        if n.get("kind") == "group" or not _private(ip):
            continue
        names[ip] = n.get("name") or ip
        if n.get("online") is not False:
            known.add(ip)
        for p in n.get("platforms", []):
            for w in p.get("workloads", []):
                if w.get("type") == "container":
                    # whatever a container publishes is reachable on its host, on any port
                    if w.get("status") == "running":
                        for port in w.get("ports") or []:
                            public = port.partition(":")[0]
                            if public.isdigit():
                                extra.setdefault(ip, set()).add(int(public))
                else:
                    # guests the hypervisor reports an address for, even if the network controller has none
                    for gip in w.get("ips") or []:
                        if _private(gip):
                            names.setdefault(gip, w.get("name") or gip)
                            known.add(gip)
    busiest = Counter(str(ipaddress.ip_network(ip + "/24", strict=False)) for ip in known)
    networks = [net for net, _ in busiest.most_common(MAX_NETWORKS)]
    return names, known, networks, extra


def _taken(sources):
    """(type, ip) of every configured source, so they are not offered again."""
    have = set()
    for s in sources:
        host = host_of(s["url"]) if s.get("url") else s.get("host")
        ip = resolve(host) if host else None
        if ip:
            have.add((s.get("type"), ip))
    return have


async def scan(nodes, sources, client=None, probe=probe, report=None):
    """Returns {"found": suggestions ready to fill in, plus counts for the summary line}.

    `report` is filled in as it goes, for a progress display: the phase (1 to 3), [done, total] per
    phase, the addresses found in use and what has been recognised so far.
    """
    names, known, networks, extra = _plan(nodes)
    report = {} if report is None else report
    steps = [[0, 0], [0, 0], [0, 0]]
    report.update(phase=1, steps=steps, networks=networks, alive=sorted(known), hits=[])
    sockets = asyncio.Semaphore(SOCKETS)

    async def knock(ip, port, timeout):
        async with sockets:
            return await probe(ip, port, timeout)

    # 1. Which addresses are in use: everything already known, plus whatever answers on the swept networks.
    swept = [str(h) for net in networks for h in ipaddress.ip_network(net).hosts()]
    unknown = [ip for ip in swept if ip not in known]
    steps[0][1] = len(unknown)

    async def alive(ip):
        answers = await asyncio.gather(*(knock(ip, port, 0.8) for port in ALIVE_PORTS))
        steps[0][0] += 1
        if any(a is not None for a in answers):
            report["alive"].append(ip)
            return ip
        return None

    hosts = sorted(known | {ip for ip in await asyncio.gather(*(alive(ip) for ip in unknown)) if ip})

    # 2. Which web ports are open on them.
    pairs = [(ip, port) for ip in hosts for port in sorted(set(WEB_PORTS) | extra.get(ip, set()))]
    report["phase"], steps[1][1] = 2, len(pairs)

    async def listens(ip, port):
        answer = await knock(ip, port, 1.0)
        steps[1][0] += 1
        return answer

    answers = await asyncio.gather(*(listens(ip, port) for ip, port in pairs))
    listening = [pair for pair, answer in zip(pairs, answers) if answer]

    # 3. What each of them is.
    own = client is None
    client = client or httpx.AsyncClient(verify=False, timeout=httpx.Timeout(5, connect=2), follow_redirects=False)
    requests = asyncio.Semaphore(REQUESTS)

    report["phase"], steps[2][1] = 3, len(listening)

    async def ask(ip, port):
        async with requests:
            try:
                # Without this one camera stream or a device that never finishes its answer holds the search up for good.
                hit = await asyncio.wait_for(identify(_Patient(client), ip, port), PORT_DEADLINE)
            except asyncio.TimeoutError:
                hit = None
        steps[2][0] += 1
        if hit and not any(h["ip"] == ip and h["type"] == hit[0] for h in report["hits"]):
            report["hits"].append({"ip": ip, "type": hit[0]})
        return hit

    try:
        kinds = await asyncio.gather(*(ask(ip, port) for ip, port in listening))
    finally:
        if own:
            await client.aclose()

    # One suggestion per product and address: its usual port first, then https before http.
    have = _taken(sources)
    by_ip = {n.get("ip"): n for n in nodes if n.get("ip")}
    best = {}
    for (ip, port), hit in zip(listening, kinds):
        if not hit:
            continue
        kind, scheme = hit
        if (kind, ip) in have:
            continue
        if any(p.get("platform") == PLATFORM_OF.get(kind) for p in by_ip.get(ip, {}).get("platforms", [])):
            continue
        usual = USUAL[kind]
        rank = (usual.index(port) if port in usual else len(usual), scheme != "https", port)
        if (kind, ip) not in best or rank < best[kind, ip][0]:
            best[kind, ip] = (rank, scheme, port)

    found = []
    for (kind, ip), (_, scheme, port) in best.items():
        item = {"type": kind, "name": names.get(ip, ip), "ip": ip, "on_map": ip in by_ip}
        if kind == "esxi":
            item["host"] = ip
            if port != 443:
                item["port"] = str(port)
            item["key"] = f"{kind}|{ip}" + ("" if port == 443 else f":{port}")
        else:
            item["url"] = f"{scheme}://{ip}:{port}"
            item["key"] = f"{kind}|{item['url']}"
        found.append(item)
    found.sort(key=lambda f: (f["type"], [int(x) for x in f["ip"].split(".")]))
    return {
        "found": found,
        "addresses": len(set(swept) | known), "answered": len(hosts), "networks": networks,
    }
