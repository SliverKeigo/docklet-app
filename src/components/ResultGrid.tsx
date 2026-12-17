import { cleanup, computed, effect, keymap, Scroll, signal, Text, View, type JSX } from "nsh";
import { Button as BaseButton, DataTable, type DataTableContextMenu, type DataTableRef, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { parseSqlErrorLocation } from "../sql/errorLocation";
import { columnKind } from "../sql/select";
import { copyText, goToPage, setResultPageSize, stopActiveQuery, toggleResults } from "../state/commands";
import { sourceTable } from "../state/copyFormats";
import { pageable } from "../sql/paging";
import { gridFontFamily, gridFontSize, gridRowHeight, gridStripe, nullDisplayText } from "../state/appearance";
import {
  applyHeaderColumnMove,
  columnLayoutBadge,
  EMPTY_COLUMN_LAYOUT,
  emptyColumnKeys,
  hideColumnKeys,
  moveColumnKey,
  resolveColumnOrder,
  resolveVisibleIndices,
  showColumnKeys,
  showOnlyColumnKeys,
  toggleHideColumnKey,
  togglePinColumnKey,
  type ColumnLayoutState,
} from "../state/columnLayout";
import { ColumnManager, type ManagedColumn } from "./ColumnManager";
import { activeQuerySql, activeTab, catalogOf, connectionKindOf, hasOpenModal, openExtension, openTableFiltered, pinQueryResult, queryTab, resultCollapsed, resultPageSize, resultPane, status, unpinQueryResult } from "../state/store";
import { extensionCommandsFor } from "../state/extensions";
import { EXPORT_FORMATS, exportQueryResult } from "../state/exporting";
import { filterResultIndices, sortResultIndices } from "../state/resultFilter";
import { diffQueryResults, formatDiffMarkdown, guessDiffKeyColumn, type DiffRowKind } from "../state/resultDiff";
import type { PinnedQueryResult, ScriptStep } from "../types/app";
import { cachedDetails, ensureDetails, errorText } from "../state/live";
import { cellText } from "../state/gridText";
import { native } from "../state/native";
import type { DatabaseKind, QueryResult, Value } from "../types/database";
import { gridSelection } from "./gridSelection";
import { FindBar, gridFind } from "./FindBar";
import { Badge, Dot, Empty, GRID_CLASSES, Notice, NUMERIC_CELL, ToolbarSeparator } from "../ui/surface";
import { SearchField, SelectField } from "../ui/form";
import { TabBar } from "../ui/TabBar";
import { SHORTCUTS } from "./MainToolbar";
import { Button, IconButton } from "../ui/Button";
import { ValueViewer, type ViewedCell } from "./ValueViewer";
import { type ForeignKeyLink, foreignKeyLinksForCell, parseSourceTableRef, RowInspector, SelectionStatsBar } from "./RowInspector";
import { revealSqlLine, sqlEditorFocused } from "./SqlEditor";

export function formatValue(value: Value, nullLabel = nullDisplayText()): string {
  switch (value.type) {
    case "null":
      return nullLabel;
    case "bytes":
      return `<${value.value.length} bytes>`;
    default:
      return String(value.value);
  }
}

/** The grid look shared by the result and structure tables. */

type Pane = "result" | "message";

const NUMERIC_TYPE = /^(NUMBER|INTEGER|INT|TINYINT|SMALLINT|MEDIUMINT|BIGINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC|MONEY|SMALLMONEY|BINARY_FLOAT|BINARY_DOUBLE)\b/i;

/** Numbers line up on the right, as in a spreadsheet. */
export function isNumericColumn(dataType: string, rows: Value[][], index: number): boolean {
  if (NUMERIC_TYPE.test(dataType)) return true;
  const values = rows.slice(0, SAMPLE_ROWS).map((row) => row[index]).filter((v) => v && v.type !== "null");
  return values.length > 0 && values.every((v) => v.type === "int" || v.type === "float");
}

/** Rows looked at for a column's width and alignment: measuring all of them made big results slow. */
const SAMPLE_ROWS = 100;
const MAX_COLUMN_WIDTH = 360;

/** Text width in grid pixels, a wide (CJK) character counting twice. */
function textWidth(text: string): number {
  let units = 0;
  for (const ch of text) units += ch.charCodeAt(0) > 0x2e80 ? 2 : 1;
  return units * 7.8;
}

export function columnWidth(name: string, minWidth: number, data: string[][], index: number): number {
  let widest = textWidth(name) + 20;
  for (let i = 0; i < data.length && i < SAMPLE_ROWS; i++) widest = Math.max(widest, textWidth(data[i][index] ?? ""));
  return Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(minWidth, widest + 24)));
}

/** Grid columns before the result's: the row numbers. */
const ROW_NUMBER = 1;

/** Rows fetched around the ones in view, above and below, so a scroll rarely waits. */
const WINDOW_MARGIN = 300;

function ResultTable(props: { result: QueryResult; sql: string; dialect: DatabaseKind; connectionId?: string | null; paged?: boolean; footer?: JSX.Element }) {
  const initialResult = props.result;
  const total = initialResult.totalRows ?? initialResult.rows.length;
  // Resolve the query's primary FROM table against cached schema objects so FK jump works
  // seamlessly in both query result context menus and the Row Inspector drawer.
  const sourceRef = computed<{ schema: string; table: string } | null>(() => {
    const connId = props.connectionId;
    if (!connId) return null;
    const cat = catalogOf(connId);
    const parsed = parseSourceTableRef(sourceTable(props.sql), cat.defaultSchema);
    if (!parsed) return null;
    const match = cat.tables.find(
      (t) => t.schema.toUpperCase() === parsed.schema.toUpperCase() && t.name.toUpperCase() === parsed.table.toUpperCase(),
    );
    return match ? { schema: match.schema, table: match.name } : parsed;
  });
  const sourceDetails = computed(() => {
    const connId = props.connectionId;
    const ref = sourceRef();
    if (!connId || !ref) return null;
    const loaded = cachedDetails(connId, ref.schema, ref.table);
    return loaded?.state === "ready" ? loaded.value : null;
  });
  function jumpForeignKey(link: ForeignKeyLink) {
    const connId = props.connectionId;
    if (!connId) return;
    openTableFiltered(connId, { schema: link.schema, name: link.table, view: false }, [
      { column: link.column, op: "=", value: link.value },
    ]);
  }
  // Local instant filter & client-side column sort work whenever all rows of this
  // result/page are already loaded in memory (virtualized 60k "全部行" stays native).
  const canLocalTransform = total <= initialResult.rows.length;
  const localFilter = signal("");
  const localSort = signal<{ column: number; descending: boolean } | null>(null);
  const visibleIndices = computed<number[] | null>(() => {
    if (!canLocalTransform) return null;
    const q = localFilter().trim();
    const s = localSort();
    if (!q && !s) return null;
    const base = q ? filterResultIndices(initialResult.columns, initialResult.rows, q) : initialResult.rows.map((_, i) => i);
    return s ? sortResultIndices(base, initialResult.rows, s.column, s.descending) : base;
  });
  const gridSort = computed(() => {
    const s = localSort();
    return s ? { key: String(s.column), direction: (s.descending ? "descending" : "ascending") as "ascending" | "descending" } : null;
  });

  // The rows JS holds: a window of a paged result, the rest stay native.
  const loaded = signal<{ start: number; rows: Value[][] }>({ start: 0, rows: initialResult.rows });
  // By row number, holes where nothing is loaded: selection, find and menus read it.
  const rows = computed(() => {
    const idx = visibleIndices();
    if (idx) return idx.map((i) => initialResult.rows[i]);
    const window = loaded();
    if (window.start === 0) return window.rows;
    const out: Value[][] = [];
    window.rows.forEach((row, i) => (out[window.start + i] = row));
    return out;
  });
  const displayTotal = computed(() => visibleIndices()?.length ?? total);
  const covers = (window: { start: number; end: number }, range: { start: number; end: number }) =>
    range.start >= window.start && Math.min(range.end, total) <= window.end;
  // The rows in view now, and the window being fetched: a scroll fires many
  // range events, and one fetch serves all those inside its window.
  let inView = { start: 0, end: 0 };
  let fetching: { start: number; end: number } | null = null;
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });
  async function showRows(range: { start: number; end: number }) {
    inView = range;
    const window = loaded();
    if (total <= initialResult.rows.length) return;
    if (covers({ start: window.start, end: window.start + window.rows.length }, range)) return;
    if (fetching && covers(fetching, range)) return;
    const wanted = { start: Math.max(0, range.start - WINDOW_MARGIN), end: Math.min(total, range.end + WINDOW_MARGIN) };
    fetching = wanted;
    try {
      const fetched = await native.fetchRows(initialResult.queryId, wanted.start, wanted.end);
      if (disposed) return;
      if (fetching === wanted) fetching = null;
      // Taken unless the view moved past it meanwhile; then a fetch for there is under way.
      if (covers(wanted, inView) || !fetching) loaded.set({ start: wanted.start, rows: fetched });
    } catch (error) {
      if (disposed) return;
      if (fetching === wanted) fetching = null;
      status.set(errorText(error));
    }
  }
  const isActiveResult = () => activeTab()?.kind === "query" && !resultCollapsed() && resultPane() !== "message";
  const isResultFindEnabled = () => isActiveResult() && !sqlEditorFocused();

  // Wide-result column visibility, left-pinning & ordering (keyed by original column index string so duplicate JOIN names stay distinct).
  const allColKeys = initialResult.columns.map((_, i) => String(i));
  const colLayout = signal<ColumnLayoutState>(EMPTY_COLUMN_LAYOUT);
  const pinnedCols = computed(() => colLayout().pinned);
  const hiddenCols = computed(() => colLayout().hidden);
  const colOrder = computed(() => colLayout().order);
  const visibleColIndices = computed(() => resolveVisibleIndices(allColKeys, colLayout()));
  const visibleCols = computed(() => {
    const cols = initialResult.columns;
    const idx = visibleColIndices();
    return idx.map((i) => cols[i]).filter((c): c is QueryResult["columns"][number] => Boolean(c));
  });
  const visibleRows = computed(() => {
    const all = rows();
    const idx = visibleColIndices();
    if (idx.length === initialResult.columns.length && idx.every((v, i) => v === i)) return all;
    const out: Value[][] = [];
    all.forEach((row, r) => {
      if (row) out[r] = idx.map((i) => row[i]);
    });
    return out;
  });
  const origColIndex = (visIdx: number) => visibleColIndices()[visIdx] ?? visIdx;

  const colNameOf = (key: string) => initialResult.columns[Number(key)]?.name ?? `#${Number(key) + 1}`;
  function togglePinColumnKeyAction(key: string) {
    const name = colNameOf(key);
    const { next, pinnedNow } = togglePinColumnKey(colLayout(), key);
    colLayout.set(next);
    status.set(pinnedNow ? `已固定列「${name}」到左侧` : `已取消固定列「${name}」`);
  }
  function toggleHideColumnKeyAction(key: string) {
    const name = colNameOf(key);
    const { next, hiddenNow, blocked } = toggleHideColumnKey(allColKeys, colLayout(), key);
    if (blocked) {
      status.set("至少保留 1 列可见");
      return;
    }
    if (hiddenNow) cells.selection.set(null);
    colLayout.set(next);
    if (hiddenNow) status.set(`已隐藏列「${name}」（可在右上角「列」面板中恢复）`);
  }
  function moveColumn(key: string, targetIndex: number) {
    const next = moveColumnKey(allColKeys, colLayout(), key, targetIndex);
    if (next === colLayout()) return;
    cells.selection.set(null);
    colLayout.set(next);
  }
  function handleHeaderColumnMove(headerKeys: string[]) {
    const next = applyHeaderColumnMove(allColKeys, colLayout(), headerKeys);
    if (next === colLayout()) return;
    cells.selection.set(null);
    colLayout.set(next);
  }
  function showAllColumns() {
    colLayout.set({ ...colLayout(), hidden: [] });
    status.set("已显示全部列");
  }
  function keepFirstColumnOnly() {
    const ordered = resolveColumnOrder(allColKeys, colOrder());
    if (!ordered.length) return;
    cells.selection.set(null);
    colLayout.set(showOnlyColumnKeys(allColKeys, colLayout(), [ordered[0]]));
    status.set(`已仅保留列「${colNameOf(ordered[0])}」，其余列已隐藏`);
  }
  function showOnlyColumns(keys: string[]) {
    cells.selection.set(null);
    colLayout.set(showOnlyColumnKeys(allColKeys, colLayout(), keys));
    status.set(`已仅显示 ${keys.length} 个匹配列`);
  }
  function hideColumnsBatch(keys: string[]) {
    const { next, hiddenAdded, keptFallback } = hideColumnKeys(allColKeys, colLayout(), keys);
    if (!hiddenAdded) return;
    cells.selection.set(null);
    colLayout.set(next);
    status.set(keptFallback ? `已隐藏 ${hiddenAdded} 列（至少保留 1 列可见）` : `已隐藏 ${hiddenAdded} 列`);
  }
  function showColumnsBatch(keys: string[]) {
    const next = showColumnKeys(colLayout(), keys);
    if (next === colLayout()) return;
    colLayout.set(next);
  }
  function resetColumnLayout() {
    cells.selection.set(null);
    colLayout.set(EMPTY_COLUMN_LAYOUT);
    status.set("已恢复全部列显示、取消固定并还原默认顺序");
  }
  const emptyColSet = computed(() => new Set(emptyColumnKeys(allColKeys, rows())));
  const managedColumns = computed<ManagedColumn[]>(() => {
    const cols = initialResult.columns;
    const empty = emptyColSet();
    return resolveColumnOrder(allColKeys, colOrder()).map((key) => {
      const col = cols[Number(key)];
      return {
        key,
        name: col?.name ?? `#${Number(key) + 1}`,
        dataType: col?.dataType || undefined,
        allNull: empty.has(key),
      };
    });
  });

  const cells = gridSelection(
    () => ({
      columns: visibleCols(),
      rows: visibleRows(),
      total: displayTotal(),
      load:
        !visibleIndices() && total > initialResult.rows.length
          ? async (top, bottom) => {
              const fetched = await native.fetchRows(initialResult.queryId, top, bottom + 1);
              const idx = visibleColIndices();
              return idx.length === initialResult.columns.length ? fetched : fetched.map((r) => idx.map((i) => r[i]));
            }
          : undefined,
      table: sourceTable(props.sql),
      dialect: props.dialect,
    }),
    ROW_NUMBER,
    isActiveResult,
  );
  const viewed = signal<ViewedCell | null>(null);
  function originalRowNumber(displayRow: number): number {
    const idx = visibleIndices();
    return (idx ? idx[displayRow] ?? displayRow : displayRow) + 1;
  }
  function viewOrigCell(row: number | null | undefined, index: number) {
    const column = initialResult.columns[index];
    const value = row != null ? rows()[row]?.[index] : undefined;
    if (column && value) viewed.set({ column, value, row: originalRowNumber(row!) });
  }
  function viewCell(row: number | null | undefined, gridColumn: number | null | undefined) {
    const visIdx = (gridColumn ?? -1) - ROW_NUMBER;
    if (visIdx < 0) return;
    viewOrigCell(row, origColIndex(visIdx));
  }
  let grid: DataTableRef | undefined;
  const find = gridFind(
    () => visibleRows(),
    ROW_NUMBER,
    ({ row, column }) => {
      cells.selection.set({ row, column: column + ROW_NUMBER });
      grid?.scrollToRow(row);
      grid?.scrollToColumn(String(origColIndex(column)));
    },
    isResultFindEnabled,
  );

  // Right-side Row Inspector (⌘I) for wide query results.
  const inspectorOpen = signal(false);
  const inspectedRowIndex = computed(() => {
    const r = cells.range();
    if (!r || r.top < 0 || r.top >= displayTotal()) return null;
    return r.top;
  });
  const inspectedRow = computed(() => {
    const idx = inspectedRowIndex();
    return idx != null ? rows()[idx] ?? null : null;
  });
  const inspectedRowNumber = computed(() => {
    const idx = inspectedRowIndex();
    return idx != null ? originalRowNumber(idx) : null;
  });
  const inspectedFocusedColumn = computed(() => {
    const r = cells.range();
    return r ? origColIndex(r.left) : null;
  });
  function toggleInspector() {
    const next = !inspectorOpen();
    inspectorOpen.set(next);
    if (next) {
      const connId = props.connectionId;
      const ref = sourceRef();
      if (connId && ref && !cachedDetails(connId, ref.schema, ref.table)) {
        void ensureDetails(connId, ref.schema, ref.table);
      }
      if (inspectedRowIndex() == null && displayTotal() > 0) {
        cells.select({ row: 0, column: ROW_NUMBER });
      }
    }
  }
  function navigateInspectorRow(nextRow: number) {
    if (nextRow < 0 || nextRow >= displayTotal()) return;
    const visCol = cells.range()?.left ?? 0;
    cells.selection.set({ row: nextRow, column: visCol + ROW_NUMBER });
    grid?.scrollToRow(nextRow);
  }
  effect(() => {
    if (!isActiveResult() || hasOpenModal()) return;
    return keymap.bind(
      {
        "mod+i": () => {
          if (total > 0) toggleInspector();
        },
      },
      { when: "always" },
    );
  });

  // Only the null cells, computed once per result (or per local filter/sort/column visibility change).
  const nullClasses = computed(() => {
    const vis = visibleColIndices();
    const idx = visibleIndices();
    if (idx) {
      const out: { row: number; column: number; class: string }[] = [];
      for (let i = 0; i < idx.length; i++) {
        const row = initialResult.rows[idx[i]];
        for (let v = 0; v < vis.length; v++) {
          if (row[vis[v]]?.type === "null") out.push({ row: i, column: v + ROW_NUMBER, class: "text-muted-foreground italic" });
        }
      }
      return out;
    }
    const window = loaded();
    const out: { row: number; column: number; class: string }[] = [];
    for (let i = 0; i < window.rows.length; i++) {
      const row = window.rows[i];
      for (let v = 0; v < vis.length; v++) {
        if (row[vis[v]]?.type === "null") out.push({ row: window.start + i, column: v + ROW_NUMBER, class: "text-muted-foreground italic" });
      }
    }
    return out;
  });
  const data = computed(() => {
    const nullLabel = nullDisplayText();
    const idx = visibleIndices();
    if (idx) {
      return idx.map((orig) => {
        const row = initialResult.rows[orig];
        const out: Record<string, string> = { row: String(orig + 1) };
        for (let index = 0; index < row.length; index++) out[String(index)] = formatValue(row[index], nullLabel);
        return out;
      });
    }
    const window = loaded();
    return window.rows.map((row, i) => {
      const out: Record<string, string> = { row: String(window.start + i + 1) };
      for (let index = 0; index < row.length; index++) out[String(index)] = formatValue(row[index], nullLabel);
      return out;
    });
  });
  // Widths and numeric alignment computed once per ResultTable mount so toggling
  // pin/hide or moving selection never re-measures columns.
  const initialNull = nullDisplayText();
  const widthSample = initialResult.rows.slice(0, SAMPLE_ROWS).map((row) => row.map((v) => formatValue(v, initialNull)));
  const measuredWidths = initialResult.columns.map((column, index) =>
    columnWidth(column.name, columnKind(column.dataType) === "date" ? 170 : 90, widthSample, index),
  );
  const numericFlags = initialResult.columns.map((column, index) => isNumericColumn(column.dataType, initialResult.rows, index));
  const rowHeaderWidth = Math.max(40, String(total).length * 8 + 18);
  const gridColumns = computed(() => {
    const vis = visibleColIndices();
    const pinned = new Set(pinnedCols());
    return [
      {
        key: "row",
        title: "",
        width: rowHeaderWidth,
        align: "end" as const,
        fixed: "left" as const,
        resizable: false,
        movable: false,
        cellClass: GRID_CLASSES.rowHeader,
      },
      ...vis.flatMap((origIdx) => {
        const column = initialResult.columns[origIdx];
        if (!column) return [];
        const isPinned = pinned.has(String(origIdx));
        return [
          {
            key: String(origIdx),
            title: isPinned ? `📌 ${column.name}` : column.name,
            sortable: canLocalTransform,
            fixed: isPinned ? ("left" as const) : undefined,
            align: "start" as const,
            cellClass: numericFlags[origIdx] ? NUMERIC_CELL : null,
            width: measuredWidths[origIdx],
            minWidth: 60,
          },
        ];
      }),
      { key: "__fill", title: "", width: 0, minWidth: 0, grow: 1, resizable: false, movable: false, selectable: false },
    ];
  });

  const copyMenu = () => {
    const shown = displayTotal();
    return cells.copyMenu(
      visibleIndices() ? `筛选后的 ${shown} 行` : props.paged ? `本页 ${total} 行` : `全部 ${total} 行`,
    );
  };

  function cellMenu(event: DataTableContextMenu) {
    const visIndex = cells.selectAt(event);
    if (visIndex == null) return;
    const index = origColIndex(visIndex);
    const column = initialResult.columns[index];
    const value = column && event.row != null ? rows()[event.row]?.[index] : undefined;
    const isPinned = pinnedCols().includes(String(index));
    const fkItems: MenuItem[] =
      props.connectionId && column && value && value.type !== "null"
        ? foreignKeyLinksForCell(column.name, cellText(value), sourceDetails()).map((link) => ({
            label: link.label,
            onSelect: () => jumpForeignKey(link),
          }))
        : [];
    const items: MenuItem[] = [
      { label: "复制", shortcut: "mod+c", onSelect: () => void cells.copy() },
      ...copyMenu(),
      ...(column
        ? ([
            { type: "separator" },
            ...(value ? [{ label: "查看完整值…", onSelect: () => viewOrigCell(event.row, index) }] : []),
            ...(event.row != null
              ? [{ label: inspectorOpen() ? "在右侧行详情中查看" : "打开右侧行详情", onSelect: () => { inspectorOpen.set(true); } }]
              : []),
            ...(fkItems.length ? [{ type: "separator" as const }, ...fkItems] : []),
            { label: "复制列名", onSelect: () => void copyText(column.name, "列名") },
            { type: "separator" },
            { label: isPinned ? `取消固定「${column.name}」` : `固定「${column.name}」到左侧`, onSelect: () => togglePinColumnKeyAction(String(index)) },
            { label: `隐藏列「${column.name}」`, onSelect: () => toggleHideColumnKeyAction(String(index)) },
            ...(canLocalTransform
              ? ([
                  { type: "separator" },
                  { label: `按 ${column.name} 本地升序`, onSelect: () => { cells.selection.set(null); localSort.set({ column: index, descending: false }); } },
                  { label: `按 ${column.name} 本地降序`, onSelect: () => { cells.selection.set(null); localSort.set({ column: index, descending: true }); } },
                ] as MenuItem[])
              : []),
          ] as MenuItem[])
        : []),
    ];
    void Menu.popup(items, { x: event.x, y: event.y });
  }

  return (
    <View class="flex-1">
      {total > 0 ? (
        <View class="flex-row items-center gap-1.5 px-2 h-8 border-b border-border/70 bg-background min-w-0 overflow-hidden">
          {canLocalTransform ? (
            <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
              <SearchField
                class="w-40 min-w-24 shrink"
                label="本地筛选当前结果"
                placeholder="筛选当前结果（支持 列名:值）"
                size="sm"
                clearLabel="清除本地筛选"
                value={localFilter()}
                onChange={(v) => {
                  cells.selection.set(null);
                  localFilter.set(v);
                }}
              />
              {localFilter().trim() ? (
                <Text class="shrink-0 text-ui-xs font-mono text-signal line-clamp-1">{`匹配 ${displayTotal()} / ${total} 行`}</Text>
              ) : null}
              {localSort() ? (
                <Button
                  label={`已按 ${initialResult.columns[localSort()!.column]?.name ?? ""} ${localSort()!.descending ? "降序" : "升序"}`}
                  accessibilityLabel="清除本地排序"
                  icon="close"
                  variant="ghost"
                  size="sm"
                  class="max-w-36"
                  hint="点击恢复查询原始顺序"
                  onPress={() => {
                    cells.selection.set(null);
                    localSort.set(null);
                  }}
                />
              ) : null}
            </View>
          ) : (
            <Text class="flex-1 min-w-0 text-ui-xs text-muted-foreground line-clamp-1">当前为「全部行」模式，暂不支持本地筛选与排序（切回分页模式即可启用）</Text>
          )}
          {initialResult.columns.length > 0 ? (
            <ColumnManager
              columns={managedColumns}
              hiddenKeys={hiddenCols}
              pinnedKeys={pinnedCols}
              hasCustomOrder={() => colOrder().length > 0}
              triggerLabel={() => columnLayoutBadge(initialResult.columns.length, visibleColIndices().length, colLayout())}
              accessibilityLabel="管理查询结果显示的列"
              onToggleHide={toggleHideColumnKeyAction}
              onTogglePin={togglePinColumnKeyAction}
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
            hint="在右侧竖排查看选中行的全部字段与格式化 JSON"
            selected={inspectorOpen()}
            disabled={displayTotal() === 0}
            onPress={toggleInspector}
          />
          <Button
            label="查找"
            accessibilityLabel="在结果中查找"
            icon="search"
            variant="ghost"
            size="sm"
            keys="mod+f"
            hint="在查询结果中查找值"
            disabled={displayTotal() === 0}
            onPress={find.show}
          />
          <Button
            label="复制为"
            accessibilityLabel="复制结果为"
            icon="chevron-down"
            variant="ghost"
            size="sm"
            disabled={displayTotal() === 0}
            onPress={() => void Menu.popup(copyMenu())}
          />
          <Button
            label="导出"
            accessibilityLabel="导出结果"
            icon="download"
            variant="ghost"
            size="sm"
            onPress={() =>
              void Menu.popup(
                EXPORT_FORMATS.map(({ format, label }) => ({
                  label: `${label.replace("…", "")}（全部 ${props.paged ? "结果" : `${total} 行`}）…`,
                  onSelect: () =>
                    void exportQueryResult(
                      format,
                      (sourceTable(props.sql) ?? queryTab()?.title ?? "查询结果").replace(/"/g, ""),
                      { sql: props.sql, result: initialResult, paged: !!props.paged },
                      queryTab()?.connectionId ?? null,
                    ),
                })),
              )
            }
          />
        </View>
      ) : null}
      {find.open() ? <FindBar find={find} /> : null}
      {total === 0 ? (
        <View class="flex-1 items-center justify-center">
          <Text class="text-ui-sm text-muted-foreground">查询没有返回行</Text>
        </View>
      ) : displayTotal() === 0 ? (
        <Empty icon="filter" title="当前页结果中没有匹配的行" detail={`筛选条件「${localFilter()}」未命中任何记录（仅筛选当前已加载结果，不重跑 SQL）`}>
          <Button label="清除本地筛选" onPress={() => localFilter.set("")} />
        </Empty>
      ) : (
        <ResizablePanelGroup class="flex-1" axis="horizontal" handleClass="w-px bg-border hover:bg-signal/60 active:bg-signal transition-colors duration-100">
          <ResizablePanel minSize={220}>
            {/* Re-key DataTable only on column hide/pin/order changes so headers rebuild cleanly. */}
            {[`${hiddenCols().join(",")}|${pinnedCols().join(",")}|${colOrder().join(",")}`].map(() => (
              <DataTable
                class="flex-1"
                accessibilityLabel="查询结果"
                fontFamily={gridFontFamily()}
                fontSize={gridFontSize()}
                rowHeight={gridRowHeight()}
                headerHeight={gridRowHeight()}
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
                onSortChange={({ sort }) => {
                  if (!canLocalTransform) return;
                  cells.selection.set(null);
                  localSort.set(sort ? { column: Number(sort.key), descending: sort.direction === "descending" } : null);
                }}
                ref={(ref) => (grid = ref)}
                onDoublePress={({ target }) => viewCell(target.row, target.column)}
                cellClasses={find.open() ? [...nullClasses(), ...find.classes()] : nullClasses()}
                columns={gridColumns()}
                data={data()}
                dataStart={visibleIndices() ? 0 : loaded().start}
                rowCount={displayTotal()}
                onVisibleRowsChange={({ range }) => {
                  if (!visibleIndices()) void showRows(range);
                }}
              />
            ))}
          </ResizablePanel>
          <ResizablePanel size={340} minSize={240} maxSize={520} visible={inspectorOpen()}>
            <RowInspector
              rowNumber={inspectedRowNumber}
              rowIndex={inspectedRowIndex}
              totalRows={displayTotal}
              columns={() => initialResult.columns}
              row={inspectedRow}
              focusedColumn={inspectedFocusedColumn}
              modeHint={() => "查询结果为只读预览，支持一键复制字段值或整行 JSON"}
              onOpenViewer={(colIndex) => {
                const rowIdx = inspectedRowIndex();
                if (rowIdx != null) viewOrigCell(rowIdx, colIndex);
              }}
              tableDetails={sourceDetails}
              onJumpForeignKey={props.connectionId ? jumpForeignKey : undefined}
              onNavigateRow={navigateInspectorRow}
              onClose={() => inspectorOpen.set(false)}
            />
          </ResizablePanel>
        </ResizablePanelGroup>
      )}
      <View class="flex-row items-center gap-2 pl-3 pr-1 h-8 border-t border-border bg-muted/60">
        {cells.summary() ? (
          <View class="flex-1 flex-row items-center gap-2 overflow-hidden">
            <Text class="text-ui-xs font-mono text-foreground line-clamp-1">{cells.summary()!}</Text>
            <SelectionStatsBar stats={cells.stats()} chips={cells.statChips()} />
          </View>
        ) : (
          <Text class="flex-1 text-ui-xs text-muted-foreground line-clamp-1">
            点列名选整列 · 点或拖动行号选整行 · 拖动或 Shift 点选一片看实时统计 · 右键复制为 CSV / JSON / INSERT / IN (...)
          </Text>
        )}
        {props.footer ?? null}
      </View>
      {viewed() ? <ValueViewer cell={viewed()!} onClose={() => viewed.set(null)} /> : null}
    </View>
  );
}

/** Active result-set index when a script produced multiple tabular SELECT results. */
const selectedResultSet = signal(0);

function activeRunEntry(run: NonNullable<ReturnType<typeof queryTab>>["run"]): { sql: string; result: QueryResult } | null {
  if (!run) return null;
  const sets = run.results;
  if (sets && sets.length > 0) {
    return sets[Math.min(selectedResultSet(), sets.length - 1)] ?? sets[0];
  }
  return run.result ? { sql: run.sql, result: run.result } : null;
}

/** The row count and time of the shown result. */
function RunSummary() {
  const tab = queryTab()!;
  const run = tab.run!;
  const entry = activeRunEntry(run);
  const result = entry?.result ?? run.result!;
  const rows = result.totalRows ?? result.rows.length;
  const isMulti = Boolean(run.results && run.results.length > 1);
  const text =
    result.columns.length === 0 && result.rowsAffected != null
      ? `影响 ${result.rowsAffected} 行`
      : !isMulti && run.page
        ? `${run.total != null ? `共 ${run.total} 行` : run.page.hasMore ? "正在统计总行数…" : `共 ${run.page.index * run.page.size + rows} 行`}`
        : `${rows} 行${result.truncated ? "（未取完）" : ""}`;
  return <Text class="min-w-0 shrink text-ui-xs text-muted-foreground line-clamp-1">{`${text} · ${result.elapsedMs} ms`}</Text>;
}

const PAGE_SIZES = [100, 500, 1000, 5000];

/** ‹ 第 n / m 页 › and the rows per page, for a SELECT on a live connection. */
function Pager() {
  // Rebuilt as the run changes: a count arriving, the next page.
  return <View class="flex-row items-center">{pagerControls()}</View>;
}

function pagerControls() {
  const tab = queryTab();
  const run = tab?.run;
  if (!tab || !run?.result || !(run.page || pageable(run.sql))) return null;
  const page = run.page;
  const pages = page && run.total != null ? Math.max(1, Math.ceil(run.total / page.size)) : null;
  const first = page ? page.index * page.size + 1 : 1;
  const last = page ? page.index * page.size + run.result.rows.length : run.result.totalRows ?? run.result.rows.length;
  return (
    <View class="flex-row items-center gap-1">
      <ToolbarSeparator />
      {page ? (
        <>
          <IconButton label="上一页" icon="chevron-left" size="sm" disabled={!!tab.running || page.index === 0} onPress={() => void goToPage(tab.id, page.index - 1)} />
          <Text class="shrink-0 text-ui-xs text-foreground font-mono line-clamp-1">{`${first}–${last}`}</Text>
          <Text class="shrink-0 text-ui-xs text-muted-foreground line-clamp-1">{pages ? `第 ${page.index + 1} / ${pages} 页` : `第 ${page.index + 1} 页`}</Text>
          <IconButton label="下一页" icon="chevron-right" size="sm" disabled={!!tab.running || !page.hasMore} onPress={() => void goToPage(tab.id, page.index + 1)} />
        </>
      ) : null}
      <View class="w-28 shrink-0">
        <SelectField
          label="每页行数"
          compact
          value={String(resultPageSize())}
          items={[...PAGE_SIZES.map((n) => ({ value: String(n), title: `每页 ${n} 行` })), { value: "0", title: "全部行" }]}
          onChange={(value) => void setResultPageSize(Number(value))}
        />
      </View>
    </View>
  );
}


/** Live ticking elapsed clock shown while a query runs so long queries never feel frozen. */
function RunningClock() {
  const started = Date.now();
  const elapsed = signal(0);
  const timer = setInterval(() => elapsed.set(Date.now() - started), 100);
  cleanup(() => clearInterval(timer));
  return (
    <View class="flex-row items-center gap-1.5 px-2 h-5 shrink-0 rounded-full bg-signal/12">
      <View class="w-1.5 h-1.5 shrink-0 rounded-full bg-signal" />
      <Text class="text-ui-xs font-mono text-signal line-clamp-1">{`正在执行… ${(elapsed() / 1000).toFixed(1)}s`}</Text>
    </View>
  );
}

/** Pinned result ID currently shown in side-by-side diff mode against the live query result. */
const diffPinId = signal<string | null>(null);

const DIFF_ROW_LABEL: Record<DiffRowKind, string> = {
  added: "新增",
  removed: "删除",
  changed: "修改",
  same: "未变",
};

function ResultDiffView(props: { baseline: PinnedQueryResult; current: QueryResult }) {
  const initialKey = guessDiffKeyColumn(props.baseline.result, props.current);
  const keyChoice = signal<string>(initialKey ?? "__row__");
  const onlyDiffs = signal(true);

  const partialNotice = computed(() => {
    const b = props.baseline.result;
    const c = props.current;
    const bPartial = b.totalRows != null && b.totalRows > b.rows.length;
    const cPartial = c.totalRows != null && c.totalRows > c.rows.length;
    if (!bPartial && !cPartial) return null;
    return `仅对比已加载的前 ${Math.min(b.rows.length, c.rows.length)} 行（总行数 ${Math.max(b.totalRows ?? b.rows.length, c.totalRows ?? c.rows.length)}）`;
  });

  const effectiveKey = computed(() => {
    const k = keyChoice();
    if (k === "__row__") return "__row__";
    const baseHas = props.baseline.result.columns.some((c) => c.name === k);
    const curHas = props.current.columns.some((c) => c.name === k);
    return baseHas && curHas ? k : "__row__";
  });

  const diff = computed(() =>
    diffQueryResults(
      props.baseline.result,
      props.current,
      effectiveKey() === "__row__" ? null : effectiveKey(),
      nullDisplayText(),
    ),
  );

  const totalDiffs = computed(() => {
    const c = diff().counts;
    return c.added + c.removed + c.changed;
  });

  const shownRows = computed(() => {
    const all = diff().rows;
    return onlyDiffs() && totalDiffs() > 0 ? all.filter((r) => r.kind !== "same") : all;
  });

  const gridData = computed(() =>
    shownRows().map((r) => [DIFF_ROW_LABEL[r.kind], ...r.cells.map((c) => c.text)]),
  );

  const gridColumns = computed(() => {
    const sample = diff().rows.slice(0, SAMPLE_ROWS).map((r) => [DIFF_ROW_LABEL[r.kind], ...r.cells.map((c) => c.text)]);
    return [
      { key: "__status__", title: "差异", width: 64, minWidth: 56, resizable: false, fixed: "left" as const },
      ...diff().columns.map((name, i) => ({
        key: String(i),
        title: name,
        width: columnWidth(name, 88, sample, i + 1),
        minWidth: 72,
      })),
    ];
  });

  const rowClasses = computed(() =>
    shownRows().map((r) => (r.kind === "added" ? "bg-success/10" : r.kind === "removed" ? "bg-destructive/10" : "")),
  );

  const cellClasses = computed(() => {
    const list: { row: number; column: number; class: string }[] = [];
    const rows = shownRows();
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      if (row.kind === "added") {
        list.push({ row: r, column: 0, class: "bg-success/18 text-success font-medium" });
      } else if (row.kind === "removed") {
        list.push({ row: r, column: 0, class: "bg-destructive/18 text-destructive font-medium" });
      } else if (row.kind === "changed") {
        list.push({ row: r, column: 0, class: "bg-warning/25 text-warning font-medium" });
        for (let c = 0; c < row.cells.length; c++) {
          const cell = row.cells[c];
          if (cell.kind === "changed") list.push({ row: r, column: c + 1, class: "bg-warning/25 font-medium text-foreground" });
          else if (cell.kind === "added") list.push({ row: r, column: c + 1, class: "bg-success/12" });
          else if (cell.kind === "removed") list.push({ row: r, column: c + 1, class: "bg-destructive/12" });
        }
      } else {
        list.push({ row: r, column: 0, class: "text-muted-foreground" });
      }
    }
    return list;
  });

  const keyItems = computed(() => [
    { value: "__row__", title: "按行序匹配" },
    ...diff().sharedColumns.map((col) => ({ value: col, title: `按列「${col}」匹配` })),
  ]);

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row flex-wrap items-center gap-2 px-3 py-1.5 min-h-9 border-b border-border bg-muted/45 min-w-0">
        <Text class="min-w-0 shrink text-ui-xs font-medium text-foreground line-clamp-1">{`对比：${props.baseline.label} → 当前结果`}</Text>
        <Badge tone={diff().counts.added > 0 ? "success" : "neutral"} label={`新增 +${diff().counts.added}`} />
        <Badge tone={diff().counts.removed > 0 ? "danger" : "neutral"} label={`删除 -${diff().counts.removed}`} />
        <Badge tone={diff().counts.changed > 0 ? "warning" : "neutral"} label={`修改 ~${diff().counts.changed}`} />
        <Badge tone="neutral" label={`未变 ${diff().counts.same}`} />
        {partialNotice() ? (
          <Badge tone="warning" label={`仅对比前 ${Math.min(props.baseline.result.rows.length, props.current.rows.length)} 行`} />
        ) : null}
        <View class="flex-1 min-w-2" />
        <View class="w-40 shrink-0">
          <SelectField
            label="行匹配方式"
            compact
            items={keyItems()}
            value={effectiveKey()}
            onChange={(v) => keyChoice.set(v)}
          />
        </View>
        {totalDiffs() > 0 ? (
          <Button
            label={onlyDiffs() ? "显示全部行" : "仅看差异行"}
            variant="ghost"
            size="sm"
            onPress={() => onlyDiffs.set(!onlyDiffs())}
          />
        ) : null}
        <Button
          label="复制差异报告"
          icon="copy"
          variant="ghost"
          size="sm"
          onPress={() => void copyText(formatDiffMarkdown(diff(), props.baseline.label), "差异报告")}
        />
      </View>

      {totalDiffs() === 0 && onlyDiffs() ? (
        <Empty
          icon="check"
          tone="success"
          title={partialNotice() ? "已加载行范围无差异" : "两次查询结果完全一致"}
          detail={partialNotice() ? `${partialNotice()}；未发现差异` : `共 ${diff().counts.same} 行、${diff().columns.length} 列无任何差异`}
        >
          <Button label="查看全部行" variant="secondary" size="sm" onPress={() => onlyDiffs.set(false)} />
        </Empty>
      ) : (
        <DataTable
          class="flex-1 bg-background"
          accessibilityLabel="查询结果差异对比"
          columns={gridColumns()}
          data={gridData()}
          rowHeight={gridRowHeight()}
          headerHeight={gridRowHeight()}
          fontFamily={gridFontFamily()}
          fontSize={gridFontSize()}
          stripe={gridStripe()}
          classes={GRID_CLASSES}
          rowClasses={rowClasses()}
          cellClasses={cellClasses()}
          empty={<Empty title="没有差异行" />}
        />
      )}
    </View>
  );
}

/**
 * The result panel's tab bar: 结果 / 消息, what the run returned, and the
 * fold button. Folded (⌘J) it is all that shows; a tab opens it again.
 */
export function ResultHeader() {
  const tab = queryTab;
  const run = computed(() => tab()?.run ?? null);
  const pinned = computed(() => tab()?.pinnedResults ?? []);
  const activePin = computed(() => {
    const pane = resultPane();
    if (!pane.startsWith("pin:")) return null;
    const id = pane.slice(4);
    return pinned().find((p) => p.id === id) ?? null;
  });
  const show = (pane: string) => {
    resultPane.set(pane);
    resultCollapsed.set(false);
  };
  return (
    <View class="flex-row items-stretch h-8 pl-1 pr-1.5 gap-2 border-b border-border bg-background min-w-0 overflow-hidden">
      <TabBar
        label="结果面板"
        value={resultCollapsed() ? "" : activePin() || resultPane() === "message" ? resultPane() : "result"}
        tabs={[
          { value: "result", label: "结果" },
          ...pinned().map((p) => ({ value: `pin:${p.id}`, label: `📌 ${p.label}` })),
          { value: "message", label: run()?.steps ? `消息 · ${run()!.steps!.length} 条语句` : run()?.error ? "消息 · 1" : "消息" },
        ]}
        onChange={show}
      />
      <View class="flex-1 min-w-0 flex-row items-center justify-end gap-2">
        {activePin() ? (
          <>
            {run()?.result && run()!.result!.columns.length > 0 ? (
              <Button
                label={diffPinId() === activePin()!.id ? "退出对比" : "对比差异"}
                accessibilityLabel={diffPinId() === activePin()!.id ? "退出差异对比" : "与当前查询结果对比差异"}
                variant={diffPinId() === activePin()!.id ? "secondary" : "ghost"}
                size="sm"
                hint="逐行逐列对比此固定快照与当前最新查询结果的增删改差异"
                onPress={() => diffPinId.set(diffPinId() === activePin()!.id ? null : activePin()!.id)}
              />
            ) : null}
            <Button
              label="取消固定"
              accessibilityLabel="关闭当前固定结果快照"
              icon="close"
              variant="ghost"
              size="sm"
              onPress={() => {
                const pin = activePin()!;
                if (diffPinId() === pin.id) diffPinId.set(null);
                if (tab()) unpinQueryResult(tab()!.id, pin.id);
              }}
            />
          </>
        ) : queryTab()?.running ? (
          <RunningClock />
        ) : activeRunEntry(run()) ? (
          <>
            <RunSummary />
            {activeRunEntry(run())!.result.columns.length > 0 ? (
              <Button
                label="固定结果"
                accessibilityLabel="固定当前查询结果用于对比"
                variant="ghost"
                size="sm"
                hint="保存当前结果快照，重跑 SQL 后可切换标签对比前后差异"
                onPress={() => {
                  const entry = activeRunEntry(run());
                  if (tab() && entry) pinQueryResult(tab()!.id, entry.sql, entry.result);
                }}
              />
            ) : null}
          </>
        ) : run()?.error ? (
          <View class="flex-row items-center gap-1.5">
            <Dot tone="danger" />
            <Text class="text-ui-xs text-destructive">执行失败</Text>
          </View>
        ) : null}
        {extensionCommandsFor("query").map(({ extension, command }) => (
          <Button
            label={command.label.replace(/…$/, "")}
            accessibilityLabel={command.label}
            variant="ghost"
            size="sm"
            hint={command.description}
            onPress={() => {
              const qt = queryTab();
              const cid = qt?.connectionId ?? null;
              const entry = activeRunEntry(qt?.run ?? null);
              const sql = entry?.sql || qt?.run?.sql || activeQuerySql();
              openExtension({
                extension,
                command,
                connectionId: cid,
                sql,
                queryContext: {
                  sql,
                  dialect: connectionKindOf(cid),
                  result: entry?.result ?? qt?.run?.result ?? null,
                },
              });
            }}
          />
        ))}
      </View>
      <View class="justify-center shrink-0">
        <IconButton
          label={resultCollapsed() ? "展开结果面板" : "收起结果面板"}
          icon={resultCollapsed() ? "chevron-up" : "chevron-down"}
          size="sm"
          tone="muted-foreground"
          keys={SHORTCUTS.toggleResults}
          onPress={toggleResults}
        />
      </View>
    </View>
  );
}

/** Before the first run: how to run, quietly. */
function NotRun() {
  const hint = (keys: string, text: string) => (
    <View class="flex-row items-center gap-2">
      <View class="px-1.5 h-5 justify-center rounded border border-border bg-muted">
        <Text class="text-ui-xs font-mono text-muted-foreground">{keymap.label(keys)}</Text>
      </View>
      <Text class="text-ui-sm text-muted-foreground">{text}</Text>
    </View>
  );
  return (
    <View class="flex-1 items-center justify-center gap-2">
      {hint(SHORTCUTS.run, "运行光标所在的语句；有选中时只运行选中部分")}
      {hint(SHORTCUTS.runScript, "按顺序运行编辑器中的全部语句")}
      {hint(SHORTCUTS.toggleResults, "收起或展开结果面板")}
    </View>
  );
}

export function ResultGrid() {
  // A computed: editing the SQL changes the tab but not its run, and must
  // not rebuild the grid.
  const run = computed(() => queryTab()?.run ?? null);
  const multiResults = computed(() => run()?.results ?? null);
  effect(() => {
    const sets = multiResults();
    selectedResultSet.set(sets ? sets.length - 1 : 0);
  });
  const activeEntry = computed(() => activeRunEntry(run()));
  // What the body shows; a count arriving changes the run, not these, and
  // must not rebuild the grid (and drop its selection).
  const result = computed(() => activeEntry()?.result ?? null);
  const error = computed(() => run()?.error ?? null);
  const sql = computed(() => activeEntry()?.sql ?? run()?.sql ?? "");
  const errorLoc = computed(() => {
    const err = error();
    return err ? parseSqlErrorLocation(err, sql(), activeQuerySql()) : null;
  });
  const activePinned = computed(() => {
    const pane = resultPane();
    if (!pane.startsWith("pin:")) return null;
    const id = pane.slice(4);
    return queryTab()?.pinnedResults.find((p) => p.id === id) ?? null;
  });
  const hasRun = computed(() => run() != null);
  const paged = computed(() => !multiResults() && run()?.page != null);

  return (
    <View class="flex-1 bg-background">
      <ResultHeader />
      {!activePinned() && resultPane() !== "message" && multiResults() ? (
        <Scroll horizontal scrollbar={false} smoothWheel class="h-7 border-b border-border bg-muted/40" contentClass="flex-row items-center gap-1 px-2 h-7">
          {multiResults()!.map((entry, idx) => {
            const active = () => selectedResultSet() === idx;
            const rows = entry.result.totalRows ?? entry.result.rows.length;
            const rawTbl = sourceTable(entry.sql);
            const tbl = rawTbl && rawTbl.toUpperCase() !== "DUAL" ? rawTbl : null;
            return (
              <BaseButton
                accessibilityLabel={`结果集 ${idx + 1}`}
                tooltip={entry.sql.replace(/\s+/g, " ").slice(0, 140)}
                class={`px-2 h-5 shrink-0 justify-center rounded transition-colors duration-100 ${
                  active()
                    ? "bg-background border border-border shadow-2xs"
                    : "hover:bg-background/60"
                }`}
                onPress={() => selectedResultSet.set(idx)}
              >
                <Text class={`line-clamp-1 ${active() ? "text-ui-xs font-medium text-foreground" : "text-ui-xs text-muted-foreground"}`}>
                  {tbl ? `结果 ${idx + 1} · ${tbl} (${rows} 行)` : `结果 ${idx + 1} (${rows} 行)`}
                </Text>
              </BaseButton>
            );
          })}
        </Scroll>
      ) : null}
      <View class={queryTab()?.running ? "h-[2px] bg-signal transition-colors duration-150" : "h-[2px] bg-transparent transition-colors duration-150"} />
      {activePinned() ? (
        diffPinId() === activePinned()!.id && result() && result()!.columns.length > 0 ? (
          [activePinned()!.id].map(() => (
            <ResultDiffView baseline={activePinned()!} current={result()!} />
          ))
        ) : (
          [activePinned()!.id].map(() => (
            <ResultTable
              result={activePinned()!.result}
              sql={activePinned()!.sql}
              dialect={connectionKindOf(queryTab()?.connectionId)}
              connectionId={queryTab()?.connectionId}
            />
          ))
        )
      ) : resultPane() === "message" ? (
        <View class="flex-1 p-4 gap-3">
          {run()?.steps ? (
            <ScriptSteps
              steps={run()!.steps!}
              onInspectResult={(idx) => {
                selectedResultSet.set(idx);
                resultPane.set("result");
              }}
            />
          ) : run() ? (
            <>
              <Text class={run()!.error ? "text-ui-sm text-destructive" : "text-ui-sm text-foreground"}>
                {run()!.error ??
                  (run()!.result?.columns.length === 0 && run()!.result?.rowsAffected != null
                    ? `${affectedText(run()!.result!)}。`
                    : `执行成功，返回 ${run()!.result?.totalRows ?? run()!.result?.rows.length ?? 0} 行。`)}
              </Text>
              <Notice text={run()!.sql} mono />
            </>
          ) : (
            <Text class="text-ui-sm text-muted-foreground">还没有执行记录</Text>
          )}
        </View>
      ) : !hasRun() ? (
        queryTab()?.running ? (
          <Empty icon="play" tone="signal" title="正在执行查询…" detail="你可以随时停止当前执行">
            <Button label="停止执行" icon="stop" variant="danger" size="sm" keys={SHORTCUTS.stop} onPress={() => void stopActiveQuery()} />
          </Empty>
        ) : (
          <NotRun />
        )
      ) : error() && !result() ? (
        <Scroll class="flex-1">
          <View class="p-4 gap-3">
            <Notice tone="danger" text={error()!} />
            <View class="flex-row items-center gap-2">
              {errorLoc() ? (
                <Button
                  label={`定位到第 ${errorLoc()!.line} 行`}
                  icon="query"
                  variant="secondary"
                  size="sm"
                  onPress={() => revealSqlLine(errorLoc()!.line)}
                />
              ) : null}
              <Button label="复制错误信息" icon="copy" variant="ghost" size="sm" onPress={() => void copyText(error()!, "错误信息")} />
              <Button label="复制执行的 SQL" icon="copy" variant="ghost" size="sm" onPress={() => void copyText(sql(), " SQL")} />
            </View>
            <Text class="text-ui-xs font-medium text-muted-foreground">执行的语句</Text>
            <Notice text={sql()} mono />
          </View>
        </Scroll>
      ) : !result() ? null : result()!.columns.length === 0 ? (
        <Empty
          icon="check"
          tone="success"
          title={result()!.rowsAffected != null ? affectedText(result()!) : "执行成功"}
          detail={sql().length > 120 ? `${sql().slice(0, 120)}…` : sql()}
        />
      ) : (
        [`${result()!.queryId}:${selectedResultSet()}`].map(() => (
          <ResultTable result={result()!} sql={sql()} dialect={connectionKindOf(queryTab()?.connectionId)} connectionId={queryTab()?.connectionId} paged={paged()} footer={<Pager />} />
        ))
      )}
    </View>
  );
}

/** What a change did, and whether it already took effect. */
function affectedText(result: QueryResult): string {
  return `执行成功，影响 ${result.rowsAffected} 行，${result.inTransaction ? "尚未提交（点工具栏「提交」生效，「回滚」撤销）" : "已提交"}`;
}

const STEP_TONE = { done: "success", failed: "danger", skipped: "neutral" } as const;

/** What each statement of a script run did, in order. */
function ScriptSteps(props: { steps: ScriptStep[]; onInspectResult?: (resultIndex: number) => void }) {
  const count = (status: ScriptStep["status"]) => props.steps.filter((s) => s.status === status).length;
  const summary = [
    `共 ${props.steps.length} 条语句`,
    `成功 ${count("done")} 条`,
    count("failed") ? `失败 ${count("failed")} 条` : "",
    count("skipped") ? `未执行 ${count("skipped")} 条` : "",
  ]
    .filter((t) => t)
    .join("，");
  return (
    <View class="flex-1 gap-2">
      <Text class="text-ui-sm text-foreground">{summary}</Text>
      <Scroll class="flex-1">
        <View class="gap-px rounded-(--radius) border border-border overflow-hidden">
          {props.steps.map((step, index) => (
            <View class="flex-row items-start gap-2 px-3 py-1.5 bg-card">
              <View class="pt-1.5">
                <Dot tone={STEP_TONE[step.status]} />
              </View>
              <Text class="w-14 text-ui-xs font-mono text-muted-foreground pt-0.5">{`第 ${index + 1} 条`}</Text>
              <View class="flex-1 gap-0.5">
                <Text class="text-ui-xs font-mono text-foreground line-clamp-2">{step.sql.replace(/\s+/g, " ")}</Text>
                <Text class={step.status === "failed" ? "text-ui-xs text-destructive" : "text-ui-xs text-muted-foreground"}>
                  {step.ms != null ? `${step.message} · ${step.ms} ms` : step.message}
                </Text>
              </View>
              {step.resultIndex != null && props.onInspectResult ? (
                <Button
                  label="查看结果"
                  accessibilityLabel={`查看第 ${index + 1} 条语句结果`}
                  variant="ghost"
                  size="sm"
                  onPress={() => props.onInspectResult!(step.resultIndex!)}
                />
              ) : null}
            </View>
          ))}
        </View>
      </Scroll>
    </View>
  );
}
