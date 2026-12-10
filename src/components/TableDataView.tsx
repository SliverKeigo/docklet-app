// A table's rows: conditions on top, the grid (sorted by its headers), and the
// SQL and paging at the bottom. Conditions are edited as a draft and take
// effect on 应用筛选 (or Return in a value), as against a real database each
// change is a round trip.
import { cleanup, computed, effect, keymap, signal, Text, untracked, View } from "nsh";
import { DataTable, type DataTableContextMenu, type DataTableRef, Editor, Input } from "nsh/base";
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
import { type DataEdits, editCount, editStatements, isBinary, keyId, type Typed, validateTyped, valueText } from "../sql/edits";
import { copyText, saveDataEdits } from "../state/commands";
import { EXPORT_FORMATS, exportTableRows } from "../state/exporting";
import { cellFilter, cellText } from "../state/gridText";
import { cachedDetails, ensureDetails, errorText } from "../state/live";
import { gridFontFamily, gridFontSize, gridRowHeight, gridStripe, nullDisplayText } from "../state/appearance";
import { activeTabId, connectionKindOf, exportDialog, importDialog, isReadOnlyConnection, openTableFiltered, setDataEdits, setFilterDraft, setTableQuery, tableColumns, tableColumnsState, tableDataRevision, tabs } from "../state/store";
import { fetchLiveCount, fetchLivePage, getCachedPage, prefetchLivePage, setCachedPage, type TablePage } from "../state/tableData";
import { SelectField, TextField } from "../ui/form";
import { Button, IconButton } from "../ui/Button";
import { gridSelection } from "./gridSelection";
import { FindBar, gridFind } from "./FindBar";
import { ValueViewer, type ViewedCell } from "./ValueViewer";
import { RowForm } from "./RowForm";
import { Icon, type IconName } from "../ui/Icon";
import { columnWidth, formatValue, isNumericColumn } from "./ResultGrid";
import type { Value } from "../types/database";
import { Badge, Empty, Panel, GRID_CLASSES, GRID_FONT_SIZE, GRID_ROW_HEIGHT, NUMERIC_CELL, ToolbarSeparator } from "../ui/surface";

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
                  setCachedPage(key, updated);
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

  // The typed WHERE, edited here and applied on Return.
  const whereDraft = signal(query().where ?? "");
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

  const viewed = signal<ViewedCell | null>(null);
  function viewCell(row: number | null | undefined, gridColumn: number | null | undefined) {
    if (row != null && row >= page().rows.length) {
      const index = row - page().rows.length;
      if (index < edits().inserts.length) rowForm.set({ index });
      return;
    }
    const index = (gridColumn ?? -1) - ROW_NUMBER;
    const column = page().columns[index];
    const value = row != null ? page().rows[row]?.[index] : undefined;
    if (column && value) viewed.set({ column, value, row: page().offset + row! + 1 });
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

  const singleCell = () => {
    const r = cells.range();
    return r && r.top === r.bottom && r.left === r.right ? r : null;
  };
  const rowForm = signal<{ index: number | null } | null>(null);
  const preview = signal(false);
  const statements = computed(() =>
    editStatements(object().schema, object().name, columns(), edits(), dialect()).map((s) => `${s.sql};`).join("\n"),
  );
  function discard() {
    setDataEdits(tab().id, { updates: {}, inserts: [], deletes: {} });
  }

  let grid: DataTableRef | undefined;
  /** A new page or order starts at its first row, with nothing selected. */
  const update = (change: Partial<TableQuery>) => {
    cells.selection.set(null);
    setTableQuery(tab().id, { ...query(), ...change });
    grid?.scrollToRow(0);
  };

  // Keyboard ergonomics inside an active table data tab: ⌘R refreshes, ⌥←/⌥→ flips pages.
  keymap.bind(
    {
      "mod+r": () => {
        if (isActiveData() && !live().loading) reload.set(reload() + 1);
      },
      "alt+left": () => {
        if (isActiveData() && query().page > 0) update({ page: query().page - 1 });
      },
      "alt+right": () => {
        if (isActiveData() && (pages() != null ? query().page + 1 < pages()! : page().hasMore)) update({ page: query().page + 1 });
      },
    },
    { when: "always" },
  );

  // The page's rows only: what is selected and copied is what is shown.
  const cells = gridSelection(
    () => ({ columns: page().columns, rows: page().rows, table: `${object().schema}.${object().name}`, dialect: dialect() }),
    ROW_NUMBER,
    isActiveData,
  );
  const find = gridFind(
    () => page().rows,
    ROW_NUMBER,
    ({ row, column }) => {
      cells.selection.set({ row, column: column + ROW_NUMBER });
      grid?.scrollToRow(row);
      grid?.scrollToColumn(String(column));
    },
    isActiveData,
  );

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
  const gridCellClasses = computed(() => {
    const p = page();
    const e = edits();
    const hasDeletes = Object.keys(e.deletes).length > 0;
    const hasUpdates = Object.keys(e.updates).length > 0;
    const hasRowEdits = hasDeletes || hasUpdates;
    const out: { row: number; column: number; class: string }[] = [];
    for (let r = 0; r < p.rows.length; r++) {
      const row = p.rows[r];
      let id: string | null = null;
      if (hasRowEdits) {
        const key = keyOf(r);
        id = key ? keyId(key) : null;
      }
      if (id && hasDeletes && id in e.deletes) {
        for (let column = 0; column < p.columns.length; column++) {
          out.push({ row: r, column: column + ROW_NUMBER, class: "bg-destructive/12 text-destructive" });
        }
        continue;
      }
      const changed = id && hasUpdates ? e.updates[id]?.values : undefined;
      for (let column = 0; column < row.length; column++) {
        if (changed && p.columns[column].name in changed) {
          out.push({ row: r, column: column + ROW_NUMBER, class: "bg-warning/18 text-foreground" });
        } else if (row[column].type === "null") {
          out.push({ row: r, column: column + ROW_NUMBER, class: "text-muted-foreground italic" });
        }
      }
    }
    for (let i = 0; i < e.inserts.length; i++) {
      const r = p.rows.length + i;
      for (let column = 0; column < p.columns.length; column++) {
        out.push({ row: r, column: column + ROW_NUMBER, class: "bg-success/12" });
      }
    }
    return out;
  });
  // Compute column widths in JS once per column set (no native `autoFit`, which
  // otherwise forces CoreText measurement across every cell of wide tables on
  // the main thread). Widths stay stable across page flips.
  const measuredWidths = new Map<string, number>();
  const gridColumns = computed(() => {
    const p = page();
    const rowWidth = Math.max(40, String(p.offset + p.rows.length).length * 8 + 18);
    let sample: string[][] | null = null;
    const widthFor = (name: string, dataType: string, index: number) => {
      const existing = measuredWidths.get(name);
      if (existing != null) return existing;
      if (!sample) sample = p.rows.slice(0, 50).map((row) => row.map(formatValue));
      const minW = Math.max(columnKind(dataType) === "date" ? 170 : 90, name.length * 8 + 40);
      const w = columnWidth(name, minW, sample, index);
      measuredWidths.set(name, w);
      return w;
    };
    return [
      {
        key: "row",
        title: "",
        width: rowWidth,
        align: "end" as const,
        fixed: "left" as const,
        resizable: false,
        cellClass: GRID_CLASSES.rowHeader,
      },
      ...p.columns.map((column, index) => ({
        key: String(index),
        title: column.name,
        sortable: true,
        width: widthFor(column.name, column.dataType, index),
        minWidth: 60,
        // Numbers line up on the right in their cells; titles all start at the left.
        align: "start" as const,
        cellClass: isNumericColumn(column.dataType, p.rows, index) ? NUMERIC_CELL : null,
      })),
      // Takes the width the columns leave, so the grid's lines reach the edge.
      { key: "__fill", title: "", width: 0, minWidth: 0, grow: 1, resizable: false, selectable: false },
    ];
  });
  const gridData = computed(() => {
    const p = page();
    const e = edits();
    const hasUpdates = Object.keys(e.updates).length > 0;
    const shown = (text: Typed) => (text === null ? nullDisplayText() : text);
    const out: Record<string, string>[] = new Array(p.rows.length + e.inserts.length);
    for (let r = 0; r < p.rows.length; r++) {
      const row = p.rows[r];
      const rec: Record<string, string> = { row: String(p.offset + r + 1) };
      const changed = hasUpdates ? (() => { const key = keyOf(r); return key ? e.updates[keyId(key)]?.values : undefined; })() : undefined;
      for (let index = 0; index < row.length; index++) {
        const name = p.columns[index].name;
        rec[String(index)] = changed && name in changed ? shown(changed[name]) : formatValue(row[index]);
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
    const index = cells.selectAt(event);
    if (index == null) return;
    const column = page().columns[index];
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
      const fkItems: MenuItem[] = [];
      const connId = tab().connectionId;
      const detailsLoaded = connId ? cachedDetails(connId, object().schema, object().name) : null;
      if (connId && value && value.type !== "null" && detailsLoaded?.state === "ready") {
        const valStr = cellText(value);
        const colUpper = column.name.toUpperCase();
        for (const constraint of detailsLoaded.value.constraints) {
          if (constraint.kind !== "foreignKey" || !constraint.references) continue;
          const pos = constraint.columns.findIndex((c) => c.toUpperCase() === colUpper);
          const targetCol = pos >= 0 ? constraint.references.columns[pos] : undefined;
          if (!targetCol) continue;
          const ref = constraint.references;
          fkItems.push({
            label: `跳转到关联表 ${ref.table} (${targetCol} = ${valStr.length > 24 ? `${valStr.slice(0, 24)}…` : valStr})`,
            onSelect: () =>
              openTableFiltered(connId, { schema: ref.schema, name: ref.table, view: false }, [
                { column: targetCol, op: "=", value: valStr },
              ]),
          });
        }
        for (const rb of detailsLoaded.value.referencedBy) {
          const pos = rb.referencedColumns.findIndex((c) => c.toUpperCase() === colUpper);
          const childCol = pos >= 0 ? rb.columns[pos] : undefined;
          if (!childCol) continue;
          fkItems.push({
            label: `查看被引用记录：${rb.table}.${childCol}`,
            onSelect: () =>
              openTableFiltered(connId, { schema: rb.schema, name: rb.table, view: false }, [
                { column: childCol, op: "=", value: valStr },
              ]),
          });
        }
      }
      items.push(
        { type: "separator" },
        ...(value
          ? [{ label: canEditCell ? "编辑此单元格…" : "查看完整值…", onSelect: () => viewCell(event.row, event.column) }]
          : []),
        ...(canEditCell && info!.nullable && value!.type !== "null" && event.row != null
          ? [{ label: "设为 NULL", onSelect: () => stage(event.row!, index, null) }]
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
        <View class="flex-row items-center gap-2 px-2.5 h-9">
          <View
            class={`flex-1 flex-row items-center h-7 pl-1.5 pr-1 rounded-md border bg-card focus-within:ring-2 focus-within:ring-ring/20 ${
              whereDirty() ? "border-signal" : "border-input/80 focus-within:border-ring"
            }`}
          >
            <View class="px-1.5 h-[18px] justify-center rounded bg-signal/10">
              <Text class="text-ui-xs font-mono font-semibold text-signal">WHERE</Text>
            </View>
            <Input
              class="flex-1 px-2 text-ui-sm font-mono text-foreground placeholder:text-muted-foreground"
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

      <View class="flex-row items-center gap-1 px-2 h-8 border-b border-border/70 bg-background">
        {editable() ? (
          <View class="flex-row items-center gap-0.5">
            <Button label="新增行" icon="plus" variant="ghost" size="sm" onPress={() => rowForm.set({ index: null })} />
            <Button
              label="编辑单元格"
              icon="pencil"
              variant="ghost"
              size="sm"
              disabled={!singleCell()}
              onPress={() => viewCell(singleCell()!.top, singleCell()!.left + ROW_NUMBER)}
            />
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
          <Text class="px-1.5 text-ui-xs text-muted-foreground">
            {readOnly() ? "当前连接已开启「只读保护」，禁止编辑数据" : "此表没有主键，无法直接编辑"}
          </Text>
        )}
        <View class="flex-1" />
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
      )}

      <View>
        {counts().total ? (
          <View class="flex-row items-center gap-2 pl-3 pr-2 h-9 border-t border-warning/30 bg-warning/10">
            <View class="w-1.5 h-1.5 rounded-full bg-warning" />
            <Text class="text-ui-sm font-medium text-foreground">{`${counts().total} 处修改尚未写入数据库`}</Text>
            <Text class="flex-1 text-ui-xs font-mono text-muted-foreground line-clamp-1">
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
      <View class="flex-row items-center gap-1.5 pl-3 pr-2 h-8 border-t border-border bg-muted/60">
        {cells.summary() ? (
          <Text class="flex-1 text-ui-xs font-mono text-foreground line-clamp-1">{cells.summary()!}</Text>
        ) : (
          <Text class="flex-1 text-ui-xs font-mono text-muted-foreground line-clamp-1">{sql().replace(/\n\s*/g, " ")}</Text>
        )}
        <IconButton label="复制 SQL" icon="copy" size="sm" tone="muted-foreground" onPress={() => void copyText(sql(), " SQL")} />
        <ToolbarSeparator />
        <Text class="text-ui-xs font-mono text-muted-foreground">
          {live().loading
            ? "正在读取…"
            : page().rows.length === 0
              ? "0 行"
              : page().total != null
                ? `第 ${page().offset + 1}–${page().offset + page().rows.length} 行，共 ${page().total} 行`
                : `第 ${page().offset + 1}–${page().offset + page().rows.length} 行 · 正在统计总行数…`}
        </Text>
        <View class="w-24">
          <SelectField
            label="每页行数"
            compact
            items={PAGE_SIZES.map((n) => ({ value: String(n), title: `每页 ${n}` }))}
            value={String(query().pageSize)}
            onChange={(value) => update({ pageSize: Number(value), page: 0 })}
          />
        </View>
        <IconButton label="上一页" icon="chevron-left" size="sm" keys="alt+left" disabled={query().page === 0} onPress={() => update({ page: query().page - 1 })} />
        <Text class="min-w-10 text-center text-ui-xs font-mono text-muted-foreground">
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
          <Editor
            class="flex-1 bg-background border-t border-border"
            accessibilityLabel="将执行的 SQL"
            readOnly
            softWrap
            fontSize={12}
            lineHeight={18}
            classes={{ content: "px-4 pt-2 font-mono", selection: "bg-signal/25" }}
            value={statements()}
          />
        </Panel>
      ) : null}
    </View>
  );
}
