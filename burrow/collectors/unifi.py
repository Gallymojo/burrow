import httpx

KIND = {"ugw": "gateway", "udm": "gateway", "uxg": "gateway", "usw": "switch", "uap": "ap"}
BAND = {"ng": "2.4 GHz", "na": "5 GHz", "6e": "6 GHz"}


class UniFi:
    type = "unifi"

    def __init__(self, cfg):
        self.cfg = cfg
        self.url = cfg["url"].rstrip("/")
        self.site = cfg.get("site", "default")
        self.prefix = None
        self.client = httpx.AsyncClient(verify=cfg.get("verify_ssl", False), timeout=20)

    async def _login(self):
        unifi_os = self.cfg.get("unifi_os")
        if unifi_os is None:
            # UniFi OS consoles answer 200 on /, the self-hosted controller redirects.
            r = await self.client.get(self.url + "/", follow_redirects=False)
            unifi_os = r.status_code == 200
        self.prefix = "/proxy/network" if unifi_os else ""
        if self.cfg.get("api_key"):
            self.client.headers["X-API-KEY"] = self.cfg["api_key"]
            return
        r = await self.client.post(
            self.url + ("/api/auth/login" if unifi_os else "/api/login"),
            json={"username": self.cfg.get("username"), "password": self.cfg.get("password")},
        )
        r.raise_for_status()

    async def _get(self, path):
        if self.prefix is None:
            await self._login()
        url = f"{self.url}{self.prefix}/api/s/{self.site}/{path}"
        r = await self.client.get(url)
        if r.status_code == 401 and not self.cfg.get("api_key"):
            await self._login()
            r = await self.client.get(url)
        r.raise_for_status()
        return r.json().get("data", [])

    async def collect(self):
        devices = await self._get("stat/device")
        clients = await self._get("stat/sta")
        nodes = []
        for d in devices:
            up = d.get("uplink") or {}
            stats = d.get("system-stats") or {}
            nodes.append({
                "id": d["mac"], "mac": d["mac"], "ip": d.get("ip"),
                "name": d.get("name") or d.get("model") or d["mac"],
                "kind": KIND.get(d.get("type"), "device"), "model": d.get("model"),
                "parent": up.get("uplink_mac"), "online": d.get("state") == 1,
                "link": {
                    "type": "wireless" if up.get("type") == "wireless" else "wired",
                    "port": up.get("uplink_remote_port"), "speed": up.get("speed"),
                },
                "meta": {
                    "version": d.get("version"), "uptime": d.get("uptime"), "clients": d.get("num_sta"),
                    "cpu": _num(stats.get("cpu")), "mem": _num(stats.get("mem")),
                    "ports": _ports(d.get("port_table")),
                },
            })
        for c in clients:
            wired = bool(c.get("is_wired"))
            parent = c.get("last_uplink_mac") or (c.get("sw_mac") if wired else c.get("ap_mac"))
            nodes.append({
                "id": c["mac"], "mac": c["mac"], "ip": c.get("ip") or c.get("last_ip") or c.get("fixed_ip"),
                "name": c.get("name") or c.get("hostname") or c.get("display_name") or c["mac"],
                "kind": "client", "model": c.get("oui"), "parent": parent, "online": True,
                "link": {
                    "type": "wired" if wired else "wireless",
                    "port": c.get("sw_port") if wired else None,
                    "speed": c.get("wired_rate_mbps") if wired else None,
                    "ssid": c.get("essid"), "signal": c.get("signal"), "band": BAND.get(c.get("radio")),
                },
                "meta": {"uptime": c.get("uptime"), "network": c.get("network")},
            })
        return {"nodes": nodes, "hosts": []}


def _ports(table):
    """The sockets on a switch: which are up, at what speed, how much power they feed, how busy they are."""
    out = []
    for p in table or []:
        if p.get("port_idx") is None:
            continue
        out.append({
            "idx": p["port_idx"], "name": p.get("name"), "up": bool(p.get("up")), "off": p.get("enable") is False,
            "speed": p.get("speed") if p.get("up") else None, "uplink": bool(p.get("is_uplink")),
            "sfp": (p.get("media") or "").upper().startswith("SFP"),
            "poe": _num(p.get("poe_power")) if p.get("poe_enable") else None, "can_poe": bool(p.get("port_poe")),
            "rx": _num(p.get("rx_bytes-r")), "tx": _num(p.get("tx_bytes-r")),
        })
    return sorted(out, key=lambda p: p["idx"]) or None


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None
