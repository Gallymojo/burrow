"""pfSense, through the REST API package (System > REST API). Read-only: status, gateways, interfaces, leases."""
import asyncio
import ipaddress
import time

import httpx

from ..util import host_of, norm_mac, resolve


class PfSense:
    type = "pfsense"

    def __init__(self, cfg):
        self.cfg = cfg
        self.url = cfg["url"].rstrip("/")
        self.name = cfg.get("name") or "pfSense"
        self.client = httpx.AsyncClient(verify=cfg.get("verify_ssl", False), timeout=15,
                                        headers={"X-API-Key": cfg["api_key"]})
        self.slow = {}   # path -> (when, data): things that change rarely are asked for every ten minutes

    async def _rarely(self, path, default):
        when, data = self.slow.get(path, (0, default))
        if time.time() - when > 600:
            data = await self._maybe(path, default)
            self.slow[path] = (time.time(), data)
        return data

    async def _get(self, path):
        r = await self.client.get(f"{self.url}/api/v2{path}")
        r.raise_for_status()
        return r.json().get("data")

    async def _maybe(self, path, default):
        """Parts the key is not allowed to read are left out instead of failing the whole source."""
        try:
            return await self._get(path) or default
        except (httpx.HTTPError, ValueError):
            return default

    async def collect(self):
        system = await self._get("/status/system") or {}     # this one must work: it proves the address and key
        version, gateways, interfaces, leases, arp, servers, ovpn_s, ovpn_c, wg, ipsec = await asyncio.gather(
            self._rarely("/system/version", {}), self._maybe("/status/gateways", []), self._maybe("/status/interfaces", []),
            self._maybe("/status/dhcp_server/leases", []), self._maybe("/diagnostics/arp_table", []),
            self._rarely("/services/dhcp_servers", []), self._maybe("/status/openvpn/servers", []),
            self._maybe("/status/openvpn/clients", []), self._maybe("/status/wireguard/tunnels", []),
            self._maybe("/status/ipsec/sas", []))
        ip = resolve(host_of(self.url))
        wan = next((i for i in interfaces if (i.get("name") or "").lower() == "wan"), None)
        lan = next((i for i in interfaces if i.get("ipaddr") == ip), None)
        refs = lambda text: [r.strip() for r in str(text or "").split(",") if r.strip()]
        node = {
            "id": f"pfsense:{host_of(self.url)}", "mac": norm_mac((lan or {}).get("macaddr")), "ip": ip, "name": self.name,
            "kind": "gateway", "model": system.get("platform"), "parent": None, "online": True,
            "link": {"type": "wired", "port": None, "speed": None, "ssid": None, "signal": None, "band": None},
            "url": self.url,
            "meta": {
                "version": version.get("version"), "uptime_text": " ".join(str(system.get("uptime") or "").split()[:4]) or None,
                "pf": {
                    "cpu": system.get("cpu_usage"), "mem": system.get("mem_usage"), "disk": system.get("disk_usage"),
                    "temp": system.get("temp_c"), "cpus": system.get("cpu_count"), "wan_ip": (wan or {}).get("ipaddr"),
                    "gateways": [{"name": g.get("name"), "status": g.get("status"), "loss": g.get("loss"),
                                  "delay": g.get("delay"), "monitor": g.get("monitorip")} for g in gateways],
                    "interfaces": [{"name": i.get("descr") or i.get("name"), "status": i.get("status"), "ip": i.get("ipaddr"),
                                    "media": i.get("media")} for i in interfaces if i.get("status") or i.get("ipaddr")],
                },
            },
            "manual": {"uplink": refs(self.cfg.get("uplink"))[:1], "downlink": refs(self.cfg.get("downlink"))},
        }
        # Who has which address: fills in devices the network controller knows only by MAC.
        known = {}
        for a in arp:
            if a.get("mac_address") and a.get("ip_address"):
                known[norm_mac(a["mac_address"])] = {"ip": a["ip_address"], "name": a.get("hostname") or None}
        for l in leases:
            if l.get("mac") and l.get("ip") and (l.get("active_status") or "active") == "active":
                known[norm_mac(l["mac"])] = {"ip": l["ip"], "name": l.get("hostname") or (known.get(norm_mac(l["mac"])) or {}).get("name")}
        # Addresses reserved for one device, and how full each range of handed-out addresses is.
        label = {(i.get("name") or "").lower(): i.get("descr") or i.get("name") for i in interfaces}
        active = []
        for l in leases:
            try:
                if (l.get("active_status") or "active") == "active":
                    active.append((ipaddress.ip_address(l["ip"]), norm_mac(l.get("mac"))))
            except (KeyError, ValueError):
                pass
        pools, fixed = [], set()
        for srv in servers:
            for m in srv.get("staticmap") or []:
                if m.get("mac"):
                    fixed.add(norm_mac(m["mac"]))
                    entry = known.setdefault(norm_mac(m["mac"]), {"ip": m.get("ipaddr"), "name": m.get("hostname") or None})
                    entry["ip"] = entry.get("ip") or m.get("ipaddr")
            if not srv.get("enable") or not srv.get("range_from"):
                continue
            try:
                lo, hi = ipaddress.ip_address(srv["range_from"]), ipaddress.ip_address(srv["range_to"])
            except (KeyError, ValueError):
                continue
            pools.append({"name": label.get(str(srv.get("interface") or "").lower(), srv.get("interface")),
                          "from": str(lo), "to": str(hi), "size": int(hi) - int(lo) + 1,
                          "used": len({ip for ip, mac in active if lo <= ip <= hi and mac not in fixed})})
        for mac, entry in known.items():
            entry["kind"] = "fixed" if mac in fixed else "dhcp" if any(m == mac for _, m in active) else None
        vpn = ([{"kind": "OpenVPN server", "name": v.get("name"), "up": True, "detail": f"{len(v.get('conns') or [])} connected"} for v in ovpn_s]
               + [{"kind": "OpenVPN client", "name": v.get("name"), "up": (v.get("status") or "") == "up", "detail": v.get("status")} for v in ovpn_c]
               + [{"kind": "WireGuard", "name": v.get("descr") or v.get("name"), "up": (v.get("status") or "") == "up",
                   "detail": f"{v.get('status')} · {len(v.get('peers') or [])} peers"} for v in wg]
               + [{"kind": "IPsec", "name": v.get("con_id"), "up": (v.get("state") or "").lower() == "established", "detail": v.get("state")} for v in ipsec])
        node["meta"]["pf"].update(pools=pools, vpn=vpn, fixed=len(fixed))
        down = [g["name"] for g in node["meta"]["pf"]["gateways"] if (g["status"] or "online") != "online"]
        return {"nodes": [node], "hosts": [], "leases": [{"mac": m, **v} for m, v in known.items()],
                "summary": f"pfSense {version.get('version') or ''} answers: {len(gateways)} gateways"
                           + (f" ({', '.join(down)} not online)" if down else "") + f", {len(interfaces)} interfaces, "
                           f"{len(known)} addresses known."}
