import asyncio

STATE = {"poweredOn": "running", "poweredOff": "stopped", "suspended": "paused"}


class ESXi:
    """ESXi host or vCenter, via pyVmomi (blocking, so it runs in a thread)."""
    type = "esxi"

    def __init__(self, cfg):
        self.cfg = cfg

    async def collect(self):
        return await asyncio.to_thread(self._collect)

    def _collect(self):
        from pyVim.connect import Disconnect, SmartConnect
        from pyVmomi import vim

        cfg = self.cfg
        si = SmartConnect(host=cfg["host"], user=cfg["username"], pwd=cfg["password"], port=cfg.get("port", 443),
                          disableSslCertValidation=not cfg.get("verify_ssl", False))
        try:
            content = si.RetrieveContent()

            def view(kind):
                return content.viewManager.CreateContainerView(content.rootFolder, [kind], True).view

            hosts = {}
            for h in view(vim.HostSystem):
                hw, qs = h.summary.hardware, h.summary.quickStats
                ips = []
                try:
                    ips = [v.spec.ip.ipAddress for v in h.config.network.vnic if v.spec.ip.ipAddress]
                except AttributeError:
                    pass
                total_mhz = (hw.cpuMhz or 0) * (hw.numCpuCores or 0)
                hosts[h._moId] = {
                    "platform": "esxi", "name": h.name, "url": f"https://{ips[0] if ips else cfg['host']}/ui/",
                    "match": {"ips": ips or [cfg["host"]], "names": [h.name]},
                    "stats": {
                        "online": True, "cpus": hw.numCpuCores,
                        "cpu": round(100 * (qs.overallCpuUsage or 0) / total_mhz, 1) if total_mhz else None,
                        "mem_used": (qs.overallMemoryUsage or 0) * 1024 * 1024, "mem_max": hw.memorySize,
                        "uptime": qs.uptime,
                    },
                    "workloads": [],
                }
            for vm in view(vim.VirtualMachine):
                s = vm.summary
                if s.config.template or not s.runtime.host or s.runtime.host._moId not in hosts:
                    continue
                macs = [d.macAddress for d in (vm.config.hardware.device if vm.config else [])
                        if getattr(d, "macAddress", None)]
                hosts[s.runtime.host._moId]["workloads"].append({
                    "id": vm._moId, "name": s.config.name, "type": "vm",
                    "status": STATE.get(str(s.runtime.powerState), "unknown"),
                    "cpus": s.config.numCpu, "mem_max": (s.config.memorySizeMB or 0) * 1024 * 1024,
                    "mem_used": (s.quickStats.guestMemoryUsage or 0) * 1024 * 1024,
                    "detail": s.config.guestFullName, "uptime": s.quickStats.uptimeSeconds,
                    "macs": macs, "ips": [s.guest.ipAddress] if s.guest and s.guest.ipAddress else [],
                })
            return {"nodes": [], "hosts": list(hosts.values())}
        finally:
            Disconnect(si)
