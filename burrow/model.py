"""Merges the network topology with what each hypervisor / container host reports."""
import re
from collections import Counter

from .util import norm_mac

UNPLACED = "__unplaced__"


def _loose_name(names, nodes):
    """"ACNAS1" matches a device called "ACNAS1 DSM", but only if exactly one device fits."""
    for name in names:
        words = set(re.findall(r"[a-z0-9]+", (name or "").lower()))
        if not words or len("".join(words)) < 4:
            continue
        hits = [n for n in nodes if n.get("kind") == "client" and not n.get("platforms")
                and words <= set(re.findall(r"[a-z0-9]+", (n.get("name") or "").lower()))]
        if len(hits) == 1:
            hits[0].setdefault("meta", {})["matched_by"] = f"device name contains \"{name}\""
            return hits[0]
    return None


def _place_by_guests(h, nodes, find):
    """A host the map doesn't know by IP still shares a switch port with its guests.

    Returns the existing device on that port if there is exactly one candidate, otherwise a new
    node attached where the guests are (or under "Not on network map" if no guest is on the map).
    """
    m = h.get("match", {})
    new = {
        "id": f"host:{h['platform']}:{h['name']}", "name": h["name"], "kind": "client",
        "ip": next(iter(m.get("ips", ())), None), "mac": None, "parent": UNPLACED,
        "online": True, "link": {"type": "none"}, "meta": {}, "platforms": [], "hosted_on": None,
    }
    guests = [g for g in (find(w.get("macs", ()), w.get("ips", ())) for w in h.get("workloads", [])) if g]
    spots = Counter((g.get("parent"), (g.get("link") or {}).get("port")) for g in guests if g.get("parent"))
    if not spots:
        return new
    (parent, port), _ = spots.most_common(1)[0]
    guest_ids = {g["id"] for g in guests}
    if port is not None:
        same_port = [n for n in nodes if n.get("parent") == parent and (n.get("link") or {}).get("port") == port
                     and n["id"] not in guest_ids and n.get("kind") == "client" and not n["platforms"]]
        if len(same_port) == 1:
            same_port[0].setdefault("meta", {})["matched_by"] = "same switch port as its guests"
            return same_port[0]
    sample = next(g for g in guests if g.get("parent") == parent)
    new.update(parent=parent, link=dict(sample.get("link") or {}))
    new["meta"]["matched_by"] = "placed where its guests are; not listed by the network controller"
    return new


def build(nodes, hosts, links=None, pins=None, leases=None):
    by_mac, by_ip, by_name = {}, {}, {}
    # What the router knows about who has which address fills the gaps the network controller leaves.
    lease_of = {norm_mac(l.get("mac")): l for l in leases or [] if l.get("mac")}
    for n in nodes:
        l = lease_of.get(norm_mac(n.get("mac")))
        if l and l.get("kind"):
            n["meta"] = {**(n.get("meta") or {}), "address": l["kind"]}
        if l and not n.get("manual"):
            if not n.get("ip") and l.get("ip"):
                n["ip"] = l["ip"]
                n.setdefault("meta", {})["ip_from"] = "the router's address table"
            if l.get("name") and (not n.get("name") or norm_mac(n["name"]) == norm_mac(n.get("mac"))):
                n["name"] = l["name"]

    def index(n):
        if n.get("mac"):
            by_mac[n["mac"]] = n
        if n.get("ip"):
            by_ip[n["ip"]] = n
        if n.get("name"):
            by_name.setdefault(n["name"].lower(), n)

    for n in nodes:
        n["mac"] = norm_mac(n.get("mac"))
        n.setdefault("platforms", [])
        n.setdefault("hosted_on", None)

    def find(macs=(), ips=(), names=()):
        for m in macs:
            if norm_mac(m) in by_mac:
                return by_mac[norm_mac(m)]
        for ip in ips:
            if ip in by_ip:
                return by_ip[ip]
        for name in names:
            if name and name.lower() in by_name:
                return by_name[name.lower()]
        return None

    # Devices added by hand. One the controller lists after all (same IP) is that device, renamed;
    # then each is wired to what the person said it connects to.
    by_hand = [n for n in nodes if n.get("manual")]
    for m in by_hand:
        twin = next((n for n in nodes if not n.get("manual") and n.get("ip") and n["ip"] == m.get("ip")), None)
        if twin is not None:
            twin.update(name=m["name"], kind=m["kind"], manual=m["manual"], url=m.get("url") or twin.get("url"),
                        model=m.get("model") or twin.get("model"))
            twin["meta"] = {**(twin.get("meta") or {}), **(m.get("meta") or {})}
            nodes.remove(m)
    for n in nodes:
        index(n)
    for n in [n for n in nodes if n.get("manual")]:
        spot = n.pop("manual")
        ref = lambda r: find([r], [r], [r])
        up = next((x for x in map(ref, spot["uplink"]) if x is not None and x is not n), None)
        if up is not None:
            n["parent"] = up["id"]
        for below in (x for x in map(ref, spot["downlink"]) if x is not None and x is not n):
            below["parent"] = n["id"]
            if not (below.get("link") or {}).get("type") or below["link"]["type"] == "none":
                below["link"] = {"type": "wired"}
    for n in nodes:   # "A is plugged into B" and "B is plugged into A": cut the loop instead of losing both
        seen, at = {n["id"]}, n
        while at is not None and at.get("parent"):
            nxt = next((x for x in nodes if x["id"] == at["parent"]), None)
            if nxt is not None and nxt["id"] in seen:
                at["parent"] = None
                break
            if nxt is not None:
                seen.add(nxt["id"])
            at = nxt

    # 1. Put each hypervisor / docker host on the map node it corresponds to.
    placed = []
    unplaced = False
    for h in hosts:
        m = h.get("match", {})
        pin = (pins or {}).get(h["name"])
        if pin:  # "device:" in the source config wins over automatic matching
            m = {"macs": [pin], "ips": [pin], "names": [pin]}
            h["match"] = m
        node = find(m.get("macs", ()), m.get("ips", ()), m.get("names", ()))
        if node is None:
            node = _loose_name(m.get("names", ()), nodes)
        if node is None:
            node = _place_by_guests(h, nodes, find)
            if node.get("parent") == UNPLACED:
                unplaced = True
            if node not in nodes:
                nodes.append(node)
                index(node)
        node["platforms"].append({
            "platform": h["platform"], "name": h["name"], "url": h.get("url"), "source": h.get("source"),
            "stats": h.get("stats", {}), "workloads": h.get("workloads", []),
        })
        placed.append((h, node))

    # A cloned or restored VM keeps its MAC address. The network controller lists one device per
    # MAC, so only one of the two can appear on the map and both get tied to it: say so.
    # Containers are left out: Docker hands out the same bridge MACs on every host.
    owners = {}
    for h, host_node in placed:
        for w in h.get("workloads", []):
            if w.get("type") in ("vm", "lxc"):
                for mac in {norm_mac(m) for m in w.get("macs", ()) if m}:
                    # keyed by guest, so one guest reported by two sources is not a duplicate of itself
                    owners.setdefault(mac, {}).setdefault((host_node["id"], str(w.get("id"))), []).append((w, host_node))
    for mac, sharing in owners.items():
        if len(sharing) > 1:
            for key, copies in sharing.items():
                others = [{"name": c[0][0]["name"], "host": c[0][1]["name"], "detail": c[0][0].get("detail")}
                          for k, c in sharing.items() if k != key]
                for w, _ in copies:
                    w["dup_mac"] = {"mac": mac, "others": others}

    # 2. A VM/container that is also a device on the map gets linked to its host.
    for h, host_node in placed:
        for w in h.get("workloads", []):
            target = find(w.get("macs", ()), w.get("ips", ()))
            if target is not None and target is not host_node:
                target["hosted_on"] = {
                    "node_id": host_node["id"], "host": host_node["name"],
                    "platform": h["platform"], "workload": w["name"], "type": w["type"],
                }
                w["node_id"] = target["id"]
            w.pop("macs", None)

    if unplaced:
        nodes.append({
            "id": UNPLACED, "name": "Not on network map", "kind": "group", "ip": None, "mac": None,
            "parent": None, "online": True, "link": {}, "meta": {}, "platforms": [], "hosted_on": None,
        })

    ids = {n["id"] for n in nodes}
    for n in nodes:
        if n.get("parent") not in ids or n.get("parent") == n["id"]:
            n["parent"] = None
        for key in (n.get("ip"), n.get("mac"), n.get("name")):
            if links and key in links:
                n["url"] = links[key]
    return nodes
