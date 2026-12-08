from .esxi import ESXi
from .manual import Manual
from .pfsense import PfSense
from .portainer import Portainer
from .proxmox import Proxmox
from .synology import Synology
from .unifi import UniFi

TYPES = {c.type: c for c in (UniFi, Proxmox, Portainer, Synology, ESXi, Manual, PfSense)}
