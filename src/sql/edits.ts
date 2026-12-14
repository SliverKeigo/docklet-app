// Staged row edits and dialect-accurate UPDATE / DELETE / INSERT generation.
import type { ColumnInfo, DatabaseKind, Value } from "../types/database";
import { qualifyTable, quoteIdentifier } from "./ddl";
import { bytesToHex, DATE_LITERAL, NUMBER_LITERAL, quoteSqlString } from "./literals";
import { columnKind } from "./select";

export type Typed = string | null;

export interface RowUpdate {
  key: Value[];
  values: Record<string, Typed>;
}

export interface DataEdits {
  updates: Record<string, RowUpdate>;
  inserts: Record<string, Typed>[];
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

export const isBinary = (dataType: string) => /^(BLOB|RAW|LONG RAW|BFILE|BYTEA|VARBINARY|BINARY|LONGBLOB|MEDIUMBLOB|TINYBLOB)\b/i.test(dataType);

export function validateTyped(text: Typed, column: ColumnInfo): string | null {
  if (text === null) return column.nullable ? null : `${column.name} 不能为空`;
  const value = text.trim();
  const kind = columnKind(column.dataType);
  if (kind === "number" && !NUMBER_LITERAL.test(value)) return `${column.name} 是数值列，请输入数字`;
  if (kind === "date" && !DATE_LITERAL.test(value)) return `${column.name} 是日期列，请按 2005-01-31 或 2005-01-31 13:45:00 填写`;
  if (isBinary(column.dataType)) return `${column.name} 是二进制列，不能在这里编辑`;
  return null;
}

export function typedLiteral(text: Typed, dataType: string, dialect: DatabaseKind = "oracle"): string {
  if (text === null) return "NULL";
  const kind = columnKind(dataType);
  const value = kind === "text" ? text : text.trim();
  if (dialect === "postgres" && /^bool/i.test(dataType)) {
    const lower = value.toLowerCase();
    if (lower === "1" || lower === "true" || lower === "t") return "TRUE";
    if (lower === "0" || lower === "false" || lower === "f") return "FALSE";
  }
  if (dialect === "mssql" && /^bit\b/i.test(dataType)) {
    const lower = value.toLowerCase();
    if (lower === "1" || lower === "true" || lower === "t") return "1";
    if (lower === "0" || lower === "false" || lower === "f") return "0";
  }
  if (kind === "number" && NUMBER_LITERAL.test(value)) return value;
  if (kind === "date" && DATE_LITERAL.test(value)) {
    if (dialect === "oracle" && /^\d{4}-\d{2}-\d{2}/.test(value)) {
      return value.length === 10 ? `DATE '${value}'` : `TIMESTAMP '${value.replace("T", " ")}'`;
    }
    return quoteSqlString(value, dialect);
  }
  return quoteSqlString(value, dialect);
}

/** Formats a primary-key `Value` (including `RAW`/`BYTEA` binary PKs like Oracle `SYS_GUID()`). */
function keyValueLiteral(value: Value, dataType: string, dialect: DatabaseKind): string {
  if (value.type === "bytes") {
    const hex = bytesToHex(value.value);
    if (dialect === "oracle") return hex ? `HEXTORAW('${hex}')` : "NULL";
    if (dialect === "postgres") return `E'\\\\x${hex}'`;
    if (dialect === "mssql") return `0x${hex}`;
    return `X'${hex}'`;
  }
  return typedLiteral(valueText(value), dataType, dialect);
}

export function valueText(value: Value): Typed {
  switch (value.type) {
    case "null":
    case "bytes":
      return null;
    case "bool":
      return value.value ? "1" : "0";
    default:
      return String(value.value);
  }
}

export interface EditStatement {
  sql: string;
  change: { kind: "delete" | "update"; id: string } | { kind: "insert"; index: number };
}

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
    keys
      .map((c, i) => {
        const val = key[i];
        return !val || val.type === "null"
          ? `${quoteIdentifier(c.name, dialect)} IS NULL`
          : `${quoteIdentifier(c.name, dialect)} = ${keyValueLiteral(val, c.dataType, dialect)}`;
      })
      .join(" AND ");
  const out: EditStatement[] = [];
  if (keys.length) {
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
  }
  if (columns.length) {
    edits.inserts.forEach((values, index) => {
      const given = Object.entries(values).filter(([, text]) => text !== null);
      const sql = given.length
        ? `INSERT INTO ${name} (${given.map(([c]) => quoteIdentifier(c, dialect)).join(", ")}) VALUES (${given.map(([c, text]) => typedLiteral(text, typeOf(c), dialect)).join(", ")})`
        : `INSERT INTO ${name} (${quoteIdentifier(columns[0].name, dialect)}) VALUES (NULL)`;
      out.push({ sql, change: { kind: "insert", index } });
    });
  }
  return out;
}

export function missingValues(values: Record<string, Typed>, columns: ColumnInfo[]): string[] {
  return columns.filter((c) => !c.nullable && c.defaultValue == null && (values[c.name] ?? null) === null).map((c) => c.name);
}
