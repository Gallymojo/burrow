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
                n["web"] = {"url": w["url"], "title": w.get("title"), "kind": w.get("kind")}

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

    async def run(self, nodes):
        """Looks at the devices that are due. Called after each rebuild; does nothing if a round is still going."""
        todo = self.due(nodes)
        if self.busy or not todo:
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
            tmp = self.path + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.seen, f)
            os.replace(tmp, self.path)
        except OSError:
            pass
        finally:
            self.busy = False
