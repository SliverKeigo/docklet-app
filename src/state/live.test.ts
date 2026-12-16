import { afterEach, expect, test } from "nsh/test";
import "./store";
import type { SavedConnection } from "../types/app";
import type { ColumnInfo, TableInfo } from "../types/database";
import {
  closeSession,
  defaultSchemaOf,
  ensureColumns,
  loadSchemaObjects,
  loadSchemas,
  openSession,
  schemaObjects,
  sessions,
  tableColumnCache,
} from "./live";
import { native } from "./native";

const CONN: SavedConnection = {
  id: "c-race",
  name: "IHM AMS",
  config: {
    kind: "oracle",
    host: "127.0.0.1",
    port: 1521,
    serviceName: "orcl",
    connectBy: "sid",
    user: " ihm_sysdba ",
  },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const origNative = { ...native };

afterEach(async () => {
  Object.assign(native, origNative);
  // Make sure disconnect doesn't try to call the real native bridge during cleanup.
  native.disconnect = async () => null;
  await closeSession(CONN.id);
  Object.assign(native, origNative);
});

function stubOracleNative() {
  native.health = () => ({ status: "ok", nativeVersion: "0.3.13", driverApiVersion: "0.1.7", drivers: ["oracle"] });
  native.setAutoCommit = async () => null;
  native.disconnect = async () => null;
  native.listObjects = async () => [];
  native.listViews = async () => [];
}

test("defaultSchemaOf trims whitespace for Oracle users", () => {
  expect(defaultSchemaOf(CONN)).toBe("IHM_SYSDBA");
});

test("concurrent openSession deduplicates native connects and never leaves schema tables stuck loading", async () => {
  stubOracleNative();
  let connectCalls = 0;
  const connectGate = deferred<{ id: string; kind: "oracle"; serverVersion: string }>();
  const tablesGate = deferred<TableInfo[]>();
  let listTablesCalls = 0;

  native.connectSaved = () => {
    connectCalls++;
    return connectGate.promise;
  };
  native.listSchemas = async () => [{ name: "AUDIT" }, { name: "IHM_SYSDBA" }];
  native.listTables = (_id, schema) => {
    listTablesCalls++;
    expect(schema).toBe("IHM_SYSDBA");
    return tablesGate.promise;
  };

  // Two overlapping connects (e.g. Tree onExpand + double-click onAction).
  const first = openSession(CONN);
  const second = openSession(CONN);
  expect(connectCalls).toBe(1);
  expect(sessions()[CONN.id]?.state).toBe("connecting");

  connectGate.resolve({ id: "oracle-1", kind: "oracle", serverVersion: "Oracle 19c" });
  // Wait for listTables to start.
  await Promise.resolve();
  for (let i = 0; i < 20 && listTablesCalls === 0; i++) await Promise.resolve();
  expect(listTablesCalls).toBe(1);
  expect(schemaObjects()[`${CONN.id}/IHM_SYSDBA`]?.state).toBe("loading");

  // While tables are still loading, a concurrent caller (e.g. GlobalSearchDialog) must await the same load.
  let concurrentSettled = false;
  const concurrentCaller = loadSchemaObjects(CONN.id, "IHM_SYSDBA").then(() => {
    concurrentSettled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(listTablesCalls).toBe(1);
  expect(concurrentSettled).toBe(false);

  // Release listTables: every caller finishes with ready tables.
  tablesGate.resolve([
    { schema: "IHM_SYSDBA", name: "TB_ASSETS", kind: "table" },
    { schema: "IHM_SYSDBA", name: "TB_USERS", kind: "table" },
  ]);
  const [r1, r2] = await Promise.all([first, second, concurrentCaller]);
  expect(r1).toBe("open");
  expect(r2).toBe("open");
  expect(concurrentSettled).toBe(true);
  const loaded = schemaObjects()[`${CONN.id}/IHM_SYSDBA`];
  expect(loaded).toEqual({ state: "ready", value: { tables: ["TB_ASSETS", "TB_USERS"], views: [] } });
});

test("closeSession during in-flight connect disconnects the superseded native session", async () => {
  stubOracleNative();
  const connectGate = deferred<{ id: string; kind: "oracle"; serverVersion: string }>();
  const disconnected: string[] = [];

  native.connectSaved = () => connectGate.promise;
  native.disconnect = async (id) => {
    disconnected.push(id);
    return null;
  };

  const connecting = openSession(CONN);
  await closeSession(CONN.id);
  connectGate.resolve({ id: "oracle-stale", kind: "oracle", serverVersion: "Oracle 19c" });
  expect(await connecting).toBe("error");
  expect(disconnected).toEqual(["oracle-stale"]);
  expect(sessions()[CONN.id]).toBeUndefined();
});

test("loadSchemaObjects retries after error, supersedes stale force loads, and loadSchemas(force=true) refreshes tables", async () => {
  stubOracleNative();
  native.connectSaved = async () => ({ id: "oracle-1", kind: "oracle", serverVersion: "Oracle 19c" });
  native.listSchemas = async () => [{ name: "IHM_SYSDBA" }];

  let failOnce = true;
  let tables = ["TB_ASSETS"];
  native.listTables = async (_id, schema) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("ORA-03113: connection lost");
    }
    return tables.map((name) => ({ schema, name, kind: "table" }));
  };

  expect(await openSession(CONN)).toBe("open");
  expect(schemaObjects()[`${CONN.id}/IHM_SYSDBA`]?.state).toBe("error");

  // Non-forced caller retries automatically from an error state.
  await loadSchemaObjects(CONN.id, "IHM_SYSDBA");
  expect(schemaObjects()[`${CONN.id}/IHM_SYSDBA`]).toEqual({ state: "ready", value: { tables: ["TB_ASSETS"], views: [] } });

  // Stale response from an older forced reload must not overwrite a newer forced reload.
  const slowOld = deferred<TableInfo[]>();
  const fastNew = deferred<TableInfo[]>();
  let call = 0;
  native.listTables = () => (++call === 1 ? slowOld.promise : fastNew.promise);

  const pOld = loadSchemaObjects(CONN.id, "IHM_SYSDBA", true);
  const pNew = loadSchemaObjects(CONN.id, "IHM_SYSDBA", true);
  fastNew.resolve([{ schema: "IHM_SYSDBA", name: "TB_FRESH", kind: "table" }]);
  await pNew;
  slowOld.resolve([{ schema: "IHM_SYSDBA", name: "TB_STALE", kind: "table" }]);
  await pOld;
  expect(schemaObjects()[`${CONN.id}/IHM_SYSDBA`]).toEqual({ state: "ready", value: { tables: ["TB_FRESH"], views: [] } });

  // loadSchemas(conn, true) propagates force=true to reload visible schema objects.
  tables = ["TB_FRESH", "TB_NEW_ORDERS"];
  native.listTables = async (_id, schema) => tables.map((name) => ({ schema, name, kind: "table" }));
  await loadSchemas(CONN, true);
  expect(schemaObjects()[`${CONN.id}/IHM_SYSDBA`]).toEqual({
    state: "ready",
    value: { tables: ["TB_FRESH", "TB_NEW_ORDERS"], views: [] },
  });
});

test("ensureColumns shares in-flight requests and retries after errors", async () => {
  stubOracleNative();
  native.connectSaved = async () => ({ id: "oracle-1", kind: "oracle", serverVersion: "Oracle 19c" });
  native.listSchemas = async () => [{ name: "IHM_SYSDBA" }];
  native.listTables = async () => [];
  expect(await openSession(CONN)).toBe("open");

  let describeCalls = 0;
  const gate = deferred<ColumnInfo[]>();
  native.describeTable = async (_id, schema, name) => {
    describeCalls++;
    return { table: { schema, name, kind: "table" }, columns: await gate.promise };
  };

  let secondSettled = false;
  const p1 = ensureColumns(CONN.id, "IHM_SYSDBA", "TB_ASSETS");
  const p2 = ensureColumns(CONN.id, "IHM_SYSDBA", "TB_ASSETS").then(() => {
    secondSettled = true;
  });
  await Promise.resolve();
  expect(describeCalls).toBe(1);
  expect(secondSettled).toBe(false);

  gate.reject(new Error("temporary timeout"));
  await Promise.all([p1, p2]);
  expect(tableColumnCache()[`${CONN.id}/IHM_SYSDBA.TB_ASSETS`]?.state).toBe("error");

  // Retry succeeds automatically without requiring force=true.
  native.describeTable = async (_id, schema, name) => {
    describeCalls++;
    return {
      table: { schema, name, kind: "table" },
      columns: [{ name: "ID", dataType: "NUMBER(20)", nullable: false, primaryKey: true, defaultValue: null }],
    };
  };
  await ensureColumns(CONN.id, "IHM_SYSDBA", "TB_ASSETS");
  expect(describeCalls).toBe(2);
  expect(tableColumnCache()[`${CONN.id}/IHM_SYSDBA.TB_ASSETS`]?.state).toBe("ready");
});
