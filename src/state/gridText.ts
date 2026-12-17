import type { DataTableSelection } from "nsh/base";
// What a grid's cells become outside the grid: text to copy, conditions
// built from a cell, and parsing pasted Excel/TSV/CSV blocks into table inserts.
import { isBinary, type Typed, validateTyped } from "../sql/edits";
import type { Filter } from "../sql/select";
import type { ColumnInfo, Value } from "../types/database";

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

/** Parses pasted Excel/Numbers TSV or RFC-4180 CSV text into a 2D string matrix, ignoring trailing blank lines. */
export function parseTabularPaste(raw: string): { rows: string[][]; delimiter: "\t" | "," } {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.trim()) return { rows: [], delimiter: "\t" };
  const firstLine = normalized.split("\n", 1)[0] ?? "";
  const delimiter: "\t" | "," = firstLine.includes("\t") ? "\t" : ",";

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      continue;
    }
    if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    field += ch;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  while (rows.length > 0 && rows[rows.length - 1].every((c) => c === "")) {
    rows.pop();
  }
  return { rows, delimiter };
}

/** True when row 0 matches at least half of its non-empty cells to known table column names (case-insensitive). */
export function looksLikeHeaderRow(firstRow: readonly string[], columnNames: readonly string[]): boolean {
  const known = new Set(columnNames.map((n) => n.trim().toLowerCase()));
  const nonEmpty = firstRow.map((c) => c.trim()).filter(Boolean);
  if (!nonEmpty.length) return false;
  const matches = nonEmpty.filter((c) => known.has(c.toLowerCase())).length;
  return matches > 0 && matches * 2 >= nonEmpty.length;
}

export interface MappedPasteResult {
  inserts: Record<string, Typed>[];
  matchedColumns: string[];
  errors: string[];
}

/** Maps a parsed TSV/CSV matrix onto editable table columns, returning staged insert records and validation errors. */
export function mapPastedRowsToInserts(
  matrix: readonly (readonly string[])[],
  columns: readonly ColumnInfo[],
  firstRowIsHeader: boolean,
): MappedPasteResult {
  if (!matrix.length || !columns.length) return { inserts: [], matchedColumns: [], errors: [] };
  const editableCols = columns.filter((c) => !isBinary(c.dataType));
  const byLower = new Map(editableCols.map((c) => [c.name.toLowerCase(), c]));

  let targetCols: (ColumnInfo | null)[];
  let dataRows: readonly (readonly string[])[];
  if (firstRowIsHeader) {
    targetCols = matrix[0].map((h) => byLower.get(h.trim().toLowerCase()) ?? null);
    dataRows = matrix.slice(1);
  } else {
    targetCols = editableCols;
    dataRows = matrix;
  }

  const matchedColumns = targetCols.filter((c): c is ColumnInfo => c !== null).map((c) => c.name);
  if (!matchedColumns.length) {
    return {
      inserts: [],
      matchedColumns: [],
      errors: ["首行未匹配到任何有效列名（可取消勾选「首行为列名」按列顺序导入）"],
    };
  }

  const inserts: Record<string, Typed>[] = [];
  const errors: string[] = [];
  for (let r = 0; r < dataRows.length; r++) {
    const rawRow = dataRows[r];
    if (rawRow.every((cell) => cell === "")) continue;
    const rec: Record<string, Typed> = {};
    for (let c = 0; c < targetCols.length && c < rawRow.length; c++) {
      const col = targetCols[c];
      if (!col) continue;
      const raw = rawRow[c];
      const typed: Typed =
        raw === "" || (col.nullable && raw.trim().toUpperCase() === "NULL")
          ? (col.nullable ? null : "")
          : raw;
      const err = validateTyped(typed, col);
      if (err && errors.length < 5) {
        errors.push(`第 ${r + 1} 行「${col.name}」：${err}`);
      }
      rec[col.name] = typed;
    }
    inserts.push(rec);
  }
  return { inserts, matchedColumns, errors };
}
