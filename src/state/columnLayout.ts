// Column visibility, left-pinning, and ordering state for data grids.
// Pure layout helpers work for both TableDataView (keyed by column name,
// persisted per table in `docklet.db`) and ResultGrid (keyed by original column
// index so duplicate JOIN column names stay distinct).
import { signal } from "nsh";
import type { Value } from "../types/database";
import { vault } from "./native";

export interface ColumnLayoutState {
  /** Column keys hidden by the user (always leaves >= 1 column visible). */
  hidden: string[];
  /** Column keys pinned to the left (never overlaps `hidden`). */
  pinned: string[];
  /** Explicit column key order; empty means original schema/query order. */
  order: string[];
}

export const EMPTY_COLUMN_LAYOUT: ColumnLayoutState = {
  hidden: [],
  pinned: [],
  order: [],
};

interface PersistedEntry extends ColumnLayoutState {
  updatedAt: number;
}

const PREF_KEY = "tableColumnLayouts";
const MAX_PERSISTED_TABLES = 200;

const persistedLayouts = signal<Record<string, PersistedEntry>>({});
let loaded = false;

/** Builds a stable cross-session key for a table's saved column layout. */
export function tableLayoutKey(connectionId: string, schema: string, table: string): string {
  return `${connectionId}::${schema}::${table}`;
}

/** Whether a layout matches the untouched schema default. */
export function isDefaultColumnLayout(layout: ColumnLayoutState): boolean {
  return layout.hidden.length === 0 && layout.pinned.length === 0 && layout.order.length === 0;
}

/** Resolves a complete, deduplicated column key order against `allKeys`. */
export function resolveColumnOrder(allKeys: string[], customOrder: string[]): string[] {
  if (!customOrder.length) return [...allKeys];
  const valid = new Set(allKeys);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of customOrder) {
    if (valid.has(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  for (const key of allKeys) {
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

function sameArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function normalizeOrder(allKeys: string[], nextOrder: string[]): string[] {
  const resolved = resolveColumnOrder(allKeys, nextOrder);
  return sameArray(resolved, allKeys) ? [] : resolved;
}

/**
 * Resolves original column indices to render in `<DataTable>`, respecting user
 * ordering, visibility, and pinning (pinned visible columns lead in their
 * relative order so `def` index matches left-to-right display order).
 * Always returns at least 1 index when `allKeys` is non-empty.
 */
export function resolveVisibleIndices(allKeys: string[], layout: ColumnLayoutState): number[] {
  if (!allKeys.length) return [];
  const indexByKey = new Map<string, number>();
  for (let i = 0; i < allKeys.length; i++) indexByKey.set(allKeys[i], i);

  const ordered = resolveColumnOrder(allKeys, layout.order);
  const hidden = new Set(layout.hidden);
  const pinned = new Set(layout.pinned);

  const visibleKeys = ordered.filter((k) => !hidden.has(k));
  const kept = visibleKeys.length ? visibleKeys : [ordered[0]];

  if (!pinned.size) return kept.map((k) => indexByKey.get(k)!);
  const lead = kept.filter((k) => pinned.has(k));
  const rest = kept.filter((k) => !pinned.has(k));
  return [...lead, ...rest].map((k) => indexByKey.get(k)!);
}

/** Toggles visibility of `key`, refusing to hide the last remaining visible column. */
export function toggleHideColumnKey(
  allKeys: string[],
  layout: ColumnLayoutState,
  key: string,
): { next: ColumnLayoutState; hiddenNow: boolean; blocked: boolean } {
  const isHidden = layout.hidden.includes(key);
  if (isHidden) {
    return {
      next: { ...layout, hidden: layout.hidden.filter((k) => k !== key) },
      hiddenNow: false,
      blocked: false,
    };
  }
  if (resolveVisibleIndices(allKeys, layout).length <= 1) {
    return { next: layout, hiddenNow: false, blocked: true };
  }
  return {
    next: {
      ...layout,
      hidden: [...layout.hidden, key],
      pinned: layout.pinned.filter((k) => k !== key),
    },
    hiddenNow: true,
    blocked: false,
  };
}

/** Toggles left-pinning of `key` (pinning a hidden column automatically makes it visible). */
export function togglePinColumnKey(
  layout: ColumnLayoutState,
  key: string,
): { next: ColumnLayoutState; pinnedNow: boolean } {
  if (layout.pinned.includes(key)) {
    return {
      next: { ...layout, pinned: layout.pinned.filter((k) => k !== key) },
      pinnedNow: false,
    };
  }
  return {
    next: {
      ...layout,
      hidden: layout.hidden.filter((k) => k !== key),
      pinned: [...layout.pinned, key],
    },
    pinnedNow: true,
  };
}

/** Moves `key` to `targetIndex` within the resolved column order. */
export function moveColumnKey(
  allKeys: string[],
  layout: ColumnLayoutState,
  key: string,
  targetIndex: number,
): ColumnLayoutState {
  const ordered = resolveColumnOrder(allKeys, layout.order);
  const from = ordered.indexOf(key);
  if (from < 0 || ordered.length < 2) return layout;
  const clamped = Math.max(0, Math.min(ordered.length - 1, targetIndex));
  if (from === clamped) return layout;
  ordered.splice(from, 1);
  ordered.splice(clamped, 0, key);
  return { ...layout, order: normalizeOrder(allKeys, ordered) };
}

/**
 * Applies a column drag-reorder reported by `<DataTable onColumnMove>` (`order`
 * contains keys like `"row"`, `"2"`, `"0"`, `"__fill"`). Visible columns take
 * their new relative order while hidden columns remain anchored in place.
 */
export function applyHeaderColumnMove(
  allKeys: string[],
  layout: ColumnLayoutState,
  headerKeys: string[],
): ColumnLayoutState {
  const movedVisibleKeys: string[] = [];
  const seen = new Set<string>();
  for (const raw of headerKeys) {
    if (!/^\d+$/.test(raw)) continue;
    const origIdx = Number(raw);
    const key = allKeys[origIdx];
    if (key !== undefined && !seen.has(key)) {
      seen.add(key);
      movedVisibleKeys.push(key);
    }
  }
  if (movedVisibleKeys.length < 2) return layout;

  const ordered = resolveColumnOrder(allKeys, layout.order);
  let cursor = 0;
  const nextOrdered = ordered.map((k) => (seen.has(k) ? movedVisibleKeys[cursor++] : k));
  const pinnedSet = new Set(layout.pinned);
  const nextPinned = nextOrdered.filter((k) => pinnedSet.has(k));
  return {
    ...layout,
    pinned: nextPinned,
    order: normalizeOrder(allKeys, nextOrdered),
  };
}

/** Shows only `keepKeys` (guaranteed to keep at least 1 column visible). */
export function showOnlyColumnKeys(
  allKeys: string[],
  layout: ColumnLayoutState,
  keepKeys: string[],
): ColumnLayoutState {
  if (!allKeys.length) return layout;
  const valid = new Set(allKeys);
  const keep = new Set(keepKeys.filter((k) => valid.has(k)));
  if (!keep.size) {
    const ordered = resolveColumnOrder(allKeys, layout.order);
    keep.add(ordered[0]);
  }
  const hidden = allKeys.filter((k) => !keep.has(k));
  return {
    ...layout,
    hidden,
    pinned: layout.pinned.filter((k) => keep.has(k)),
  };
}

/** Hides every key in `hideKeys`, preserving at least 1 visible column. */
export function hideColumnKeys(
  allKeys: string[],
  layout: ColumnLayoutState,
  hideKeys: string[],
): { next: ColumnLayoutState; hiddenAdded: number; keptFallback: boolean } {
  if (!allKeys.length || !hideKeys.length) {
    return { next: layout, hiddenAdded: 0, keptFallback: false };
  }
  const ordered = resolveColumnOrder(allKeys, layout.order);
  const hidden = new Set(layout.hidden);
  const beforeSize = hidden.size;
  for (const k of hideKeys) {
    if (allKeys.includes(k)) hidden.add(k);
  }
  let keptFallback = false;
  if (hidden.size >= ordered.length) {
    // Keep the first column in current order so the table never becomes empty.
    hidden.delete(ordered[0]);
    keptFallback = true;
  }
  const nextHidden = ordered.filter((k) => hidden.has(k));
  return {
    next: {
      ...layout,
      hidden: nextHidden,
      pinned: layout.pinned.filter((k) => !hidden.has(k)),
    },
    hiddenAdded: Math.max(0, nextHidden.length - beforeSize),
    keptFallback,
  };
}

/** Shows all keys in `showKeys` without touching other hidden columns. */
export function showColumnKeys(layout: ColumnLayoutState, showKeys: string[]): ColumnLayoutState {
  if (!layout.hidden.length || !showKeys.length) return layout;
  const toShow = new Set(showKeys);
  const nextHidden = layout.hidden.filter((k) => !toShow.has(k));
  return nextHidden.length === layout.hidden.length ? layout : { ...layout, hidden: nextHidden };
}

/** Returns keys whose values across all loaded rows on the page are strictly `NULL`. */
export function emptyColumnKeys(allKeys: string[], rows: (Value[] | undefined)[]): string[] {
  const loadedRows = rows.filter((r): r is Value[] => Array.isArray(r));
  if (!loadedRows.length || !allKeys.length) return [];
  const out: string[] = [];
  for (let c = 0; c < allKeys.length; c++) {
    let allNull = true;
    for (let r = 0; r < loadedRows.length; r++) {
      if (loadedRows[r][c]?.type !== "null") {
        allNull = false;
        break;
      }
    }
    if (allNull) out.push(allKeys[c]);
  }
  return out;
}

/** Self-explanatory toolbar button label reflecting current column customization. */
export function columnLayoutBadge(totalCount: number, visibleCount: number, layout: ColumnLayoutState): string {
  if (visibleCount < totalCount) return `列 (${visibleCount}/${totalCount})`;
  if (layout.pinned.length > 0) return `列 (固定 ${layout.pinned.length})`;
  if (layout.order.length > 0) return "列 (已调序)";
  return "列";
}

function sanitizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function sanitizePersistedMap(raw: unknown): Record<string, PersistedEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries: [string, PersistedEntry][] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const obj = v as Record<string, unknown>;
    const hidden = sanitizeStringArray(obj.hidden);
    const hiddenSet = new Set(hidden);
    const pinned = sanitizeStringArray(obj.pinned).filter((p) => !hiddenSet.has(p));
    const order = sanitizeStringArray(obj.order);
    if (!hidden.length && !pinned.length && !order.length) continue;
    const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;
    entries.push([k, { hidden, pinned, order, updatedAt }]);
  }
  if (entries.length > MAX_PERSISTED_TABLES) {
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    entries.length = MAX_PERSISTED_TABLES;
  }
  return Object.fromEntries(entries);
}

/** Loads persisted per-table column layouts once at app startup. */
export async function loadTableColumnLayouts(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const raw = await vault.getPreference(PREF_KEY);
    if (!raw) return;
    persistedLayouts.set(sanitizePersistedMap(JSON.parse(raw)));
  } catch {
    // Ignore corrupt or unavailable preference storage cleanly.
  }
}

/** Reactive lookup of a table's persisted column layout. */
export function getTableColumnLayout(key: string): ColumnLayoutState {
  const entry = persistedLayouts()[key];
  return entry ? { hidden: entry.hidden, pinned: entry.pinned, order: entry.order } : EMPTY_COLUMN_LAYOUT;
}

/** Updates and persists a table's column layout in `docklet.db`. */
export function setTableColumnLayout(key: string, layout: ColumnLayoutState): void {
  const cur = persistedLayouts();
  let nextMap: Record<string, PersistedEntry>;
  if (isDefaultColumnLayout(layout)) {
    if (!(key in cur)) return;
    nextMap = { ...cur };
    delete nextMap[key];
  } else {
    nextMap = {
      ...cur,
      [key]: {
        hidden: [...layout.hidden],
        pinned: [...layout.pinned],
        order: [...layout.order],
        updatedAt: Date.now(),
      },
    };
    const keys = Object.keys(nextMap);
    if (keys.length > MAX_PERSISTED_TABLES) {
      keys.sort((a, b) => nextMap[b].updatedAt - nextMap[a].updatedAt);
      const trimmed: Record<string, PersistedEntry> = {};
      for (const keepKey of keys.slice(0, MAX_PERSISTED_TABLES)) trimmed[keepKey] = nextMap[keepKey];
      nextMap = trimmed;
    }
  }
  persistedLayouts.set(nextMap);
  void vault.setPreference(PREF_KEY, JSON.stringify(nextMap)).catch(() => {});
}

/** Clears in-memory cache (used by tests to isolate runs). */
export function resetTableColumnLayoutsCache(): void {
  loaded = false;
  persistedLayouts.set({});
}
