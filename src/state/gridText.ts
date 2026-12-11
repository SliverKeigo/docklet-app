import type { DataTableSelection } from "nsh/base";
// What a grid's cells become outside the grid: text to copy, and conditions
// built from a cell (the 筛选此值 items of the cell menu).
import type { Filter } from "../sql/select";
import type { Value } from "../types/database";

export interface CellRange {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

/** A cell's text as it is copied: NULL copies as nothing, like a spreadsheet's empty cell. */
export function cellText(value: Value | undefined): string {
  if (!value || value.type === "null") return "";
  if (value.type === "bytes") return `<${value.value.length} bytes>`;
  return String(value.value);
}

/** The cells of `range` as tab-separated lines, with the column names first when `header`. */
export function rangeText(columns: string[], rows: Value[][], range: CellRange, header = false): string {
  const left = Math.max(0, range.left);
  const right = range.right;
  const lines: string[] = [];
  if (header) lines.push(columns.slice(left, right + 1).join("\t"));
  for (let r = Math.max(0, range.top); r <= range.bottom; r++) {
    const row = rows[r];
    if (!row) continue;
    lines.push(row.slice(left, right + 1).map((v) => cellText(v).replace(/[\t\r\n]/g, " ")).join("\t"));
  }
  return lines.join("\n");
}

/** A condition that keeps (`=`) or drops (`<>`) rows with this cell's value; NULL becomes IS (NOT) NULL. */
export function cellFilter(column: string, value: Value, keep: boolean): Filter {
  if (value.type === "null") return { column, op: keep ? "IS NULL" : "IS NOT NULL", value: "" };
  return { column, op: keep ? "=" : "<>", value: cellText(value) };
}

export interface CellPosition {
  row: number;
  column: number;
}

/** The cells whose text holds `query`, ignoring case, row by row; NULL matches only "null". */
export function findCells(rows: Value[][], query: string): CellPosition[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const out: CellPosition[] = [];
  rows.forEach((row, r) =>
    row.forEach((value, column) => {
      if (value.type === "null") {
        if (needle === "null") out.push({ row: r, column });
      } else if (cellText(value).toLowerCase().includes(needle)) {
        out.push({ row: r, column });
      }
    }),
  );
  return out;
}

/**
 * A grid's selection with what touches the row numbers (the `lead` columns
 * before the data's) widened to whole rows: a press on a row number selects
 * its row, a drag down the numbers (or a Shift-press on one) the rows it
 * covers, every one of the `columns` shown selected, so copying rows needs no
 * drag to the far right.
 */
export function wholeRows(next: DataTableSelection | null, lead: number, columns: number): DataTableSelection | null {
  const last = lead + columns - 1;
  if (!lead || !columns || !next) return next;
  const r = next.range;
  if (r && Math.min(r.start.column, r.end.column) < lead) {
    const top = r.start.row;
    return { row: next.row, column: lead, range: { start: { row: top, column: lead }, end: { row: r.end.row, column: last }, active: { row: top, column: lead } } };
  }
  if (!r && next.row != null && next.column != null && next.column < lead) {
    return { row: next.row, column: lead, range: { start: { row: next.row, column: lead }, end: { row: next.row, column: last } } };
  }
  return next;
}
