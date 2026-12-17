// A table's rows: conditions on top, the grid (sorted by its headers), and the
// SQL and paging at the bottom. Conditions are edited as a draft and take
// effect on 应用筛选 (or Return in a value), as against a real database each
// change is a round trip.
import { Clipboard, cleanup, computed, effect, keymap, Scroll, signal, Text, untracked, View } from "nsh";
import { DataTable, type DataTableContextMenu, type DataTableRef, Editor, type EditorRef, Input, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import {
  activeFilters,
  columnKind,
  buildSelectSql,
  type Filter,
  FILTER_OPS,
  type FilterOp,
  needsValue,
  PAGE_SIZES,
  type TableQuery,
  validateFilter,
} from "../sql/select";
import { qualifyTable } from "../sql/ddl";
import { type DataEdits, editCount, editStatements, isBinary, keyId, type Typed, validateTyped, valueText } from "../sql/edits";
import { copyText, saveDataEdits } from "../state/commands";
import { EXPORT_FORMATS, exportTableRows } from "../state/exporting";
import { cellFilter, cellText, looksLikeHeaderRow, mapPastedRowsToInserts, parseTabularPaste } from "../state/gridText";
import { cachedDetails, ensureDetails, errorText } from "../state/live";
import { appearance, editorLineHeightPx, gridFontFamily, gridFontSize, gridRowHeight, gridStripe, nullDisplayText } from "../state/appearance";
import {
  applyHeaderColumnMove,
  columnLayoutBadge,
  EMPTY_COLUMN_LAYOUT,
  emptyColumnKeys,
  getTableColumnLayout,
  hideColumnKeys,
  moveColumnKey,
  resolveColumnOrder,
  resolveVisibleIndices,
  setTableColumnLayout,
  showColumnKeys,
  showOnlyColumnKeys,
  tableLayoutKey,
  toggleHideColumnKey,
  togglePinColumnKey,
  type ColumnLayoutState,
} from "../state/columnLayout";
import { ColumnManager, type ManagedColumn } from "./ColumnManager";
import { activeTabId, connectionKindOf, exportDialog, hasOpenModal, importDialog, isReadOnlyConnection, openTableFiltered, setDataEdits, setFilterDraft, setTableQuery, status, tableColumns, tableColumnsState, tableDataRevision, tabs } from "../state/store";
import { fetchLiveCount, fetchLivePage, getCachedPage, prefetchLivePage, setCachedPage, type TablePage } from "../state/tableData";
import { CheckField, Row, SelectField, TextField } from "../ui/form";
import { Button, IconButton } from "../ui/Button";
import { gridSelection } from "./gridSelection";
import { FindBar, gridFind } from "./FindBar";
import { ValueViewer, type ViewedCell } from "./ValueViewer";
import { RowForm } from "./RowForm";
import { type ForeignKeyLink, foreignKeyLinksForCell, RowInspector, SelectionStatsBar } from "./RowInspector";
import type { IconName } from "../ui/Icon";
import { columnWidth, formatValue, isNumericColumn } from "./ResultGrid";
import type { ColumnInfo, QueryColumn, Value } from "../types/database";
import { Badge, Empty, Notice, Panel, GRID_CLASSES, NUMERIC_CELL, SqlCodeView, ToolbarSeparator } from "../ui/surface";

function BarButton(props: { label: string; primary?: boolean; disabled?: boolean; icon?: IconName; onPress: () => void }) {
  return <Button label={props.label} icon={props.icon} size="sm" variant={props.primary ? "primary" : "ghost"} disabled={props.disabled} onPress={props.onPress} />;
}

/** The row-number column before the table's own (its numbers go on across pages). */
const ROW_NUMBER = 1;

/** Quiet placeholder rows shown on first load so the grid area never flashes blank. */
function TableSkeleton() {
  const widths = ["w-16", "w-32", "w-24", "w-40", "w-20", "w-28"];
  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center gap-4 px-3 h-[26px] bg-muted/75 border-b border-border">
        <View class="w-8 h-2.5 rounded bg-border/70" />
        {widths.map((w) => (
          <View class={`${w} h-2.5 rounded bg-border/70`} />
        ))}
      </View>
      {Array.from({ length: 8 }, (_, r) => (
        <View class={`flex-row items-center gap-4 px-3 h-[26px] border-b border-border/40 ${r % 2 === 1 ? "bg-muted/25" : ""}`}>
          <View class="w-8 h-2.5 rounded bg-muted" />
          {widths.map((w, c) => (
            <View class={`${widths[(c + r) % widths.length]} h-2.5 rounded bg-muted`} />
          ))}
        </View>
      ))}
      <View class="flex-1 items-center justify-center">
        <Text class="text-ui-xs text-muted-foreground">正在读取数据…</Text>
      </View>
    </View>
  );
}

export function TableDataView(props: { tabId: string }) {
  const liveTab = computed(() => tabs().find((t) => t.id === props.tabId) ?? null, { equals: Object.is });
  const initialTab = untracked(liveTab)!;
  const tab = () => liveTab() ?? initialTab;
  const isActiveData = computed(() => activeTabId() === props.tabId && tab().pane === "data");
  const object = computed(() => tab().object!, { equals: Object.is });
  const columns = computed(() => tableColumns(tab()), { equals: Object.is });
  const query = computed(() => tab().dataQuery, { equals: Object.is });
  const draft = computed(() => tab().filterDraft, { equals: Object.is });
  const dataType = (column: string) => columns().find((c) => c.name === column)?.dataType ?? "";

  const columnsState = computed(() => tableColumnsState(tab()));
  const EMPTY: TablePage = { columns: [], rows: [], total: 0, hasMore: false, offset: 0 };

  // Fetch rows immediately when no column-typed filters are active (in parallel
  // with describeTable), cutting initial table-open latency in half. Total row
  // count is cached across page flips/sorts and fetched asynchronously.
  const live = signal<{ page: TablePage; loading: boolean; error: string | null }>({ page: EMPTY, loading: false, error: null });
  const reload = signal(0);
  const countCache = { key: "", total: null as number | null };
  const pageKeyFor = (connId: string, schema: string, name: string, colsLen: number, q: TableQuery, rev: number, dataRev: number) =>
    JSON.stringify([connId, schema, name, q.filters.length > 0 ? colsLen : 0, q, rev, dataRev]);
  const request = computed(() => {
    if (!liveTab() || tab().pane !== "data") return "";
    const q = query();
    // Unfiltered table opens don't need column metadata to run SELECT *;
    // typed filters do, so wait for columns only when filters exist.
    if (q.filters.length > 0 && columnsState()) return "";
    const cState = columnsState();
    if (cState && "error" in cState) return "";
    return pageKeyFor(tab().connectionId!, object().schema, object().name, columns().length, q, reload(), tableDataRevision());
  });
  let latest = 0;
  let countTicket = 0;
  let disposed = false;
  cleanup(() => {
    disposed = true;
    latest++;
    countTicket++;
  });
  effect(() => {
    const key = request();
    if (!key) return;
    const ticket = ++latest;
    // Only the key is a dependency: the rest is read as it is now.
    untracked(() => {
      const connId = tab().connectionId!;
      const { schema, name } = object();
      const cols = columns();
      const q = query();
      const rev = reload();
      const dataRev = tableDataRevision();
      const cKey = JSON.stringify([connId, schema, name, q.filters, q.where ?? "", rev, dataRev]);
      const known = countCache.key === cKey ? countCache.total : null;
      if (countCache.key !== cKey) {
        countCache.key = cKey;
        countCache.total = null;
      }
      const schedulePrefetch = (loadedPage: TablePage, totalHint: number | null) => {
        if (disposed || ticket !== latest || !loadedPage.hasMore || totalHint == null) return;
        const nextQuery: TableQuery = { ...q, page: q.page + 1 };
        const nextKey = pageKeyFor(connId, schema, name, cols.length, nextQuery, rev, dataRev);
        prefetchLivePage(nextKey, connId, schema, name, cols, nextQuery, totalHint);
      };
      const cached = getCachedPage(key);
      if (cached) {
        if (cached.total != null && countCache.key === cKey) countCache.total = cached.total;
        live.set({ page: cached, loading: false, error: null });
        schedulePrefetch(cached, cached.total ?? known);
        return;
      }
      live.set({ ...live(), loading: true, error: null });
      fetchLivePage(connId, schema, name, cols, q, known).then(
        (page) => {
          if (disposed || ticket !== latest) return;
          if (page.total != null && countCache.key === cKey) countCache.total = page.total;
          setCachedPage(key, page);
          live.set({ page, loading: false, error: null });
          // Warm foreign-key metadata in the background so right-click FK jump is instant.
          if (!object().view) void ensureDetails(connId, schema, name);
          if (page.total != null) {
            schedulePrefetch(page, page.total);
          } else {
            const myCount = ++countTicket;
            fetchLiveCount(connId, schema, name, cols, q).then(
              (total) => {
                if (disposed || myCount !== countTicket || countCache.key !== cKey) return;
                countCache.total = total;
                const current = live();
                if (!current.error) {
                  const updated = { ...current.page, total };
                  if (ticket === latest) setCachedPage(key, updated);
                  live.set({ ...current, page: updated });
                  schedulePrefetch(updated, total);
                }
              },
              () => {
                // Keep hasMore-based paging if COUNT(*) fails or is cancelled.
              },
            );
          }
        },
        (error) => !disposed && ticket === latest && live.set({ page: EMPTY, loading: false, error: errorText(error) }),
      );
    });
  });
  const page = computed(() => live().page);
  const pages = () => (page().total != null ? Math.max(1, Math.ceil(page().total! / query().pageSize)) : null);
  const dialect = computed(() => connectionKindOf(tab().connectionId));
  const sql = computed(() => buildSelectSql(object().schema, object().name, columns(), query(), true, 0, dialect()));

  // Rows are rebuilt only when conditions come or go, so a value being typed
  // keeps its field (and focus) while the draft changes under it.
  const count = computed(() => draft().length);
  const errors = computed(() => draft().map((f) => validateFilter(f, dataType(f.column))));
  const dirty = () => JSON.stringify(activeFilters(draft())) !== JSON.stringify(query().filters);

  // The typed WHERE, edited here and applied on Return (syncs when updated externally, e.g. from Global Search).
  const whereDraft = signal(query().where ?? "");
  let lastAppliedWhere = query().where ?? "";
  effect(() => {
    const next = query().where ?? "";
    if (next !== lastAppliedWhere) {
      lastAppliedWhere = next;
      whereDraft.set(next);
    }
  });
  const whereDirty = () => whereDraft().trim() !== (query().where ?? "").trim();
  function applyWhere() {
    update({ where: whereDraft().trim(), page: 0 });
  }
  function clearWhere() {
    whereDraft.set("");
    if (query().where) update({ where: "", page: 0 });
  }

  const pageError = computed(() => live().error);
  const loading = computed(() => live().loading);

  // Wide-table ergonomics: per-table persisted column visibility, left-pinning, and ordering.
  const layoutKey = computed(() => tableLayoutKey(tab().connectionId ?? "", object().schema, object().name));
  const colLayout = computed(() => getTableColumnLayout(layoutKey()));
  const allColNames = computed(() => page().columns.map((c) => c.name));
  const pinnedCols = computed(() => colLayout().pinned);
  const hiddenCols = computed(() => colLayout().hidden);
  const colOrder = computed(() => colLayout().order);
  const visibleColIndices = computed(() => resolveVisibleIndices(allColNames(), colLayout()));
  const visiblePageCols = computed(() => {
    const cols = page().columns;
    const idx = visibleColIndices();
    return idx.map((i) => cols[i]);
  });
  const visiblePageRows = computed(() => {
    const p = page();
    const idx = visibleColIndices();
    return p.rows.map((r) => idx.map((i) => r[i]));
  });
  const origColIndex = (visIdx: number) => visibleColIndices()[visIdx] ?? visIdx;
  const visColIndex = (origIdx: number) => visibleColIndices().indexOf(origIdx);

  function saveColumnLayout(next: ColumnLayoutState) {
    setTableColumnLayout(layoutKey(), next);
  }
  function togglePinColumn(name: string) {
    const { next, pinnedNow } = togglePinColumnKey(colLayout(), name);
    saveColumnLayout(next);
    status.set(pinnedNow ? `已固定列「${name}」到左侧` : `已取消固定列「${name}」`);
  }
  function toggleHideColumn(name: string) {
    const { next, hiddenNow, blocked } = toggleHideColumnKey(allColNames(), colLayout(), name);
    if (blocked) {
      status.set("至少保留 1 列可见");
      return;
    }
    if (hiddenNow) cells.selection.set(null);
    saveColumnLayout(next);
    if (hiddenNow) status.set(`已隐藏列「${name}」（可在右上角「列」面板中恢复）`);
  }
  function moveColumn(name: string, targetIndex: number) {
    const next = moveColumnKey(allColNames(), colLayout(), name, targetIndex);
    if (next === colLayout()) return;
    cells.selection.set(null);
    saveColumnLayout(next);
  }
  function handleHeaderColumnMove(headerKeys: string[]) {
    const next = applyHeaderColumnMove(allColNames(), colLayout(), headerKeys);
    if (next === colLayout()) return;
    cells.selection.set(null);
    saveColumnLayout(next);
    status.set("已更新列显示顺序并自动记忆");
  }
  function showAllColumns() {
    saveColumnLayout({ ...colLayout(), hidden: [] });
    status.set("已显示全部列");
  }
  function keepFirstColumnOnly() {
    const ordered = resolveColumnOrder(allColNames(), colOrder());
    if (!ordered.length) return;
    cells.selection.set(null);
    saveColumnLayout(showOnlyColumnKeys(allColNames(), colLayout(), [ordered[0]]));
    status.set(`已仅保留列「${ordered[0]}」，其余列已隐藏`);
  }
  function showOnlyColumns(keys: string[]) {
    cells.selection.set(null);
    saveColumnLayout(showOnlyColumnKeys(allColNames(), colLayout(), keys));
    status.set(`已仅显示 ${keys.length} 个匹配列`);
  }
  function hideColumnsBatch(keys: string[]) {
    const { next, hiddenAdded, keptFallback } = hideColumnKeys(allColNames(), colLayout(), keys);
    if (!hiddenAdded) return;
    cells.selection.set(null);
    saveColumnLayout(next);
    status.set(keptFallback ? `已隐藏 ${hiddenAdded} 列（至少保留 1 列可见）` : `已隐藏 ${hiddenAdded} 列`);
  }
  function showColumnsBatch(keys: string[]) {
    const next = showColumnKeys(colLayout(), keys);
    if (next === colLayout()) return;
    saveColumnLayout(next);
  }
  function resetColumnLayout() {
    cells.selection.set(null);
    saveColumnLayout(EMPTY_COLUMN_LAYOUT);
    status.set("已恢复全部列显示、取消固定并还原默认顺序");
  }
  const emptyColSet = computed(() => new Set(emptyColumnKeys(allColNames(), page().rows)));
  const managedColumns = computed<ManagedColumn[]>(() => {
    const pCols = page().columns;
    if (!pCols.length) return [];
    const byName = new Map(pCols.map((c) => [c.name, c]));
    const infoByName = new Map(columns().map((c) => [c.name, c]));
    const empty = emptyColSet();
    return resolveColumnOrder(allColNames(), colOrder()).map((name) => {
      const q = byName.get(name);
      const info = infoByName.get(name);
      return {
        key: name,
        name,
        dataType: info?.dataType || q?.dataType,
        comment: info?.comment || undefined,
        primaryKey: info?.primaryKey,
        allNull: empty.has(name),
      };
    });
  });

  const viewed = signal<ViewedCell | null>(null);
  function viewOrigCell(row: number | null | undefined, index: number) {
    if (row != null && row >= page().rows.length) {
      const insertIdx = row - page().rows.length;
      if (insertIdx < edits().inserts.length) rowForm.set({ index: insertIdx });
      return;
    }
    const column = page().columns[index];
    const value = row != null ? page().rows[row]?.[index] : undefined;
    if (column && value) viewed.set({ column, value, row: page().offset + row! + 1 });
  }
  function viewCell(row: number | null | undefined, gridColumn: number | null | undefined) {
    if (row != null && row >= page().rows.length) {
      viewOrigCell(row, -1);
      return;
    }
    const visIdx = (gridColumn ?? -1) - ROW_NUMBER;
    viewOrigCell(row, visIdx >= 0 ? origColIndex(visIdx) : -1);
  }

  // Staged changes, saved together (UPDATE / INSERT / DELETE by primary key).
  const edits = computed(() => tab().dataEdits, { equals: Object.is });
  const keyColumns = computed(() => columns().filter((c) => c.primaryKey));
  const keyIndices = computed(() => {
    const pageCols = page().columns;
    const idx = keyColumns().map((c) => pageCols.findIndex((q) => q.name === c.name));
    return idx.length && idx.every((i) => i >= 0) ? idx : null;
  });
  const readOnly = computed(() => isReadOnlyConnection(tab().connectionId));
  const editable = computed(() => keyColumns().length > 0 && !columnsState() && !readOnly());
  const counts = computed(() => editCount(edits()));
  /** The primary key of a row of the page, or null when its columns are not all shown. */
  function keyOf(row: number): Value[] | null {
    const idx = keyIndices();
    const values = page().rows[row];
    if (!idx || !values) return null;
    const key = new Array<Value>(idx.length);
    for (let i = 0; i < idx.length; i++) {
      const v = values[idx[i]];
      if (!v) return null;
      key[i] = v;
    }
    return key;
  }
  const setEdits = (change: Partial<DataEdits>) => setDataEdits(tab().id, { ...edits(), ...change });
  const columnInfo = (name: string) => columns().find((c) => c.name === name);
  /** A cell's staged value: undefined when unchanged. */
  function stagedAt(row: number, index: number): Typed | undefined {
    const key = keyOf(row);
    const name = page().columns[index]?.name;
    if (!key || !name) return undefined;
    const values = edits().updates[keyId(key)]?.values;
    return values && name in values ? values[name] : undefined;
  }
  function stage(row: number, index: number, text: Typed) {
    const key = keyOf(row)!;
    const id = keyId(key);
    const name = page().columns[index].name;
    const values = { ...(edits().updates[id]?.values ?? {}) };
    // Back to what the database has: no longer a change.
    if (text === valueText(page().rows[row][index])) delete values[name];
    else values[name] = text;
    const updates = { ...edits().updates };
    if (Object.keys(values).length) updates[id] = { key, values };
    else delete updates[id];
    setEdits({ updates });
  }

  const editedCell = computed(() => {
    const cell = viewed();
    if (!cell || !editable()) return null;
    const row = cell.row - page().offset - 1;
    const index = page().columns.findIndex((c) => c.name === cell.column.name);
    const info = columnInfo(cell.column.name);
    if (!info || isBinary(info.dataType) || !keyOf(row) || info.primaryKey) return null;
    return { row, index, info };
  });

  /** Marks the selected rows deleted (new rows are dropped), or restores them when all were. */
  function deleteSelected() {
    const r = cells.range();
    if (!r) return;
    const deletes = { ...edits().deletes };
    const rows = Array.from({ length: r.bottom - r.top + 1 }, (_, i) => r.top + i);
    const ids = rows.flatMap((row) => {
      const key = keyOf(row);
      return key ? [[keyId(key), key] as const] : [];
    });
    const restore = ids.length > 0 && ids.every(([id]) => id in deletes);
    for (const [id, key] of ids) {
      if (restore) delete deletes[id];
      else deletes[id] = key;
    }
    const base = page().rows.length;
    const dropped = new Set(rows.filter((row) => row >= base).map((row) => row - base));
    setEdits({ deletes, inserts: edits().inserts.filter((_, i) => !dropped.has(i)) });
  }
  const selectionDeleted = () => {
    const r = cells.range();
    if (!r) return false;
    const ids = Array.from({ length: r.bottom - r.top + 1 }, (_, i) => keyOf(r.top + i)).filter((k) => k);
    return ids.length > 0 && ids.every((key) => keyId(key!) in edits().deletes);
  };

  let grid: DataTableRef | undefined;
  /** A new page or order starts at its first row, with nothing selected. */
  const update = (change: Partial<TableQuery>) => {
    cells.selection.set(null);
    setTableQuery(tab().id, { ...query(), ...change });
    grid?.scrollToRow(0);
  };

  // The page's visible rows only: what is selected and copied is what is shown.
  // Attach real `primaryKey` flags from column metadata and quote `schema.table` so Copy as INSERT/UPDATE is always valid & safe.
  const copyColumns = computed(() => {
    const pkSet = new Set(columns().filter((c) => c.primaryKey).map((c) => c.name));
    return visiblePageCols().map((c) => (pkSet.has(c.name) ? { ...c, primaryKey: true } : c));
  });
  const cells = gridSelection(
    () => ({ columns: copyColumns(), rows: visiblePageRows(), table: qualifyTable(object().schema, object().name, dialect()), dialect: dialect() }),
    ROW_NUMBER,
    isActiveData,
  );
  /** Every editable `(row, origColIndex, info)` cell covered by the active grid selection. */
  const editableTargetsInSelection = computed(() => {
    if (!editable()) return [];
    const r = cells.range();
    if (!r) return [];
    const vis = visibleColIndices();
    const out: { row: number; index: number; info: ColumnInfo }[] = [];
    for (let row = Math.max(0, r.top); row <= Math.min(page().rows.length - 1, r.bottom); row++) {
      if (!keyOf(row)) continue;
      for (let vc = Math.max(0, r.left); vc <= Math.min(vis.length - 1, r.right); vc++) {
        const idx = vis[vc];
        const col = page().columns[idx];
        const info = col ? columnInfo(col.name) : undefined;
        if (info && !info.primaryKey && !isBinary(info.dataType)) {
          out.push({ row, index: idx, info });
        }
      }
    }
    return out;
  });

  /** Stages a uniform value (or NULL) across all eligible cells in the current selection. */
  function stageBatchValue(value: Typed): { applied: number; skipped: number; error: string | null } {
    const targets = editableTargetsInSelection();
    if (!targets.length) return { applied: 0, skipped: 0, error: "当前选区中没有可编辑的非主键单元格" };
    let applied = 0;
    let skipped = 0;
    const updates = { ...edits().updates };
    for (const { row, index, info } of targets) {
      if (value === null && !info.nullable) {
        skipped++;
        continue;
      }
      const err = validateTyped(value, info);
      if (err) {
        return { applied: 0, skipped: 0, error: `列「${info.name}」校验失败：${err}` };
      }
      const key = keyOf(row)!;
      const id = keyId(key);
      const name = info.name;
      const values = { ...(updates[id]?.values ?? {}) };
      if (value === valueText(page().rows[row][index])) delete values[name];
      else values[name] = value;
      if (Object.keys(values).length) updates[id] = { key, values };
      else delete updates[id];
      applied++;
    }
    if (applied > 0) {
      setEdits({ updates });
      const label = value === null ? "NULL" : `「${value}」`;
      status.set(
        skipped > 0
          ? `已批量将 ${applied} 个单元格设为 ${label}（跳过 ${skipped} 个非空列；尚未写入数据库）`
          : `已批量将 ${applied} 个单元格设为 ${label}（尚未写入数据库，点「写入数据库」生效）`,
      );
    } else if (skipped > 0) {
      return { applied: 0, skipped, error: "所选列均不允许为空（NOT NULL），无法设为 NULL" };
    }
    return { applied, skipped, error: null };
  }
  const find = gridFind(
    () => visiblePageRows(),
    ROW_NUMBER,
    ({ row, column }) => {
      cells.selection.set({ row, column: column + ROW_NUMBER });
      grid?.scrollToRow(row);
      grid?.scrollToColumn(String(origColIndex(column)));
    },
    isActiveData,
  );

  const singleCell = () => {
    const r = cells.range();
    return r && r.top === r.bottom && r.left === r.right ? r : null;
  };
  const canEditCoords = (row: number, index: number) => {
    if (!editable()) return false;
    const col = page().columns[index];
    if (!col || row < 0 || row >= page().rows.length) return false;
    const info = columnInfo(col.name);
    return !!(info && !info.primaryKey && !isBinary(info.dataType) && keyOf(row));
  };
  const singleEditableCell = () => {
    const r = singleCell();
    if (!r) return null;
    const idx = origColIndex(r.left);
    return canEditCoords(r.top, idx) ? { row: r.top, index: idx } : null;
  };

  // Right-side vertical Row Inspector (⌘I) for wide tables & direct inline editing.
  const inspectorOpen = signal(false);
  const inspectedRowIndex = computed(() => {
    const r = cells.range();
    if (!r || r.top < 0 || r.top >= page().rows.length) return null;
    return r.top;
  });
  const inspectedRow = computed(() => {
    const idx = inspectedRowIndex();
    return idx != null ? page().rows[idx] ?? null : null;
  });
  const inspectedRowNumber = computed(() => {
    const idx = inspectedRowIndex();
    return idx != null ? page().offset + idx + 1 : null;
  });
  const inspectedFocusedColumn = computed(() => {
    const r = cells.range();
    return r ? origColIndex(r.left) : null;
  });
  const inspectedStagedValues = computed<Record<string, Typed>>(() => {
    const idx = inspectedRowIndex();
    if (idx == null) return {};
    const key = keyOf(idx);
    if (!key) return {};
    return edits().updates[keyId(key)]?.values ?? {};
  });
  function toggleInspector() {
    const next = !inspectorOpen();
    inspectorOpen.set(next);
    if (next) {
      const connId = tab().connectionId;
      if (connId && !cachedDetails(connId, object().schema, object().name)) {
        void ensureDetails(connId, object().schema, object().name);
      }
      if (inspectedRowIndex() == null && page().rows.length > 0) {
        cells.select({ row: 0, column: ROW_NUMBER });
      }
    }
  }
  function navigateInspectorRow(nextRow: number) {
    if (nextRow < 0 || nextRow >= page().rows.length) return;
    const visCol = Math.max(0, visColIndex(inspectedFocusedColumn() ?? 0));
    cells.selection.set({ row: nextRow, column: visCol + ROW_NUMBER });
    grid?.scrollToRow(nextRow);
  }

  // Single-line inline Quick Edit Bar (F2) for rapid cell-by-cell editing without opening a modal.
  const quickEdit = signal<{ row: number; index: number } | null>(null);
  function openQuickEdit(target?: { row: number; index: number } | null) {
    const cell = target ?? singleEditableCell();
    if (!cell || !canEditCoords(cell.row, cell.index)) return;
    quickEdit.set(cell);
    const visCol = visColIndex(cell.index);
    if (visCol >= 0) cells.selection.set({ row: cell.row, column: visCol + ROW_NUMBER });
    grid?.scrollToRow(cell.row);
    grid?.scrollToColumn(String(cell.index));
  }
  function nextEditableColumn(row: number, fromIndex: number, delta: 1 | -1): number | null {
    const vis = visibleColIndices();
    const pos = vis.indexOf(fromIndex);
    if (pos >= 0 && vis.length > 1) {
      for (let step = 1; step < vis.length; step++) {
        const idx = vis[(pos + delta * step + vis.length) % vis.length];
        if (canEditCoords(row, idx)) return idx;
      }
      return null;
    }
    const totalCols = page().columns.length;
    for (let step = 1; step < totalCols; step++) {
      const idx = (fromIndex + delta * step + totalCols) % totalCols;
      if (canEditCoords(row, idx)) return idx;
    }
    return null;
  }

  const rowForm = signal<{ index: number | null } | null>(null);
  const bulkEditOpen = signal(false);
  const pasteRowsOpen = signal(false);
  const preview = signal(false);
  const statements = computed(() =>
    editStatements(object().schema, object().name, columns(), edits(), dialect()).map((s) => `${s.sql};`).join("\n"),
  );
  function discard() {
    setDataEdits(tab().id, { updates: {}, inserts: [], deletes: {} });
  }

  // Keyboard ergonomics inside an active table data tab: ⌘R refreshes, ⌥←/⌥→ flips pages, ⌘I toggles Row Inspector, F2 quick-edits.
  effect(() => {
    if (!isActiveData() || hasOpenModal()) return;
    return keymap.bind(
      {
        "mod+r": () => {
          if (!live().loading) reload.set(reload() + 1);
        },
        "alt+left": () => {
          if (query().page > 0) update({ page: query().page - 1 });
        },
        "alt+right": () => {
          if (pages() != null ? query().page + 1 < pages()! : page().hasMore) update({ page: query().page + 1 });
        },
        "mod+i": () => {
          if (page().rows.length > 0) toggleInspector();
        },
        f2: () => {
          if (!viewed() && !rowForm()) openQuickEdit();
        },
      },
      { when: "always" },
    );
  });
  effect(() => {
    if (!isActiveData() && quickEdit()) quickEdit.set(null);
  });
  effect(() => {
    if (!preview()) return;
    return keymap.bind({ escape: () => preview.set(false) }, { when: "always" });
  });

  // The grid's props, each a computed of only what it shows: an edit of the
  // tab (a condition being typed, a pane) must not rebuild thousands of cells.
  const sortKey = computed(() => {
    const sort = query().sort;
    return sort ? `${page().columns.findIndex((c) => c.name === sort.column)}:${sort.descending ? "descending" : "ascending"}` : "";
  });
  const gridSort = computed(() => {
    const [key, direction] = sortKey().split(":");
    return sortKey() ? { key, direction: direction as "ascending" | "descending" } : null;
  });
  // Cache JSON key strings per page so editing one cell doesn't re-stringify every row twice.
  const rowKeyIds = computed(() => {
    const p = page();
    return p.rows.map((_, r) => {
      const key = keyOf(r);
      return key ? keyId(key) : null;
    });
  });
  const gridCellClasses = computed(() => {
    const p = page();
    const e = edits();
    const ids = rowKeyIds();
    const vis = visibleColIndices();
    const hasDeletes = Object.keys(e.deletes).length > 0;
    const hasUpdates = Object.keys(e.updates).length > 0;
    const out: { row: number; column: number; class: string }[] = [];
    for (let r = 0; r < p.rows.length; r++) {
      const row = p.rows[r];
      const id = ids[r];
      if (id && hasDeletes && id in e.deletes) {
        for (let v = 0; v < vis.length; v++) {
          out.push({ row: r, column: v + ROW_NUMBER, class: "bg-destructive/12 text-destructive" });
        }
        continue;
      }
      const changed = id && hasUpdates ? e.updates[id]?.values : undefined;
      for (let v = 0; v < vis.length; v++) {
        const orig = vis[v];
        if (changed && p.columns[orig].name in changed) {
          out.push({ row: r, column: v + ROW_NUMBER, class: "bg-warning/18 text-foreground" });
        } else if (row[orig]?.type === "null") {
          out.push({ row: r, column: v + ROW_NUMBER, class: "text-muted-foreground italic" });
        }
      }
    }
    for (let i = 0; i < e.inserts.length; i++) {
      const r = p.rows.length + i;
      for (let v = 0; v < vis.length; v++) {
        out.push({ row: r, column: v + ROW_NUMBER, class: "bg-success/12" });
      }
    }
    return out;
  });
  const measuredWidths = new Map<string, number>();
  const gridColumns = computed(() => {
    const p = page();
    const vis = visibleColIndices();
    const pinned = new Set(pinnedCols());
    const rowWidth = Math.max(40, String(p.offset + p.rows.length).length * 8 + 18);
    let sample: string[][] | null = null;
    const nullLabel = nullDisplayText();
    const widthFor = (name: string, dataType: string, index: number) => {
      const existing = measuredWidths.get(name);
      if (existing != null) return existing;
      if (!sample) sample = p.rows.slice(0, 50).map((row) => row.map((v) => formatValue(v, nullLabel)));
      const minW = Math.max(columnKind(dataType) === "date" ? 170 : 90, name.length * 8 + 40);
      const w = columnWidth(name, minW, sample, index);
      measuredWidths.set(name, w);
      return w;
    };
    return [
      { key: "row", title: "", width: rowWidth, align: "end" as const, fixed: "left" as const, resizable: false, movable: false, cellClass: GRID_CLASSES.rowHeader },
      ...vis.map((origIdx) => {
        const column = p.columns[origIdx];
        return {
          key: String(origIdx),
          title: pinned.has(column.name) ? `📌 ${column.name}` : column.name,
          sortable: true,
          fixed: pinned.has(column.name) ? ("left" as const) : undefined,
          width: widthFor(column.name, column.dataType, origIdx),
          minWidth: 60,
          align: "start" as const,
          cellClass: isNumericColumn(column.dataType, p.rows, origIdx) ? NUMERIC_CELL : null,
        };
      }),
      { key: "__fill", title: "", width: 0, minWidth: 0, grow: 1, resizable: false, movable: false, selectable: false },
    ];
  });
  const gridData = computed(() => {
    const p = page();
    const e = edits();
    const ids = rowKeyIds();
    const hasUpdates = Object.keys(e.updates).length > 0;
    const nullLabel = nullDisplayText();
    const out: Record<string, string>[] = new Array(p.rows.length + e.inserts.length);
    for (let r = 0; r < p.rows.length; r++) {
      const row = p.rows[r];
      const rec: Record<string, string> = { row: String(p.offset + r + 1) };
      const id = hasUpdates ? ids[r] : null;
      const changed = id ? e.updates[id]?.values : undefined;
      for (let index = 0; index < row.length; index++) {
        const name = p.columns[index].name;
        rec[String(index)] = changed && name in changed ? (changed[name] === null ? nullLabel : changed[name]!) : formatValue(row[index], nullLabel);
      }
      out[r] = rec;
    }
    for (let i = 0; i < e.inserts.length; i++) {
      const values = e.inserts[i];
      const rec: Record<string, string> = { row: "+" };
      for (let index = 0; index < p.columns.length; index++) {
        const name = p.columns[index].name;
        rec[String(index)] = name in values && values[name] !== null ? values[name]! : "";
      }
      out[p.rows.length + i] = rec;
    }
    return out;
  });

  function addCondition(filter: Filter) {
    const filters = [...query().filters.filter((f) => f.column !== filter.column || f.op !== filter.op), filter];
    setFilterDraft(tab().id, filters);
    update({ filters, page: 0 });
  }

  function cellMenu(event: DataTableContextMenu) {
    // The copy items are the result grid's; filters and order are this view's own.
    const visIndex = cells.selectAt(event);
    if (visIndex == null) return;
    const index = visIndex >= 0 ? origColIndex(visIndex) : visIndex;
    const column = index >= 0 ? page().columns[index] : undefined;
    const value = column && event.row != null ? page().rows[event.row]?.[index] : undefined;
    const items: MenuItem[] = [
      { label: "复制", shortcut: "mod+c", onSelect: () => void cells.copy() },
      ...cells.copyMenu(`本页 ${page().rows.length} 行`),
    ];
    if (column) {
      const sortBy = (descending: boolean) => update({ sort: { column: column.name, descending }, page: 0 });
      const info = columnInfo(column.name);
      const canEditCell = !!(editable() && value && event.row != null && info && !info.primaryKey && !isBinary(info.dataType) && keyOf(event.row));
      // Foreign-key one-click jump (outgoing FK -> parent table, incoming FK -> child tables).
      const connId = tab().connectionId;
      const detailsLoaded = connId ? cachedDetails(connId, object().schema, object().name) : null;
      const fkItems: MenuItem[] =
        connId && value && value.type !== "null" && detailsLoaded?.state === "ready"
          ? foreignKeyLinksForCell(column.name, cellText(value), detailsLoaded.value).map((link) => ({
              label: link.label,
              onSelect: () =>
                openTableFiltered(connId, { schema: link.schema, name: link.table, view: false }, [
                  { column: link.column, op: "=", value: link.value },
                ]),
            }))
          : [];
      items.push(
        { type: "separator" },
        ...(value
          ? [{ label: canEditCell ? "编辑此单元格…" : "查看完整值…", onSelect: () => viewCell(event.row, event.column) }]
          : []),
        ...(canEditCell && info!.nullable && value!.type !== "null" && event.row != null
          ? [{ label: "设为 NULL", onSelect: () => stage(event.row!, index, null) }]
          : []),
        ...(editableTargetsInSelection().length > 1
          ? [
              { label: `批量设为同一值（${editableTargetsInSelection().length} 格）…`, onSelect: () => bulkEditOpen.set(true) },
              ...(editableTargetsInSelection().some((t) => t.info.nullable)
                ? [{ label: "批量设为 NULL", onSelect: () => { const res = stageBatchValue(null); if (res.error) status.set(res.error); } }]
                : []),
            ]
          : []),
        ...(fkItems.length ? [{ type: "separator" as const }, ...fkItems] : []),
        ...(editable() && event.row != null
          ? [{ label: selectionDeleted() ? "取消删除选中行" : "标记删除选中行", onSelect: deleteSelected }]
          : []),
        { label: "复制列名", onSelect: () => void copyText(column.name, "列名") },
        { type: "separator" },
        ...(value
          ? ([
              { label: value.type === "null" ? `筛选 ${column.name} 为空` : "筛选此值", onSelect: () => addCondition(cellFilter(column.name, value, true)) },
              { label: value.type === "null" ? `筛选 ${column.name} 不为空` : "排除此值", onSelect: () => addCondition(cellFilter(column.name, value, false)) },
              { type: "separator" },
            ] as MenuItem[])
          : []),
        { label: `按 ${column.name} 升序`, onSelect: () => sortBy(false) },
        { label: `按 ${column.name} 降序`, onSelect: () => sortBy(true) },
        { type: "separator" },
        {
          label: pinnedCols().includes(column.name) ? `取消固定「${column.name}」` : `固定「${column.name}」到左侧`,
          onSelect: () => togglePinColumn(column.name),
        },
        { label: `隐藏列「${column.name}」`, onSelect: () => toggleHideColumn(column.name) },
      );
    } else if (editable() && event.row != null) {
      items.push(
        { type: "separator" },
        { label: selectionDeleted() ? "取消删除选中行" : "标记删除选中行", onSelect: deleteSelected },
      );
    }
    void Menu.popup(items, { x: event.x, y: event.y });
  }

  const editFilter = (index: number, change: Partial<Filter>) =>
    setFilterDraft(tab().id, draft().map((f, i) => (i === index ? { ...f, ...change } : f)));

  function apply() {
    if (errors().some((e) => e)) return;
    update({ filters: activeFilters(draft()), page: 0 });
  }

  function clear() {
    setFilterDraft(tab().id, []);
    whereDraft.set("");
    update({ filters: [], where: "", page: 0 });
  }

  return (
    <View class="flex-1">
      <View class="border-b border-border/70">
        <View class="flex-row items-center gap-2 px-2.5 h-9 min-w-0">
          <View
            class={`flex-1 min-w-0 flex-row items-center h-6 pl-1.5 pr-1 rounded-(--radius) border bg-card focus-within:ring-2 focus-within:ring-ring/20 ${
              whereDirty() ? "border-signal" : "border-input/80 focus-within:border-ring"
            }`}
          >
            <View class="px-1.5 h-[18px] shrink-0 justify-center rounded bg-signal/10">
              <Text class="text-ui-xs font-mono font-semibold text-signal">WHERE</Text>
            </View>
            <Input
              class="flex-1 min-w-0 px-2 text-ui-sm font-mono text-foreground placeholder:text-muted-foreground"
              accessibilityLabel="WHERE 条件"
              placeholder="STATUS = 'NEW' OR TOTAL > 100"
              autoCorrect={false}
              value={whereDraft()}
              onChange={({ value }) => whereDraft.set(value)}
              onSubmit={applyWhere}
            />
            {whereDraft() ? <IconButton label="清除 WHERE" icon="close" size="sm" tone="muted-foreground" quiet onPress={clearWhere} /> : null}
          </View>
          {whereDirty() ? <Button label="应用" variant="primary" size="sm" keys="enter" hint="应用 WHERE 条件" onPress={applyWhere} /> : null}
          <BarButton
            label="添加条件"
            icon="filter"
            onPress={() => setFilterDraft(tab().id, [...draft(), { column: columns()[0]?.name ?? "", op: "=", value: "" }])}
          />
          {query().filters.length ? <Badge tone="signal" label={`${query().filters.length} 个条件`} /> : null}
          {dirty() ? <BarButton label="应用筛选" primary disabled={errors().some((e) => e)} onPress={apply} /> : null}
          {query().filters.length || draft().length || query().where ? <BarButton label="清除筛选" onPress={clear} /> : null}
        </View>
        {Array.from({ length: count() }, (_, index) => {
          const filter = () => draft()[index] ?? { column: "", op: "=" as FilterOp, value: "" };
          // A boolean, so the value field is rebuilt only when the operator changes.
          const hasValue = computed(() => needsValue(filter().op));
          return (
          <View class="px-3 pb-2 gap-1">
            <View class="flex-row items-center gap-2">
              <Text class="w-6 text-ui-xs text-muted-foreground">{index === 0 ? "条件" : "且"}</Text>
              <View class="w-48">
                <SelectField
                  label={`条件 ${index + 1} 列`}
                  searchable
                  items={columns().map((c) => ({ value: c.name, title: c.name }))}
                  value={filter().column}
                  onChange={(column) => editFilter(index, { column })}
                />
              </View>
              <View class="w-28">
                <SelectField
                  label={`条件 ${index + 1} 运算符`}
                  items={FILTER_OPS.map((o) => ({ value: o.value, title: o.label }))}
                  value={filter().op}
                  onChange={(op) => editFilter(index, { op: op as FilterOp })}
                />
              </View>
              {hasValue() ? (
                <TextField
                  class="flex-1"
                  label={`条件 ${index + 1} 值`}
                  placeholder={filter().op.includes("LIKE") ? "% 匹配任意字符，_ 匹配一个字符" : "值"}
                  invalid={!!errors()[index]}
                  value={filter().value}
                  onChange={(value) => editFilter(index, { value })}
                  onSubmit={apply}
                />
              ) : (
                <View class="flex-1" />
              )}
              <IconButton
                label={`移除条件 ${index + 1}`}
                icon="close"
                tone="muted-foreground"
                quiet
                onPress={() => setFilterDraft(tab().id, draft().filter((_, i) => i !== index))}
              />
            </View>
            {errors()[index] ? <Text class="pl-8 text-ui-xs text-destructive">{errors()[index]!}</Text> : null}
          </View>
          );
        })}
      </View>

      <View class="flex-row items-center gap-1 px-2 h-8 border-b border-border/70 bg-background min-w-0 overflow-hidden">
        {editable() ? (
          <View class="flex-row items-center gap-0.5 shrink-0">
            <Button label="新增行" icon="plus" variant="ghost" size="sm" onPress={() => rowForm.set({ index: null })} />
            <Button
              label="粘贴多行"
              accessibilityLabel="粘贴多行数据"
              icon="upload"
              variant="ghost"
              size="sm"
              hint="从 Excel / CSV 粘贴多行数据加入待写入新增行（自动识别表头）"
              onPress={() => pasteRowsOpen.set(true)}
            />
            <Button
              label="快速编辑"
              icon="pencil"
              variant="ghost"
              size="sm"
              keys="f2"
              hint="在上方单行快捷栏直接修改选中单元格，按 Tab 连续编辑下一列"
              disabled={!singleEditableCell()}
              selected={!!quickEdit()}
              onPress={() => openQuickEdit()}
            />
            {editableTargetsInSelection().length > 1 ? (
              <Button
                label={`批量设值 (${editableTargetsInSelection().length})`}
                accessibilityLabel="批量设置选中单元格值"
                icon="pencil"
                variant="secondary"
                size="sm"
                hint="将当前选中的多个可编辑单元格统一设为同一值或 NULL"
                onPress={() => bulkEditOpen.set(true)}
              />
            ) : (
              <Button
                label="编辑单元格"
                icon="pencil"
                variant="ghost"
                size="sm"
                hint="在弹窗编辑器中修改或格式化 JSON / 长文本"
                disabled={!singleCell()}
                onPress={() => viewCell(singleCell()!.top, singleCell()!.left + ROW_NUMBER)}
              />
            )}
            <Button
              label={selectionDeleted() ? "取消删除选中行" : "删除选中行"}
              icon={selectionDeleted() ? "undo" : "trash"}
              variant="ghost"
              size="sm"
              disabled={!cells.range()}
              onPress={deleteSelected}
            />
          </View>
        ) : columnsState() ? null : (
          <Text class="flex-1 min-w-0 px-1.5 text-ui-xs text-muted-foreground line-clamp-1">
            {readOnly() ? "当前连接已开启「只读保护」，禁止编辑数据" : "此表没有主键，无法直接编辑"}
          </Text>
        )}
        <View class="flex-1" />
        {page().columns.length > 0 ? (
          <ColumnManager
            columns={managedColumns}
            hiddenKeys={hiddenCols}
            pinnedKeys={pinnedCols}
            hasCustomOrder={() => colOrder().length > 0}
            triggerLabel={() => columnLayoutBadge(page().columns.length, visibleColIndices().length, colLayout())}
            accessibilityLabel="管理显示和固定的列"
            persisted
            onToggleHide={toggleHideColumn}
            onTogglePin={togglePinColumn}
            onMove={moveColumn}
            onShowAll={showAllColumns}
            onKeepFirstOnly={keepFirstColumnOnly}
            onShowOnlyKeys={showOnlyColumns}
            onHideKeys={hideColumnsBatch}
            onShowKeys={showColumnsBatch}
            onReset={resetColumnLayout}
          />
        ) : null}
        <Button
          label="行详情"
          accessibilityLabel="切换右侧行详情面板"
          icon="panel-left"
          variant="ghost"
          size="sm"
          keys="mod+i"
          hint="在右侧竖排查看或直接修改选中行的所有字段"
          selected={inspectorOpen()}
          disabled={!page().rows.length}
          onPress={toggleInspector}
        />
        <Button
          label="查找"
          accessibilityLabel="在本页数据中查找"
          icon="search"
          variant="ghost"
          size="sm"
          keys="mod+f"
          hint="在本页已加载的数据中查找"
          disabled={!page().rows.length}
          onPress={find.show}
        />
        {page().rows.length ? (
          <Button
            label="复制为"
            accessibilityLabel="复制数据为"
            icon="chevron-down"
            variant="ghost"
            size="sm"
            onPress={() => void Menu.popup(cells.copyMenu(`本页 ${page().rows.length} 行`))}
          />
        ) : null}
        {!object().view && !readOnly() && tab().connectionId ? (
          <Button
            label="导入"
            accessibilityLabel="从 CSV 或 Excel 导入数据"
            icon="upload"
            variant="ghost"
            size="sm"
            onPress={() => importDialog.set({ connectionId: tab().connectionId!, schema: object().schema, table: object().name })}
          />
        ) : null}
        {page().rows.length || (page().total ?? 0) > 0 ? (
          <Button
            label="导出"
            accessibilityLabel="导出表数据"
            icon="download"
            variant="ghost"
            size="sm"
            onPress={() =>
              void Menu.popup(
                [
                  ...EXPORT_FORMATS.map(({ format, label }) => ({
                    label: `${label.replace("…", "")}（${query().filters.length || query().where ? "符合条件的" : ""}${page().total != null ? `全部 ${page().total} 行` : "全部行"}）…`,
                    onSelect: () =>
                      void exportTableRows(format, object().name, tab().connectionId!, buildSelectSql(object().schema, object().name, columns(), query(), false, 0, dialect())),
                  })),
                  { type: "separator" as const },
                  {
                    label: "导出表结构和数据（SQL 脚本）…",
                    onSelect: () => exportDialog.set({ connectionId: tab().connectionId!, schema: object().schema, tables: [object().name] }),
                  },
                ],
              )
            }
          />
        ) : null}
        <ToolbarSeparator />
        <Button label="刷新" accessibilityLabel="刷新数据" icon="refresh" variant="ghost" size="sm" keys="mod+r" disabled={live().loading} onPress={() => reload.set(reload() + 1)} />
      </View>

      <View class={loading() ? "h-[2px] bg-signal transition-colors duration-150" : "h-[2px] bg-transparent transition-colors duration-150"} />
      {find.open() ? (
        <FindBar
          find={find}
          note={page().hasMore || (page().total != null && page().total! > page().rows.length) ? `只在本页 ${page().rows.length} 行中查找；整张表请用筛选` : ""}
        />
      ) : null}
      {quickEdit() && canEditCoords(quickEdit()!.row, quickEdit()!.index) ? (
        <QuickEditBar
          active={isActiveData}
          rowNumber={page().offset + quickEdit()!.row + 1}
          column={page().columns[quickEdit()!.index]}
          info={columnInfo(page().columns[quickEdit()!.index].name)!}
          initial={
            stagedAt(quickEdit()!.row, quickEdit()!.index) !== undefined
              ? stagedAt(quickEdit()!.row, quickEdit()!.index)!
              : valueText(page().rows[quickEdit()!.row][quickEdit()!.index])
          }
          onCommit={(typed, move) => {
            const target = quickEdit()!;
            stage(target.row, target.index, typed);
            if (move) {
              const nextCol = nextEditableColumn(target.row, target.index, move);
              if (nextCol != null) {
                openQuickEdit({ row: target.row, index: nextCol });
                return;
              }
            }
            quickEdit.set(null);
          }}
          onExpand={() => {
            const target = quickEdit()!;
            quickEdit.set(null);
            viewCell(target.row, target.index + ROW_NUMBER);
          }}
          onCancel={() => quickEdit.set(null)}
        />
      ) : null}
      {pageError() ? (
        <Empty icon="close" tone="destructive" title="读取数据失败" detail={pageError()!}>
          {query().where ? <Button label="清除 WHERE 条件" onPress={clearWhere} /> : null}
          <Button label="重试" icon="refresh" onPress={() => reload.set(reload() + 1)} />
        </Empty>
      ) : columnsState() && "error" in columnsState()! ? (
        <View class="flex-1 items-center justify-center gap-2 px-6">
          <Text class="text-ui-sm font-semibold text-destructive">读取列信息失败</Text>
          <Text class="text-ui-sm text-foreground text-center">{(columnsState() as { error: string }).error}</Text>
        </View>
      ) : page().rows.length === 0 && !edits().inserts.length ? (
        columnsState() || live().loading ? (
          <TableSkeleton />
        ) : query().filters.length || query().where ? (
          <Empty icon="filter" title="没有符合条件的行" detail="调整上方 WHERE 或筛选条件后重试">
            <Button label="重置筛选" accessibilityLabel="清空全部筛选条件" onPress={clear} />
          </Empty>
        ) : (
          <Empty icon="table" title="表中没有数据" detail={editable() ? "可以点击「新增行」或「导入」添加数据" : undefined} />
        )
      ) : (
        <ResizablePanelGroup class="flex-1" axis="horizontal" handleClass="w-px bg-border hover:bg-signal/60 active:bg-signal transition-colors duration-100">
          <ResizablePanel minSize={220}>
            {/* Re-key DataTable only when hidden/pinned/ordered column structure changes so NSH rebuilds columns cleanly. */}
            {[ `${hiddenCols().join(",")}|${pinnedCols().join(",")}|${colOrder().join(",")}` ].map(() => (
              <DataTable
                // Dimmed while the next page is read, so a click is not taken for an answer.
                class={loading() ? "flex-1 opacity-60" : "flex-1"}
                onDoublePress={({ target }) => viewCell(target.row, target.column)}
                accessibilityLabel="表数据"
                fontFamily={gridFontFamily()}
                fontSize={gridFontSize()}
                rowHeight={gridRowHeight()}
                headerHeight={gridRowHeight()}
                ref={(ref) => (grid = ref)}
                rowHeader={false}
                stripe={gridStripe()}
                cellSelectable
                cellRangeSelectable
                resizableColumns
                movableColumns
                onColumnMove={({ order }) => handleHeaderColumnMove(order)}
                classes={GRID_CLASSES}
                selection={cells.selection()}
                onSelectionChange={({ selection }) => cells.select(selection)}
                onContextMenu={cellMenu}
                sort={gridSort()}
                onSortChange={({ sort }) =>
                  update({
                    sort: sort ? { column: page().columns[Number(sort.key)].name, descending: sort.direction === "descending" } : null,
                    page: 0,
                  })
                }
                cellClasses={find.open() ? [...gridCellClasses(), ...find.classes()] : gridCellClasses()}
                columns={gridColumns()}
                data={gridData()}
              />
            ))}
          </ResizablePanel>
          <ResizablePanel size={340} minSize={240} maxSize={520} visible={inspectorOpen()}>
            <RowInspector
              rowNumber={inspectedRowNumber}
              rowIndex={inspectedRowIndex}
              totalRows={() => page().rows.length}
              columns={() => page().columns}
              columnInfos={columns}
              row={inspectedRow}
              focusedColumn={inspectedFocusedColumn}
              stagedValues={inspectedStagedValues}
              editable={editable}
              modeHint={() =>
                editable()
                  ? "直接修改字段即可加入待写入修改，点击底部「写入数据库」后生效"
                  : readOnly()
                    ? "当前连接为只读保护，仅支持查看与复制"
                    : "此表没有主键，仅支持查看与复制"
              }
              onStage={(colIndex, typed) => {
                const rowIdx = inspectedRowIndex();
                if (rowIdx != null && canEditCoords(rowIdx, colIndex)) stage(rowIdx, colIndex, typed);
              }}
              onRevertField={(colIndex) => {
                const rowIdx = inspectedRowIndex();
                if (rowIdx != null && canEditCoords(rowIdx, colIndex)) {
                  stage(rowIdx, colIndex, valueText(page().rows[rowIdx][colIndex]));
                }
              }}
              onOpenViewer={(colIndex) => {
                const rowIdx = inspectedRowIndex();
                if (rowIdx != null) viewOrigCell(rowIdx, colIndex);
              }}
              onFilterValue={(colIndex) => {
                const rowIdx = inspectedRowIndex();
                const col = page().columns[colIndex];
                const val = rowIdx != null ? page().rows[rowIdx]?.[colIndex] : undefined;
                if (col && val) addCondition(cellFilter(col.name, val, true));
              }}
              tableDetails={() => {
                const id = tab().connectionId;
                const d = id ? cachedDetails(id, object().schema, object().name) : null;
                return d?.state === "ready" ? d.value : null;
              }}
              onJumpForeignKey={(link: ForeignKeyLink) => {
                const id = tab().connectionId;
                if (!id) return;
                openTableFiltered(id, { schema: link.schema, name: link.table, view: false }, [
                  { column: link.column, op: "=", value: link.value },
                ]);
              }}
              onNavigateRow={navigateInspectorRow}
              onClose={() => inspectorOpen.set(false)}
            />
          </ResizablePanel>
        </ResizablePanelGroup>
      )}

      <View>
        {counts().total ? (
          <View class="flex-row items-center gap-2 pl-3 pr-2 h-9 border-t border-warning/30 bg-warning/10 min-w-0">
            <View class="w-1.5 h-1.5 shrink-0 rounded-full bg-warning" />
            <Text class="shrink-0 text-ui-sm font-medium text-foreground line-clamp-1">{`${counts().total} 处修改尚未写入数据库`}</Text>
            <Text class="flex-1 min-w-0 text-ui-xs font-mono text-muted-foreground line-clamp-1">
              {[
                counts().updated ? `修改 ${counts().updated} 行` : "",
                counts().inserted ? `新增 ${counts().inserted} 行` : "",
                counts().deleted ? `删除 ${counts().deleted} 行` : "",
              ]
                .filter((t) => t)
                .join(" · ")}
            </Text>
            <BarButton label="查看将执行的 SQL" onPress={() => preview.set(true)} />
            <BarButton label="撤销全部修改" onPress={discard} />
            <BarButton label="写入数据库" primary onPress={() => void saveDataEdits(tab().id)} />
          </View>
        ) : null}
      </View>
      <View class="flex-row items-center gap-1.5 pl-3 pr-2 h-8 border-t border-border bg-muted/60 min-w-0">
        {cells.summary() ? (
          <View class="flex-1 min-w-0 flex-row items-center gap-2 overflow-hidden">
            <Text class="shrink-0 text-ui-xs font-mono text-foreground line-clamp-1">{cells.summary()!}</Text>
            <SelectionStatsBar stats={cells.stats()} chips={cells.statChips()} />
          </View>
        ) : (
          <Text class="flex-1 min-w-0 text-ui-xs font-mono text-muted-foreground line-clamp-1">{sql().replace(/\n\s*/g, " ")}</Text>
        )}
        <IconButton label="复制 SQL" icon="copy" size="sm" tone="muted-foreground" onPress={() => void copyText(sql(), " SQL")} />
        <ToolbarSeparator />
        <Text class="shrink-0 text-ui-xs font-mono text-muted-foreground line-clamp-1">
          {live().loading
            ? "正在读取…"
            : page().rows.length === 0
              ? "0 行"
              : page().total != null
                ? `第 ${page().offset + 1}–${page().offset + page().rows.length} 行，共 ${page().total} 行`
                : `第 ${page().offset + 1}–${page().offset + page().rows.length} 行 · 正在统计总行数…`}
        </Text>
        <View class="w-28 shrink-0">
          <SelectField
            label="每页行数"
            compact
            items={PAGE_SIZES.map((n) => ({ value: String(n), title: `每页 ${n}` }))}
            value={String(query().pageSize)}
            onChange={(value) => update({ pageSize: Number(value), page: 0 })}
          />
        </View>
        <IconButton label="上一页" icon="chevron-left" size="sm" keys="alt+left" disabled={query().page === 0} onPress={() => update({ page: query().page - 1 })} />
        <Text class="min-w-10 shrink-0 text-center text-ui-xs font-mono text-muted-foreground line-clamp-1">
          {pages() != null ? `${query().page + 1} / ${pages()}` : `第 ${query().page + 1} 页`}
        </Text>
        <IconButton
          label="下一页"
          icon="chevron-right"
          size="sm"
          keys="alt+right"
          disabled={pages() != null ? query().page + 1 >= pages()! : !page().hasMore}
          onPress={() => update({ page: query().page + 1 })}
        />
      </View>
      {viewed() ? (
        editedCell() ? (
          <ValueViewer
            cell={viewed()!}
            onClose={() => viewed.set(null)}
            staged={stagedAt(editedCell()!.row, editedCell()!.index)}
            validate={(text) => validateTyped(text, editedCell()!.info)}
            onSave={(text) => stage(editedCell()!.row, editedCell()!.index, text)}
          />
        ) : (
          <ValueViewer
            cell={viewed()!}
            onClose={() => viewed.set(null)}
            onFilter={() => addCondition(cellFilter(viewed()!.column.name, viewed()!.value, true))}
          />
        )
      ) : null}
      {rowForm() ? (
        <RowForm
          table={`${object().schema}.${object().name}`}
          columns={columns()}
          values={rowForm()!.index != null ? edits().inserts[rowForm()!.index!] : undefined}
          onClose={() => rowForm.set(null)}
          onRemove={
            rowForm()!.index != null
              ? () => setEdits({ inserts: edits().inserts.filter((_, i) => i !== rowForm()!.index) })
              : undefined
          }
          onSave={(values) => {
            const index = rowForm()!.index;
            const inserts = [...edits().inserts];
            if (index != null) inserts[index] = values;
            else inserts.push(values);
            setEdits({ inserts });
          }}
        />
      ) : null}
      {bulkEditOpen() && editableTargetsInSelection().length > 0 ? (
        <BulkEditModal
          count={editableTargetsInSelection().length}
          anyNullable={editableTargetsInSelection().some((t) => t.info.nullable)}
          onApply={(val) => stageBatchValue(val)}
          onClose={() => bulkEditOpen.set(false)}
        />
      ) : null}

      {pasteRowsOpen() ? (
        <PasteRowsModal
          tableName={object().name}
          columns={visiblePageCols()
            .map((c) => columnInfo(c.name))
            .filter((c): c is ColumnInfo => !!c)}
          allColumns={columns()}
          onInsert={(rows) => {
            setEdits({ inserts: [...edits().inserts, ...rows] });
            status.set(`已添加 ${rows.length} 行待写入记录（尚未写入数据库，点「写入数据库」生效）`);
          }}
          onClose={() => pasteRowsOpen.set(false)}
        />
      ) : null}

      {preview() ? (
        <Panel
          label="将执行的 SQL"
          title="将执行的 SQL"
          subtitle={`${counts().total} 处修改，按删除、修改、新增的顺序执行`}
          width="lg"
          height="h-[400px]"
          onClose={() => preview.set(false)}
          footerStart={<Button label="复制" icon="copy" variant="ghost" onPress={() => void copyText(statements(), " SQL")} />}
          footer={
            <>
              <Button label="关闭" onPress={() => preview.set(false)} />
              <Button
                label="写入数据库"
                variant="primary"
                onPress={() => {
                  preview.set(false);
                  void saveDataEdits(tab().id);
                }}
              />
            </>
          }
        >
          <SqlCodeView class="flex-1 bg-background border-t border-border" label="将执行的 SQL" value={statements()} />
        </Panel>
      ) : null}
    </View>
  );
}

/** Single-line inline Quick Edit Bar (F2) for rapid cell editing without opening a modal. */
function QuickEditBar(props: {
  active: () => boolean;
  rowNumber: number;
  column: QueryColumn;
  info: ColumnInfo;
  initial: Typed;
  onCommit: (value: Typed, move?: 1 | -1) => void;
  onExpand: () => void;
  onCancel: () => void;
}) {
  const draft = signal(props.initial ?? "");
  const isNull = signal(props.initial === null);
  const typed = (): Typed => (isNull() ? null : draft());
  const error = computed(() => validateTyped(typed(), props.info));

  // Sync when Tab jumps from one editable column to the next.
  let lastKey = `${props.rowNumber}:${props.column.name}`;
  effect(() => {
    const key = `${props.rowNumber}:${props.column.name}`;
    if (key !== lastKey) {
      lastKey = key;
      draft.set(props.initial ?? "");
      isNull.set(props.initial === null);
    }
  });

  function confirm(move?: 1 | -1) {
    if (error()) return;
    props.onCommit(typed(), move);
  }

  effect(() => {
    if (!props.active() || hasOpenModal()) return;
    return keymap.bind(
      {
        escape: props.onCancel,
        tab: () => confirm(1),
        "shift+tab": () => confirm(-1),
      },
      { when: "always" },
    );
  });

  return (
    <View class="border-b border-signal/35 bg-signal/6 px-2.5 py-1.5 gap-1">
      <View class="flex-row items-center gap-1.5 min-w-0">
        <Badge tone="signal" label={`第 ${props.rowNumber} 行`} mono />
        <Text class="max-w-28 shrink-0 text-ui-xs font-mono font-semibold text-foreground line-clamp-1">{props.column.name}</Text>
        <Input
          class={`flex-1 min-w-24 h-6 px-2 rounded-(--radius) border text-ui-sm font-mono bg-card text-foreground placeholder:text-muted-foreground ${
            error() ? "border-destructive" : "border-signal/60 focus:border-ring focus:ring-2 focus:ring-ring/20"
          }`}
          accessibilityLabel="快速编辑值"
          placeholder={isNull() ? "NULL（输入内容自动取消 NULL）" : `输入 ${props.column.dataType} 新值，Enter 确认，Tab 下一列`}
          autoFocus
          autoCorrect={false}
          value={isNull() ? "" : draft()}
          onChange={({ value }) => {
            if (isNull()) isNull.set(false);
            draft.set(value);
          }}
          onSubmit={() => confirm()}
        />
        {props.info.nullable ? (
          <CheckField label="NULL" checked={isNull()} onChange={(checked) => isNull.set(checked)} />
        ) : null}
        <Button label="确认" variant="primary" size="sm" keys="enter" disabled={!!error()} onPress={() => confirm()} />
        <Button label="下一列" variant="ghost" size="sm" keys="tab" disabled={!!error()} onPress={() => confirm(1)} />
        <Button label="展开…" accessibilityLabel="在弹窗编辑器中展开编辑" hint="在弹窗编辑器中修改或格式化 JSON / 长文本" variant="ghost" size="sm" onPress={props.onExpand} />
        <IconButton label="取消快速编辑" icon="close" size="sm" tone="muted-foreground" keys="escape" onPress={props.onCancel} />
      </View>
      {error() ? <Text class="text-ui-xs text-destructive pl-1">{error()!}</Text> : null}
    </View>
  );
}

/** Modal for staging a single uniform value or NULL across multiple selected table cells. */
function BulkEditModal(props: {
  count: number;
  anyNullable: boolean;
  onApply: (value: Typed) => { applied: number; skipped: number; error: string | null };
  onClose: () => void;
}) {
  const value = signal("");
  const error = signal<string | null>(null);

  function submit(val: Typed) {
    const res = props.onApply(val);
    if (res.error) error.set(res.error);
    else props.onClose();
  }

  keymap.bind({ escape: props.onClose }, { when: "always" });

  return (
    <Panel
      label="批量设置选中单元格值"
      icon="pencil"
      title={`批量修改 ${props.count} 个选中单元格`}
      subtitle="修改先加入待写入改动，核对无误后点击顶部「写入数据库」生效"
      width="sm"
      onClose={props.onClose}
      footerStart={
        props.anyNullable ? (
          <Button label="全部设为 NULL" variant="ghost" onPress={() => submit(null)} />
        ) : undefined
      }
      footer={
        <>
          <Button label="取消" onPress={props.onClose} />
          <Button label={`应用到 ${props.count} 格`} variant="primary" onPress={() => submit(value())} />
        </>
      }
    >
      <View class="gap-3 px-5 py-3">
        <Row label="统一新值" hint="主键列与二进制列已自动跳过；数值/日期列会先按列类型校验">
          <TextField
            label="批量设置的新值"
            mono
            autoFocus
            placeholder="输入要批量写入的值"
            value={value()}
            onChange={(v) => {
              value.set(v);
              if (error()) error.set(null);
            }}
            onSubmit={() => submit(value())}
          />
        </Row>
        {error() ? <Notice tone="danger" text={error()!} /> : null}
      </View>
    </Panel>
  );
}

/** Modal for pasting multi-row TSV/CSV data (e.g. from Excel) into staged table insert rows. */
function PasteRowsModal(props: {
  tableName: string;
  columns: ColumnInfo[];
  allColumns: ColumnInfo[];
  onInsert: (rows: Record<string, Typed>[]) => void;
  onClose: () => void;
}) {
  const raw = signal("");
  const hasHeader = signal(false);
  const userToggledHeader = signal(false);
  let editorRef: EditorRef | undefined;
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  function loadText(text: string) {
    raw.set(text);
    editorRef?.setValue(text);
    if (!userToggledHeader()) {
      const parsed = parseTabularPaste(text);
      if (parsed.rows.length > 0) {
        hasHeader.set(looksLikeHeaderRow(parsed.rows[0], props.allColumns.map((c) => c.name)));
      }
    }
  }

  async function readClipboard() {
    try {
      const text = await Clipboard.readText();
      if (alive && text && text.trim()) loadText(text);
    } catch {
      // Ignore unavailable clipboard in headless/restricted environments cleanly.
    }
  }

  void readClipboard();

  const parsed = computed(() => parseTabularPaste(raw()));
  const mapped = computed(() =>
    mapPastedRowsToInserts(parsed().rows, hasHeader() ? props.allColumns : props.columns, hasHeader()),
  );

  function apply() {
    const res = mapped();
    if (!res.inserts.length || res.errors.length > 0) return;
    props.onInsert(res.inserts);
    props.onClose();
  }

  keymap.bind({ escape: props.onClose, "mod+enter": apply }, { when: "always" });

  return (
    <Panel
      label="粘贴多行数据"
      icon="upload"
      title={`粘贴多行数据到「${props.tableName}」`}
      subtitle="支持直接粘贴 Excel / Numbers（制表符分隔）或 CSV；先加入待写入新增行，确认后再写入数据库"
      width="lg"
      height="h-[520px]"
      onClose={props.onClose}
      footerStart={
        <Button label="重新读取剪贴板" icon="copy" variant="ghost" onPress={() => void readClipboard()} />
      }
      footer={
        <>
          <Button label="取消" onPress={props.onClose} />
          <Button
            label={`加入待写入列表 (${mapped().inserts.length} 行)`}
            variant="primary"
            disabled={mapped().inserts.length === 0 || mapped().errors.length > 0}
            onPress={apply}
          />
        </>
      }
    >
      <View class="flex-1 min-h-0 px-5 pb-3 gap-2.5">
        <View class="flex-row items-center justify-between gap-2">
          <CheckField
            label="首行为列名（按列名匹配字段）"
            checked={hasHeader()}
            onChange={(checked) => {
              userToggledHeader.set(true);
              hasHeader.set(checked);
            }}
          />
          <Text class="text-ui-xs font-mono text-muted-foreground">
            {parsed().rows.length > 0
              ? `已识别 ${parsed().delimiter === "\t" ? "TSV (Excel)" : "CSV"} · ${mapped().inserts.length} 行 · ${mapped().matchedColumns.length} 列`
              : "等待粘贴数据…"}
          </Text>
        </View>
        <View class="flex-1 min-h-[160px] rounded-(--radius) border border-input overflow-hidden">
          <Editor
            ref={(ref) => (editorRef = ref)}
            class="flex-1 bg-card"
            accessibilityLabel="粘贴多行数据文本框"
            softWrap={false}
            highlighting={false}
            fontFamily={appearance().editorFont}
            fontSize={appearance().editorFontSize}
            lineHeight={editorLineHeightPx()}
            classes={{ content: "px-3 py-2 font-mono", selection: "bg-signal/25" }}
            defaultValue={untracked(raw)}
            onChange={({ value }) => {
              raw.set(value);
              if (!userToggledHeader()) {
                const p = parseTabularPaste(value);
                if (p.rows.length > 0) hasHeader.set(looksLikeHeaderRow(p.rows[0], props.allColumns.map((c) => c.name)));
              }
            }}
          />
        </View>
        {mapped().matchedColumns.length > 0 ? (
          <View class="flex-row flex-wrap items-center gap-1">
            <Text class="text-ui-xs text-muted-foreground">映射列：</Text>
            {mapped().matchedColumns.slice(0, 12).map((col) => (
              <Badge tone="signal" mono label={col} />
            ))}
            {mapped().matchedColumns.length > 12 ? (
              <Badge tone="neutral" label={`+${mapped().matchedColumns.length - 12}`} />
            ) : null}
          </View>
        ) : null}
        {mapped().errors.length > 0 ? (
          <Notice tone="danger" text={mapped().errors.join("\n")} />
        ) : null}
      </View>
    </Panel>
  );
}
