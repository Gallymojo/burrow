import asyncio
import hashlib
import json
import os
import logging
import secrets
import ipaddress
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from fastapi import Body, FastAPI, HTTPException, Request, Response
from fastapi.staticfiles import StaticFiles

from . import config, demo, discover, model, schema, watchdog
from .history import History, sentence
from .webcheck import WebCheck
from .collectors import TYPES
from .store import SECRET_KEYS, Store

log = logging.getLogger("burrow")
state = {"generated": 0, "demo": False, "sources": [], "nodes": [], "events": [], "storage_ok": True}
store = Store()
history = History()
notify_state = {"error": None, "sent": 0}
webcheck = WebCheck()
watch = watchdog.Watchdog()
WATCH_EVERY = 30                                # seconds between looks at what auto-fix watches
LIMITS = {"cpu": 90, "mem": 92, "disk": 90}     # percent at which a host counts as running hot
WAIT = 2                                        # minutes something must stay down before a message goes out
DOWN = {"offline": "online", "source_down": "source_up", "workload_down": "workload_up"}
waiting, told = {}, set()                       # event id -> (due, event); ids we have sent a "down" for


def rename(nodes):
    """Puts the names given in Burrow over the ones the sources report."""
    names = store.data.get("names") or {}
    if not names:
        return
    by = {n["id"]: n for n in nodes}
    for n in nodes:
        if names.get(n["id"]):
            n["own_name"], n["name"] = n.get("own_name") or n.get("name"), names[n["id"]]
    for n in nodes:
        host = by.get((n.get("hosted_on") or {}).get("node_id"))
        if host and host.get("own_name"):
            n["hosted_on"] = {**n["hosted_on"], "host": host["name"]}


def limits():
    return {**LIMITS, **(store.data.get("limits") or {})}


def mute_key(e):
    return {"offline": "offline:", "online": "offline:", "source_down": "source:", "source_up": "source:"}.get(e["kind"], "") + e["id"]


def due_messages(fresh, now=None):
    """Which changes to send now. Something that goes down is held back for a few minutes, and if
    it is back by then nothing is sent at all: a reboot or a blip is not worth a message."""
    now = now or time.time()
    wait = 60 * float(store.data.get("notify_after", WAIT))
    muted = set(store.data.get("muted") or [])
    out = []
    for e in fresh:
        if mute_key(e) in muted:
            continue
        if e["kind"] in DOWN:
            if wait:
                waiting[e["id"]] = (now + wait, e)
            else:
                told.add(e["id"]); out.append(e)
        elif e["kind"] in DOWN.values():
            if waiting.pop(e["id"], None) is None or e["id"] in told:
                told.discard(e["id"]); out.append(e)
        else:
            out.append(e)
    for ident, (due, e) in list(waiting.items()):
        if due <= now:
            del waiting[ident]; told.add(ident); out.append(e)
    return out
TIMEOUT = 25


# ---------------------------------------------------------------- collecting

def explain(e):
    """An exception from a collector, in words a person can act on."""
    if isinstance(e, asyncio.TimeoutError):
        return f"No answer within {TIMEOUT}s. Check the address, and that Burrow's container can reach it."
    if isinstance(e, httpx.HTTPStatusError):
        code = e.response.status_code
        if code in (401, 403):
            return f"Reached it, but the sign-in was rejected ({code}). Check the username, password or token."
        if code == 404:
            return "Reached a web server there, but not the API (404). Check the address and port."
        return f"It answered with an error ({code})."
    if isinstance(e, httpx.TimeoutException):
        return "No answer (timed out). Check the address, and that Burrow's container can reach it."
    if isinstance(e, httpx.ConnectError):
        return f"Could not connect ({e}). Check the address and port, and http vs https."
    if isinstance(e, KeyError):
        return f"Missing setting: {e.args[0]}"
    return (f"{type(e).__name__}: {e}".rstrip(": ") or "failed")[:300]


def to_cfg(src):
    """Stored source -> the dict a collector takes."""
    cfg = {k: v for k, v in src.items() if v not in ("", None) and k not in ("id", "auth", "seen")}
    if isinstance(cfg.get("unifi_os"), str):
        cfg["unifi_os"] = cfg["unifi_os"] == "true"
    if "port" in cfg:
        cfg["port"] = int(cfg["port"])
    return cfg


def address_of(src):
    """Which setting holds a source's address, and the host in it."""
    key = "host" if src.get("host") else "url"
    value = str(src.get(key) or "")
    return key, urlsplit(value if "://" in value else "//" + value).hostname or ""


def moved_to(src, nodes):
    """Where a source that stopped answering seems to be now: the device last seen at its address, found at another."""
    host = address_of(src)[1]
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return None
    seen = src.get("seen") or {}
    nodes = [n for n in nodes if n.get("ip") and n.get("kind") != "group"]
    same = [n for n in nodes if seen.get("mac") and n.get("mac") == seen["mac"]]
    by = "mac"
    if not same:
        names = {str(x).lower() for x in (src.get("name"), seen.get("name")) if x}
        same, by = [n for n in nodes if (n.get("name") or "").lower() in names], "name"
    if len(same) != 1 or same[0]["ip"] == host or same[0].get("online") is False:
        return None
    return {"ip": same[0]["ip"], "name": same[0].get("name") or "", "by": by}


async def run_once(collector):
    started = time.time()
    status = {"type": collector.type, "ok": True, "error": None}
    data = None
    try:
        data = await asyncio.wait_for(collector.collect(), TIMEOUT)
    except Exception as e:  # one broken source must not take the map down
        status.update(ok=False, error=explain(e))
    status["ms"] = int((time.time() - started) * 1000)
    return data, status


async def close(collector):
    for attr in ("client", "plain"):
        client = getattr(collector, attr, None)
        if client is not None:
            await client.aclose()


class Poller:
    """Every source polls on its own, so a slow or dead one never holds up the others."""

    def __init__(self):
        self.tasks, self.collectors, self.last, self.by_id = [], [], {}, {}

    async def reload(self):
        for t in self.tasks:
            t.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        for c in self.collectors:
            await close(c)
        self.tasks, self.collectors, self.by_id = [], [], {}
        sources = store.data["sources"]
        self.last = {k: v for k, v in self.last.items() if k in {s["id"] for s in sources}}
        if not sources:
            self.tasks = [asyncio.create_task(self._demo())]
            return

        order, statuses, devices, names = [], {}, {}, set()
        for i, src in enumerate(sources):
            name = src.get("name") or src.get("type") or f"source {i + 1}"
            if name in names:
                name = f"{name} {i + 1}"
            names.add(name)
            sid = src["id"]
            order.append(sid)
            devices[sid] = src.get("device")
            try:
                collector = TYPES[src["type"]](to_cfg(src))
            except Exception as e:
                statuses[sid] = {"name": name, "type": src.get("type"), "ok": False, "error": explain(e), "ms": 0}
                continue
            self.collectors.append(collector)
            self.by_id[sid] = collector
            statuses[sid] = {"name": name, "type": collector.type, "ok": None, "error": "waiting for first answer", "ms": 0}
            self.tasks.append(asyncio.create_task(self._loop(sid, name, collector, statuses, order, devices)))
        self._rebuild(order, statuses, devices)

    def _rebuild(self, order, statuses, devices):
        nodes, hosts, pins, leases = [], [], {}, []
        for sid in order:
            data = self.last.get(sid) or {"nodes": [], "hosts": []}
            device = devices.get(sid)
            for h in data["hosts"]:
                pin = device.get(h["name"]) if isinstance(device, dict) else device
                if pin:
                    pins[h["name"]] = pin
            nodes += [dict(n) for n in data["nodes"]]
            leases += data.get("leases") or []
            hosts += [{**h, "source": sid, "workloads": [dict(w) for w in h["workloads"]]} for h in data["hosts"]]
        built = model.build(nodes, hosts, store.data.get("links"), pins, leases)
        rename(built)
        self._follow(order, statuses, built)
        sources = [{"id": s, **statuses[s]} for s in order]
        if store.data.get("webcheck", True):
            webcheck.annotate(built)
            asyncio.create_task(webcheck.run(built))
        fresh = history.observe(built, sources)
        state.update(generated=time.time(), demo=False, sources=sources, nodes=built, events=history.events[-60:],
                     storage_ok=store.persistence()[0], limits=limits(), muted=store.data.get("muted") or [])
        send = due_messages(fresh)
        if send and notifying():
            asyncio.create_task(notify(send))

    def _follow(self, order, statuses, built):
        """Remembers which device answers at each working source's address, and says where it went if it stops."""
        changed = False
        for sid in order:
            src, st = store.get(sid), statuses[sid]
            st.pop("moved", None)
            if not src:
                continue
            if st.get("ok"):
                host = address_of(src)[1]
                node = next((n for n in built if n.get("ip") == host and n.get("mac")), None)
                seen = {"mac": node["mac"], "name": node.get("name") or ""} if node else None
                if seen and seen["mac"] != (src.get("seen") or {}).get("mac"):  # a new name alone is not worth a save
                    src["seen"], changed = seen, True
            elif st.get("ok") is False:
                hint = moved_to(src, built)
                if hint:
                    st["moved"] = hint
        if changed:
            try:
                store.save()
            except Exception:
                log.warning("could not save which device each source is")

    async def _loop(self, sid, name, collector, statuses, order, devices):
        while True:
            data, status = await run_once(collector)
            if not status["ok"]:
                log.warning("%s failed: %s", name, status["error"])
            if data is not None:
                self.last[sid] = data
            elif sid in self.last:
                status["stale"] = True
            statuses[sid] = {"name": name, **status}
            self._rebuild(order, statuses, devices)
            await asyncio.sleep(store.data.get("interval", 30))

    async def _demo(self):
        while True:
            data = demo.collect()
            state.update(generated=time.time(), demo=True, nodes=model.build(data["nodes"], data["hosts"]),
                         sources=[{"name": "demo data", "type": "demo", "ok": True, "error": None, "ms": 0}])
            await asyncio.sleep(10)


poller = Poller()


def notifying():
    return bool(store.data.get("webhook") or store.data.get("webhook2"))


async def post_json(client, url, lines, events):
    r = await client.post(url, json={"title": "Burrow", "message": "; ".join(lines), "lines": lines, "events": events})
    r.raise_for_status()


async def post_text(client, url, lines):
    """The message as plain text with the title in a header: what ntfy and others like it take."""
    r = await client.post(url, content="\n".join(lines).encode(), headers={"Title": "Burrow", "Content-Type": "text/plain; charset=utf-8"})
    r.raise_for_status()


async def notify(events, url=None, url2=None):
    """Posts what changed to the webhook from Settings (Home Assistant, anything that takes JSON).

    The second address is the way round: it gets the message, as plain text, when the first cannot
    be reached, so that "Home Assistant is not answering" does not have to travel through Home Assistant.
    """
    testing = url is not None or url2 is not None
    if not testing:
        url, url2 = store.data.get("webhook"), store.data.get("webhook2")
    wanted = store.data.get("notify") or ["offline", "online", "source_down", "source_up", "new", "workload_down", "workload_up", "wan_ip"]
    events = [e for e in events if e["kind"] in wanted or e["kind"] in ("test", "trouble") or e["kind"].startswith("fix")]
    if not (url or url2) or not events:
        return None
    lines = [e["detail"] if e["kind"] == "test" else sentence(e) for e in events]
    error = None
    async with httpx.AsyncClient(verify=False, timeout=10) as client:
        if url:
            try:
                await post_json(client, url, lines, events)
            except Exception as e:  # a broken webhook must never disturb the map
                error = explain(e)
        if url2 and (error or not url):
            try:
                await post_text(client, url2, lines + (["(Sent here because the first address did not answer.)"] if error else []))
                error = error and "The first address did not answer (" + error + "). The message went to the second one."
            except Exception as e:
                error = (("First address: " + error + " Second address: ") if error else "") + explain(e)
    if not testing:
        notify_state["error"] = error
        if not error:
            notify_state["sent"] += 1
    return error


# ---------------------------------------------------------------- auto-fix

def watch_rules():
    return store.data.get("watch") or []


def log_fix(rule, events):
    """Writes what auto-fix did into Recent changes and sends it to the webhook straight away."""
    made = [history.note(kind, "fix:" + rule["id"], rule["name"], detail) for kind, detail in events]
    if made:
        state.update(events=history.events[-60:])
        history.save()
        if notifying():
            asyncio.create_task(notify(made))


allowed = {}          # rule id -> {"at", "msg"}: whether the login may start and stop it; msg is None when it may
ALLOWED_EVERY = 600   # asked again this often, so a permission added in Proxmox shows up by itself


async def check_allowed(rule, w):
    """Asks the source whether Burrow's login could carry out a fix for this rule. Changes nothing."""
    collector = poller.by_id.get(rule["source"])
    try:
        msg = await asyncio.wait_for(collector.can_act(w["ref"]), 10) if hasattr(collector, "can_act") and w.get("ref") else None
    except Exception:  # could not ask: keep what was known
        msg = (allowed.get(rule["id"]) or {}).get("msg")
    allowed[rule["id"]] = {"at": time.time(), "msg": msg}
    return msg


async def run_fix(rule, platform, w, action):
    error = None
    try:
        collector = poller.by_id.get(rule["source"])
        if collector is None or not hasattr(collector, "act") or not w.get("ref"):
            raise RuntimeError("Its source is no longer set up in Burrow.")
        await asyncio.wait_for(collector.act(w["ref"], action), 330)
    except Exception as e:  # whatever went wrong is reported, never retried in a loop
        error = e
        log.warning("auto-fix: could not %s %s on %s: %r", action, rule["name"], rule["host"], e)
    log_fix(rule, watch.finished(rule, platform, error, time.time()))


async def watch_tick():
    """One look at everything auto-fix watches: decide, act where it is due, and publish the result for the page."""
    rules, paused, now = watch_rules(), bool(store.data.get("watch_paused")), time.time()
    current = {s.get("id") for s in state["sources"] if s.get("ok") and not s.get("stale")}
    found = [watchdog.find(state["nodes"], r) for r in rules]
    ask = [bool(r["url"]) and w is not None and w.get("status") == "running" for r, (_, _, w) in zip(rules, found)]
    replies = {}
    if any(ask):
        async with httpx.AsyncClient(verify=False, timeout=httpx.Timeout(8, connect=4), follow_redirects=True, max_redirects=5) as client:
            got = await asyncio.gather(*(watchdog.answers(client, r["url"]) for r, a in zip(rules, ask) if a))
        replies = dict(zip([r["id"] for r, a in zip(rules, ask) if a], got))
    shown = []
    for rule, (n, p, w) in zip(rules, found):
        stats = (p or {}).get("stats") or {}
        fresh = rule["source"] in current and not stats.get("error") and stats.get("online") is not False
        status, action, events = watch.step(rule, w, fresh, replies.get(rule["id"]), now, paused)
        known = allowed.get(rule["id"])
        if w is not None and fresh and (known is None or now - known["at"] > ALLOWED_EVERY):
            allowed[rule["id"]] = {"at": now, "msg": (known or {}).get("msg")}     # asked in the background, never holds up the look
            asyncio.create_task(check_allowed(rule, w))
        log_fix(rule, events)
        if action:
            log.warning("auto-fix: %s %s on %s", action, rule["name"], rule["host"])
            watch.started(rule, action, now)
            asyncio.create_task(run_fix(rule, p["platform"], w, action))
        shown.append({**rule, **status, "platform": (p or {}).get("platform"), "cannot": (allowed.get(rule["id"]) or {}).get("msg"),
                      "node": (w or {}).get("node_id") or (n or {}).get("id")})
    for gone in set(watch.rt) - {r["id"] for r in rules}:
        watch.forget(gone)
    for gone in set(allowed) - {r["id"] for r in rules}:
        del allowed[gone]
    state.update(watch={"paused": paused, "rules": shown})


async def watch_loop():
    await asyncio.sleep(20)
    while True:
        try:
            await watch_tick()
        except Exception:  # a fault here must never stop the watching
            log.exception("auto-fix check failed")
        await asyncio.sleep(WATCH_EVERY)


@asynccontextmanager
async def lifespan(app):
    store.load()
    history.load()
    load_sessions()
    if not store.data.get("imported"):
        cfg = config.load()  # sources from a YAML config are taken over once, then managed in Settings
        if cfg:
            store.import_config(cfg)
            try:
                store.save()
            except OSError as e:
                log.warning("could not save settings to %s: %s", store.path, e)
    await poller.reload()
    watching = asyncio.create_task(watch_loop())
    yield
    history.save(force=True)
    for t in [watching, *poller.tasks]:
        t.cancel()


app = FastAPI(title="burrow", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def no_stale_pages(request, call_next):
    # Browsers must re-check the page and scripts after an update instead of mixing old and new files.
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-cache"
    return response


@app.get("/api/state")
async def get_state(request: Request):
    if locked(request):
        raise HTTPException(401, "Sign in first.")
    return state


# ---------------------------------------------------------------- admin sign-in

COOKIE = "burrow_session"
SESSION_DAYS = 30
sessions = {}   # sha256 of the token -> expiry; kept in sessions.json so an update does not sign everyone out
SESSIONS = os.path.join(os.environ.get("BURROW_DATA", "data"), "sessions.json")


def _digest(token):
    return hashlib.sha256((token or "").encode()).hexdigest()


def load_sessions():
    try:
        with open(SESSIONS) as f:
            for k, v in json.load(f).items():
                v = v if isinstance(v, list) else [v, "admin"]
                if v[0] > time.time():
                    sessions[k] = v
    except (OSError, ValueError, AttributeError):
        pass


def save_sessions():
    try:
        tmp = SESSIONS + ".tmp"
        with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            json.dump({k: v for k, v in sessions.items() if v[0] > time.time()}, f)
        os.replace(tmp, SESSIONS)
    except OSError:
        pass


def locked(request):
    """The whole site asks for the password, unless that is switched off or no password exists yet."""
    return bool(store.data.get("admin")) and store.data.get("private", True) and not role(request)
failures = []   # times of recent wrong passwords


def role(request):
    """'admin', 'viewer' (may look, may not change anything) or None."""
    s = sessions.get(_digest(request.cookies.get(COOKIE)))
    return s[1] if s and s[0] > time.time() else None


def is_authed(request):
    return role(request) == "admin"


def require_admin(request):
    if not is_authed(request):
        raise HTTPException(401, "Sign in first.")


def start_session(response, who="admin"):
    token = secrets.token_urlsafe(32)
    sessions[_digest(token)] = [time.time() + SESSION_DAYS * 86400, who]
    save_sessions()
    response.set_cookie(COOKIE, token, max_age=SESSION_DAYS * 86400, httponly=True, samesite="strict")


def save_or_fail():
    try:
        store.save()
    except OSError as e:
        raise HTTPException(500, f"Could not write settings to {store.path} ({e}). Is the /data volume mounted?")


@app.get("/api/auth")
async def auth_status(request: Request):
    return {"configured": bool(store.data.get("admin")), "authed": is_authed(request), "role": role(request),
            "private": store.data.get("private", True)}


@app.post("/api/auth/setup")
async def auth_setup(response: Response, body: dict = Body(...)):
    if store.data.get("admin"):
        raise HTTPException(409, "An admin password is already set.")
    password = str(body.get("password") or "")
    if len(password) < 8:
        raise HTTPException(400, "Use at least 8 characters.")
    store.set_password(password)
    save_or_fail()
    start_session(response)
    return {"ok": True}


@app.post("/api/auth/login")
async def auth_login(response: Response, body: dict = Body(...)):
    now = time.time()
    failures[:] = [t for t in failures if now - t < 300]
    if len(failures) >= 5:
        raise HTTPException(429, "Too many wrong passwords. Wait five minutes.")
    password = str(body.get("password") or "")
    who = "admin" if store.check_password(password) else "viewer" if store.check_viewer(password) else None
    if not who:
        failures.append(now)
        raise HTTPException(401, "Wrong password.")
    start_session(response, who)
    return {"ok": True}


@app.post("/api/auth/logout")
async def auth_logout(request: Request, response: Response):
    sessions.pop(_digest(request.cookies.get(COOKIE)), None)
    save_sessions()
    response.delete_cookie(COOKIE)
    return {"ok": True}


# ---------------------------------------------------------------- sources

def public(src):
    """A stored source as the browser may see it: secrets are never sent back."""
    out = {k: ("" if k in SECRET_KEYS else v) for k, v in src.items() if not isinstance(v, (dict, list))}
    out["_has"] = [k for k in SECRET_KEYS if src.get(k)]
    if src.get("type") == "unifi":
        out["auth"] = "api_key" if src.get("api_key") else "password"
        if isinstance(src.get("unifi_os"), bool):
            out["unifi_os"] = "true" if src["unifi_os"] else "false"
    return out


def merged(body, existing=None):
    """Form values -> a source to store. Blank secrets keep the stored value."""
    kind = (existing or body).get("type")
    spec = schema.TYPES.get(kind)
    if not spec:
        raise HTTPException(400, "Unknown source type.")
    values = body.get("values") or {}
    src = dict(existing or {"type": kind})
    shown = lambda f: all(str(values.get(k, "")) == v for k, v in f.get("show_if", {}).items())
    for f in spec["fields"]:
        key = f["key"]
        if not shown(f):
            src.pop(key, None)       # e.g. switching UniFi from API key to password drops the key
            continue
        value = values.get(key, "")
        value = value.strip() if isinstance(value, str) else value
        if key in SECRET_KEYS and value == "":
            value = src.get(key, "")
        if f.get("required") and value in ("", None):
            raise HTTPException(400, f"{f['label']} is needed.")
        src[key] = value
    for key in ("url",):
        if src.get(key):
            src[key] = (src[key] if "://" in src[key] else "https://" + src[key]).rstrip("/")
    if src.get("host"):
        src["host"] = src["host"].split("://")[-1].strip("/")
    if src.get("port") and not str(src["port"]).isdigit():
        raise HTTPException(400, "Port must be a number.")
    return src


def summarize(data):
    if data.get("summary"):
        return data["summary"]
    parts = []
    by_hand = [n for n in data["nodes"] if n.get("manual")]
    if by_hand and len(by_hand) == len(data["nodes"]):
        n = by_hand[0]
        if not n["ip"]:
            return f"Saved, but \"{n['id'][7:]}\" is not an address Burrow can look up, so it will show as offline."
        return (f"{n['name']} answers at {n['ip']}." if n["online"]
                else f"Nothing answers at {n['ip']} right now. It can still be saved and will show as offline.")
    devices = [n for n in data["nodes"] if n["kind"] != "client"]
    if data["nodes"]:
        parts.append(f"{len(devices)} network devices and {len(data['nodes']) - len(devices)} clients")
    for h in data["hosts"]:
        running = sum(1 for w in h["workloads"] if w["status"] == "running")
        note = f" ({h['stats']['error']})" if h.get("stats", {}).get("error") else ""
        parts.append(f"{h['name']}: {running} of {len(h['workloads'])} running{note}")
    return "; ".join(parts) or "Connected, but it reported nothing."


@app.get("/api/sources")
async def list_sources(request: Request):
    require_admin(request)
    ok, why = store.persistence()
    return {"types": schema.TYPES, "sources": [public(s) for s in store.data["sources"]],
            "interval": store.data.get("interval", 30), "storage": {"ok": ok, "why": why},
            "webhook": store.data.get("webhook") or "", "webhook2": store.data.get("webhook2") or "", "notify_error": notify_state["error"],
            "notify_after": store.data.get("notify_after", WAIT), "limits": limits(),
            "viewer": bool(store.data.get("viewer")), "webcheck": store.data.get("webcheck", True), "backups": backup_list(),
            "private": store.data.get("private", True)}


@app.put("/api/settings")
async def save_settings(request: Request, body: dict = Body(...)):
    require_admin(request)
    for key in ("webhook", "webhook2"):
        if key in body:
            url = str(body.get(key) or "").strip()
            if url and not url.startswith(("http://", "https://")):
                raise HTTPException(400, "The address must start with http:// or https://")
            store.data[key] = url
            notify_state["error"] = None
    if "private" in body:
        store.data["private"] = bool(body["private"])
    if "webcheck" in body:
        store.data["webcheck"] = bool(body["webcheck"])
    if "watch_paused" in body:
        store.data["watch_paused"] = bool(body["watch_paused"])
        state.setdefault("watch", {"rules": []})["paused"] = store.data["watch_paused"]
    if "viewer_password" in body:
        password = str(body.get("viewer_password") or "")
        if password and len(password) < 8:
            raise HTTPException(400, "Use at least 8 characters.")
        if password and store.check_password(password):
            raise HTTPException(400, "That is the admin password. The view-only one must be different.")
        store.set_viewer(password)
        if not password:                      # taking the password away signs its users out
            for k in [k for k, v in sessions.items() if v[1] == "viewer"]:
                del sessions[k]
            save_sessions()
    try:
        if "notify_after" in body:
            store.data["notify_after"] = min(120, max(0, round(float(body["notify_after"]), 1)))
        if "limits" in body:
            store.data["limits"] = {k: min(100, max(1, int(float(body["limits"][k])))) for k in LIMITS if k in body["limits"]}
    except (TypeError, ValueError, AttributeError):
        raise HTTPException(400, "Those need to be numbers.")
    state.update(limits=limits())
    save_or_fail()
    return {"ok": True}


@app.post("/api/mute")
async def mute(request: Request, body: dict = Body(...)):
    """Hide an issue you know about (a device that is meant to be off) and stop messages about it."""
    require_admin(request)
    keys = [str(k)[:300] for k in body.get("keys") or []][:200]
    muted = [k for k in store.data.get("muted") or [] if k not in keys]
    if body.get("muted", True):
        muted += keys
    store.data["muted"] = muted[-1000:]
    state.update(muted=store.data["muted"])
    save_or_fail()
    return {"ok": True, "muted": store.data["muted"]}


@app.post("/api/watch")
async def save_watch(request: Request, body: dict = Body(...)):
    """Auto-fix: start watching a guest or container, or change how it is watched."""
    require_admin(request)
    try:
        rule = watchdog.clean(body)
    except ValueError as e:
        raise HTTPException(400, str(e))
    _, p, w = watchdog.find(state["nodes"], rule)
    if w is None:
        raise HTTPException(400, f"{rule['name']} is not on the map right now, so Burrow cannot watch it.")
    if p["platform"] not in watchdog.CAN_FIX or not w.get("ref"):
        raise HTTPException(400, "Burrow can only start and restart Proxmox guests and Docker containers.")
    if rule["url"] and w.get("status") == "running":
        async with httpx.AsyncClient(verify=False, timeout=httpx.Timeout(8, connect=4), follow_redirects=True, max_redirects=5) as client:
            if not await watchdog.answers(client, rule["url"]):
                raise HTTPException(400, f"{rule['url']} does not answer right now, so Burrow cannot use it to tell whether "
                                         f"{rule['name']} is working. Check the address and the port.")
    store.data["watch"] = ([r for r in watch_rules() if r["id"] != rule["id"]] + [rule])[-100:]
    save_or_fail()
    watch.forget(rule["id"])
    allowed.pop(rule["id"], None)
    warning = await check_allowed(rule, w)
    await watch_tick()
    return {"ok": True, "notes": [warning] if warning else []}


@app.post("/api/watch/change")
async def change_watch(request: Request, body: dict = Body(...)):
    """Auto-fix: stop watching something, switch one rule off or on, let Burrow try again after it gave up,
    or ask again whether its login may fix it."""
    require_admin(request)
    ident, what = str(body.get("id") or ""), body.get("what")
    rules = watch_rules()
    rule = next((r for r in rules if r["id"] == ident), None)
    if rule is None:
        raise HTTPException(404, "Burrow is no longer watching that.")
    if what == "remove":
        store.data["watch"] = [r for r in rules if r is not rule]
    elif what in ("on", "off"):
        rule["on"] = what == "on"
    elif what == "check":
        _, _, w = watchdog.find(state["nodes"], rule)
        if w is None:
            raise HTTPException(400, f"{rule['name']} is not on the map right now, so Burrow cannot ask.")
        cannot = await check_allowed(rule, w)
        await watch_tick()
        return {"ok": True, "cannot": cannot}
    elif what != "retry":
        raise HTTPException(400, "Unknown change.")
    if what != "retry":
        save_or_fail()
    if not (watch.rt.get(ident) or {}).get("busy"):
        watch.forget(ident)
    await watch_tick()
    return {"ok": True}


@app.post("/api/settings/test-webhook")
async def test_webhook(request: Request, body: dict = Body(...)):
    require_admin(request)
    second = bool(body.get("second"))   # try the second address by itself, as if the first had failed
    url = str(body.get("webhook2" if second else "webhook") or "").strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(400, "The address must start with http:// or https://")
    error = await notify([{"t": int(time.time()), "kind": "test", "id": "test", "name": "Burrow",
                           "detail": "This is a test message from Burrow."}], *((None, url) if second else (url, None)))
    return {"ok": not error, "message": error or "Sent. Check that it arrived."}


@app.get("/api/backup")
async def backup(request: Request):
    """The whole settings file, saved logins included, to keep somewhere safe."""
    require_admin(request)
    return Response(json.dumps(store.data, indent=1), media_type="application/json",
                    headers={"Content-Disposition": f'attachment; filename="burrow-backup-{time.strftime("%Y%m%d")}.json"'})


def backup_list():
    out = []
    for name in reversed(store.list_backups()):
        try:
            when = time.mktime(time.strptime(name[:22], "burrow-%Y%m%d-%H%M%S"))
        except ValueError:
            continue
        if name[22:] not in (".json", store.OWN):
            continue
        out.append({"name": name, "t": int(when), "own": name.endswith(store.OWN)})
    return sorted(out, key=lambda b: -b["t"])


@app.post("/api/backups/now")
async def backup_now(request: Request):
    """Keeps a copy of the settings as they are at this moment, before trying something."""
    require_admin(request)
    why = store.backup_now()
    if why:
        raise HTTPException(400, why)
    return {"ok": True, "backups": backup_list()}


RESTORED = ("sources", "interval", "links", "dismissed", "webhook", "webhook2", "notify", "notify_after", "limits", "muted", "private", "names", "webcheck", "watch", "watch_paused")


@app.get("/api/backups/download")
async def download_kept(request: Request, name: str = ""):
    """One of the copies Burrow keeps by itself, as a file. Like the backup, it holds the saved logins."""
    require_admin(request)
    old = store.read_backup(name)
    if not isinstance(old, dict):
        raise HTTPException(404, "That copy can no longer be read.")
    return Response(json.dumps(old, indent=1), media_type="application/json",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


@app.post("/api/backups/delete")
async def delete_kept(request: Request, body: dict = Body(...)):
    require_admin(request)
    if not store.delete_backup(str(body.get("name") or "")):
        raise HTTPException(404, "That copy is no longer there.")
    return {"ok": True, "backups": backup_list()}


@app.post("/api/backups/restore")
async def restore_kept(request: Request, body: dict = Body(...)):
    """Goes back to one of the copies Burrow keeps by itself. Passwords stay as they are now."""
    require_admin(request)
    old = store.read_backup(str(body.get("name") or ""))
    if not isinstance(old, dict) or not isinstance(old.get("sources"), list):
        raise HTTPException(404, "That copy can no longer be read.")
    for k in RESTORED:
        if k in old:
            store.data[k] = old[k]
        elif k not in ("sources", "interval", "links"):
            store.data.pop(k, None)
    save_or_fail()
    await poller.reload()
    return {"ok": True, "sources": len(old["sources"])}


@app.post("/api/name")
async def set_name(request: Request, body: dict = Body(...)):
    """Your own name for a device, shown instead of the one its source reports."""
    require_admin(request)
    ident, name = str(body.get("id") or ""), str(body.get("name") or "").strip()[:80]
    names = dict(store.data.get("names") or {})
    node = next((n for n in state["nodes"] if n["id"] == ident), None)
    if not node:
        raise HTTPException(404, "That device is no longer on the map.")
    original = node.get("own_name") or node["name"]
    if name and name != original:
        names[ident] = name
        node["own_name"], node["name"] = original, name
    else:
        names.pop(ident, None)
        node["name"], name = original, original
        node.pop("own_name", None)
    store.data["names"] = names
    save_or_fail()
    return {"ok": True, "name": name}


@app.post("/api/events/clear")
async def clear_events(request: Request):
    """Empties the log of recent changes. What Burrow knows about each device stays."""
    require_admin(request)
    history.events.clear()
    history.dirty = True
    history.save(force=True)
    state.update(events=[])
    return {"ok": True}


@app.get("/api/history")
async def get_history(request: Request, id: str = ""):
    """Latency and loss for a router's gateways over the last week, as five-minute averages."""
    if locked(request):
        raise HTTPException(401, "Sign in first.")
    return {"series": history.series_for(id)}


latest = {"at": 0, "data": None}


@app.get("/api/version")
async def version(request: Request):
    """Which build is running, and whether GitHub has a newer one."""
    require_admin(request)
    running, repo = os.environ.get("BURROW_VERSION") or "", os.environ.get("BURROW_REPO") or ""
    out = {"running": running[:7], "built": os.environ.get("BURROW_BUILT") or None, "newer": None}
    if not running or not repo:
        return out
    if time.time() - latest["at"] > 3600:
        latest["at"] = time.time()
        try:
            async with httpx.AsyncClient(timeout=8) as client:
                r = await client.get(f"https://api.github.com/repos/{repo}/commits/main",
                                     headers={"Accept": "application/vnd.github+json", "User-Agent": "burrow"})
                r.raise_for_status()
                c = r.json()
            latest["data"] = {"sha": c["sha"], "when": c["commit"]["committer"]["date"],
                              "what": (c["commit"]["message"] or "").splitlines()[0][:120]}
        except Exception:
            latest["data"] = None
    d = latest["data"]
    if d:
        out.update(newer=d["sha"] != running, latest=d["sha"][:7], latest_when=d["when"], latest_what=d["what"])
    return out


@app.post("/api/restore")
async def restore(request: Request, body: dict = Body(...)):
    require_admin(request)
    sources = body.get("sources")
    if not isinstance(sources, list) or not all(isinstance(s, dict) and s.get("type") in TYPES and s.get("id") for s in sources):
        raise HTTPException(400, "That is not a Burrow backup file.")
    keep_admin = store.data.get("admin")
    store.data.update({k: v for k, v in body.items() if k in RESTORED})
    store.data["admin"] = body.get("admin") if isinstance(body.get("admin"), dict) else keep_admin
    store.data["imported"] = True
    save_or_fail()
    await poller.reload()
    return {"ok": True, "sources": len(sources)}


@app.post("/api/sources/test")
async def test_source(request: Request, body: dict = Body(...)):
    require_admin(request)
    src = merged(body, store.get(body.get("id")) if body.get("id") else None)
    try:
        collector = TYPES[src["type"]](to_cfg(src))
    except Exception as e:
        return {"ok": False, "message": explain(e)}
    try:
        data, status = await run_once(collector)
    finally:
        await close(collector)
    return {"ok": status["ok"], "message": summarize(data) if status["ok"] else status["error"]}


@app.post("/api/sources")
async def add_source(request: Request, body: dict = Body(...)):
    require_admin(request)
    src = merged(body)
    src["id"] = secrets.token_hex(4)
    store.data["sources"].append(src)
    save_or_fail()
    await poller.reload()
    return public(src)


@app.put("/api/sources/{source_id}")
async def edit_source(source_id: str, request: Request, body: dict = Body(...)):
    require_admin(request)
    existing = store.get(source_id)
    if not existing:
        raise HTTPException(404, "No such source.")
    src = merged(body, existing)
    store.data["sources"][store.data["sources"].index(existing)] = src
    poller.last.pop(source_id, None)
    save_or_fail()
    await poller.reload()
    return public(src)


@app.post("/api/sources/{source_id}/move")
async def move_source(source_id: str, request: Request):
    """Points a source that stopped answering at the address its device has now, if it answers there."""
    require_admin(request)
    existing = store.get(source_id)
    if not existing:
        raise HTTPException(404, "No such source.")
    live = next((s for s in state.get("sources") or [] if s.get("id") == source_id), {})
    hint = moved_to(existing, state.get("nodes") or []) if live.get("ok") is False else None
    if not hint:
        raise HTTPException(400, "Burrow does not see this device at another address right now.")
    key, host = address_of(existing)
    src = {**existing, key: existing[key].replace(host, hint["ip"], 1)}
    collector = TYPES[src["type"]](to_cfg(src))
    try:
        _, status = await run_once(collector)
    finally:
        await close(collector)
    if not status["ok"]:
        raise HTTPException(400, f"Tried {hint['ip']}: {status['error']} Nothing was changed.")
    store.data["sources"][store.data["sources"].index(existing)] = src
    poller.last.pop(source_id, None)
    save_or_fail()
    await poller.reload()
    return {"ok": True, "address": src[key]}


scan_job = {"task": None, "report": {}, "result": None, "error": None}


def scan_status():
    """Where the search for services is, and the last result with dismissed suggestions left out."""
    task, report, result = scan_job["task"], scan_job["report"], scan_job["result"]
    out = {"running": bool(task and not task.done()), "phase": report.get("phase", 0), "steps": report.get("steps", []),
           "networks": report.get("networks", []), "alive": report.get("alive", []), "hits": report.get("hits", []),
           "error": scan_job["error"], "result": None}
    if result:
        dismissed = set(store.data.get("dismissed") or [])
        out["result"] = {**result, "found": [f for f in result["found"] if f["key"] not in dismissed],
                         "dismissed": sum(1 for f in result["found"] if f["key"] in dismissed)}
    return out


@app.get("/api/discover")
async def discover_status(request: Request):
    require_admin(request)
    return scan_status()


@app.post("/api/discover")
async def discover_services(request: Request):
    """Starts looking for Proxmox, Synology, Portainer and ESXi on the networks the map's devices sit on."""
    require_admin(request)
    if state["demo"] or not state["nodes"]:
        raise HTTPException(400, "Add your UniFi controller first: Burrow looks for services on the networks it has on the map.")
    if not (scan_job["task"] and not scan_job["task"].done()):
        report = {}
        scan_job.update(report=report, result=None, error=None)

        async def run():
            try:
                scan_job["result"] = await discover.scan(state["nodes"], store.data["sources"], report=report)
            except Exception as e:  # shown in Settings instead of a search that never ends
                log.exception("search for services failed")
                scan_job["error"] = explain(e)

        scan_job["task"] = asyncio.create_task(run())
    return scan_status()


@app.post("/api/discover/cancel")
async def discover_cancel(request: Request):
    require_admin(request)
    task = scan_job["task"]
    if task and not task.done():
        task.cancel()
        scan_job["error"] = "Stopped before it finished."
    return scan_status()


@app.post("/api/discover/dismiss")
async def discover_dismiss(request: Request, body: dict = Body(...)):
    """Hide a suggestion for good, or with {"restore": true} bring all hidden ones back."""
    require_admin(request)
    dismissed = [] if body.get("restore") else list(store.data.get("dismissed") or [])
    key = body.get("key")
    if isinstance(key, str) and key and key not in dismissed and len(key) < 300:
        dismissed.append(key)
    store.data["dismissed"] = dismissed[-500:]
    save_or_fail()
    return {"ok": True}


@app.delete("/api/sources/{source_id}")
async def delete_source(source_id: str, request: Request):
    require_admin(request)
    existing = store.get(source_id)
    if not existing:
        raise HTTPException(404, "No such source.")
    store.data["sources"].remove(existing)
    save_or_fail()
    await poller.reload()
    return {"ok": True}


app.mount("/", StaticFiles(directory=Path(__file__).parent.parent / "web", html=True), name="web")
