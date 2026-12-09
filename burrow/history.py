"""Remembers what the map looked like before: when each device was first seen, since when it has
been on or off, and a log of the changes. Kept in history.json next to the settings."""
import json
import os
import time

MAX_EVENTS = 500
SETTLE = 300          # after the very first start nothing counts as "new" for this long
NEW_FOR = 86400       # a device is marked new for a day
SAVE_EVERY = 60
WEEK = 7 * 86400
BUCKET = 300         # gateway latency and loss are kept as five-minute averages
KEEP_SERIES = 8 * 86400
BULK = 10           # more first-time devices than this at once is a new source, not new devices


class History:
    def __init__(self):
        self.path = os.path.join(os.environ.get("BURROW_DATA", "data"), "history.json")
        self.created = time.time()
        self.devices = {}    # node id -> {"name", "ip", "first", "online", "since"}
        self.sources = {}    # source id -> {"name", "down": bool, "fails": int}
        self.workloads = {}  # "node id|host name|workload name" -> {"running", "seen", "stopped"}
        self.series = {}     # "node id|gateway" -> [[time, ms, loss %], ...]
        self.acc = {}        # the five minutes being collected: key -> [start, sum ms, max loss, samples]
        self.events = []
        self.saved = 0
        self.dirty = False

    def load(self):
        try:
            with open(self.path) as f:
                d = json.load(f)
            self.created, self.devices = d.get("created", self.created), d.get("devices", {})
            self.sources, self.events = d.get("sources", {}), d.get("events", [])
            self.workloads = d.get("workloads", {})
            self.series = d.get("series", {})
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
                           "workloads": self.workloads, "series": self.series, "events": self.events}, f)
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

    def note(self, kind, ident, name, detail):
        """Something Burrow did itself (an auto-fix), added to the log of changes."""
        out = []
        self._event(out, time.time(), kind, ident, name, None, detail)
        return out[0]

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
                d["changes"] = [c for c in d.get("changes", []) if c[0] > now - 30 * 86400][-60:] + [[int(now), online]]
                self._event(out, now, "online" if online else "offline", n["id"], n.get("name"), n.get("ip"))
            if (d.get("name"), d.get("ip")) != (n.get("name"), n.get("ip")):
                d.update(name=n.get("name"), ip=n.get("ip"))
                self.dirty = True
            n["first_seen"], n["since"] = d["first"], d["since"]
            n["track"] = {"from": int(max(d["first"], now - WEEK)), "changes": [c for c in d.get("changes", []) if c[0] > now - WEEK]}
            pf = (n.get("meta") or {}).get("pf")
            if pf:
                self._router(n, d, pf, out, now)
            n["new"] = d["first"] > self.created + SETTLE and now - d["first"] < NEW_FOR
        if len(arrivals) > BULK:   # a source was just added: its devices are not news
            for n, d in arrivals:
                d["first"] = int(self.created)
                n["first_seen"], n["new"] = d["first"], False
        else:
            for n, d in arrivals:
                self._event(out, now, "new", n["id"], n.get("name"), n.get("ip"))
        self._workloads(nodes, out, now)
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

    def _router(self, n, d, pf, out, now):
        wan = pf.get("wan_ip")
        if wan and d.get("wan") and d["wan"] != wan:
            self._event(out, now, "wan_ip", n["id"], n.get("name"), None, f"{d['wan']} → {wan}")
        if wan and d.get("wan") != wan:
            d["wan"] = wan
            self.dirty = True
        for g in pf.get("gateways") or []:
            key = f"{n['id']}|{g.get('name')}"
            up = (g.get("status") or "online") == "online"
            ms, loss = (g.get("delay") if up else None), (g.get("loss") if up and g.get("loss") is not None else (0 if up else 100))
            a = self.acc.get(key)
            if a and now - a[0] >= BUCKET:
                pts = self.series.setdefault(key, [])
                pts.append([int(a[0]), round(a[1] / a[3], 1) if a[3] else None, round(a[2], 1)])
                while pts and pts[0][0] < now - KEEP_SERIES:
                    pts.pop(0)
                self.dirty = True
                a = None
            if a is None:
                a = self.acc[key] = [now, 0.0, 0.0, 0]
            if ms is not None:
                a[1] += ms
                a[3] += 1
            a[2] = max(a[2], loss)

    def series_for(self, node_id):
        return {k.split("|", 1)[1]: v for k, v in self.series.items() if k.split("|", 1)[0] == node_id}

    def _workloads(self, nodes, out, now):
        """Notes when a guest or container that Burrow has seen running stops. One that was never
        seen running (a finished set-up job, say) is left alone."""
        for n in nodes:
            down, up = [], []
            for p in n.get("platforms") or []:
                if (p.get("stats") or {}).get("error"):
                    continue          # the list could not be read: that is not the same as stopped
                for w in p.get("workloads") or []:
                    key = f"{n['id']}|{p.get('name')}|{w.get('name')}"
                    running = w.get("status") == "running"
                    rec = self.workloads.get(key)
                    if rec is None:
                        rec = self.workloads[key] = {"running": running}
                    elif rec["running"] != running:
                        rec["running"] = running
                        if running:
                            if rec.pop("stopped", None):
                                up.append(w)
                        else:
                            rec["stopped"] = int(now)
                            down.append(w)
                        self.dirty = True
                    rec["seen"] = int(now)
                    if not running and rec.get("stopped"):
                        w["stopped_at"] = rec["stopped"]
                    what = (w.get("trouble") or {}).get("what")
                    if what != rec.get("trouble"):
                        if what:
                            rec["trouble"] = what
                            self._event(out, now, "trouble", f"trouble:{n['id']}:{w.get('name')}", n.get("name"), n.get("ip"),
                                        f"{w.get('name')} on {n.get('name')} " + ("keeps restarting" if what == "restarting" else "is failing its health check"))
                        else:
                            rec.pop("trouble", None)
                        self.dirty = True
            if down:
                self._event(out, now, "workload_down", "wl:" + n["id"], n.get("name"), n.get("ip"), _names(down))
            if up:
                self._event(out, now, "workload_up", "wl:" + n["id"], n.get("name"), n.get("ip"), _names(up))
        if len(self.workloads) > 50:
            for key in [k for k, r in self.workloads.items() if now - r.get("seen", now) > 7 * 86400]:
                del self.workloads[key]


def _names(ws):
    names = sorted(w["name"] for w in ws)
    return ", ".join(names[:6]) + (f" and {len(names) - 6} more" if len(names) > 6 else "")


WORDS = {"offline": "went offline", "online": "is back online", "new": "is new on the network",
         "source_down": "stopped answering Burrow", "source_up": "is answering Burrow again"}


def sentence(e):
    if e["kind"].startswith("fix") or e["kind"] == "trouble":
        return e.get("detail")
    if e["kind"] in ("workload_down", "workload_up"):
        return f"{e.get('detail')} {'stopped' if e['kind'] == 'workload_down' else 'running again'} on {e.get('name')}"
    if e["kind"] == "wan_ip":
        return f"{e.get('name')}: the public address changed, {e.get('detail')}"
    who = e.get("name") or e.get("ip") or e.get("id")
    return f"{who} {WORDS.get(e['kind'], e['kind'])}" + (f" ({e['ip']})" if e.get("ip") and e.get("name") else "")
