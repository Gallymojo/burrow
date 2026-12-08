"""What the settings page asks for, per source type. Served to the browser as-is."""

_NAME = {"key": "name", "label": "Label", "hint": "Shown in the header. Optional.", "advanced": True}
_TLS = {"key": "verify_ssl", "label": "Verify the TLS certificate", "kind": "checkbox", "advanced": True,
        "hint": "Leave off for the self-signed certificates most homelab gear ships with."}
_DEVICE = {"key": "device", "label": "Map device", "advanced": True,
           "hint": "Only if it lands on the wrong device: that device's name, IP or MAC on the map."}

TYPES = {
    "unifi": {
        "label": "UniFi Network",
        "blurb": "The map itself: gateways, switches, access points and every client.",
        "help": [
            "Use a local admin, not your Ubiquiti cloud account (cloud accounts have MFA).",
            "In UniFi OS open Admins & Users, add an admin, tick \"Restrict to local access only\", "
            "and give it the View Only role for Network.",
        ],
        "fields": [
            {"key": "url", "label": "Controller address", "placeholder": "https://192.168.1.1", "required": True,
             "hint": "Add the port if it isn't 443: :11443 for UniFi OS Server, :8443 for the older self-hosted controller."},
            {"key": "auth", "label": "Sign in with", "kind": "select", "default": "password",
             "options": [["password", "Local admin username and password"], ["api_key", "API key"]]},
            {"key": "username", "label": "Username", "required": True, "show_if": {"auth": "password"}},
            {"key": "password", "label": "Password", "kind": "password", "required": True, "show_if": {"auth": "password"}},
            {"key": "api_key", "label": "API key", "kind": "password", "required": True, "show_if": {"auth": "api_key"}},
            {"key": "site", "label": "Site", "default": "default", "advanced": True,
             "hint": "The part after /site/ in the Network app's address bar."},
            {"key": "unifi_os", "label": "Controller kind", "kind": "select", "advanced": True,
             "options": [["", "Auto-detect"], ["true", "UniFi OS (console, Cloud Key, UniFi OS Server)"],
                         ["false", "Older self-hosted controller"]]},
            _NAME, _TLS,
        ],
    },
    "proxmox": {
        "label": "Proxmox VE",
        "blurb": "VMs and LXC containers on a node or cluster, with CPU and memory.",
        "help": [
            "Run these in the Proxmox shell, then paste the printed \"value\" as the token secret:",
            "$ pveum user add burrow@pve",
            "$ pveum acl modify / --users burrow@pve --roles PVEAuditor",
            "$ pveum user token add burrow@pve burrow --privsep 0",
            "The token ID is then burrow@pve!burrow. A box that isn't in the same cluster needs its own source.",
        ],
        "fields": [
            {"key": "url", "label": "Address", "placeholder": "https://192.168.1.10:8006", "required": True},
            {"key": "token_id", "label": "Token ID", "placeholder": "burrow@pve!burrow", "required": True,
             "hint": "user@realm!tokenname"},
            {"key": "token_secret", "label": "Token secret", "kind": "password", "required": True},
            _NAME, _DEVICE, _TLS,
        ],
    },
    "portainer": {
        "label": "Portainer",
        "blurb": "Docker containers in every Portainer environment, grouped by stack.",
        "help": [
            "In Portainer click your username (top right), then My account.",
            "Under Access tokens, add a token and paste it here. It starts with ptr_.",
        ],
        "fields": [
            {"key": "url", "label": "Address", "placeholder": "https://192.168.1.20:9443", "required": True,
             "hint": "Whatever you type to open Portainer, including http or https and the port."},
            {"key": "api_key", "label": "Access token", "kind": "password", "required": True},
            _NAME, _TLS,
        ],
    },
    "synology": {
        "label": "Synology DSM",
        "blurb": "Container Manager containers and Virtual Machine Manager guests on a NAS.",
        "help": [
            "Use a DSM account without two-factor sign-in.",
            "It usually needs to be in the administrators group to see containers.",
        ],
        "fields": [
            {"key": "url", "label": "Address", "placeholder": "https://192.168.1.30:5001", "required": True},
            {"key": "username", "label": "Username", "required": True},
            {"key": "password", "label": "Password", "kind": "password", "required": True},
            _NAME, _DEVICE, _TLS,
        ],
    },
    "esxi": {
        "label": "VMware ESXi / vCenter",
        "blurb": "Virtual machines on an ESXi host or everything in a vCenter.",
        "help": ["A user with the Read-only role is enough."],
        "fields": [
            {"key": "host", "label": "Host", "placeholder": "192.168.1.40", "required": True,
             "hint": "IP or hostname only, no https://"},
            {"key": "username", "label": "Username", "required": True},
            {"key": "password", "label": "Password", "kind": "password", "required": True},
            {"key": "port", "label": "Port", "placeholder": "443", "advanced": True},
            _NAME, _DEVICE, _TLS,
        ],
    },
}
