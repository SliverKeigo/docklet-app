// Test stubs for the native health and the installed drivers, so no test
// reads the real data directory (`docklet.db`, `drivers/`). One Oracle driver
// is installed and on, unless a test passes others.
import type { DriverInfo } from "./src/types/database";

export function oracleDriver(over: Partial<DriverInfo> = {}): DriverInfo {
  return {
    id: "oracle",
    kind: "oracle",
    name: "Oracle",
    description: "Oracle Database 12c 及以上",
    version: "0.1.0",
    apiVersion: "0.1.0",
    executable: "docklet-driver-oracle",
    settings: [{ key: "clientDir", label: "Instant Client 目录", env: "DOCKLET_ORACLE_CLIENT_DIR", type: "directory", hint: "" }],
    dir: "/drivers/oracle",
    enabled: true,
    status: "ready",
    values: {},
    ...over,
  };
}

/** The driver ids `Drivers.installFromCatalog` downloaded across tests. */
export const installedFromCatalog: string[] = [];

/** `modules` with the health, in-memory `Vault.*` defaults, and `Drivers.*` stubbed over `installed`. */
export function withDrivers(modules: object, installed: DriverInfo[] = [oracleDriver()]): object {
  let list = installed;
  const prefs: Record<string, string> = {};
  const history: ({ id: number; sql?: string } & Record<string, unknown>)[] = [];
  let nextHistoryId = 1;
  const snippets: ({ id: number; name?: string; sql?: string } & Record<string, unknown>)[] = [];
  let nextSnippetId = 1;
  const answer = () => JSON.stringify(list);
  const change = (id: string, f: (d: DriverInfo) => DriverInfo) => {
    list = list.map((d) => (d.id === id ? f(d) : d));
    return answer();
  };
  return {
    // Isolate per-test Vault state in memory so no test touches the host's real `docklet.db`.
    "Vault.getPreference": (key: string) => JSON.stringify(prefs[key] ?? null),
    "Vault.setPreference": (key: string, value: string) => {
      prefs[key] = value;
      return "null";
    },
    "Vault.addHistory": (json: string) => {
      history.unshift({ id: nextHistoryId++, ...(JSON.parse(json) as Record<string, unknown>) });
      return "null";
    },
    "Vault.listHistory": (search: string, limit: number) => {
      const q = search.trim().toLowerCase();
      const filtered = q ? history.filter((h) => String(h.sql ?? "").toLowerCase().includes(q)) : history;
      return JSON.stringify(filtered.slice(0, limit));
    },
    "Vault.clearHistory": () => {
      history.length = 0;
      return "null";
    },
    "Vault.listSnippets": (search: string) => {
      const q = search.trim().toLowerCase();
      return JSON.stringify(q ? snippets.filter((s) => `${s.name ?? ""} ${s.sql ?? ""}`.toLowerCase().includes(q)) : snippets);
    },
    "Vault.saveSnippet": (json: string) => {
      const item = JSON.parse(json) as { id?: number } & Record<string, unknown>;
      const id = item.id && item.id > 0 ? item.id : nextSnippetId++;
      const saved = { ...item, id };
      const idx = snippets.findIndex((s) => s.id === id);
      if (idx >= 0) snippets[idx] = saved;
      else snippets.unshift(saved);
      return JSON.stringify(saved);
    },
    "Vault.deleteSnippet": (id: number) => {
      const idx = snippets.findIndex((s) => s.id === id);
      if (idx >= 0) snippets.splice(idx, 1);
      return "null";
    },
    "Vault.exportBackup": () => "null",
    "Vault.pickBackup": () => "null",
    "Vault.importBackup": () => JSON.stringify({ imported: 0, updated: 0, total: 0, passwordsRestored: 0, connections: [] }),
    // Synchronous exports take a value, which their stand-in returns at once.
    "Database.health": JSON.stringify({
        status: "ok",
        nativeVersion: "0.1.0",
        driverApiVersion: "0.1.0",
      drivers: installed.filter((d) => d.status === "ready").map((d) => d.kind),
    }),
    "Drivers.directory": "/data/drivers",
    "Drivers.list": answer,
    "Drivers.setEnabled": (id: string, enabled: boolean) => change(id, (d) => ({ ...d, enabled, status: enabled ? "ready" : "disabled" })),
    "Drivers.saveSettings": (id: string, json: string) => change(id, (d) => ({ ...d, values: JSON.parse(json) })),
    "Drivers.check": (id: string) => {
      const d = list.find((x) => x.id === id);
      return JSON.stringify(d?.values.clientDir ? { ok: true, message: "Oracle Instant Client 23.3.0.23.9" } : { ok: false, message: "找不到 Oracle Instant Client" });
    },
    "Drivers.install": () => answer(),
    "Drivers.catalog": () =>
      JSON.stringify([
        { id: "oracle", kind: "oracle", name: "Oracle", description: "Oracle Database 12c 及以上", version: "0.2.0", apiVersion: "0.1.0", repository: "docklet-db/docklet-ext-oracle", available: true },
      ]),
    // The download: the catalog's Oracle driver, replacing any installed.
    "Drivers.installFromCatalog": (id: string) => {
      installedFromCatalog.push(id);
      list = [...list.filter((d) => d.id !== id), oracleDriver({ version: "0.2.0" })];
      return answer();
    },
    "Drivers.uninstall": (id: string) => {
      list = list.filter((d) => d.id !== id);
      return answer();
    },
    "Extensions.directory": "/extensions",
    "Extensions.list": () => "[]",
    "Extensions.setEnabled": () => "[]",
    "Extensions.saveSettings": () => "[]",
    "Extensions.install": () => "[]",
    "Extensions.uninstall": () => "[]",
    "Extensions.catalog": () => "[]",
    "Extensions.installFromCatalog": () => "[]",
    "Extensions.invoke": () => JSON.stringify({ ok: false, error: "未安装此扩展", title: "", views: [] }),
    "Updater.check": (current: string) =>
      JSON.stringify({
        currentVersion: current,
        latestVersion: current,
        hasUpdate: false,
        releaseUrl: "https://github.com/docklet-db/docklet-app/releases",
        notes: "",
        publishedAt: "",
        assetName: null,
        downloadUrl: null,
        assetSize: null,
        sha256: null,
      }),
    ...(modules as Record<string, unknown>),
  };
}
