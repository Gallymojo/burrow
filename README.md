# Burrow

A homelab network map you can click into. The map comes from your UniFi controller; clicking a
host lists its Proxmox / ESXi guests and Docker / Synology containers with CPU and memory bars.
Guests that are also devices on the network are tied back to their host and can be drawn nested
under it.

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

A source that fails shows red in the header and in Settings with the reason; the rest keeps working.

**Find services** in Settings goes through every address on the networks your devices sit on (up
to eight /24s) and lists the Proxmox, Synology, Portainer and ESXi it finds that have no source yet,
with the address filled in so you only add the login. It looks at about thirty common web ports plus
every port a known container publishes. It runs when you click it, takes up to a minute and shows how far it is as it goes, asks each
service what it is without signing in, and only looks at private addresses. An intrusion detection
system may notice it as a port scan.

## Notes

- Burrow only reads. Give it read-only credentials.
- The map is open to anyone who can reach the port. Settings need the admin password.
- Settings and saved logins are in `/data/burrow.json` on the volume (readable by anyone with access
  to the Docker host). Secrets are never sent back to the browser.
- Forgot the admin password: stop the container, delete the `"admin"` entry from `burrow.json`
  (set it to `null`), start it, and set a new one.
- An older YAML config (`BURROW_CONFIG_YAML` or `/config/config.yaml`) is imported once on first
  start and can then be removed.
- TLS certificates are not verified unless you tick that box per source.
- The ESXi collector has not been run against real hardware yet.
