"""Settings saved from the web UI: sources, admin password. One JSON file on the data volume."""
import hashlib
import hmac
import json
import os
import secrets
import shutil
import time

SECRET_KEYS = ("password", "api_key", "token_secret")


class Store:
    def __init__(self):
        self.path = os.path.join(os.environ.get("BURROW_DATA", "data"), "burrow.json")
        self.data = {"admin": None, "interval": 30, "links": {}, "imported": False, "sources": []}

    def load(self):
        if os.path.exists(self.path):
            with open(self.path) as f:
                self.data.update(json.load(f))

    def save(self):
        os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
        self._keep_previous()
        tmp = self.path + ".tmp"
        with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            json.dump(self.data, f, indent=1)
        os.replace(tmp, self.path)

    # ----- one-time import of a YAML config (the pre-settings-page way of configuring) -----
    def import_config(self, cfg):
        self.data["interval"] = cfg.get("interval", self.data["interval"])
        self.data["links"] = cfg.get("links") or {}
        for src in cfg.get("sources") or []:
            if isinstance(src, dict) and src.get("type"):
                self.data["sources"].append({"id": secrets.token_hex(4), **src})
        self.data["imported"] = True

    def persistence(self):
        """Will the settings survive the container being replaced? (ok, why not)"""
        folder = os.path.abspath(os.path.dirname(self.path))
        if not os.path.exists("/.dockerenv"):
            return True, ""
        try:
            with open("/proc/self/mountinfo") as f:
                mounts = [line.split() for line in f]
        except OSError:
            return True, ""
        root = next((m[3] for m in mounts if len(m) > 4 and m[4] == folder), None)
        if root is None:
            return False, (f"{folder} is inside the container, not on a volume, so sources and logins are lost every time "
                           "the stack is updated. Add \"burrow-data:/data\" under volumes in the stack.")
        name = root.rstrip("/").split("/")[-2] if root.rstrip("/").endswith("/_data") else ""
        if len(name) == 64 and all(c in "0123456789abcdef" for c in name):
            return False, (f"{folder} is on an unnamed volume that Docker replaces when the stack is updated, so sources and "
                           "logins are lost each time. Add \"burrow-data:/data\" under volumes in the stack, and declare "
                           "\"burrow-data:\" under the top-level volumes.")
        return True, ""

    # ----- sources -----
    def get(self, source_id):
        return next((s for s in self.data["sources"] if s["id"] == source_id), None)

    # ----- admin password -----
    @staticmethod
    def _hash(password, salt):
        return hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=2 ** 14, r=8, p=1).hex()

    def set_password(self, password):
        salt = secrets.token_hex(16)
        self.data["admin"] = {"salt": salt, "hash": self._hash(password, salt)}

    # ----- the settings as they were before a change, so a mistake can be undone -----
    KEEP, APART, KEEP_OWN = 10, 600, 20
    OWN = "-kept.json"   # a copy you asked for: Burrow never clears these away by itself

    @property
    def backups(self):
        return os.path.join(os.path.dirname(self.path) or ".", "backups")

    def list_backups(self):
        try:
            return sorted(f for f in os.listdir(self.backups) if f.startswith("burrow-") and f.endswith(".json"))
        except OSError:
            return []

    def _keep_previous(self):
        """Copies the file about to be replaced into backups/, at most one per ten minutes, newest ten kept."""
        try:
            if not os.path.exists(self.path):
                return
            names = [f for f in self.list_backups() if not f.endswith(self.OWN)]
            if names and time.time() - os.path.getmtime(os.path.join(self.backups, names[-1])) < self.APART:
                return
            os.makedirs(self.backups, exist_ok=True)
            target = os.path.join(self.backups, time.strftime("burrow-%Y%m%d-%H%M%S.json"))
            shutil.copyfile(self.path, target)
            os.chmod(target, 0o600)
            for old in (names + [os.path.basename(target)])[:-self.KEEP]:
                os.remove(os.path.join(self.backups, old))
        except OSError:
            pass

    def backup_now(self):
        """A copy of the settings as they are now, kept until you delete it. Returns why not, or None."""
        if len([f for f in self.list_backups() if f.endswith(self.OWN)]) >= self.KEEP_OWN:
            return f"There are already {self.KEEP_OWN} copies of your own. Delete one first."
        try:
            os.makedirs(self.backups, exist_ok=True)
            target = os.path.join(self.backups, time.strftime("burrow-%Y%m%d-%H%M%S") + self.OWN)
            with open(target, "w") as f:
                json.dump(self.data, f, indent=1)
            os.chmod(target, 0o600)
            return None
        except OSError as e:
            return f"The copy could not be written ({e.strerror or e})."

    def delete_backup(self, name):
        if name not in self.list_backups():
            return False
        try:
            os.remove(os.path.join(self.backups, name))
            return True
        except OSError:
            return False

    def read_backup(self, name):
        if name not in self.list_backups():
            return None
        try:
            with open(os.path.join(self.backups, name)) as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    # ----- a second password that can look but not change anything -----
    def set_viewer(self, password):
        if not password:
            self.data.pop("viewer", None)
            return
        salt = secrets.token_hex(16)
        self.data["viewer"] = {"salt": salt, "hash": self._hash(password, salt)}

    def check_viewer(self, password):
        v = self.data.get("viewer")
        return bool(v) and hmac.compare_digest(self._hash(password, v["salt"]), v["hash"])

    def check_password(self, password):
        admin = self.data.get("admin")
        return bool(admin) and hmac.compare_digest(self._hash(password, admin["salt"]), admin["hash"])
