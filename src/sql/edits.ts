// Changes to a table's rows made in its data view, staged until saved, and
// the SQL statements that apply them (UPDATE/DELETE by primary key, INSERT for
// new rows) formatted for the connection's database dialect.
import type { ColumnInfo, DatabaseKind, Value } from "../types/database";
import { qualifyTable, quoteIdentifier } from "./ddl";
import { columnKind } from "./select";

/** A value typed for a cell: text, or NULL. */
export type Typed = string | null;

export interface RowUpdate {
  /** The row's primary key values, in the key's column order. */
  key: Value[];
  /** New values by column name. */
  values: Record<string, Typed>;
}

export interface DataEdits {
  /** By `keyId(key)`. */
  updates: Record<string, RowUpdate>;
  /** New rows: the values given, by column name (the rest left to their defaults). */
  inserts: Record<string, Typed>[];
  /** Rows to delete, by `keyId(key)`. */
  deletes: Record<string, Value[]>;
}

export const noEdits = (): DataEdits => ({ updates: {}, inserts: [], deletes: {} });

export const keyId = (key: Value[]) => JSON.stringify(key);

export function editCount(edits: DataEdits): { updated: number; inserted: number; deleted: number; total: number } {
  const deleted = Object.keys(edits.deletes).length;
  const updated = Object.keys(edits.updates).filter((id) => !(id in edits.deletes)).length;
  const inserted = edits.inserts.length;
  return { updated, inserted, deleted, total: updated + inserted + deleted };
}

const NUMBER = /^-?\d+(\.\d+)?(E[+-]?\d+)?$/i;
const DATE = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2}(\.\d+)?)?$/;

/** Columns whose values cannot be typed as text. */
export const isBinary = (dataType: string) => /^(BLOB|RAW|LONG RAW|BFILE|BYTEA|VARBINARY|BINARY|LONGBLOB|MEDIUMBLOB|TINYBLOB)\b/i.test(dataType);

/** Why `text` cannot go in a column of `dataType`, or null. */
export function validateTyped(text: Typed, column: ColumnInfo): string | null {
  if (text === null) return column.nullable ? null : `${column.name} 不能为空`;
  const value = text.trim();
  const kind = columnKind(column.dataType);
  if (kind === "number" && !NUMBER.test(value)) return `${column.name} 是数值列，请输入数字`;
  if (kind === "date" && !DATE.test(value)) return `${column.name} 是日期列，请按 2005-01-31 或 2005-01-31 13:45:00 填写`;
  if (isBinary(column.dataType)) return `${column.name} 是二进制列，不能在这里编辑`;
  return null;
}

/** A SQL literal of `text` for a column of `dataType` in `dialect`. */
export function typedLiteral(text: Typed, dataType: string, dialect: DatabaseKind = "oracle"): string {
  if (text === null) return "NULL";
  const kind = columnKind(dataType);
  const value = kind === "text" ? text : text.trim();
  if (dialect === "postgres" && /^bool/i.test(dataType)) {
    const lower = value.toLowerCase();
    if (lower === "1" || lower === "true" || lower === "t") return "TRUE";
    if (lower === "0" || lower === "false" || lower === "f") return "FALSE";
  }
  if (kind === "number" && NUMBER.test(value)) return value;
  if (kind === "date" && DATE.test(value)) {
    if (dialect === "oracle") return value.length === 10 ? `DATE '${value}'` : `TIMESTAMP '${value}'`;
    return `'${value}'`;
  }
  return `'${value.replace(/'/g, "''")}'`;
}

/** A value read from the database as the text it would be typed as. */
export function valueText(value: Value): Typed {
  switch (value.type) {
    case "null":
      return null;
    case "bytes":
      return null;
    case "bool":
      return value.value ? "1" : "0";
    default:
      return String(value.value);
  }
}

/** One statement and the staged change it makes. */
export interface EditStatement {
  sql: string;
  change: { kind: "delete" | "update"; id: string } | { kind: "insert"; index: number };
}

/**
 * The statements that save `edits` to `schema.table`, deletes first (an
 * updated row deleted is only deleted), then updates, then inserts.
 */
export function editStatements(
  schema: string,
  table: string,
  columns: ColumnInfo[],
  edits: DataEdits,
  dialect: DatabaseKind = "oracle",
): EditStatement[] {
  const name = qualifyTable(schema, table, dialect);
  const keys = columns.filter((c) => c.primaryKey);
  const typeOf = (column: string) => columns.find((c) => c.name === column)?.dataType ?? "";
  const where = (key: Value[]) =>
    keys.map((c, i) => `${quoteIdentifier(c.name, dialect)} = ${typedLiteral(valueText(key[i]), c.dataType, dialect)}`).join(" AND ");
  const out: EditStatement[] = [];
  for (const [id, key] of Object.entries(edits.deletes)) {
    out.push({ sql: `DELETE FROM ${name} WHERE ${where(key)}`, change: { kind: "delete", id } });
  }
  for (const [id, update] of Object.entries(edits.updates)) {
    if (id in edits.deletes) continue;
    const sets = Object.entries(update.values).map(
      ([column, text]) => `${quoteIdentifier(column, dialect)} = ${typedLiteral(text, typeOf(column), dialect)}`,
    );
    if (sets.length) out.push({ sql: `UPDATE ${name} SET ${sets.join(", ")} WHERE ${where(update.key)}`, change: { kind: "update", id } });
  }
  edits.inserts.forEach((values, index) => {
    const given = Object.entries(values).filter(([, text]) => text !== null);
    const sql = given.length
      ? `INSERT INTO ${name} (${given.map(([c]) => quoteIdentifier(c, dialect)).join(", ")}) VALUES (${given.map(([c, text]) => typedLiteral(text, typeOf(c), dialect)).join(", ")})`
      : `INSERT INTO ${name} (${quoteIdentifier(columns[0].name, dialect)}) VALUES (NULL)`;
    out.push({ sql, change: { kind: "insert", index } });
  });
  return out;
}

/** What a new row still needs: the columns that take no NULL and have no default, unset. */
export function missingValues(values: Record<string, Typed>, columns: ColumnInfo[]): string[] {
  return columns.filter((c) => !c.nullable && c.defaultValue == null && (values[c.name] ?? null) === null).map((c) => c.name);
}
