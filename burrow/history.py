"""Remembers what the map looked like before: when each device was first seen, since when it has
been on or off, and a log of the changes. Kept in history.json next to the settings."""
import json
import os
import time

MAX_EVENTS = 500
SETTLE = 300          # after the very first start nothing counts as "new" for this long
NEW_FOR = 86400       # a device is marked new for a day
SAVE_EVERY = 60
BULK = 10           # more first-time devices than this at once is a new source, not new devices


class History:
    def __init__(self):
        self.path = os.path.join(os.environ.get("BURROW_DATA", "data"), "history.json")
        self.created = time.time()
        self.devices = {}    # node id -> {"name", "ip", "first", "online", "since"}
        self.sources = {}    # source id -> {"name", "down": bool, "fails": int}
        self.events = []
        self.saved = 0
        self.dirty = False

    def load(self):
        try:
            with open(self.path) as f:
                d = json.load(f)
            self.created, self.devices = d.get("created", self.created), d.get("devices", {})
            self.sources, self.events = d.get("sources", {}), d.get("events", [])
        except (OSError, ValueError):
            pass

    def save(self, force=False):
        if not self.dirty or (not force and time.time() - self.saved < SAVE_EVERY):
            return
        try:
            os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
            tmp = self.path + ".tmp"
            with open(tmp, "w") as f:
                json.dump({"created": self.created, "devices": self.devices, "sources": self.sources,
                           "events": self.events}, f)
            os.replace(tmp, self.path)
            self.saved, self.dirty = time.time(), False
        except OSError:
            pass

    def _event(self, out, now, kind, ident, name, ip=None, detail=None):
        e = {"t": int(now), "kind": kind, "id": ident, "name": name, "ip": ip, "detail": detail}
        out.append(e)
        self.events.append(e)
        del self.events[:-MAX_EVENTS]
        self.dirty = True

    def observe(self, nodes, sources, now=None):
        """Marks each node with first_seen / since / new, and returns what changed since last time."""
        now = now or time.time()
        out = []
        settled = now - self.created > SETTLE
        arrivals = []
        for n in nodes:
            if n.get("kind") == "group":
                continue
            online = bool(n.get("online"))
            d = self.devices.get(n["id"])
            if d is None:
                d = self.devices[n["id"]] = {"first": int(now), "online": online, "since": int(now)}
                self.dirty = True
                if settled:
                    arrivals.append((n, d))
            elif d["online"] != online:
                d.update(online=online, since=int(now))
                self._event(out, now, "online" if online else "offline", n["id"], n.get("name"), n.get("ip"))
            if (d.get("name"), d.get("ip")) != (n.get("name"), n.get("ip")):
                d.update(name=n.get("name"), ip=n.get("ip"))
                self.dirty = True
            n["first_seen"], n["since"] = d["first"], d["since"]
            n["new"] = d["first"] > self.created + SETTLE and now - d["first"] < NEW_FOR
        if len(arrivals) > BULK:   # a source was just added: its devices are not news
            for n, d in arrivals:
                d["first"] = int(self.created)
                n["first_seen"], n["new"] = d["first"], False
        else:
            for n, d in arrivals:
                self._event(out, now, "new", n["id"], n.get("name"), n.get("ip"))
        for s in sources:
            if s.get("ok") is None:
                continue
            h = self.sources.setdefault(s["id"], {"name": s["name"], "down": False, "fails": 0})
            h["name"] = s["name"]
            if s["ok"]:
                if h["down"]:
                    self._event(out, now, "source_up", s["id"], s["name"])
                h.update(down=False, fails=0)
            else:
                h["fails"] += 1
                if h["fails"] == 2 and not h["down"]:   # one missed answer is not worth a message
                    h["down"] = True
                    self._event(out, now, "source_down", s["id"], s["name"], detail=s.get("error"))
        self.save()
        return out


WORDS = {"offline": "went offline", "online": "is back online", "new": "is new on the network",
         "source_down": "stopped answering Burrow", "source_up": "is answering Burrow again"}


def sentence(e):
    who = e.get("name") or e.get("ip") or e.get("id")
    return f"{who} {WORDS.get(e['kind'], e['kind'])}" + (f" ({e['ip']})" if e.get("ip") and e.get("name") else "")
