from .esxi import ESXi
from .portainer import Portainer
from .proxmox import Proxmox
from .synology import Synology
from .unifi import UniFi

TYPES = {c.type: c for c in (UniFi, Proxmox, Portainer, Synology, ESXi)}
