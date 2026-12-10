"""Refreshes ext/docklet-native/registry.json, the drivers Docklet ships knowing.

Each entry names its GitHub repository; this takes the entry from that
repository's latest release (driver.json, written by its release workflow).
Run before packaging Docklet: python3 scripts/update_registry.py
"""
import json
import pathlib
import urllib.request

path = pathlib.Path(__file__).resolve().parent.parent / "ext/docklet-native/registry.json"
registry = json.loads(path.read_text(encoding="utf-8"))
for i, old in enumerate(registry["drivers"]):
    url = f"https://github.com/{old['repository']}/releases/latest/download/driver.json"
    with urllib.request.urlopen(url, timeout=30) as response:
        entry = json.load(response)
    if entry["id"] != old["id"]:
        raise SystemExit(f"{url}: id {entry['id']} is not {old['id']}")
    registry["drivers"][i] = {"repository": old["repository"], **entry}
    print(f"{entry['id']} {entry['version']}")
path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
