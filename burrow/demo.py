"""A made-up homelab so the UI can be tried without any credentials."""
import random
import time

GB = 1024 ** 3
START = time.time()


def _mac(i):
    return f"02:00:00:00:{i >> 8:02x}:{i & 255:02x}"


def collect():
    rnd = random.Random(int(time.time() // 10))
    jitter = lambda base, spread=6: round(max(0.2, base + rnd.uniform(-spread, spread)), 1)
    up = int(time.time() - START) + 86400 * 23
    nodes, n = [], [0]

    def node(name, kind, parent, ip=None, link="wired", model=None, online=True, **link_extra):
        n[0] += 1
        mac = _mac(n[0])
        nodes.append({"id": mac, "mac": mac, "ip": ip, "name": name, "kind": kind, "model": model,
                      "parent": parent, "online": online, "link": {"type": link, **link_extra},
                      "meta": {"uptime": up}})
        return mac

    gw = node("Gateway", "gateway", None, "192.168.1.1", model="UDM Pro")
    core = node("Core Switch", "switch", gw, "192.168.1.2", model="USW 24 PoE", port=9, speed=10000)
    shop = node("Workshop Switch", "switch", core, "192.168.1.3", model="USW Lite 16", port=24, speed=1000)
    ap1 = node("Lounge AP", "ap", core, "192.168.1.5", model="U6 Pro", port=3, speed=1000)
    ap2 = node("Workshop AP", "ap", shop, "192.168.1.6", model="U6 Lite", port=8, speed=1000)
    ap3 = node("Garden AP", "ap", ap1, "192.168.1.7", link="wireless", model="U6 Mesh")

    pve1 = node("pve-01", "client", shop, "192.168.1.10", port=1, speed=2500)
    pve2 = node("pve-02", "client", shop, "192.168.1.11", port=2, speed=1000)
    esxi = node("esxi-01", "client", shop, "192.168.1.12", port=3, speed=1000)
    nas = node("nas-01", "client", shop, "192.168.1.20", port=4, speed=1000)
    nas2 = node("nas-backup", "client", shop, "192.168.1.21", port=5, speed=1000)
    # Guests show up on the switch as ordinary clients; burrow ties them back to their host by MAC.
    ha = node("Home Assistant", "client", shop, "192.168.1.30", port=1, speed=2500)
    docker = node("docker-01", "client", shop, "192.168.1.31", port=1, speed=2500)
    pihole = node("pihole", "client", shop, "192.168.1.32", port=1, speed=2500)
    unifi = node("unifi", "client", shop, "192.168.1.33", port=2, speed=1000)
    win = node("win-build", "client", shop, "192.168.1.34", port=3, speed=1000)

    node("Printer", "client", core, "192.168.1.60", port=5, speed=100)
    node("iMac", "client", core, "192.168.1.61", port=6, speed=1000)
    node("TV", "client", core, "192.168.1.62", port=7, speed=1000)
    node("Hue Bridge", "client", core, "192.168.1.63", port=8, speed=100)
    wifi = [("Phone", ap1, -48, "Home"), ("Laptop", ap1, -55, "Home"), ("Tablet", ap1, -61, "Home"),
            ("Thermostat", ap1, -58, "IoT"), ("Doorbell", ap1, -71, "IoT"), ("Speaker Kitchen", ap1, -52, "IoT"),
            ("Speaker Lounge", ap1, -44, "IoT"), ("Robot Vacuum", ap1, -66, "IoT"),
            ("Workshop Lights", ap2, -43, "IoT"), ("Energy Meter", ap2, -62, "IoT"),
            ("Hot Water", ap2, -61, "IoT"), ("Pool Pump", ap2, -85, "IoT"), ("Fan Light", ap2, -47, "IoT"),
            ("Front Door Motion", ap2, -61, "IoT"), ("3D Printer", ap2, -50, "IoT"),
            ("Garden Camera", ap3, -67, "IoT"), ("Irrigation", ap3, -74, "IoT")]
    for i, (name, ap, signal, ssid) in enumerate(wifi):
        node(name, "client", ap, f"192.168.1.{100 + i}", link="wireless", signal=signal, ssid=ssid,
             band="2.4 GHz" if ssid == "IoT" else "5 GHz")

    def guest(vmid, name, kind, status, cpu, cpus, mem, mem_max, mac=None):
        on = status == "running"
        return {"id": str(vmid), "name": name, "type": kind, "status": status, "detail": f"ID {vmid}",
                "cpu": jitter(cpu, 3) if on else 0, "cpus": cpus, "mem_used": int(mem * GB) if on else 0,
                "mem_max": mem_max * GB, "uptime": up if on else 0, "macs": [mac] if mac else [], "ips": []}

    def ctr(name, image, stack, cpu, mem_mb, ports=(), status="running", note=None):
        on = status == "running"
        return {"id": f"{abs(hash(name)) % 16 ** 12:012x}", "name": name, "type": "container", "status": status,
                "detail": image, "group": stack, "ports": list(ports), "note": note or ("Up 3 weeks" if on else "Exited (0) 2 days ago"),
                "cpu": jitter(cpu, 1) if on else None, "mem_used": int(mem_mb * 1024 ** 2) if on else None,
                "mem_max": 16 * GB if on else None, "macs": [], "ips": []}

    hosts = [
        {"platform": "proxmox", "name": "pve-01", "url": "https://192.168.1.10:8006",
         "match": {"ips": ["192.168.1.10"]},
         "stats": {"online": True, "cpu": jitter(31), "cpus": 16, "mem_used": 41 * GB, "mem_max": 64 * GB, "uptime": up},
         "workloads": [
             guest(100, "home-assistant", "vm", "running", 6, 4, 3.1, 8, ha),
             guest(101, "docker-01", "vm", "running", 22, 8, 12.4, 16, docker),
             guest(102, "pihole", "lxc", "running", 1, 1, 0.2, 1, pihole),
             guest(103, "win11-test", "vm", "stopped", 0, 4, 0, 8),
             guest(104, "wireguard", "lxc", "running", 0.6, 1, 0.1, 0.5),
             guest(105, "postgres", "lxc", "running", 4, 2, 1.7, 4),
         ]},
        {"platform": "proxmox", "name": "pve-02", "url": "https://192.168.1.11:8006",
         "match": {"ips": ["192.168.1.11"]},
         "stats": {"online": True, "cpu": jitter(12), "cpus": 8, "mem_used": 9 * GB, "mem_max": 32 * GB, "uptime": up},
         "workloads": [
             guest(200, "unifi", "lxc", "running", 3, 2, 1.4, 2, unifi),
             guest(201, "backup-server", "vm", "running", 5, 4, 3.2, 8),
             guest(202, "k3s-lab", "vm", "paused", 0, 4, 0, 8),
         ]},
        {"platform": "esxi", "name": "esxi-01", "url": "https://192.168.1.12/ui/",
         "match": {"ips": ["192.168.1.12"]},
         "stats": {"online": True, "cpu": jitter(18), "cpus": 12, "mem_used": 22 * GB, "mem_max": 48 * GB, "uptime": up},
         "workloads": [
             {**guest(1, "win-build", "vm", "running", 14, 6, 9.5, 16, win), "detail": "Windows Server 2022"},
             {**guest(2, "legacy-erp", "vm", "running", 3, 2, 3.0, 8), "detail": "Windows Server 2012"},
             {**guest(3, "template-ubuntu", "vm", "stopped", 0, 2, 0, 4), "detail": "Ubuntu Linux (64-bit)"},
         ]},
        {"platform": "docker", "name": "docker-01", "url": "https://192.168.1.31:9443",
         "match": {"ips": ["192.168.1.31"]}, "stats": {"online": True},
         "workloads": [
             ctr("traefik", "traefik:v3.2", "proxy", 0.8, 96, ["80:80", "443:443"]),
             ctr("authelia", "authelia/authelia:4", "proxy", 0.2, 61),
             ctr("jellyfin", "jellyfin/jellyfin:10.10", "media", 9.5, 1840, ["8096:8096"]),
             ctr("sonarr", "linuxserver/sonarr", "media", 0.6, 310, ["8989:8989"]),
             ctr("radarr", "linuxserver/radarr", "media", 0.5, 295, ["7878:7878"]),
             ctr("prowlarr", "linuxserver/prowlarr", "media", 0.2, 180, ["9696:9696"]),
             ctr("immich-server", "ghcr.io/immich-app/immich-server:v1", "immich", 3.1, 720, ["2283:2283"]),
             ctr("immich-ml", "ghcr.io/immich-app/immich-machine-learning:v1", "immich", 1.2, 1410),
             ctr("immich-redis", "redis:7", "immich", 0.1, 18),
             ctr("immich-db", "tensorchord/pgvecto-rs:pg16", "immich", 0.7, 260,
                 status="restarting", note="Restarting (1) 12 seconds ago"),
             ctr("grafana", "grafana/grafana:11", "monitoring", 0.4, 140, ["3000:3000"]),
             ctr("prometheus", "prom/prometheus:v3", "monitoring", 1.6, 520, ["9090:9090"]),
             ctr("paperless", "ghcr.io/paperless-ngx/paperless-ngx", None, 0.9, 480, ["8000:8000"]),
             ctr("watchtower", "containrrr/watchtower", None, 0, 0, status="exited"),
             ctr("portainer", "portainer/portainer-ce:2.21", None, 0.3, 88, ["9443:9443"]),
         ]},
        {"platform": "synology", "name": "nas-01", "url": "https://192.168.1.20:5001",
         "match": {"ips": ["192.168.1.20"]}, "stats": {"online": True, "cpu": jitter(9, 3), "mem_pct": 46},
         "workloads": [
             ctr("syncthing", "syncthing/syncthing:1", None, 0.5, 120),
             ctr("vaultwarden", "vaultwarden/server:1", None, 0.1, 64),
             ctr("minio", "minio/minio", None, 0.3, 210),
             ctr("old-plex", "plexinc/pms-docker", None, 0, 0, status="exited"),
         ]},
        {"platform": "synology", "name": "nas-backup", "url": "https://192.168.1.21:5001",
         "match": {"ips": ["192.168.1.21"]}, "stats": {"online": True, "cpu": jitter(4, 2), "mem_pct": 31},
         "workloads": [ctr("rsync-cron", "alpine:3", None, 0.1, 12)]},
    ]
    return {"nodes": nodes, "hosts": hosts}
