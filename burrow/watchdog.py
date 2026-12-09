"""Auto-fix: keeps an eye on the guests and containers picked in Settings and brings them back.

Two things count as broken: the guest or container has stopped, or it is running but the address
given for it does not answer (a Home Assistant that came up after a power cut and cannot be reached).
The first is fixed with a start, the second with a restart. Nothing else is ever done.

It is careful on purpose. A fault has to last for the minutes set on the rule, one fix is tried,
and if that does not help Burrow says so and leaves it alone until someone presses Try again.
"""
import time

import httpx

AFTER = 5              # minutes a fault must last before anything is done, unless the rule says otherwise
SETTLE = 10 * 60       # how long something gets to come back after a fix before Burrow calls it failed
PER_DAY = 3            # fixes for one guest or container within 24 hours; more than that is a loop
DAY = 86400
STOPPED = ("stopped", "exited", "dead")
CAN_FIX = ("proxmox", "docker")


def key_of(source, host, name):
    return f"{source}|{host}|{name}"


def clean(body):
    """A rule as sent from Settings -> the rule to store. Raises ValueError with words for the form."""
    source, host, name = (str(body.get(k) or "").strip()[:200] for k in ("source", "host", "name"))
    if not (source and host and name):
        raise ValueError("Pick what to watch first.")
    url = str(body.get("url") or "").strip()[:500]
    if url and not url.startswith(("http://", "https://")):
        raise ValueError("The address to check must start with http:// or https://")
    try:
        after = min(120, max(1, int(float(body.get("after") or AFTER))))
    except (TypeError, ValueError):
        raise ValueError("Minutes must be a number.")
    return {"id": key_of(source, host, name), "source": source, "host": host, "name": name,
            "url": url, "after": after, "on": body.get("on", True) is not False}


async def answers(client, url):
    """Does that address give any sensible answer? A page that wants a login counts; a server error does not."""
    try:
        r = await client.get(url)
        return r.status_code < 500
    except (httpx.HTTPError, OSError, ValueError):
        return False


def find(nodes, rule):
    """The guest or container a rule is about, as it is on the map right now: (node, platform, workload).
    The workload is None when its host is there but it is not."""
    for n in nodes:
        for p in n.get("platforms") or []:
            if p.get("source") == rule["source"] and p.get("name") == rule["host"]:
                return n, p, next((w for w in p.get("workloads") or [] if w.get("name") == rule["name"]), None)
    return None, None, None


def why_not(platform, e):
    """An error from trying a fix, in words a person can act on."""
    name = {"proxmox": "Proxmox", "docker": "Portainer"}.get(platform, "The host")
    if isinstance(e, httpx.HTTPStatusError):
        code = e.response.status_code
        if code in (401, 403):
            return (f"{name} said no ({code}): the login Burrow uses may look but not start or stop things. "
                    + ("Give its API token the role PVEVMUser on this guest (Datacenter → Permissions → Add → API Token Permission)."
                       if platform == "proxmox" else "Use an access token from a Portainer user who may manage that environment."))
        if code == 404:
            return f"{name} no longer knows it (404). It may have been removed or recreated."
        return f"{name} answered with an error ({code})."
    if isinstance(e, (httpx.TimeoutException, TimeoutError)):
        return f"{name} did not finish in time."
    if isinstance(e, httpx.HTTPError):
        return f"Could not reach {name} ({type(e).__name__})."
    return (str(e) or type(e).__name__)[:300]


class Watchdog:
    def __init__(self):
        self.rt = {}   # rule id -> what is known right now; forgotten when Burrow restarts, which only makes it slower to act

    def forget(self, rule_id):
        self.rt.pop(rule_id, None)

    def step(self, rule, w, fresh, answering, now, paused=False):
        """Looks at one rule. Returns (status, action, events): what to show, "start"/"restart"/None, and what to log.

        w is the workload as the source last reported it (None if it is gone), fresh says whether that
        report is current, answering is the result of asking rule["url"] (None if there is no address).
        """
        rt = self.rt.setdefault(rule["id"], {"bad_since": None, "why": None, "fixed_at": None, "gave_up": None, "fixes": [], "last": None})
        events = []
        out = lambda state, action=None, **more: ({"state": state, "why": rt["why"], "since": rt["bad_since"],
                                                   "last": rt["last"], "gave_up": rt["gave_up"], **more}, action, events)
        if rt.get("busy"):
            return out("fixing")
        if w is None or not fresh:
            # Burrow cannot see it, so it neither counts the minutes nor touches anything.
            rt.update(bad_since=None, why=None)
            return out("missing" if fresh else "blind")
        status = w.get("status")
        if status == "running" and answering is not False:
            if rt["fixed_at"] or rt["gave_up"]:
                if rt["fixed_at"]:
                    events.append(("fix_ok", f"{rule['name']} is {'answering' if rule['url'] else 'running'} again"))
                rt.update(fixed_at=None, gave_up=None)
            rt.update(bad_since=None, why=None)
            return out("ok")
        why = "stopped" if status in STOPPED else "silent" if status == "running" else None
        if why is None:                      # paused, restarting, migrating...: somebody or something is busy with it
            rt.update(bad_since=None, why=None)
            return out("busy")
        if rt["why"] != why or rt["bad_since"] is None:
            rt.update(bad_since=now, why=why)
        if why == "silent" and w.get("uptime") is not None:
            rt["bad_since"] = max(rt["bad_since"], now - w["uptime"])    # it has only just booted: the minutes count from then
        if rt["gave_up"]:
            return out("gave_up")
        if rt["fixed_at"]:
            if now - rt["fixed_at"] < SETTLE:
                return out("waiting", until=rt["fixed_at"] + SETTLE)
            rt["gave_up"] = (f"Burrow {rt['last']['what']}ed it {SETTLE // 60} minutes ago and it is still "
                             + ("not answering." if why == "silent" else "not running."))
            events.append(("fix_failed", f"{rule['name']} on {rule['host']}: {rt['gave_up']}"))
            return out("gave_up")
        due = rt["bad_since"] + 60 * rule.get("after", AFTER)
        if now < due:
            return out("failing", due=due)
        if paused or not rule.get("on", True):
            return out("held", due=due)
        rt["fixes"] = [t for t in rt["fixes"] if now - t < DAY]
        if len(rt["fixes"]) >= PER_DAY:
            rt["gave_up"] = f"Burrow has already fixed it {PER_DAY} times in a day, so something keeps breaking it."
            events.append(("fix_failed", f"{rule['name']} on {rule['host']}: {rt['gave_up']}"))
            return out("gave_up")
        return out("fixing", "start" if why == "stopped" else "restart")

    def started(self, rule, action, now):
        rt = self.rt[rule["id"]]
        rt.update(busy=True, last={"t": int(now), "what": action, "ok": None, "error": None})
        rt["fixes"].append(now)

    def finished(self, rule, platform, error, now):
        """Called when the start or restart has been carried out, or could not be. Returns what to log."""
        rt = self.rt.get(rule["id"])
        if rt is None:                       # the rule was removed while the fix ran
            return []
        rt["busy"] = False
        what = rt["last"]["what"]
        if error is None:
            rt["last"]["ok"] = True
            rt["fixed_at"] = now
            return [("fix", f"Burrow {what}ed {rule['name']} on {rule['host']} because it had "
                            + ("stopped" if what == "start" else f"not answered for {rule.get('after', AFTER)} minutes"))]
        reason = why_not(platform, error)
        rt["last"].update(ok=False, error=reason)
        rt["gave_up"] = f"Burrow tried to {what} it and could not. {reason}"
        return [("fix_failed", f"Burrow could not {what} {rule['name']} on {rule['host']}. {reason}")]
