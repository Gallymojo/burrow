"""A device described by hand: a router, modem or anything else the network controller does not list."""
import asyncio

from ..util import resolve

PORTS = (443, 80, 53, 22)   # tried in turn to see whether the device is on


async def answers(ip, ports, timeout=1.5):
    """True if anything at that address reacts: an open port, or a refusal."""
    async def knock(port):
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection(ip, port), timeout)
        except ConnectionRefusedError:
            return True
        except (OSError, asyncio.TimeoutError):
            return False
        writer.close()
        return True

    return any(await asyncio.gather(*(knock(p) for p in ports)))


class Manual:
    type = "device"

    def __init__(self, cfg):
        self.cfg = cfg
        self.host = cfg["host"]
        self.name = cfg.get("name") or self.host

    async def collect(self):
        ip = resolve(self.host)
        ports = (self.cfg["port"],) if self.cfg.get("port") else PORTS
        refs = lambda text: [r.strip() for r in str(text or "").split(",") if r.strip()]
        return {"hosts": [], "nodes": [{
            "id": f"manual:{self.host}", "mac": None, "ip": ip, "name": self.name,
            "kind": self.cfg.get("role") or "gateway", "model": None, "parent": None,
            "online": bool(ip) and await answers(ip, ports),
            "link": {"type": "wired", "port": None, "speed": None, "ssid": None, "signal": None, "band": None},
            "meta": {"added_by_hand": True}, "url": self.cfg.get("url"),
            # where it sits: resolved against the whole map in model.build
            "manual": {"uplink": refs(self.cfg.get("uplink"))[:1], "downlink": refs(self.cfg.get("downlink"))},
        }]}
