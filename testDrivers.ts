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

/** The kinds `Drivers.ensure` downloaded a driver for, across tests. */
export const ensured: string[] = [];

/** `modules` with the health and `Drivers.*` stubbed over `installed`. */
export function withDrivers(modules: object, installed: DriverInfo[] = [oracleDriver()]): object {
  let list = installed;
  const answer = () => JSON.stringify(list);
  const change = (id: string, f: (d: DriverInfo) => DriverInfo) => {
    list = list.map((d) => (d.id === id ? f(d) : d));
    return answer();
  };
  return {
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
        { id: "oracle", kind: "oracle", name: "Oracle", description: "Oracle Database 12c 及以上", version: "0.2.0", apiVersion: "0.1.0", repository: "SliverKeigo/docklet-ext-oracle", available: true },
      ]),
    // The download: the catalog's Oracle driver, replacing any installed.
    "Drivers.installFromCatalog": (id: string) => {
      list = [...list.filter((d) => d.id !== id), oracleDriver({ version: "0.2.0" })];
      return answer();
    },
    // Nothing newer at launch, unless a test says otherwise.
    "Drivers.updateAll": () => JSON.stringify({ updated: [], busy: [], failed: [] }),
    "Drivers.ensure": (kind: string) => {
      if (list.some((d) => d.kind === kind && d.status !== "missing" && d.status !== "incompatible")) return "null";
      list = [...list, oracleDriver({ version: "0.2.0" })];
      ensured.push(kind);
      return JSON.stringify({ id: "oracle", kind, name: "Oracle", version: "0.2.0" });
    },
    "Drivers.uninstall": (id: string) => {
      list = list.filter((d) => d.id !== id);
      return answer();
    },
    ...(modules as Record<string, unknown>),
  };
}
