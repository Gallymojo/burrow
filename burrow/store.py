"""Settings saved from the web UI: sources, admin password. One JSON file on the data volume."""
import hashlib
import hmac
import json
import os
import secrets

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

    def check_password(self, password):
        admin = self.data.get("admin")
        return bool(admin) and hmac.compare_digest(self._hash(password, admin["salt"]), admin["hash"])
