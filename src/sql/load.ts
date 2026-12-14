// Converts CSV/Excel rows into dialect-specific batch INSERT statements,
// mapping file columns to table columns and validating values by type.
import type { ColumnInfo, DatabaseKind } from "../types/database";
import { qualifyTable, quoteIdentifier } from "./ddl";
import { type Typed, typedLiteral, validateTyped } from "./edits";
import { columnKind } from "./select";

/** A file cell: text, or null when empty. */
export type Cell = string | null;

/** For each table column, the file column it is read from (null: not imported). */
export type Mapping = Record<string, number | null>;

const norm = (name: string) => name.toUpperCase().replace(/[\s_\-."]/g, "");

/** The file's column titles: its first row, or 第 N 列 without one. */
export function fileColumns(firstRow: Cell[] | undefined, count: number, headerRow: boolean): string[] {
  return Array.from({ length: count }, (_, i) => (headerRow && firstRow?.[i]?.trim()) || `第 ${i + 1} 列`);
}

/**
 * Table columns matched to file columns by name (case, spaces and
 * underscores aside); without a header row, by position.
 */
export function autoMapping(columns: ColumnInfo[], titles: string[], headerRow: boolean): Mapping {
  const out: Mapping = {};
  columns.forEach((column, i) => {
    if (!headerRow) out[column.name] = i < titles.length ? i : null;
    else {
      const at = titles.findIndex((t) => norm(t) === norm(column.name));
      out[column.name] = at >= 0 ? at : null;
    }
  });
  return out;
}

const pad = (n: string) => n.padStart(2, "0");
const LOOSE_DATE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** A cell as it goes in a column: dates as 2005-01-31 13:45:00, blanks as null. */
export function cellText(cell: Cell, column: ColumnInfo): Typed {
  if (cell === null) return null;
  const kind = columnKind(column.dataType);
  if (kind !== "text" && !cell.trim()) return null;
  if (kind === "number" && /^\s*-?\d{1,3}(,\d{3})+(\.\d+)?\s*$/.test(cell)) return cell.replace(/,/g, "").trim();
  if (kind === "date") {
    const m = LOOSE_DATE.exec(cell.trim());
    if (m) {
      const day = `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
      if (m[4] === undefined) return day;
      const rawTz = m[8] ?? "";
      const tz = rawTz.length === 5 && (rawTz[0] === "+" || rawTz[0] === "-") ? `${rawTz.slice(0, 3)}:${rawTz.slice(3)}` : rawTz;
      return `${day} ${pad(m[4])}:${m[5]}:${m[6] ?? "00"}${m[7] ?? ""}${tz}`;
    }
  }
  return cell;
}

/** The mapped columns of a row as typed, or why the row cannot go in. */
export function rowValues(row: Cell[], columns: ColumnInfo[], mapping: Mapping): { values: Typed[] } | { problem: string } {
  const values: Typed[] = [];
  for (const column of columns) {
    const at = mapping[column.name];
    if (at == null) continue;
    const text = cellText(row[at] ?? null, column);
    const problem = validateTyped(text, column);
    if (problem) return { problem };
    values.push(text);
  }
  return { values };
}

/** One INSERT of `rows` (each the values of `columns` in order): Oracle uses INSERT ALL; Postgres/MySQL/SQLite use multi-row VALUES. */
export function insertRows(
  schema: string,
  table: string,
  columns: ColumnInfo[],
  rows: Typed[][],
  dialect: DatabaseKind = "oracle",
): string {
  if (!rows.length || !columns.length) return "";
  const target = qualifyTable(schema, table, dialect);
  const cols = columns.map((c) => quoteIdentifier(c.name, dialect)).join(", ");
  const tuple = (row: Typed[]) => `(${row.map((text, i) => typedLiteral(text, columns[i].dataType, dialect)).join(", ")})`;
  if (dialect !== "oracle") {
    if (rows.length === 1) return `INSERT INTO ${target} (${cols}) VALUES ${tuple(rows[0])}`;
    return `INSERT INTO ${target} (${cols}) VALUES\n${rows.map((row) => `  ${tuple(row)}`).join(",\n")}`;
  }
  const into = `INTO ${target} (${cols})`;
  if (rows.length === 1) return `INSERT ${into} VALUES ${tuple(rows[0])}`;
  return `INSERT ALL\n${rows.map((row) => `  ${into} VALUES ${tuple(row)}`).join("\n")}\nSELECT 1 FROM DUAL`;
}

/** Columns that need a value (no NULL, no default) and are not mapped. */
export function unmappedRequired(columns: ColumnInfo[], mapping: Mapping): string[] {
  return columns.filter((c) => !c.nullable && c.defaultValue == null && mapping[c.name] == null).map((c) => c.name);
}
