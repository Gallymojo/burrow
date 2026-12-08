"""Finds out which devices on the map serve a web page of their own (Shelly, Tasmota, ESPHome, a printer,
a camera...), so the map can link to it. One plain GET per device, repeated a few times a day."""
import asyncio
import ipaddress
import json
import os
import re
import time

import httpx

AGAIN = 6 * 3600        # a device is asked again after this long
AGAIN_NEW = 600         # one that did not answer is retried sooner at first, in case it was just starting
AT_ONCE = 6
DETAIL = 300           # firmware, power and on/off of Shelly, Tasmota and WLED are read this often
SMART = ("Shelly", "Tasmota", "WLED")
TITLE = re.compile(r"<title[^>]*>(.*?)</title>", re.I | re.S)


def _kind(title, body, server):
    text = f"{title} {server} {body[:4000]}".lower()
    for word, name in (("tasmota", "Tasmota"), ("esphome", "ESPHome"), ("shelly", "Shelly"), ("wled", "WLED"),
                       ("openbeken", "OpenBeken"), ("octoprint", "OctoPrint"), ("home assistant", "Home Assistant"),
                       ("hikvision", "Hikvision"), ("synology", "Synology"), ("unifi", "UniFi"), ("pi-hole", "Pi-hole")):
        if word in text:
            return name
    return None


class WebCheck:
    def __init__(self):
        self.path = os.path.join(os.environ.get("BURROW_DATA", "data"), "web.json")
        self.seen = {}      # ip -> {"at", "url", "title", "kind"}; url None means no page there
        self.busy = False
        try:
            with open(self.path) as f:
                self.seen = json.load(f)
        except (OSError, ValueError):
            pass

    def annotate(self, nodes):
        for n in nodes:
            w = self.seen.get(n.get("ip") or "")
            if w and w.get("url") and not n.get("url"):
                n["web"] = {"url": w["url"], "title": w.get("title"), "kind": w.get("kind"), "info": w.get("info")}

    def due(self, nodes, now=None):
        now = now or time.time()
        out = []
        for n in nodes:
            ip = n.get("ip")
            if not ip or not n.get("online") or n.get("url") or n.get("kind") == "group":
                continue
            try:
                if not ipaddress.ip_address(ip).is_private:
                    continue
            except ValueError:
                continue
            w = self.seen.get(ip)
            if not w or now - w["at"] > (AGAIN if w.get("url") or w.get("tries", 0) > 2 else AGAIN_NEW):
                out.append(ip)
        return out

    async def look(self, client, ip):
        """Asks one address for its front page. A Shelly says what it is at /shelly even when the page is bare."""
        found = {"at": time.time(), "url": None, "tries": (self.seen.get(ip) or {}).get("tries", 0) + 1}
        for scheme in ("http", "https"):
            try:
                r = await client.get(f"{scheme}://{ip}/")
            except (httpx.HTTPError, OSError, ValueError):
                continue
            if r.status_code >= 400 and r.status_code != 401:    # 401 is a page that wants a login: still a page
                continue
            body = r.text if "html" in r.headers.get("content-type", "html") else ""
            m = TITLE.search(body)
            title = re.sub(r"\s+", " ", m.group(1)).strip()[:80] if m else None
            kind = _kind(title or "", body, r.headers.get("server", ""))
            if scheme == "http" and not kind:
                try:
                    s = await client.get(f"http://{ip}/shelly")
                    if s.status_code == 200 and isinstance(s.json(), dict) and ("mac" in s.json() or "type" in s.json()):
                        kind, title = "Shelly", title or s.json().get("name") or s.json().get("app") or s.json().get("type")
                except (httpx.HTTPError, OSError, ValueError):
                    pass
            found.update(url=f"{scheme}://{ip}/", title=title, kind=kind)
            break
        self.seen[ip] = found

    async def detail(self, client, ip):
        """What a smart device says about itself: firmware, an update waiting, power drawn, on or off. Read-only."""
        w = self.seen[ip]
        try:
            info = await {"Shelly": _shelly, "Tasmota": _tasmota, "WLED": _wled}[w["kind"]](client, ip)
        except (httpx.HTTPError, OSError, ValueError, TypeError, AttributeError, KeyError):
            info = None
        w["info_at"] = time.time()
        if info is not None:
            w["info"] = {k: v for k, v in info.items() if v is not None}

    async def run(self, nodes):
        """Looks at the devices that are due. Called after each rebuild; does nothing if a round is still going."""
        todo = self.due(nodes)
        now = time.time()
        online = {n.get("ip") for n in nodes if n.get("online")}
        smart = [ip for ip, w in self.seen.items() if ip in online and ip not in todo and w.get("url")
                 and w.get("kind") in SMART and now - w.get("info_at", 0) > DETAIL]
        if self.busy or not (todo or smart):
            return
        self.busy = True
        try:
            sem = asyncio.Semaphore(AT_ONCE)
            async with httpx.AsyncClient(verify=False, timeout=httpx.Timeout(4, connect=2), follow_redirects=True, max_redirects=3) as client:
                async def one(ip):
                    async with sem:
                        try:
                            await asyncio.wait_for(self.look(client, ip), 15)
                        except Exception:
                            self.seen[ip] = {"at": time.time(), "url": None, "tries": 9}
                await asyncio.gather(*(one(ip) for ip in todo[:120]))

                async def more(ip):
                    async with sem:
                        try:
                            await asyncio.wait_for(self.detail(client, ip), 12)
                        except Exception:
                            self.seen[ip]["info_at"] = time.time()
                await asyncio.gather(*(more(ip) for ip in smart + [ip for ip in todo[:120] if (self.seen.get(ip) or {}).get("kind") in SMART]))
            tmp = self.path + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.seen, f)
            os.replace(tmp, self.path)
        except OSError:
            pass
        finally:
            self.busy = False


def _total(values):
    values = [v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool)]
    return round(sum(values), 1) if values else None


def _any(values):
    values = [v for v in values if isinstance(v, bool)]
    return any(values) if values else None


async def _json(client, url):
    r = await client.get(url)
    if r.status_code in (401, 403):
        return None
    r.raise_for_status()
    return r.json()


async def _shelly(client, ip):
    about = await _json(client, f"http://{ip}/shelly") or {}
    if about.get("gen", 1) >= 2:
        out = {"model": about.get("app") or about.get("model"), "fw": about.get("ver"), "name": about.get("name")}
        st = None if about.get("auth_en") else await _json(client, f"http://{ip}/rpc/Shelly.GetStatus")
        if st is None:
            return {**out, "locked": True}
        parts = {k: v for k, v in st.items() if isinstance(v, dict)}
        new = ((parts.get("sys") or {}).get("available_updates") or {}).get("stable") or {}
        whole = [v.get("total_act_power") for v in parts.values()]          # three-phase meters report a total
        return {**out, "update": new.get("version"),
                "power": _total(whole) if _total(whole) is not None else _total([v.get("apower", v.get("act_power")) for v in parts.values()]),
                "on": _any([v.get("output") for k, v in parts.items() if k.split(":")[0] in ("switch", "light")]),
                "temp": next((v["temperature"].get("tC") for v in parts.values() if isinstance(v.get("temperature"), dict)), None)}
    m = re.search(r"v\d[\w.\-]*?(?=-g|/|@|$)", about.get("fw") or "")
    out = {"model": about.get("type"), "fw": m.group(0) if m else about.get("fw")}
    st = None if about.get("auth") else await _json(client, f"http://{ip}/status")
    if st is None:
        return {**out, "locked": True}
    new = st.get("update") or {}
    newer = re.search(r"v\d[\w.\-]*?(?=-g|/|@|$)", new.get("new_version") or "")
    return {**out, "update": (newer.group(0) if newer else new.get("new_version")) if new.get("has_update") else None,
            "power": _total([x.get("power") for x in (st.get("emeters") or st.get("meters") or [])]),
            "on": _any([x.get("ison") for x in (st.get("relays") or []) + (st.get("lights") or [])]),
            "temp": st.get("temperature") if isinstance(st.get("temperature"), (int, float)) else None}


async def _tasmota(client, ip):
    st = await _json(client, f"http://{ip}/cm?cmnd=Status%200")
    if st is None or "WARNING" in st:
        return {"locked": True}
    now, energy = st.get("StatusSTS") or {}, ((st.get("StatusSNS") or {}).get("ENERGY") or {})
    power = energy.get("Power")
    return {"fw": ((st.get("StatusFWR") or {}).get("Version") or "").split("(")[0] or None,
            "model": (st.get("Status") or {}).get("DeviceName"),
            "power": _total(power if isinstance(power, list) else [power]),
            "on": _any([v == "ON" for k, v in now.items() if k.startswith("POWER") and v in ("ON", "OFF")])}


async def _wled(client, ip):
    info = await _json(client, f"http://{ip}/json/info") or {}
    state = await _json(client, f"http://{ip}/json/state") or {}
    return {"fw": info.get("ver"), "model": info.get("arch"), "on": state.get("on") if isinstance(state.get("on"), bool) else None}
