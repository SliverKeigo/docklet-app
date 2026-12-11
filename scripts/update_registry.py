"""Refreshes Docklet's built-in manual registries from GitHub latest releases:
- ext/docklet-native/registry.json (database drivers via driver.json)
- ext/docklet-native/ext_registry.json (optional tool extensions via extension.json)

Run before packaging Docklet: python3 scripts/update_registry.py
"""
import json
import pathlib
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent


def sync(rel_path: str, key: str, asset: str) -> None:
    path = ROOT / rel_path
    registry = json.loads(path.read_text(encoding="utf-8"))
    for i, old in enumerate(registry[key]):
        url = f"https://github.com/{old['repository']}/releases/latest/download/{asset}"
        with urllib.request.urlopen(url, timeout=30) as response:
            entry = json.load(response)
        if entry["id"] != old["id"]:
            raise SystemExit(f"{url}: id {entry['id']} is not {old['id']}")
        registry[key][i] = {"repository": old["repository"], **entry}
        print(f"[{key}] {entry['id']} {entry['version']} ({len(entry.get('packages', {}))} platforms)")
    path.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


sync("ext/docklet-native/registry.json", "drivers", "driver.json")
sync("ext/docklet-native/ext_registry.json", "extensions", "extension.json")
