// The selection of a grid of values, shared by the table data and query
// result grids: the cells it covers, what the footer says of it, ⌘C, and
// copying it as CSV, JSON, INSERT and the like.
import { computed, effect, keymap, signal } from "nsh";
import type { DataTableContextMenu, DataTableSelection } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import { copyText } from "../state/commands";
import { type CopyFormat, COPY_FORMATS, formatRows } from "../state/copyFormats";
import { type CellRange, cellText, rangeText, wholeRows } from "../state/gridText";
import { buildStatChips, computeSelectionStats } from "../state/gridStats";
import { errorText } from "../state/live";
import { status } from "../state/store";
import type { DatabaseKind, QueryColumn, Value } from "../types/database";

interface GridData {
  columns: QueryColumn[];
  /** By row number; a grid that holds only some rows leaves holes. */
  rows: Value[][];
  /** All the rows, when `rows` has only some of them. */
  total?: number;
  /** Rows `top..=bottom` whatever is loaded (a paged result fetches them). */
  load?: (top: number, bottom: number) => Promise<Value[][]>;
  /** The table INSERT statements name. */
  table?: string | null;
  /** Database dialect for INSERT statement quoting and literals. */
  dialect?: DatabaseKind;
}

/**
 * `lead` is how many columns of the grid come before the data's (a row
 * number column). Call it in a component: ⌘C is bound while it is mounted.
 */
export function gridSelection(data: () => GridData, lead = 0, enabled?: () => boolean) {
  const selection = signal<DataTableSelection | null>(null);
  const rowCount = () => data().total ?? data().rows.length;

  /** The selected cells, as indices into the data's own columns. */
  const range = computed<CellRange | null>(() => {
    const s = selection();
    const last = data().columns.length - 1;
    if (!s || last < 0) return null;
    if (s.range) {
      const { start, end } = s.range;
      return {
        top: Math.min(start.row, end.row),
        bottom: Math.max(start.row, end.row),
        left: Math.max(0, Math.min(start.column, end.column) - lead),
        right: Math.min(last, Math.max(start.column, end.column) - lead),
      };
    }
    // A column's title pressed: the whole column.
    if (s.row == null) {
      if (s.column == null || s.column < lead || s.column - lead > last || rowCount() === 0) return null;
      return { top: 0, bottom: rowCount() - 1, left: s.column - lead, right: s.column - lead };
    }
    if (s.column == null || s.column < lead) return { top: s.row, bottom: s.row, left: 0, right: last };
    return { top: s.row, bottom: s.row, left: s.column - lead, right: s.column - lead };
  });

  const names = () => data().columns.map((c) => c.name);

  /** Takes the grid's selection, what touches the row numbers widened to whole rows. */
  function select(next: DataTableSelection | null) {
    selection.set(wholeRows(next, lead, data().columns.length));
  }

  /** One cell's whole value, else the selection's size; null with nothing selected. */
  const summary = computed(() => {
    const r = range();
    if (!r) return null;
    if (r.top === r.bottom && r.left === r.right) {
      const column = data().columns[r.left];
      const value = data().rows[r.top]?.[r.left];
      if (!column) return null;
      return `${column.name} (${column.dataType}) = ${value?.type === "null" ? "NULL" : cellText(value)}`;
    }
    return `已选 ${r.bottom - r.top + 1} 行 × ${r.right - r.left + 1} 列 · ⌘C 复制 · 右键多格式复制`;
  });

  /** The rows of `r`, fetched when the grid holds only some (correctly detects sparse array holes). */
  async function rowsOf(r: CellRange): Promise<Value[][]> {
    const { rows, load } = data();
    const out: Value[][] = [];
    for (let i = r.top; i <= r.bottom; i++) {
      const row = rows[i];
      if (!row) {
        if (load) return load(r.top, r.bottom);
        continue;
      }
      out.push(row);
    }
    return out;
  }

  async function copy() {
    const r = range();
    if (!r) return;
    try {
      const rows = await rowsOf(r);
      const cells = rows.length * (r.right - r.left + 1);
      void copyText(rangeText(names(), rows, { ...r, top: 0, bottom: rows.length - 1 }), cells === 1 ? "值" : ` ${cells} 个单元格`);
    } catch (error) {
      status.set(`复制失败：${errorText(error)}`);
    }
  }
  effect(() => {
    if (enabled && !enabled()) return;
    return keymap.bind({ "mod+c": () => void copy() });
  });

  /** Rows `top..=bottom` (all columns, or the selection's) as `format`. */
  async function copyAs(format: CopyFormat, r: CellRange) {
    try {
      const rows = (await rowsOf(r)).map((row) => row.slice(r.left, r.right + 1));
      const columns = data().columns.slice(r.left, r.right + 1);
      const label = COPY_FORMATS.find((f) => f.format === format)?.label ?? format;
      void copyText(formatRows(format, columns, rows, data().table ?? undefined, data().dialect), ` ${rows.length} 行（${label}）`);
    } catch (error) {
      status.set(`复制失败：${errorText(error)}`);
    }
  }

  /** Every row, every column. */
  const everything = (): CellRange | null =>
    rowCount() && names().length ? { top: 0, bottom: rowCount() - 1, left: 0, right: names().length - 1 } : null;

  /** The selection, a lone cell widened to its row: one value as CSV or INSERT means its row. */
  const copyScope = (): CellRange | null => {
    const r = range();
    if (r && r.top === r.bottom && r.left === r.right) return { ...r, left: 0, right: names().length - 1 };
    return r;
  };

  const formatItems = (scope: () => CellRange | null, rawScope?: () => CellRange | null): MenuItem[] =>
    COPY_FORMATS.map(({ format, label }) => ({
      label,
      onSelect: () => {
        // For a single cell, `SQL IN (...) 条件` uses that exact cell rather than widening to the whole row.
        const r = format === "where-in" && rawScope ? rawScope() : scope();
        if (r) void copyAs(format, r);
      },
    }));

  /** 复制选中为 / 复制此行为 and 复制<all>为, each with CSV, JSON, INSERT…; `all` names every row (全部 n 行, 本页 n 行). */
  function copyMenu(all: string): MenuItem[] {
    const r = range();
    const isMultiRow = !!r && r.bottom > r.top;
    return [
      ...(isMultiRow
        ? [{ label: "复制为 IN (...) 条件", onSelect: () => void copyAs("where-in", r) }]
        : []),
      ...(r
        ? [{ label: r.top === r.bottom && r.left === r.right ? "复制此行为" : `复制选中（${r.bottom - r.top + 1} 行 × ${r.right - r.left + 1} 列）为`, submenu: formatItems(copyScope, range) }]
        : []),
      { label: `复制${all}为`, submenu: formatItems(everything) },
    ];
  }

  /**
   * A right click: what it is on gets selected first, unless it is inside
   * the selection, as in a spreadsheet. Returns the data column it is on
   * (-1 on a row number), or null off the cells.
   */
  function selectAt(event: DataTableContextMenu): number | null {
    const index = (event.column ?? -1) - lead;
    const onRowNumber = index < 0 && event.row != null;
    if (index >= names().length || (index < 0 && !onRowNumber)) return null;
    const r = range();
    const inRows = (row: number) => !!r && row >= r.top && row <= r.bottom;
    const inside = onRowNumber
      ? inRows(event.row!)
      : !!r && index >= r.left && index <= r.right && (event.row == null ? r.top === 0 && r.bottom === rowCount() - 1 : inRows(event.row));
    if (!inside) select(event.row == null ? { column: event.column } : { row: event.row, column: event.column });
    return onRowNumber ? -1 : index;
  }

  /** Live descriptive metrics for multi-cell selections (count, distinct, numeric sum/avg/min/max). */
  const stats = computed(() => computeSelectionStats(data().rows, range()));
  const statChips = computed(() => buildStatChips(stats()));

  return { selection, select, selectAt, range, summary, stats, statChips, copy, copyAs, copyMenu, everything };
}
