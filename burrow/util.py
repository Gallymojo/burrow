import re
import socket
from urllib.parse import urlparse

_MAC = re.compile(r"(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}")
_IP = re.compile(r"^\d{1,3}(?:\.\d{1,3}){3}$")


def norm_mac(mac):
    return mac.lower().replace("-", ":") if mac else None


def find_macs(text):
    return [norm_mac(m) for m in _MAC.findall(text or "")]


def host_of(url):
    return urlparse(url if "//" in url else "//" + url).hostname


def resolve(host):
    """Hostname -> IPv4 string, or None."""
    if not host:
        return None
    if _IP.match(host):
        return host
    try:
        return socket.gethostbyname(host)
    except OSError:
        return None
