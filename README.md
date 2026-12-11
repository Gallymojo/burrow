# Burrow

A homelab network map you can click into. The map comes from your UniFi controller; clicking a
host lists its Proxmox / ESXi guests and Docker / Synology containers with CPU and memory bars.
Guests that are also devices on the network are tied back to their host and can be drawn nested
under it.

![The map with a Proxmox host selected](docs/map.png)

| Workloads | Devices | Issues |
|---|---|---|
| ![Workloads](docs/workloads.png) | ![Devices](docs/devices.png) | ![Issues](docs/issues.png) |

The screenshots show the demo network Burrow starts with before you add a source.

## Run

    docker compose up -d --build

Open http://<host>:8080. Until you add a source it shows a demo network. Go to **Settings**, set
an admin password, and add sources there; each form has a "Test connection" button and says where
to get the details it asks for. For Portainer, see `portainer-stack.yml`.

## Sources

| type      | what it adds                                   | credentials                        |
|-----------|------------------------------------------------|------------------------------------|
| UniFi     | the topology: gateways, switches, APs, clients | local view-only admin, or API key  |
| Proxmox   | VMs and LXCs per node, CPU / memory            | API token with the PVEAuditor role |
| Portainer | containers per environment, stacks, ports      | access token                       |
| Synology  | Container Manager containers, VMM guests       | DSM account without 2FA            |
| ESXi      | VMs per host (ESXi or vCenter)                 | read-only user                     |
| pfSense   | the router, WAN and gateway health, addresses  | REST API package key               |
| Device    | a router, modem or switch UniFi does not list  | none: you give its name and IP     |

A **Device** source draws something the controller does not know, such as a pfSense router or a
modem. You say what is plugged into it (for a router, usually the main switch) and Burrow puts it
there; it shows as online while something answers at its address.

A **pfSense** source needs the REST API package on the firewall (System > REST API > Keys makes the
key). It draws the router above whatever you say is plugged into it, shows WAN address, gateways,
interfaces and load, raises an issue when a gateway is down or losing packets, and uses the DHCP
leases and ARP table to give an address and name to devices the controller knows only by MAC.

A source that fails shows red in the header and in Settings with the reason; the rest keeps working.

Proxmox does not report temperatures. If a Proxmox host also runs Netdata on its usual port
(19999), Burrow reads the processor temperature from it with no extra setting. The Summary shows
it for the host and, as "62 °C on host", for each virtual machine that runs there, and a host at
85 °C or more is listed as an issue.

If a source stops answering because its device was given a new address, Burrow says so: it
remembers which device answered at each source's address, and when the map shows that device
somewhere else, Settings offers a **Use _new address_** button. Burrow tries the saved login there
and switches only if it answers. A fixed address on the router is still the better cure.

**Find services** in Settings goes through every address on the networks your devices sit on (up
to eight /24s) and lists the Proxmox, Synology, Portainer and ESXi it finds that have no source yet,
with the address filled in so you only add the login. It looks at about thirty common web ports plus
every port a known container publishes. It runs when you click it, takes up to a minute and shows how far it is as it goes, asks each
service what it is without signing in, and only looks at private addresses. An intrusion detection
system may notice it as a port scan.

## Views

- **Map**: the network as a tree. Devices with an issue get a red or amber ring.
- **Summary**: the short version on one page. Whether anything needs attention, one line per machine
  with its CPU, memory and disk (fullest first), the five guests using the most memory, and what
  changed in the last 24 hours. Drag a machine by its handle to put the list in your own order. Add `#summary` to the address to open Burrow on this tab.
- **Workloads**: every VM, LXC and container. Columns can be resized and hidden.
- **Devices**: every device by IP address. Click a heading to sort, drag it to move the column,
  drag its edge to resize, hide columns from the Columns menu, and export what is shown as CSV.
- **Issues**: everything that wants a look in one list, worst first, each with what to do about it:
  offline devices and for how long, sources that stopped answering, guests in an odd state, two
  guests sharing a MAC address, hosts that are not on the map, hosts short of CPU, memory or disk,
  and a data folder that will not survive an update. Below it is a log of recent changes.
  Containers and guests that Burrow saw running and that have since stopped are listed per host;
  several stopping together are marked as a likely host restart. **Mute** hides an issue you know
  about (a device that is meant to be off) and stops messages about it. The CPU, memory and disk
  limits for "running hot" are set in Settings.

Burrow remembers when each device was first seen and since when it has been on or off
(`/data/history.json`). A device that appears later is marked new for a day.

## More in the device panel

- **Rename** gives a device your own name; two devices with the same name are flagged under Issues.
- A strip shows when it was online and offline over the last week, with a percentage.
- A router from the pfSense source shows a chart of latency and packet loss (24 hours or 7 days),
  how full each DHCP range is, how many addresses are fixed, and its VPN tunnels. A change of
  public address is logged.
- A UniFi switch is drawn as its sockets (speed, PoE, what is plugged into each), with a line per
  port in use showing traffic. Click a socket to jump to the device on it.
- A Shelly, Tasmota or WLED shows its firmware, whether an update is waiting, the power it measures
  and whether it is switched on. Devices has Firmware and Power columns.
- A Docker host shows how much disk Docker uses and how much of that nothing uses.
- **Device web pages**: Burrow asks each online device for its front page a few times a day and
  links to it. Shelly, Tasmota, ESPHome and WLED are recognised by name. It can be switched off
  in Settings.

## Auto-fix

Off until you pick something. Under **Settings → Auto-fix**, choose a Proxmox guest or a Docker
container and Burrow keeps it running:

- one that has **stopped** is started again;
- one that is **running but not answering** at the address you give (its own web page, say
  `http://192.168.1.50:8123` for Home Assistant) is restarted: a clean shutdown, switched off only
  if it will not go, then a start.

It is careful on purpose. The fault has to last for the minutes you set (five by default), Burrow
tries **once**, and what it did goes into Recent changes and to the webhook. If that did not help,
or the login may not do it, it says so under Issues and leaves the thing alone until it works again
or you press **Try again**. It never fixes the same thing more than three times in a day, never
acts while the source is not answering, and one checkbox pauses all of it while you work on the
hosts yourself. Something you shut down on purpose is started again too, so switch its rule off first.

For Proxmox the API token needs the role **PVEVMUser** on the guests it should fix (Datacenter →
Permissions → Add → API Token Permission, path `/vms/<id>`); Settings tells you when it is missing.
For Docker the Portainer access token must belong to a user who may manage that environment.

## Notifications and backup

In Settings, give a **webhook address** and Burrow posts a JSON message (`title`, `message`,
`lines`, `events`) when a device goes offline or comes back, a source stops answering or recovers,
or a new device appears. A Home Assistant automation with a Webhook trigger can pass it on to your
phone. Something that goes down is only reported once it has stayed down for a few minutes
(two by default); if it is back sooner, nothing is sent.

A container that **keeps restarting** (three starts within fifteen minutes) or whose **health check
has been failing** for five minutes gets an issue card with a link to its log in Portainer, and one
message. Between crashes such a container counts as running, so it would never show as stopped.

A **second address** is used when the first cannot be reached, so the news that Home Assistant is
down does not have to travel through Home Assistant. It gets the message as plain text with the
title in a `Title` header, which is what [ntfy](https://ntfy.sh) takes: pick a long topic name
nobody could guess, subscribe to it in the ntfy app, and give `https://ntfy.sh/<that name>`.

Burrow keeps the settings as they were before each change (the last ten) in `/data/backups`;
Settings lists them and can go back to one. **Download backup** saves every source with its login in one file; **Restore** loads it again. The
file is readable, so keep it private. Settings shows a red warning when `/data` is not on a named
volume, because then everything is lost each time the stack is updated.

## Notes

- Burrow only reads, with one exception: Auto-fix starts and restarts the guests and containers you
  picked. Give it read-only credentials, plus the right to start and stop just those.
- A second, view-only password can be set for a wall display or family: it shows everything and
  can change nothing.
- Settings shows which build is running and whether GitHub has a newer one.
- Once an admin password is set, the whole site asks for it (a browser stays signed in for 30 days).
  Settings has a switch to leave the map open and keep only Settings behind the password.
- Settings and saved logins are in `/data/burrow.json` on the volume (readable by anyone with access
  to the Docker host). Secrets are never sent back to the browser.
- Forgot the admin password: stop the container, delete the `"admin"` entry from `burrow.json`
  (set it to `null`), start it, and set a new one.
- An older YAML config (`BURROW_CONFIG_YAML` or `/config/config.yaml`) is imported once on first
  start and can then be removed.
- TLS certificates are not verified unless you tick that box per source.
- The ESXi collector has not been run against real hardware yet.
