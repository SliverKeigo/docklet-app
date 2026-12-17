// App state as signals. Saved connections and their passwords are kept by the
// native vault (the local docklet.db).
import { computed, signal } from "nsh";
import type { SqlParamsPromptState } from "../components/SqlParamsDialog";
import type { ConnectionEnvironment, ObjectNode, PinnedQueryResult, PinnedTable, QueryRun, SavedConnection } from "../types/app";
import { restoreWorkspace, scheduleWorkspaceSave } from "./session";
import type { ColumnInfo, DatabaseKind, QueryResult } from "../types/database";
import { modifiedParts, qualifyTable, storedName, type StructureChange } from "../sql/ddl";
import { type DataEdits, editCount, noEdits } from "../sql/edits";
import { computeLineStarts, tokenize } from "../sql/highlight";
import { defaultTableQuery, type Filter, type TableQuery } from "../sql/select";
import type { Catalog } from "../sql/complete";
import { redisCommandAt, splitRedisCommands } from "../redis/commands";
import { offsetOf, splitStatements, statementAt } from "../sql/statements";
import { cachedColumns, cachedDetails, cancel, schemaRoutineCache, closeSession, defaultSchemaOf, driverRevision, ensureColumns, errorText, loadSchemaObjects, redisKeyspaces, schemaLists, schemaObjects, sessions } from "./live";
import { extensionDialog, type ExtensionInvocation } from "./extensions";
import { native, vault } from "./native";

export interface TableRef {
  schema: string;
  name: string;
  view: boolean;
}

export type ProgrammableKind = "PROCEDURE" | "FUNCTION" | "PACKAGE" | "SEQUENCE" | "TRIGGER";

export interface ProgrammableRef {
  schema: string;
  name: string;
  kind: ProgrammableKind;
}

export const PROGRAMMABLE_KIND_LABELS: Record<ProgrammableKind, string> = {
  PROCEDURE: "存储过程",
  FUNCTION: "函数",
  PACKAGE: "程序包",
  SEQUENCE: "序列",
  TRIGGER: "触发器",
};

const PROGRAMMABLE_ORDER: ProgrammableKind[] = ["PROCEDURE", "FUNCTION", "PACKAGE", "SEQUENCE", "TRIGGER"];

export type TablePane = "data" | "columns" | "indexes" | "constraints" | "foreignKeys" | "triggers" | "info" | "ddl";

/** A query editor, one table (`object`), a programmable object source (`routine`), an optional tool extension tab (`extension`), a Redis key browser (`redis`), or a MongoDB collection browser (`mongo`). */
export interface QueryTab {
  id: string;
  kind: "query" | "table" | "extension" | "object" | "redis" | "mongo";
  object: TableRef | null;
  /** Programmable object tabs (`kind === "object"`): procedure, function, package, sequence, or trigger. */
  routine?: ProgrammableRef;
  /** Optional extension tabs (`display === "tab"`): command invocation payload. */
  extension?: ExtensionInvocation;
  /** Redis key browser tabs (`kind === "redis"`): logical database index (`0..15`). */
  redis?: { db: number };
  /** MongoDB collection browser tabs (`kind === "mongo"`): target database and collection name. */
  mongo?: { db: string; collection: string; view?: boolean };
  /** Redis command console query tabs: target logical database index (`0..15`). */
  redisDb?: number;
  /** Column changes staged in the structure tab, not yet applied to the database. */
  changes: StructureChange[];
  title: string;
  connectionId: string | null;
  sql: string;
  run: QueryRun | null;
  /** Query tabs: user-pinned result snapshots kept across re-runs for before/after comparison. */
  pinnedResults: PinnedQueryResult[];
  /** Table tabs: the sub-tab shown. */
  pane: TablePane;
  /** Table tabs: the conditions, order and page the rows are shown with. */
  dataQuery: TableQuery;
  /** Table tabs: conditions being edited, applied to `dataQuery` on demand. */
  filterDraft: Filter[];
  /** Query tabs: the id of the query running, `null` while idle. */
  running: string | null;
  /** Table tabs: row changes made in the data view, not yet saved. */
  dataEdits: DataEdits;
  /** Query tabs: the .sql file the SQL was opened from or saved to. */
  file: { path: string; name: string } | null;
  /** Query tabs with a file: the SQL as last read or written. */
  savedSql: string | null;
}

function tabFields() {
  return { changes: [], run: null, pinnedResults: [] as PinnedQueryResult[], pane: "data" as TablePane, dataQuery: defaultTableQuery(), filterDraft: [], running: null, dataEdits: noEdits(), file: null, savedSql: null };
}

export const connections = signal<SavedConnection[]>([]);
const selectedConnectionId = signal<string | null>(null);
export const selectedNodeId = signal<string | null>(null);
export const filter = signal("");
/** Filters the sidebar connection list by environment tag (`"all"` shows every connection). */
export const envFilter = signal<"all" | ConnectionEnvironment>("all");
/** Filters the sidebar connection list by custom group (`"all"` or `"__ungrouped__"` or group name). */
export const groupFilter = signal<string>("all");
/** User-pinned favorite tables/views persisted in local preferences. */
export const pinnedTables = signal<PinnedTable[]>([]);

export const connectionGroups = computed(() => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of connections()) {
    const g = c.group?.trim();
    if (g && !seen.has(g)) {
      seen.add(g);
      out.push(g);
    }
  }
  return out;
});

export function isPinnedTable(connectionId: string | null, schema: string, name: string): boolean {
  if (!connectionId) return false;
  return pinnedTables().some((p) => p.connectionId === connectionId && p.schema === schema && p.name === name);
}

async function persistPinnedTables(next: PinnedTable[]) {
  pinnedTables.set(next);
  await vault.setPreference("pinnedTables", JSON.stringify(next)).catch(() => null);
}

export async function togglePinTable(item: PinnedTable) {
  const cur = pinnedTables();
  const exists = cur.some(
    (p) => p.connectionId === item.connectionId && p.schema === item.schema && p.name === item.name,
  );
  const next = exists
    ? cur.filter((p) => !(p.connectionId === item.connectionId && p.schema === item.schema && p.name === item.name))
    : [item, ...cur];
  await persistPinnedTables(next);
  status.set(exists ? `已取消置顶「${item.name}」` : `已置顶收藏「${item.name}」`);
}
export const status = signal("");

/** The settings dialog (⌘,) is open. */
export const settingsOpen = signal(false);

/** The SQL snippets dialog is open. */
export const snippetsOpen = signal(false);

/** The Create Table wizard dialog is open for a schema. */
export const createTableDialog = signal<{ connectionId: string; schema: string } | null>(null);

/** The Global Search dialog (⌘K) searching schemas/columns/comments or cross-table data. */
export const globalSearchDialog = signal<{ connectionId?: string | null; schema?: string | null; mode?: "structure" | "data" } | null>(null);

/** Prompt shown when running SQL that contains `:name`, `$1`, or `?` bind parameters. */
export const sqlParamsPrompt = signal<SqlParamsPromptState | null>(null);

export { driverRevision } from "./live";

/** Bumped when table data may have changed under the open table tabs (a rollback): they read it again. */
export const tableDataRevision = signal(0);

/** The sidebar is folded away (`⌘B`) to give more room to wide tables and results. */
export const sidebarCollapsed = signal(false);

/** The result panel is folded down to its tab bar (⌘J). */
export const resultCollapsed = signal(false);
/** Which view of the run the result panel shows: `"result"`, `"message"`, or `"pin:<id>"`. */
export const resultPane = signal<string>("result");

/** Rows per page of a SELECT's result; 0 shows all of them (kept native, fetched as the grid scrolls). */
export const resultPageSize = signal(1000);

let nextTab = 1;
const firstTab: QueryTab = {
  id: `tab-${nextTab++}`,
  title: "查询 1",
  kind: "query",
  object: null,
  ...tabFields(),
  connectionId: null,
  sql: "",
};
export const tabs = signal<QueryTab[]>([firstTab]);
/** `null` once every tab is closed. */
export const activeTabId = signal<string | null>(firstTab.id);

export const activeTab = computed(() => tabs().find((t) => t.id === activeTabId()) ?? null);

/** The database engine kind of a saved connection, defaulting to `"oracle"`. */
export function connectionKindOf(connectionId: string | null | undefined): DatabaseKind {
  return (connectionId ? connections().find((c) => c.id === connectionId)?.config.kind : null) ?? "oracle";
}

export function connectionOf(connectionId: string | null | undefined): SavedConnection | null {
  return connectionId ? connections().find((c) => c.id === connectionId) ?? null : null;
}

/** Whether `connectionId` blocks all writes, deletes, imports, and DDL. */
export function isReadOnlyConnection(connectionId: string | null | undefined): boolean {
  const c = connectionOf(connectionId);
  return !!(c?.readOnly || (c?.config.kind === "sqlite" && c.config.readOnly));
}

/** Whether `connectionId` is tagged as a production environment. */
export function isProdConnection(connectionId: string | null | undefined): boolean {
  return connectionOf(connectionId)?.environment === "prod";
}

/** Per-tab SQL signals so typing in the editor never replaces `tabs()` or rebuilds app chrome. */
type SqlSignal = { (): string; set(value: string): void };
const sqlSignals = new Map<string, SqlSignal>();
function sqlSignal(tabId: string, initial = ""): SqlSignal {
  let s = sqlSignals.get(tabId);
  if (!s) {
    s = signal<string>(initial);
    sqlSignals.set(tabId, s);
  }
  return s;
}

/** Reactive SQL text of `tabId` (subscribes only to that tab's buffer). */
export function tabSql(tabId: string): string {
  const existing = sqlSignals.get(tabId);
  if (existing) return existing();
  const initial = tabs().find((t) => t.id === tabId)?.sql ?? "";
  return sqlSignal(tabId, initial)();
}

let lastQueryTabId: string | null = null;
/**
 * The query tab the SQL editor and result grid show: the active one, or the
 * last active query tab while a table tab is up. The query view stays mounted
 * (hidden) under a table tab, so switching back rebuilds nothing.
 */
export const queryTab = computed(() => {
  const tab = activeTab();
  if (tab?.kind === "query") lastQueryTabId = tab.id;
  if (tab?.kind === "query" || !tab) return tab;
  return tabs().find((t) => t.id === lastQueryTabId) ?? null;
});
/** Live SQL text of the active query tab. */
export const activeQuerySql = computed(() => {
  const tab = queryTab();
  return tab ? sqlSignal(tab.id, tab.sql)() : "";
});
/** Whether the active query tab has non-whitespace SQL (flips only on empty <-> non-empty). */
export const hasActiveQuerySql = computed(() => activeQuerySql().trim().length > 0);
/** Shared single-pass lexer tokens & line starts for the active SQL tab. */
export const activeSqlTokens = computed(() => tokenize(activeQuerySql()));
export const activeSqlLineStarts = computed(() => computeLineStarts(activeQuerySql()));
/** Parsed statements (or Redis commands) of the active query tab. */
export const queryStatements = computed(() => {
  const tab = queryTab();
  if (tab && connectionKindOf(tab.connectionId) === "redis") {
    return splitRedisCommands(activeQuerySql());
  }
  return splitStatements(activeQuerySql(), activeSqlTokens());
});
/** Index of the statement containing the caret (shared by SqlEditor and QueryBar). */
export const activeStatementIndex = computed(() => {
  const list = queryStatements();
  if (list.length < 2) return 0;
  const offset = offsetOf(activeQuerySql(), cursor(), activeSqlLineStarts());
  let index = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i].start <= offset) index = i;
    else break;
  }
  return index;
});
/** Memoized completion/highlight catalog for the active query tab's connection. */
export const activeCatalog = computed(() => catalogOf(queryTab()?.connectionId ?? null));
export const activeConnection = computed(
  () => connections().find((c) => c.id === activeTab()?.connectionId) ?? null,
);

// --- The sidebar tree: connections at the top, their objects under them. ---

export function connectionNodeId(connectionId: string) {
  return `conn:${connectionId}`;
}

/** The connection a tree node belongs to. */
export function connectionOfNode(nodeId: string): string | null {
  const match = /^conn:([^/]+)/.exec(nodeId);
  return match ? match[1] : null;
}

/** `schema` and `name` of a table or view node, else null. */
export function objectOfNode(nodeId: string): { schema: string; name: string; view: boolean } | null {
  const match = /\/([^/.]+)\.(table|view)\.(.+)$/.exec(nodeId);
  return match ? { schema: match[1], name: match[3], view: match[2] === "view" } : null;
}

/** `schema`, `kind`, and `name` of a programmable object node (procedure/function/package/sequence/trigger), else null. */
export function routineOfNode(nodeId: string): ProgrammableRef | null {
  const match = /\/([^/.]+)\.routine\.(PROCEDURE|FUNCTION|PACKAGE|SEQUENCE|TRIGGER)\.(.+)$/.exec(nodeId);
  return match ? { schema: match[1], kind: match[2] as ProgrammableKind, name: match[3] } : null;
}

/** The schema of a schema node (`conn:x/HR`), else null. */
export function schemaOfNode(nodeId: string): string | null {
  const match = /^conn:[^/]+\/([^/.]+)$/.exec(nodeId);
  return match ? match[1] : null;
}

/** The schema of a folder of tables (`conn:x/HR.tables`), else null. */
export function schemaOfTablesNode(nodeId: string): string | null {
  const match = /^conn:[^/]+\/([^/.]+)\.tables$/.exec(nodeId);
  return match ? match[1] : null;
}

/** The Redis logical database index of a sidebar node (`conn:x/redis.db.0`), else null. */
export function redisDbOfNode(nodeId: string): number | null {
  const match = /^conn:[^/]+\/redis\.db\.(\d+)$/.exec(nodeId);
  return match ? Number(match[1]) : null;
}

/** A row that says what a folder is waiting for (or, `__schemas`, that schemas are hidden). */
export const isHintNode = (nodeId: string) => nodeId.endsWith("/__hint") || nodeId.endsWith("/__schemas");
export const isHiddenSchemasNode = (nodeId: string) => nodeId.endsWith("/__schemas");

/** The schemas a connection's tree shows: those chosen, else the user's own (else all, when it has none). */
export function visibleSchemas(connection: SavedConnection, all: string[]): string[] {
  if (connection.schemas) return all.filter((s) => connection.schemas!.includes(s));
  const own = defaultSchemaOf(connection);
  if (all.includes(own)) return [own];
  if (connection.config.kind === "mongodb") {
    const biz = all.filter((s) => s !== "admin" && s !== "config" && s !== "local");
    if (biz.length > 0) return biz;
  }
  return all;
}

/** Shows `schemas` in the tree for `connectionId`, saved with the connection. */
export async function setVisibleSchemas(connectionId: string, schemas: string[]) {
  const conn = connections().find((c) => c.id === connectionId);
  connections.set(connections().map((c) => (c.id === connectionId ? { ...c, schemas } : c)));
  if (conn?.config.kind !== "redis") {
    for (const schema of schemas) void loadSchemaObjects(connectionId, schema);
  }
  await persistConnections();
}

/** The connection whose shown schemas are being chosen. */
export const schemaPicker = signal<string | null>(null);

/** A connection's loaded schemas and objects. */
function liveChildren(connection: SavedConnection, query: string): ObjectNode[] {
  const base = connectionNodeId(connection.id);
  const hint = (id: string, label: string): ObjectNode[] => [{ id: `${id}/__hint`, label }];
  const session = sessions()[connection.id];
  if (!session) return hint(base, "未连接 · 展开或双击以连接");
  if (session.state === "connecting") return hint(base, session.installing ? `正在下载安装 ${session.installing} 驱动…` : "正在连接…");
  if (session.state === "error") return hint(base, `连接失败：${session.message}`);
  const list = schemaLists()[connection.id];
  if (!list || list.state === "loading") {
    return hint(base, connection.config.kind === "redis" || connection.config.kind === "mongodb" ? "正在读取数据库…" : "正在读取模式…");
  }
  if (list.state === "error") return hint(base, list.message);
  if (connection.config.kind === "redis") {
    const ksLoaded = redisKeyspaces()[connection.id];
    const stats = ksLoaded?.state === "ready" ? ksLoaded.value : list.value.map((name, idx) => ({ db: Number(name.replace(/^db/i, "")) || idx, name, keys: 0, expires: 0, avgTtl: 0 }));
    const ownDb = connection.config.database ?? 0;
    const chosenSet = connection.schemas ? new Set(connection.schemas) : null;
    const shownStats = chosenSet
      ? stats.filter((s) => chosenSet.has(s.name))
      : stats.filter((s) => s.db === ownDb || s.keys > 0);
    const filtered = shownStats.filter((s) => !query || s.name.toLowerCase().includes(query));
    const hidden = stats.length - shownStats.length;
    const more: ObjectNode[] = hidden > 0 ? [{ id: `${base}/__schemas`, label: `另有 ${hidden} 个空库未显示 · 点击选择` }] : [];
    return [
      ...filtered.map((s) => ({
        id: `${base}/redis.db.${s.db}`,
        label: s.keys > 0 ? `${s.name} (${s.keys} 键)` : s.name,
      })),
      ...more,
    ];
  }
  const own = defaultSchemaOf(connection);
  const shown = visibleSchemas(connection, list.value);
  // The user's own schema first: it is where their tables are.
  const schemas = [...shown].sort((a, b) => (a === own ? -1 : b === own ? 1 : a.localeCompare(b)));
  const isMongo = connection.config.kind === "mongodb";
  const hidden = list.value.length - shown.length;
  const more: ObjectNode[] = hidden
    ? [{ id: `${base}/__schemas`, label: isMongo ? `另有 ${hidden} 个库未显示 · 点击选择` : `另有 ${hidden} 个模式未显示 · 点击选择` }]
    : [];
  return [...schemas.map((schema) => {
    const id = `${base}/${schema}`;
    const objects = schemaObjects()[`${connection.id}/${schema}`];
    if (!objects || objects.state !== "ready") {
      return { id, label: schema, children: hint(id, objects?.state === "error" ? objects.message : "加载中…") };
    }
    const keep = (name: string) => !query || name.toLowerCase().includes(query);
    const leaves = (kind: "table" | "view", names: string[]) =>
      names.filter(keep).map((name) => ({ id: `${base}/${schema}.${kind}.${name}`, label: name }));
    const tables = leaves("table", objects.value.tables);
    const views = leaves("view", objects.value.views);
    const routineFolders: ObjectNode[] = [];
    const routines = schemaRoutineCache()[`${connection.id}/${schema}.*`];
    if (routines?.state === "ready" && routines.value.length > 0) {
      const byKind = new Map<ProgrammableKind, string[]>();
      for (const obj of routines.value) {
        const k = obj.kind.toUpperCase() as ProgrammableKind;
        if (!(k in PROGRAMMABLE_KIND_LABELS)) continue;
        const arr = byKind.get(k) ?? [];
        if (!arr.includes(obj.name)) arr.push(obj.name);
        byKind.set(k, arr);
      }
      for (const k of PROGRAMMABLE_ORDER) {
        const listForKind = (byKind.get(k) ?? []).filter(keep);
        if (listForKind.length === 0) continue;
        routineFolders.push({
          id: `${base}/${schema}.routines.${k}`,
          label: `${PROGRAMMABLE_KIND_LABELS[k]} (${listForKind.length})`,
          children: listForKind.map((name) => ({ id: `${base}/${schema}.routine.${k}.${name}`, label: name })),
        });
      }
    }
    return {
      id,
      label: schema,
      children: [
        { id: `${base}/${schema}.tables`, label: `${isMongo ? "集合" : "表"} (${tables.length})`, children: tables },
        { id: `${base}/${schema}.views`, label: `视图 (${views.length})`, children: views },
        ...routineFolders,
      ],
    };
  }), ...more];
}

export const sidebarTree = computed<ObjectNode[]>(() => {
  const query = filter().trim().toLowerCase();
  const env = envFilter();
  const grp = groupFilter();
  let visible = env === "all" ? connections() : connections().filter((c) => c.environment === env);
  if (grp === "__ungrouped__") visible = visible.filter((c) => !c.group?.trim());
  else if (grp !== "all") visible = visible.filter((c) => c.group?.trim() === grp);
  // Keep grouped connections clustered cleanly when viewing all connections.
  if (grp === "all" && visible.some((c) => c.group?.trim())) {
    visible = [...visible].sort((a, b) => (a.group?.trim() || "\uffff").localeCompare(b.group?.trim() || "\uffff"));
  }
  return visible.map((connection) => ({
    id: connectionNodeId(connection.id),
    label: connection.name,
    children: liveChildren(connection, query),
  }));
});

/** Every table, view, and loaded programmable object, iterated directly from caches without building tree nodes. */
export const openableObjects = computed(() => {
  const out: { id: string; label: string; group: string; view: boolean; routineKind?: ProgrammableKind }[] = [];
  const lists = schemaLists();
  const objs = schemaObjects();
  const routineMap = schemaRoutineCache();
  for (const connection of connections()) {
    const list = lists[connection.id];
    if (!list || list.state !== "ready") continue;
    const base = connectionNodeId(connection.id);
    for (const schema of visibleSchemas(connection, list.value)) {
      const loaded = objs[`${connection.id}/${schema}`];
      if (!loaded || loaded.state !== "ready") continue;
      const group = `${connection.name} · ${schema}`;
      for (const name of loaded.value.tables) out.push({ id: `${base}/${schema}.table.${name}`, label: name, group, view: false });
      for (const name of loaded.value.views) out.push({ id: `${base}/${schema}.view.${name}`, label: name, group, view: true });
      const routines = routineMap[`${connection.id}/${schema}.*`];
      if (routines?.state === "ready") {
        for (const r of routines.value) {
          const k = r.kind.toUpperCase() as ProgrammableKind;
          if (!(k in PROGRAMMABLE_KIND_LABELS)) continue;
          out.push({ id: `${base}/${schema}.routine.${k}.${r.name}`, label: r.name, group, view: false, routineKind: k });
        }
      }
    }
  }
  return out;
});

/** Whether the quick-open palette shows. */
export const quickOpen = signal(false);
/** The export dialog: a schema's objects, those of `tables` checked (all when absent). */
export const exportDialog = signal<{ connectionId: string; schema: string; tables?: string[] } | null>(null);

/** The 导入数据 dialog for a table, when open. */
export const importDialog = signal<{ connectionId: string; schema: string; table: string } | null>(null);
/** ⌘Y: the query history panel. */
export const historyOpen = signal(false);

export function selectNode(nodeId: string) {
  selectedNodeId.set(nodeId);
  const connectionId = connectionOfNode(nodeId);
  if (connectionId) selectedConnectionId.set(connectionId);
}

// --- Connections ---

/** Writes the connections to the vault's file. */
function persistConnections() {
  const saved = connections().map(({ id, name, config, schemas, environment, group, readOnly, tunnel }) => ({
    id,
    name,
    config,
    ...(schemas ? { schemas } : {}),
    ...(environment ? { environment } : {}),
    ...(group?.trim() ? { group: group.trim() } : {}),
    ...(readOnly ? { readOnly } : {}),
    ...(tunnel?.enabled ? { tunnel } : {}),
  }));
  return vault.saveConnections(saved);
}

/**
 * After a driver changed (updated, set up anew, turned off, removed), its old
 * process and the connections opened through it are gone: forget them, so
 * they open again through the driver as it is now.
 */
export async function forgetSessionsOf(kinds: DatabaseKind[]) {
  if (!kinds.length) return;
  const ended = connections().filter((c) => kinds.includes(c.config.kind) && sessions()[c.id]);
  await Promise.all(ended.map((c) => closeSession(c.id)));
}

/** Adds the connections saved by earlier launches. */
export async function loadSavedConnections() {
  try {
    const saved = await vault.listConnections();
    if (saved.length) {
      connections.set([...saved, ...connections().filter((c) => !saved.some((s) => s.id === c.id))]);
      selectNode(connectionNodeId(saved[0].id));
      // The untouched first tab runs against the first saved connection.
      const first = tabs()[0];
      if (first && !first.connectionId && !first.sql && !first.run) updateTab(first.id, { connectionId: saved[0].id });
    }
    const rawPinned = await vault.getPreference("pinnedTables").catch(() => null);
    if (rawPinned) {
      try {
        const parsed = JSON.parse(rawPinned);
        if (Array.isArray(parsed)) {
          pinnedTables.set(
            parsed.filter(
              (p): p is PinnedTable =>
                p && typeof p.connectionId === "string" && typeof p.schema === "string" && typeof p.name === "string",
            ),
          );
        }
      } catch {
        // Ignore corrupt preference JSON cleanly.
      }
    }
    await restoreWorkspace();
  } catch (error) {
    status.set(`读取已保存的连接失败：${errorText(error)}`);
  }
}

/** Saves a connection (a new one gets an id that stays unique across launches); returns its id. */
export async function saveConnection(connection: Omit<SavedConnection, "id"> & { id?: string }): Promise<string> {
  const id = connection.id ?? `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const existing = connections().find((c) => c.id === id);
  const schemas = connection.schemas ?? existing?.schemas;
  const trimmedGroup = connection.group?.trim();
  const entry: SavedConnection = {
    id,
    name: connection.name,
    config: connection.config,
    ...(schemas ? { schemas } : {}),
    ...(connection.environment ? { environment: connection.environment } : {}),
    ...(trimmedGroup ? { group: trimmedGroup } : {}),
    ...(connection.readOnly ? { readOnly: true } : {}),
    ...(connection.tunnel?.enabled ? { tunnel: connection.tunnel } : {}),
  };
  if (existing) {
    connections.set(connections().map((c) => (c.id === id ? entry : c)));
    // Another host, tunnel or user means another session.
    if (
      JSON.stringify(existing.config) !== JSON.stringify(entry.config) ||
      JSON.stringify(existing.tunnel ?? null) !== JSON.stringify(entry.tunnel ?? null)
    ) {
      await closeSession(id);
    }
  } else {
    connections.set([entry, ...connections()]);
    selectNode(connectionNodeId(id));
  }
  await persistConnections();
  return id;
}

/** Clones an existing saved connection (without its password) and opens it for quick edits. */
export async function duplicateConnection(id: string): Promise<string | null> {
  const orig = connections().find((c) => c.id === id);
  if (!orig) return null;
  const newId = await saveConnection({
    name: `${orig.name}（副本）`,
    config: JSON.parse(JSON.stringify(orig.config)),
    ...(orig.schemas ? { schemas: [...orig.schemas] } : {}),
    ...(orig.environment ? { environment: orig.environment } : {}),
    ...(orig.group ? { group: orig.group } : {}),
    ...(orig.readOnly ? { readOnly: true } : {}),
    ...(orig.tunnel?.enabled ? { tunnel: { ...orig.tunnel } } : {}),
  });
  const created = connections().find((c) => c.id === newId);
  if (created) connectionDialog.set({ editing: created });
  status.set(`已复制连接「${orig.name}」`);
  return newId;
}

export async function deleteConnection(id: string) {
  const rest = connections().filter((c) => c.id !== id);
  connections.set(rest);
  await closeSession(id);
  await persistConnections();
  await vault.deletePassword(id);
  const keptPinned = pinnedTables().filter((p) => p.connectionId !== id);
  if (keptPinned.length !== pinnedTables().length) await persistPinnedTables(keptPinned);
  tabs.set(tabs().map((t) => (t.connectionId === id ? { ...t, connectionId: null } : t)));
  if (selectedConnectionId() === id) {
    selectedConnectionId.set(rest[0]?.id ?? null);
    selectedNodeId.set(rest[0] ? connectionNodeId(rest[0].id) : null);
  }
}

// --- Query tabs ---

export function updateTab(id: string, change: Partial<QueryTab>) {
  if ("sql" in change && change.sql !== undefined) sqlSignal(id, change.sql).set(change.sql);
  tabs.set(tabs().map((t) => (t.id === id ? { ...t, ...change } : t)));
  if ("sql" in change || "title" in change || "connectionId" in change || "file" in change) scheduleWorkspaceSave();
}

export function newQueryTab(sql = "", title?: string, connectionId?: string | null, redisDb?: number) {
  const id = `tab-${nextTab}`;
  const resolvedConn = connectionId !== undefined ? connectionId : selectedConnectionId();
  const conn = connectionOf(resolvedConn);
  const defaultRedisDb = conn?.config.kind === "redis" ? (redisDb ?? conn.config.database ?? 0) : undefined;
  const tab: QueryTab = {
    id,
    kind: "query",
    object: null,
    ...tabFields(),
    title:
      title ??
      (conn?.config.kind === "redis"
        ? `Redis db${defaultRedisDb ?? 0}`
        : conn?.config.kind === "mongodb"
          ? `MongoDB ${conn.config.database?.trim() || "终端"}`
          : `查询 ${nextTab}`),
    connectionId: resolvedConn,
    ...(defaultRedisDb !== undefined ? { redisDb: defaultRedisDb } : {}),
    sql,
  };
  nextTab++;
  sqlSignal(id, sql).set(sql);
  tabs.set([...tabs(), tab]);
  activeTabId.set(id);
  scheduleWorkspaceSave();
}

/** Opens (or focuses) the dedicated Redis Key Browser tab for `connectionId` and logical database `db`. */
export function openRedisDb(connectionId: string, db: number) {
  const existing = tabs().find(
    (t) => t.kind === "redis" && t.connectionId === connectionId && t.redis?.db === db,
  );
  if (existing) {
    activeTabId.set(existing.id);
    return;
  }
  const id = `tab-${nextTab++}`;
  tabs.set([
    ...tabs(),
    { id, kind: "redis", object: null, redis: { db }, ...tabFields(), title: `db${db}`, connectionId, sql: "" },
  ]);
  activeTabId.set(id);
}

/** Opens (or focuses) the dedicated MongoDB collection browser tab. */
export function openMongoCollection(connectionId: string, db: string, collection: string, view = false) {
  const existing = tabs().find(
    (t) =>
      t.kind === "mongo" &&
      t.connectionId === connectionId &&
      t.mongo?.db === db &&
      t.mongo?.collection === collection,
  );
  if (existing) {
    activeTabId.set(existing.id);
    return;
  }
  const id = `tab-${nextTab++}`;
  tabs.set([
    ...tabs(),
    {
      id,
      kind: "mongo",
      object: null,
      mongo: { db, collection, view },
      ...tabFields(),
      title: collection,
      connectionId,
      sql: "",
    },
  ]);
  activeTabId.set(id);
}

/** Opens a tab that selects from the table or view of `nodeId`. */
export function openObject(nodeId: string) {
  const object = objectOfNode(nodeId);
  if (!object) return;
  const connId = connectionOfNode(nodeId);
  if (connectionKindOf(connId) === "mongodb") {
    newQueryTab(`use ${object.schema};\ndb.${object.name}.find({})`, `${object.name} 终端`, connId);
    return;
  }
  newQueryTab(`SELECT *\nFROM ${qualifyTable(object.schema, object.name, connectionKindOf(connId))}`, `${object.name} 查询`, connId);
}

/** Opens (or brings back) the tab of the table or view of `nodeId`, on `pane`. */
export function openTable(nodeId: string, pane: TablePane = "data") {
  const object = objectOfNode(nodeId);
  if (object) openTableOf(connectionOfNode(nodeId), object, pane);
}

/** Opens (or brings back) the tab of `object` on `connectionId`, on `pane`. */
export function openTableOf(connectionId: string | null, object: TableRef, pane: TablePane = "data") {
  if (connectionId && connectionKindOf(connectionId) === "mongodb") {
    openMongoCollection(connectionId, object.schema, object.name, object.view);
    return;
  }
  const existing = tabs().find(
    (t) =>
      t.kind === "table" &&
      t.connectionId === connectionId &&
      t.object?.schema === object.schema &&
      t.object?.name === object.name,
  );
  if (existing) {
    updateTab(existing.id, { pane });
    activeTabId.set(existing.id);
    return;
  }
  const id = `tab-${nextTab++}`;
  tabs.set([...tabs(), { id, kind: "table", object, ...tabFields(), pane, title: object.name, connectionId, sql: "" }]);
  activeTabId.set(id);
  if (connectionId) void ensureColumns(connectionId, object.schema, object.name);
}

/** Opens a table tab and immediately filters it by `filters` (used by Foreign Key jump). */
export function openTableFiltered(connectionId: string | null, object: TableRef, filters: Filter[]) {
  openTableOf(connectionId, object, "data");
  const target = tabs().find(
    (t) =>
      t.kind === "table" &&
      t.connectionId === connectionId &&
      t.object?.schema === object.schema &&
      t.object?.name === object.name,
  );
  if (!target) return;
  updateTab(target.id, {
    pane: "data",
    filterDraft: filters,
    dataQuery: { ...defaultTableQuery(), filters, page: 0 },
  });
}

/** Opens a table tab and immediately filters it by a raw SQL `WHERE` clause (used by Global Data Search). */
export function openTableWhere(connectionId: string | null, object: TableRef, where: string) {
  openTableOf(connectionId, object, "data");
  const target = tabs().find(
    (t) =>
      t.kind === "table" &&
      t.connectionId === connectionId &&
      t.object?.schema === object.schema &&
      t.object?.name === object.name,
  );
  if (!target) return;
  updateTab(target.id, {
    pane: "data",
    filterDraft: [],
    dataQuery: { ...defaultTableQuery(), where, page: 0 },
  });
}

/** Opens (or focuses) a read-only source/DDL tab for a programmable object (procedure, function, package, sequence, trigger). */
export function openRoutine(nodeId: string) {
  const routine = routineOfNode(nodeId);
  if (routine) openRoutineOf(connectionOfNode(nodeId), routine);
}

export function openRoutineOf(connectionId: string | null, routine: ProgrammableRef) {
  const existing = tabs().find(
    (t) =>
      t.kind === "object" &&
      t.connectionId === connectionId &&
      t.routine?.schema === routine.schema &&
      t.routine?.kind === routine.kind &&
      t.routine?.name === routine.name,
  );
  if (existing) {
    activeTabId.set(existing.id);
    return;
  }
  const id = `tab-${nextTab++}`;
  tabs.set([...tabs(), { id, kind: "object", object: null, routine, ...tabFields(), title: routine.name, connectionId, sql: "" }]);
  activeTabId.set(id);
}

let nextPinId = 1;
/** Snapshots `result` onto the active query tab so subsequent re-runs keep it for side-by-side comparison. */
export function pinQueryResult(tabId: string, sql: string, result: QueryResult) {
  const target = tabs().find((t) => t.id === tabId && t.kind === "query");
  if (!target) return;
  const seq = nextPinId++;
  const rows = result.totalRows ?? result.rows.length;
  const pin: PinnedQueryResult = {
    id: `p-${seq}`,
    label: `固定 ${target.pinnedResults.length + 1} (${rows} 行 · ${result.elapsedMs}ms)`,
    sql,
    result,
    pinnedAt: Date.now(),
  };
  updateTab(tabId, { pinnedResults: [...target.pinnedResults, pin] });
  resultPane.set(`pin:${pin.id}`);
  status.set(`已固定结果快照「${pin.label}」，重新执行 SQL 后可切页对比`);
}

/** Removes a pinned result snapshot from `tabId` and releases its native handle if no longer referenced. */
export function unpinQueryResult(tabId: string, pinId: string) {
  const target = tabs().find((t) => t.id === tabId);
  if (!target) return;
  const removed = target.pinnedResults.find((p) => p.id === pinId);
  const next = target.pinnedResults.filter((p) => p.id !== pinId);
  updateTab(tabId, { pinnedResults: next });
  if (resultPane() === `pin:${pinId}`) resultPane.set("result");
  const qid = removed?.result.queryId;
  if (qid && removed.result.totalRows != null && removed.result.totalRows > removed.result.rows.length) {
    const stillUsed =
      target.run?.result?.queryId === qid ||
      (target.run?.results?.some((r) => r.result.queryId === qid) ?? false) ||
      next.some((p) => p.result.queryId === qid);
    if (!stillUsed) native.releaseResult(qid);
  }
}

/** Runs an optional tool extension command in either a tab (`display: "tab"`) or modal dialog (`display: "dialog"`). */
export function openExtension(invocation: ExtensionInvocation) {
  if (invocation.command.display !== "tab") {
    extensionDialog.set(invocation);
    return;
  }
  const existing = tabs().find(
    (t) =>
      t.kind === "extension" &&
      t.extension?.extension.id === invocation.extension.id &&
      t.extension?.command.id === invocation.command.id &&
      t.connectionId === invocation.connectionId &&
      (t.extension?.schema ?? null) === (invocation.schema ?? null) &&
      (t.extension?.table ?? null) === (invocation.table ?? null),
  );
  if (existing) {
    if (invocation.command.slot !== "query") {
      activeTabId.set(existing.id);
      return;
    }
    tabs.set(tabs().filter((t) => t.id !== existing.id));
  }
  const id = `tab-${nextTab++}`;
  const scope = invocation.table ?? invocation.schema ?? "";
  const title = scope ? `${scope} · ${invocation.extension.name}` : invocation.command.label.replace(/…$/, "");
  tabs.set([
    ...tabs(),
    { id, kind: "extension", object: null, extension: invocation, ...tabFields(), title, connectionId: invocation.connectionId, sql: "" },
  ]);
  activeTabId.set(id);
}

export function openTableStructure(nodeId: string) {
  openTable(nodeId, "columns");
}

export function setTablePane(tabId: string, pane: TablePane) {
  updateTab(tabId, { pane });
}

export function setTableQuery(tabId: string, dataQuery: TableQuery) {
  updateTab(tabId, { dataQuery });
}

export function setDataEdits(tabId: string, dataEdits: DataEdits) {
  updateTab(tabId, { dataEdits });
}

/** Unsaved work a tab would lose on closing: staged columns, row edits, a changed file. */
export function unsavedCount(tab: QueryTab): number {
  return tab.changes.length + editCount(tab.dataEdits).total + (fileChanged(tab) ? 1 : 0);
}

/** A query tab whose SQL differs from its file's. */
export function fileChanged(tab: QueryTab): boolean {
  return tab.file != null && sqlSignal(tab.id, tab.sql)() !== tab.savedSql;
}

export function setFilterDraft(tabId: string, filterDraft: Filter[]) {
  updateTab(tabId, { filterDraft });
}

/** The columns of a table tab's table, as read from the database. */
export function tableColumns(tab: QueryTab): ColumnInfo[] {
  if (!tab.object) return [];
  const loaded = cachedColumns(tab.connectionId, tab.object.schema, tab.object.name);
  return loaded?.state === "ready" ? loaded.value : [];
}

/** Why a table tab has no columns yet: read, or failed; `null` once they are there. */
export function tableColumnsState(tab: QueryTab): { loading: true } | { error: string } | null {
  if (!tab.object) return null;
  const loaded = cachedColumns(tab.connectionId, tab.object.schema, tab.object.name);
  if (!loaded || loaded.state === "loading") return { loading: true };
  return loaded.state === "error" ? { error: loaded.message } : null;
}

/** The column a change is about, by its name in the database (an added one by its new name). */
const changedName = (change: StructureChange) =>
  change.kind === "add" ? storedName(change.column.name) : change.original.name;

/**
 * Stages a change, replacing the staged change of the same column: editing a
 * column twice keeps one modification, dropping it forgets its modification,
 * and a modification that changes nothing is no change.
 */
function releaseTabResults(tab: QueryTab | undefined) {
  if (!tab) return;
  if (tab.running && tab.connectionId) void cancel(tab.connectionId, tab.running).catch(() => null);
  const ids = new Set<string>();
  const run = tab.run;
  if (run?.result?.queryId) ids.add(run.result.queryId);
  for (const item of run?.results ?? []) if (item.result.queryId) ids.add(item.result.queryId);
  for (const pin of tab.pinnedResults) if (pin.result.queryId) ids.add(pin.result.queryId);
  for (const qid of ids) native.releaseResult(qid);
}

export function stageChange(tabId: string, change: StructureChange, replacing?: StructureChange) {
  const tab = tabs().find((t) => t.id === tabId);
  if (!tab) return;
  const dialect = connectionKindOf(tab.connectionId);
  const name = replacing ? changedName(replacing) : changedName(change);
  const kept = tab.changes.filter((c) => c !== replacing && !(c.kind !== "add" && change.kind !== "add" && c.original.name === name));
  const noop = change.kind === "modify" && !Object.values(modifiedParts(change.original, change.column, dialect)).some(Boolean);
  updateTab(tabId, { changes: noop ? kept : [...kept, change] });
}

export function unstageChange(tabId: string, change: StructureChange) {
  const tab = tabs().find((t) => t.id === tabId);
  if (tab) updateTab(tabId, { changes: tab.changes.filter((c) => c !== change) });
}

export function clearChanges(tabId: string) {
  updateTab(tabId, { changes: [] });
}

export function closeTab(id: string) {
  const list = tabs();
  const index = list.findIndex((t) => t.id === id);
  if (index < 0) return;
  releaseTabResults(list[index]);
  const rest = list.filter((t) => t.id !== id);
  sqlSignals.delete(id);
  tabs.set(rest);
  if (activeTabId() === id) {
    const next = rest[Math.min(index, rest.length - 1)];
    activeTabId.set(next?.id ?? null);
  }
  scheduleWorkspaceSave();
}

export function closeOtherTabs(id: string) {
  closeTabsWhere((t) => t.id !== id, id);
}

export function closeTabsAfter(id: string) {
  const idx = tabs().findIndex((x) => x.id === id);
  if (idx < 0) return;
  closeTabsWhere((_, i) => i > idx, id);
}

function closeTabsWhere(close: (tab: QueryTab, index: number, list: QueryTab[]) => boolean, keep: string) {
  const list = tabs();
  const kept = list.filter((t, i) => !close(t, i, list) || unsavedCount(t) > 0);
  const keptIds = new Set(kept.map((t) => t.id));
  for (const t of list) {
    if (!keptIds.has(t.id)) {
      releaseTabResults(t);
      sqlSignals.delete(t.id);
    }
  }
  const held = kept.filter((t) => unsavedCount(t) > 0 && close(t, list.indexOf(t), list)).length;
  tabs.set(kept);
  if (!kept.some((t) => t.id === activeTabId())) activeTabId.set(keep);
  if (held) status.set(`${held} 个标签有未保存的修改，没有关闭`);
  scheduleWorkspaceSave();
}

export function setTabConnection(tabId: string, connectionId: string) {
  releaseTabResults(tabs().find((t) => t.id === tabId));
  const conn = connectionOf(connectionId);
  const redisDb = conn?.config.kind === "redis" ? (conn.config.database ?? 0) : undefined;
  updateTab(tabId, { connectionId, redisDb, running: null, run: null, pinnedResults: [] });
}

export function setActiveSql(sql: string) {
  const tab = activeTab();
  if (!tab) return;
  // Mutate the cached string field for imperative callers while signaling only
  // this tab's SQL buffer, so typing never rebuilds the tab bar or toolbar.
  tab.sql = sql;
  sqlSignal(tab.id, sql).set(sql);
  scheduleWorkspaceSave();
}

/** What the editor completes: the objects read from the database so far. */
export function catalogOf(connectionId: string | null): Catalog {
  const connection = connections().find((c) => c.id === connectionId);
  if (connection) {
    const list = schemaLists()[connection.id];
    const names = list?.state === "ready" ? list.value : [];
    return {
      defaultSchema: defaultSchemaOf(connection) || null,
      schemas: names,
      tables: names.flatMap((schema) => {
        const objects = schemaObjects()[`${connection.id}/${schema}`];
        if (objects?.state !== "ready") return [];
        return [
          ...objects.value.tables.map((name) => ({ schema, name, view: false })),
          ...objects.value.views.map((name) => ({ schema, name, view: true })),
        ];
      }),
      columns: (schema, table) => {
        const loaded = cachedColumns(connection.id, schema, table);
        return loaded?.state === "ready" ? loaded.value : [];
      },
      foreignKeys: (schema, table) => {
        const loaded = cachedDetails(connection.id, schema, table);
        return loaded?.state === "ready" ? loaded.value.constraints.filter((c) => c.kind === "foreignKey") : [];
      },
      routines: names.flatMap((schema) => {
        const loaded = schemaRoutineCache()[`${connection.id}/${schema}.*`];
        return loaded?.state === "ready" ? loaded.value.map((o) => ({ schema, kind: o.kind, name: o.name })) : [];
      }),
    };
  }
  return { defaultSchema: null, schemas: [], tables: [], columns: () => [] };
}

/**
 * The statements ⌘↵ runs: those of the selected text, else the statement the
 * caret is in. More than one run as a script.
 */
export function statementsToRun(tab: QueryTab): string[] {
  const isRedis = connectionKindOf(tab.connectionId) === "redis";
  const selection = editorSelection();
  if (selection) {
    const from = offsetOf(tab.sql, selection.start);
    const to = offsetOf(tab.sql, selection.end);
    const slice = tab.sql.slice(Math.min(from, to), Math.max(from, to));
    const statements = isRedis ? splitRedisCommands(slice) : splitStatements(slice);
    if (statements.length) return statements.map((s) => s.text);
  }
  const at = isRedis
    ? redisCommandAt(tab.sql, offsetOf(tab.sql, cursor()))
    : statementAt(tab.sql, offsetOf(tab.sql, cursor()));
  return at ? [at.text] : [];
}

// --- UI state shared by the toolbar, shortcuts and context menus ---

/** Asks for the password of a connection with no saved password (or a refused one). */
export const passwordPrompt = signal<{ connection: SavedConnection; message: string | null; done: (connected: boolean) => void } | null>(null);

/** The connection dialog: `editing` null adds a connection. */
export const connectionDialog = signal<{ editing: SavedConnection | null } | null>(null);

/** The editor's caret, from 0. */
export const cursor = signal<{ line: number; column: number }>({ line: 0, column: 0 });

/** The editor's selected text range, `null` while it is only a caret. */
export const editorSelection = signal<{ start: { line: number; column: number }; end: { line: number; column: number } } | null>(null);

/** True while any global modal dialog/sheet is open; view-level shortcuts must yield. */
export const hasOpenModal = computed(
  () =>
    !!(
      connectionDialog() ||
      quickOpen() ||
      globalSearchDialog() ||
      historyOpen() ||
      snippetsOpen() ||
      createTableDialog() ||
      extensionDialog() ||
      exportDialog() ||
      importDialog() ||
      settingsOpen() ||
      schemaPicker() ||
      passwordPrompt() ||
      sqlParamsPrompt()
    ),
);
