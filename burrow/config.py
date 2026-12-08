import os
import re

import yaml

_VAR = re.compile(r"\$\{(\w+)\}")


def _expand(value):
    if isinstance(value, str):
        return _VAR.sub(lambda m: os.environ.get(m.group(1), ""), value)
    if isinstance(value, list):
        return [_expand(v) for v in value]
    if isinstance(value, dict):
        return {k: _expand(v) for k, v in value.items()}
    return value


def load():
    """Returns the config dict, or None when there is no config file (demo mode)."""
    inline = os.environ.get("BURROW_CONFIG_YAML", "").strip()
    if inline:  # whole config passed in an environment variable (handy for Portainer stacks)
        return _expand(yaml.safe_load(inline) or {})
    path = os.environ.get("BURROW_CONFIG", "config.yaml")
    if not os.path.exists(path):
        return None
    with open(path) as f:
        return _expand(yaml.safe_load(f) or {})
