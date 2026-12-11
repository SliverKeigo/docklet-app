// Persists and restores open SQL query tabs across launches in `docklet.db`.
import { vault } from "./native";
import { activeTabId, connections, newQueryTab, tabs, tabSql, updateTab } from "./store";

const PREF_KEY = "workspace";
const MAX_TABS = 20;
const MAX_SQL_LEN = 512_000;

export interface SavedQueryTab {
  title: string;
  connectionId: string | null;
  sql: string;
  file?: { path: string; name: string } | null;
  dirty?: boolean;
}

export interface WorkspaceSnapshot {
  tabs: SavedQueryTab[];
  activeIndex: number;
}

let restored = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

/** Collects the current open query tabs into a compact serializable snapshot. */
export function buildWorkspaceSnapshot(): WorkspaceSnapshot {
  const queryTabs = tabs().filter((t) => t.kind === "query").slice(0, MAX_TABS);
  const activeId = activeTabId();
  const activeIndex = Math.max(0, queryTabs.findIndex((t) => t.id === activeId));
  return {
    tabs: queryTabs.map((t) => {
      const sql = tabSql(t.id);
      return {
        title: t.title,
        connectionId: t.connectionId,
        sql: sql.length <= MAX_SQL_LEN ? sql : sql.slice(0, MAX_SQL_LEN),
        ...(t.file ? { file: t.file, ...(t.savedSql != null && t.savedSql !== sql ? { dirty: true } : {}) } : {}),
      };
    }),
    activeIndex,
  };
}

/** Debounced save of open query tabs to `docklet.db`. */
export function scheduleWorkspaceSave() {
  if (!restored) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void saveWorkspaceNow();
  }, 450);
}

/** Immediately writes the current workspace snapshot to `docklet.db`. */
export async function saveWorkspaceNow() {
  if (!restored) return;
  try {
    const snap = buildWorkspaceSnapshot();
    await vault.setPreference(PREF_KEY, JSON.stringify(snap));
  } catch {
    // Ignore when storage is unavailable (e.g. minimal test stubs).
  }
}

/** Restores previously open query tabs once after saved connections have loaded. */
export async function restoreWorkspace() {
  if (restored) return;
  try {
    const raw = await vault.getPreference(PREF_KEY);
    if (!raw) {
      restored = true;
      return;
    }
    const parsed = JSON.parse(raw) as Partial<WorkspaceSnapshot> | null;
    const saved = Array.isArray(parsed?.tabs) ? parsed!.tabs.filter((t) => t && typeof t.title === "string" && typeof t.sql === "string") : [];
    if (!saved.length) {
      restored = true;
      return;
    }
    // Only restore if the user has not already edited or opened tabs during startup.
    const current = tabs();
    if (current.length !== 1 || current[0].kind !== "query" || tabSql(current[0].id).trim() || current[0].run) {
      restored = true;
      return;
    }
    const knownConnIds = new Set(connections().map((c) => c.id));
    const fallbackConn = connections()[0]?.id ?? null;
    const first = current[0];
    const [head, ...tail] = saved.slice(0, MAX_TABS);
    const resolveConn = (id: string | null | undefined) => (id && knownConnIds.has(id) ? id : fallbackConn);

    updateTab(first.id, {
      title: head.title || first.title,
      connectionId: resolveConn(head.connectionId),
      sql: head.sql,
      file: head.file ?? null,
      savedSql: head.file ? (head.dirty ? "" : head.sql) : null,
    });
    const createdIds = [first.id];
    for (const item of tail) {
      newQueryTab(item.sql, item.title || undefined, resolveConn(item.connectionId));
      const latest = tabs().at(-1)!;
      if (item.file) updateTab(latest.id, { file: item.file, savedSql: item.dirty ? "" : item.sql });
      createdIds.push(latest.id);
    }
    const rawIdx = parsed?.activeIndex;
    const idx = typeof rawIdx === "number" && Number.isInteger(rawIdx) ? Math.min(createdIds.length - 1, Math.max(0, rawIdx)) : 0;
    activeTabId.set(createdIds[idx]);
  } catch {
    // Ignore corrupt snapshot.
  } finally {
    restored = true;
  }
}
