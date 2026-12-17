// Connections to real databases: their sessions in the native bridge, and what
// has been read from them (schemas, each schema's tables and views, each
// table's columns), loaded as the user opens them.
import { signal } from "nsh";
import type { SavedConnection } from "../types/app";
import type { SchemaObject, TableDetails } from "../types/database";
import type { ColumnInfo, QueryResult } from "../types/database";
import { KIND_LABELS } from "../types/app";
import type { DatabaseKind } from "../types/database";
import { parseKeyspaceRows, type RedisDbStat } from "../redis/commands";
import { describeError, native, NativeError } from "./native";
import { clearTablePageCache } from "./tableData";

export type Session =
  | { state: "connecting"; installing?: string }
  | {
      state: "open";
      nativeId: string;
      serverVersion: string | null;
      /** Each statement commits as it runs. Off (the default), changes wait for 提交 or 回滚. */
      autoCommit: boolean;
      /** The driver can hold a transaction; without, the session stays in auto-commit. */
      transactions: boolean;
      /** A transaction is open: changes not yet committed. */
      pending: boolean;
    }
  | { state: "error"; message: string };

export interface SchemaObjects {
  tables: string[];
  views: string[];
}

export type Loaded<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "error"; message: string };

/** Bumped when the installed drivers change: what reads the native health reads it again. */
export const driverRevision = signal(0);

/** Checks that a driver for `kind` is installed locally; never auto-downloads behind the user's back. */
export function requireDriver(kind: DatabaseKind) {
  if (native.health().drivers.includes(kind)) return;
  const label = KIND_LABELS[kind] ?? kind;
  throw new Error(`未安装 ${label} 驱动，请先到 设置 → 驱动 中安装`);
}

/** By saved connection id. */
export const sessions = signal<Record<string, Session>>({});
/** By saved connection id. */
export const schemaLists = signal<Record<string, Loaded<string[]>>>({});
/** By `connection/SCHEMA`. */
export const schemaObjects = signal<Record<string, Loaded<SchemaObjects>>>({});
/** By `connection/SCHEMA.TABLE`. */
export const tableColumnCache = signal<Record<string, Loaded<ColumnInfo[]>>>({});
/** Redis logical database keyspace stats (`db0..dbN` with key counts), by connection id. */
export const redisKeyspaces = signal<Record<string, Loaded<RedisDbStat[]>>>({});
/** Bumped when a Redis connection is manually refreshed so open RedisBrowser tabs re-scan. */
export const redisRefreshRevision = signal(0);


export function errorText(error: unknown): string {
  return error instanceof NativeError ? describeError(error.error) : String(error);
}

function put<T>(store: { (): Record<string, T>; set(value: Record<string, T>): void }, key: string, value: T) {
  store.set({ ...store(), [key]: value });
}

function drop<T>(store: { (): Record<string, T>; set(value: Record<string, T>): void }, prefix: string) {
  store.set(Object.fromEntries(Object.entries(store()).filter(([key]) => key !== prefix && !key.startsWith(`${prefix}/`))));
}

/** The default schema a session works in without naming one. */
export function defaultSchemaOf(connection: SavedConnection): string {
  switch (connection.config.kind) {
    case "oracle":
      return connection.config.user.trim().toUpperCase();
    case "postgres":
      return "public";
    case "mysql":
      return connection.config.database?.trim() || "";
    case "mssql":
      return "dbo";
    case "sqlite":
      return "main";
    case "redis":
      return `db${connection.config.database ?? 0}`;
    case "mongodb":
      return connection.config.database?.trim() || "";
  }
}

export function openNativeId(connectionId: string): string | null {
  const session = sessions()[connectionId];
  return session?.state === "open" ? session.nativeId : null;
}

const inflightConnects = new Map<string, Promise<"open" | "needsPassword" | "error">>();
const connectGenerations = new Map<string, number>();
type InflightEntry = { token: number; promise: Promise<void> };
const inflightSchemaObjects = new Map<string, InflightEntry>();
const inflightColumns = new Map<string, InflightEntry>();
const inflightLoaded = new Map<string, InflightEntry>();
let nextLoadToken = 1;

function clearInflightPrefix(map: Map<string, InflightEntry>, prefix: string) {
  for (const key of map.keys()) {
    if (key === prefix || key.startsWith(`${prefix}/`)) map.delete(key);
  }
}

/**
 * Opens a session: with `password` when given, else with the saved
 * one. `"needsPassword"` when none is saved or it was refused.
 * Concurrent calls for the same connection share one in-flight connect so a
 * double-click can never spawn two native sessions and orphan metadata loads.
 */
export async function openSession(connection: SavedConnection, password?: string): Promise<"open" | "needsPassword" | "error"> {
  if (openNativeId(connection.id)) return "open";
  const existing = inflightConnects.get(connection.id);
  if (existing) return existing;

  const gen = (connectGenerations.get(connection.id) ?? 0) + 1;
  connectGenerations.set(connection.id, gen);
  put(sessions, connection.id, { state: "connecting" });

  const task = (async (): Promise<"open" | "needsPassword" | "error"> => {
    try {
      requireDriver(connection.config.kind);
      const summary =
        connection.config.kind === "sqlite"
          ? await native.connect(connection.config, null)
          : password !== undefined
            ? await native.connect(connection.config, password, connection.tunnel)
            : await native.connectSaved(connection.config, connection.id);
      if (connectGenerations.get(connection.id) !== gen) {
        void native.disconnect(summary.id).catch(() => null);
        return "error";
      }
      // Manual commit, as Oracle tools do; a driver without transactions keeps committing each statement.
      const transactions = await native.setAutoCommit(summary.id, false).then(() => true, () => false);
      if (connectGenerations.get(connection.id) !== gen) {
        void native.disconnect(summary.id).catch(() => null);
        return "error";
      }
      put(sessions, connection.id, {
        state: "open",
        nativeId: summary.id,
        serverVersion: summary.serverVersion,
        autoCommit: !transactions,
        transactions,
        pending: false,
      });
    } catch (error) {
      if (connectGenerations.get(connection.id) !== gen) return "error";
      if (error instanceof NativeError && error.error.code === "authenticationFailed") {
        drop(sessions, connection.id);
        return "needsPassword";
      }
      put(sessions, connection.id, { state: "error", message: errorText(error) });
      return "error";
    }
    await loadSchemas(connection);
    if (connectGenerations.get(connection.id) !== gen) return "error";
    return "open";
  })();

  inflightConnects.set(connection.id, task);
  try {
    return await task;
  } finally {
    if (inflightConnects.get(connection.id) === task) inflightConnects.delete(connection.id);
  }
}

/** Closes the session and frees all cached schemas, columns, details, DDL, routines, and pages. */
export async function closeSession(connectionId: string) {
  connectGenerations.set(connectionId, (connectGenerations.get(connectionId) ?? 0) + 1);
  inflightConnects.delete(connectionId);
  clearInflightPrefix(inflightSchemaObjects, connectionId);
  clearInflightPrefix(inflightColumns, connectionId);
  clearInflightPrefix(inflightLoaded, connectionId);
  const nativeId = openNativeId(connectionId);
  drop(sessions, connectionId);
  drop(schemaLists, connectionId);
  drop(schemaObjects, connectionId);
  drop(tableColumnCache, connectionId);
  drop(tableDetailsCache, connectionId);
  drop(tableDdlCache, connectionId);
  drop(schemaRoutineCache, connectionId);
  drop(redisKeyspaces, connectionId);
  clearTablePageCache(connectionId);
  if (nativeId) await native.disconnect(nativeId).catch(() => null);
}

export async function loadRedisKeyspace(connectionId: string, force = false): Promise<RedisDbStat[]> {
  const nativeId = openNativeId(connectionId);
  if (!nativeId) return [];
  const current = redisKeyspaces()[connectionId];
  if (!force && current?.state === "ready") return current.value;
  put(redisKeyspaces, connectionId, { state: "loading" });
  try {
    const res = await native.executeQuery(nativeId, {
      queryId: newQueryId(),
      sql: "@KEYSPACE",
      maxRows: 128,
      allowMutation: false,
    });
    if (openNativeId(connectionId) !== nativeId) return [];
    const stats = parseKeyspaceRows(res);
    put(redisKeyspaces, connectionId, { state: "ready", value: stats });
    put(schemaLists, connectionId, { state: "ready", value: stats.map((s) => s.name) });
    return stats;
  } catch (error) {
    if (openNativeId(connectionId) !== nativeId) return [];
    try {
      const schemas = (await native.listSchemas(nativeId)).map((s) => s.name);
      if (openNativeId(connectionId) !== nativeId) return [];
      const fallback: RedisDbStat[] = schemas.map((name, idx) => ({
        db: Number(name.replace(/^db/i, "")) || idx,
        name,
        keys: 0,
        expires: 0,
        avgTtl: 0,
      }));
      put(redisKeyspaces, connectionId, { state: "ready", value: fallback });
      put(schemaLists, connectionId, { state: "ready", value: schemas });
      return fallback;
    } catch {
      put(redisKeyspaces, connectionId, { state: "error", message: errorText(error) });
      put(schemaLists, connectionId, { state: "error", message: errorText(error) });
      return [];
    }
  }
}

export async function loadSchemas(connection: SavedConnection, force = false) {
  const nativeId = openNativeId(connection.id);
  if (!nativeId) return;
  if (connection.config.kind === "redis") {
    put(schemaLists, connection.id, { state: "loading" });
    await loadRedisKeyspace(connection.id, force);
    if (force) redisRefreshRevision.set(redisRefreshRevision() + 1);
    return;
  }
  put(schemaLists, connection.id, { state: "loading" });
  try {
    const schemas = (await native.listSchemas(nativeId)).map((s) => s.name);
    if (openNativeId(connection.id) !== nativeId) return;
    put(schemaLists, connection.id, { state: "ready", value: schemas });
    // The schemas the tree shows (as `visibleSchemas` picks them) are read at once.
    const own = defaultSchemaOf(connection);
    const nonSysMongo = connection.config.kind === "mongodb" ? schemas.filter((s) => s !== "admin" && s !== "config" && s !== "local") : [];
    const shown = connection.schemas
      ? schemas.filter((s) => connection.schemas!.includes(s))
      : schemas.includes(own)
        ? [own]
        : nonSysMongo.length > 0
          ? nonSysMongo
          : schemas;
    await Promise.all(shown.map((schema) => loadSchemaObjects(connection.id, schema, force)));
  } catch (error) {
    if (openNativeId(connection.id) !== nativeId) return;
    put(schemaLists, connection.id, { state: "error", message: errorText(error) });
  }
}

/** Reads the tables and views of `schema` (again, when `force`); concurrent callers await the same in-flight load. */
export async function loadSchemaObjects(connectionId: string, schema: string, force = false) {
  const nativeId = openNativeId(connectionId);
  if (!nativeId) return;
  const key = `${connectionId}/${schema}`;
  const current = schemaObjects()[key];
  if (!force) {
    if (current?.state === "ready") return;
    const inflight = inflightSchemaObjects.get(key);
    if (current?.state === "loading" && inflight) return inflight.promise;
  }
  const token = nextLoadToken++;
  put(schemaObjects, key, { state: "loading" });
  const promise = (async () => {
    try {
      const [tables, views] = await Promise.all([native.listTables(nativeId, schema), native.listViews(nativeId, schema)]);
      if (openNativeId(connectionId) !== nativeId || inflightSchemaObjects.get(key)?.token !== token) return;
      put(schemaObjects, key, { state: "ready", value: { tables: tables.map((t) => t.name), views: views.map((v) => v.name) } });
      // Load programmable objects (procedures, functions, packages, sequences) non-blocking in the background.
      void ensureRoutines(connectionId, schema, force);
    } catch (error) {
      if (openNativeId(connectionId) !== nativeId || inflightSchemaObjects.get(key)?.token !== token) return;
      put(schemaObjects, key, { state: "error", message: errorText(error) });
    } finally {
      if (inflightSchemaObjects.get(key)?.token === token) inflightSchemaObjects.delete(key);
    }
  })();
  inflightSchemaObjects.set(key, { token, promise });
  return promise;
}

/** Reads the columns of `schema.table` once (again, when `force`); concurrent callers await the same in-flight load. */
export async function ensureColumns(connectionId: string, schema: string, table: string, force = false) {
  const nativeId = openNativeId(connectionId);
  if (!nativeId) return;
  const key = `${connectionId}/${schema}.${table}`;
  const current = tableColumnCache()[key];
  if (!force) {
    if (current?.state === "ready") return;
    const inflight = inflightColumns.get(key);
    if (current?.state === "loading" && inflight) return inflight.promise;
  }
  const token = nextLoadToken++;
  put(tableColumnCache, key, { state: "loading" });
  const promise = (async () => {
    try {
      const description = await native.describeTable(nativeId, schema, table);
      if (openNativeId(connectionId) !== nativeId || inflightColumns.get(key)?.token !== token) return;
      put(tableColumnCache, key, { state: "ready", value: description.columns });
    } catch (error) {
      if (openNativeId(connectionId) !== nativeId || inflightColumns.get(key)?.token !== token) return;
      put(tableColumnCache, key, { state: "error", message: errorText(error) });
    } finally {
      if (inflightColumns.get(key)?.token === token) inflightColumns.delete(key);
    }
  })();
  inflightColumns.set(key, { token, promise });
  return promise;
}

/** Indexes, constraints, keys, triggers and statistics, by `connection/schema.table`. */
export const tableDetailsCache = signal<Record<string, Loaded<TableDetails>>>({});
/** The database's own DDL, by `connection/schema.table` (or `connection/kind:schema.name` for routines). */
export const tableDdlCache = signal<Record<string, Loaded<string>>>({});

async function ensureLoaded<T>(
  cache: { (): Record<string, Loaded<T>>; set(value: Record<string, Loaded<T>>): void },
  connectionId: string,
  schema: string,
  table: string,
  force: boolean,
  load: (nativeId: string) => Promise<T>,
  cacheKey?: string,
) {
  const nativeId = openNativeId(connectionId);
  if (!nativeId) return;
  const key = cacheKey ?? `${connectionId}/${schema}.${table}`;
  const inflightKey = `${connectionId}/${cache === tableDetailsCache ? "details" : cache === tableDdlCache ? "ddl" : "routines"}:${key}`;
  const state = cache()[key]?.state;
  if (!force) {
    if (state === "ready") return;
    const inflight = inflightLoaded.get(inflightKey);
    if (state === "loading" && inflight) return inflight.promise;
  }
  const token = nextLoadToken++;
  put(cache, key, { state: "loading" });
  const promise = (async () => {
    try {
      const value = await load(nativeId);
      if (openNativeId(connectionId) !== nativeId || inflightLoaded.get(inflightKey)?.token !== token) return;
      put(cache, key, { state: "ready", value });
    } catch (error) {
      if (openNativeId(connectionId) !== nativeId || inflightLoaded.get(inflightKey)?.token !== token) return;
      put(cache, key, { state: "error", message: errorText(error) });
    } finally {
      if (inflightLoaded.get(inflightKey)?.token === token) inflightLoaded.delete(inflightKey);
    }
  })();
  inflightLoaded.set(inflightKey, { token, promise });
  return promise;
}

export function ensureDetails(connectionId: string, schema: string, table: string, force = false) {
  return ensureLoaded(tableDetailsCache, connectionId, schema, table, force, (id) => native.describeDetails(id, schema, table));
}

/** A schema's sequences and stored code, for completion (`listObjects`; none from a driver without it). */
export const schemaRoutineCache = signal<Record<string, Loaded<SchemaObject[]>>>({});

export function ensureRoutines(connectionId: string, schema: string, force = false) {
  return ensureLoaded(schemaRoutineCache, connectionId, schema, "*", force, (id) =>
    native.listObjects(id, schema).then(
      (objects) => objects.filter((o) => o.kind !== "TABLE" && o.kind !== "VIEW"),
      () => [],
    ),
  );
}

export function cachedDetails(connectionId: string, schema: string, table: string): Loaded<TableDetails> | null {
  return tableDetailsCache()[`${connectionId}/${schema}.${table}`] ?? null;
}

export function ddlCacheKey(connectionId: string, schema: string, name: string, kind?: string): string {
  return kind ? `${connectionId}/${kind}:${schema}.${name}` : `${connectionId}/${schema}.${name}`;
}

export function ensureDdl(connectionId: string, schema: string, table: string, force = false, kind?: string) {
  return ensureLoaded(tableDdlCache, connectionId, schema, table, force, (id) => native.objectDdl(id, schema, table), ddlCacheKey(connectionId, schema, table, kind));
}

export function cachedColumns(connectionId: string | null, schema: string, table: string): Loaded<ColumnInfo[]> | null {
  return connectionId ? tableColumnCache()[`${connectionId}/${schema}.${table}`] ?? null : null;
}

let nextQuery = 1;

export function newQueryId() {
  return `q-${Date.now().toString(36)}-${nextQuery++}`;
}

/** No cap: a query returns all its rows (the driver fetches them 1000 at a time; 停止 cancels). */
const ALL_ROWS = 0xffffffff;

/**
 * Runs one statement; a statement that changes anything rejects with `mutationNotConfirmed` unless `allowMutation`.
 * `firstRows`: a paged result, only that many rows coming to JS (see `native.fetchRows`).
 */
export function execute(
  connectionId: string,
  sql: string,
  options: { queryId?: string; allowMutation?: boolean; maxRows?: number; firstRows?: number } = {},
): Promise<QueryResult> {
  const nativeId = openNativeId(connectionId);
  if (!nativeId) return Promise.reject(new NativeError({ code: "unknownConnection", connection: connectionId }));
  const request = {
    queryId: options.queryId ?? newQueryId(),
    sql,
    maxRows: options.maxRows ?? ALL_ROWS,
    allowMutation: options.allowMutation ?? false,
  };
  const ran = options.firstRows ? native.executePaged(nativeId, request, options.firstRows) : native.executeQuery(nativeId, request);
  return ran.then((result) => {
    if (result.inTransaction !== undefined) setPending(connectionId, nativeId, result.inTransaction);
    return result;
  });
}

/** The open session of `connectionId` with `change`, if it is still `nativeId`'s. */
function updateOpen(connectionId: string, nativeId: string, change: Partial<Extract<Session, { state: "open" }>>) {
  const session = sessions()[connectionId];
  if (session?.state === "open" && session.nativeId === nativeId) put(sessions, connectionId, { ...session, ...change });
}

function setPending(connectionId: string, nativeId: string, pending: boolean) {
  const session = sessions()[connectionId];
  if (session?.state === "open" && session.transactions && session.pending !== pending) updateOpen(connectionId, nativeId, { pending });
}

/** The open session's transaction state, null when it is not open. */
export function transactionOf(connectionId: string | null | undefined) {
  const session = connectionId ? sessions()[connectionId] : undefined;
  return session?.state === "open" ? { autoCommit: session.autoCommit, transactions: session.transactions, pending: session.pending } : null;
}

/** Whether `connectionId` holds changes not yet committed. */
export const hasPending = (connectionId: string | null | undefined) => !!transactionOf(connectionId)?.pending;

/** Commits (or rolls back) the session's open transaction. */
export async function endTransaction(connectionId: string, commit: boolean) {
  const nativeId = openNativeId(connectionId);
  if (!nativeId) return;
  await (commit ? native.commit(nativeId) : native.rollback(nativeId));
  updateOpen(connectionId, nativeId, { pending: false });
}

/** Auto-commit on (committing what is open, as the driver does) or off. */
export async function setAutoCommit(connectionId: string, on: boolean) {
  const nativeId = openNativeId(connectionId);
  if (!nativeId) return;
  await native.setAutoCommit(nativeId, on);
  updateOpen(connectionId, nativeId, on ? { autoCommit: true, pending: false } : { autoCommit: false });
}

export async function cancel(connectionId: string, queryId: string) {
  const nativeId = openNativeId(connectionId);
  if (nativeId) await native.cancelQuery(nativeId, queryId);
}
