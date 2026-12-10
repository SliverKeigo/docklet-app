// Builds SQL export scripts: dialect-specific literals, table INSERTs, and
// topological table ordering so foreign-key references load in order.
import type { DatabaseKind, Value } from "../types/database";
import { qualifyTable, quoteIdentifier } from "./ddl";
import { columnKind } from "./select";

const NUMBER = /^-?\d+(\.\d+)?(E[+-]?\d+)?$/i;
/** As the driver gives dates and timestamps: `2005-06-25 00:00:00[.123][ +08:00]`. */
const MOMENT = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2}(\.\d+)?( [+-]\d{2}:\d{2}| [A-Za-z_/]+)?)?$/;
/** The longest string literal Oracle takes, in bytes. */
const LITERAL_BYTES = 4000;
/** The longest RAW literal, in bytes (HEXTORAW of 4000 hex digits). */
const RAW_BYTES = 2000;

const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;
const UTF8 = new TextEncoder();
/** Fast check: UTF-16 length * 3 <= 4000 guarantees UTF-8 byte length <= 4000 without encoding. */
const fitsLiteral = (text: string) => text.length <= 1333 || UTF8.encode(text).length <= LITERAL_BYTES;

function literalOf(value: Value, kind: ReturnType<typeof columnKind>, dialect: DatabaseKind = "oracle"): string {
  switch (value.type) {
    case "null":
      return "NULL";
    case "int":
    case "float":
      return String(value.value);
    case "bool":
      return dialect === "postgres" ? (value.value ? "TRUE" : "FALSE") : value.value ? "1" : "0";
    case "bytes": {
      if (value.value.length === 0 || (dialect === "oracle" && tooLong(value))) return "NULL";
      const hex = value.value.map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
      if (dialect === "oracle") return `HEXTORAW('${hex}')`;
      if (dialect === "postgres") return `decode('${hex}', 'hex')`;
      return `X'${hex}'`;
    }
    case "text": {
      const text = value.value;
      if (kind === "number" && NUMBER.test(text.trim())) return text.trim();
      if (kind === "date" && MOMENT.test(text.trim())) {
        const moment = text.trim();
        if (dialect === "oracle") return moment.length === 10 ? `DATE '${moment}'` : `TIMESTAMP '${moment}'`;
        return quote(moment);
      }
      if (dialect !== "oracle" || fitsLiteral(text)) return quote(text);
      // A CLOB's long text, in pieces a literal holds (1000 characters are at most 4000 bytes).
      const pieces: string[] = [];
      const chars = Array.from(text);
      for (let i = 0; i < chars.length; i += 1000) pieces.push(`TO_CLOB(${quote(chars.slice(i, i + 1000).join(""))})`);
      return pieces.join(" || ");
    }
  }
}

/** A value an INSERT cannot carry as a literal: binary data over 2000 bytes. */
export function tooLong(value: Value): boolean {
  return value.type === "bytes" && value.value.length > RAW_BYTES;
}

/** `value` as a SQL literal for a column of `dataType` (NULL for what `tooLong` says cannot be). */
export function exportLiteral(value: Value, dataType: string, dialect: DatabaseKind = "oracle"): string {
  return literalOf(value, columnKind(dataType), dialect);
}

/** One INSERT per row into `schema.table`, each ending in `;`. */
export function insertStatements(
  schema: string,
  table: string,
  columns: { name: string; dataType: string }[],
  rows: Value[][],
  dialect: DatabaseKind = "oracle",
): string {
  const into = `INSERT INTO ${qualifyTable(schema, table, dialect)} (${columns.map((c) => quoteIdentifier(c.name, dialect)).join(", ")}) VALUES (`;
  const kinds = columns.map((c) => columnKind(c.dataType));
  const out = new Array<string>(rows.length);
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const values = new Array<string>(row.length);
    for (let i = 0; i < row.length; i++) values[i] = literalOf(row[i], kinds[i] ?? "text", dialect);
    out[r] = `${into}${values.join(", ")});\n`;
  }
  return out.join("");
}

/**
 * `tables` ordered so each comes after the tables its foreign keys point to
 * (`references`, by name); a table pointing at itself does not count. Tables
 * in a cycle keep their order, after the rest.
 */
export function orderByReferences(tables: string[], references: Record<string, string[]>): string[] {
  const set = new Set(tables);
  const waiting = new Map(tables.map((t) => [t, new Set((references[t] ?? []).filter((r) => r !== t && set.has(r)))]));
  const out: string[] = [];
  let progressed = true;
  while (waiting.size && progressed) {
    progressed = false;
    for (const table of tables) {
      const needs = waiting.get(table);
      if (!needs || [...needs].some((r) => waiting.has(r))) continue;
      out.push(table);
      waiting.delete(table);
      progressed = true;
    }
  }
  return [...out, ...tables.filter((t) => waiting.has(t))];
}

/** The rows of `schema.table` from `offset`, `size` of them, in a stable order. */
export function batchSql(schema: string, table: string, offset: number, size: number, dialect: DatabaseKind = "oracle"): string {
  const target = qualifyTable(schema, table, dialect);
  if (dialect === "oracle") return `SELECT * FROM ${target} ORDER BY ROWID OFFSET ${offset} ROWS FETCH NEXT ${size} ROWS ONLY`;
  return `SELECT * FROM ${target} LIMIT ${size} OFFSET ${offset}`;
}

/** Object kinds in the order a script creates them. */
export const KIND_ORDER = ["TYPE", "SEQUENCE", "TABLE", "VIEW", "FUNCTION", "PROCEDURE", "PACKAGE", "TRIGGER"] as const;

export const KIND_NAMES: Record<string, string> = {
  TYPE: "类型",
  SEQUENCE: "序列",
  TABLE: "表",
  VIEW: "视图",
  FUNCTION: "函数",
  PROCEDURE: "存储过程",
  PACKAGE: "包",
  TRIGGER: "触发器",
};
