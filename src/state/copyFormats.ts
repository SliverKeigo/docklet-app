// Rows of a result as text in the formats people paste elsewhere: a
// spreadsheet (TSV, CSV), code (JSON), another database (INSERT), a document
// (Markdown). INSERT statements adapt to the active database dialect.
import { quoteIdentifier } from "../sql/ddl";
import { columnKind } from "../sql/select";
import type { DatabaseKind, QueryColumn, Value } from "../types/database";
import { cellText } from "./gridText";

export type CopyFormat = "tsv" | "csv" | "json" | "insert" | "markdown";

export const COPY_FORMATS: { format: CopyFormat; label: string }[] = [
  { format: "csv", label: "CSV" },
  { format: "json", label: "JSON" },
  { format: "insert", label: "INSERT 语句" },
  { format: "markdown", label: "Markdown 表格" },
  { format: "tsv", label: "TSV（含列名）" },
];

function csvField(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function jsonValue(value: Value): unknown {
  switch (value.type) {
    case "null":
      return null;
    case "bytes":
      return cellText(value);
    default:
      return value.value;
  }
}

/** A dialect-appropriate SQL literal for `value` in a column of `dataType`. */
export function sqlLiteral(value: Value, dataType: string, dialect: DatabaseKind = "oracle"): string {
  switch (value.type) {
    case "null":
      return "NULL";
    case "int":
    case "float":
      return String(value.value);
    case "bool":
      if (dialect === "postgres" || dialect === "mysql") return value.value ? "TRUE" : "FALSE";
      return value.value ? "1" : "0";
    case "bytes": {
      const hex = value.value.map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
      if (dialect === "postgres") return `E'\\\\x${hex}'`;
      if (dialect === "mysql" || dialect === "sqlite") return `X'${hex}'`;
      return `HEXTORAW('${hex}')`;
    }
    case "text": {
      const text = value.value.replace(/'/g, "''");
      if (dialect === "oracle") {
        if (/^TIMESTAMP/i.test(dataType)) return `TIMESTAMP '${text}'`;
        if (columnKind(dataType) === "date") return `TO_DATE('${text.replace(/\.\d+$/, "")}', 'YYYY-MM-DD HH24:MI:SS')`;
      }
      if (columnKind(dataType) === "number" && /^-?\d+(\.\d+)?(E[+-]?\d+)?$/i.test(value.value)) return value.value;
      return `'${text}'`;
    }
  }
}

/** The table a statement reads first (`FROM a.b`), for INSERT statements. */
export function sourceTable(sql: string): string | null {
  const match = /\bfrom\s+((?:"[^"]+"|`[^`]+`|[\w$#]+)(?:\s*\.\s*(?:"[^"]+"|`[^`]+`|[\w$#]+))?)/i.exec(sql);
  return match ? match[1].replace(/\s+/g, "") : null;
}

export function formatRows(
  format: CopyFormat,
  columns: QueryColumn[],
  rows: Value[][],
  table = "TABLE_NAME",
  dialect: DatabaseKind = "oracle",
): string {
  const names = columns.map((c) => c.name);
  switch (format) {
    case "tsv":
      return [names, ...rows.map((row) => row.map((v) => cellText(v).replace(/[\t\r\n]/g, " ")))].map((r) => r.join("\t")).join("\n");
    case "csv":
      return [names, ...rows.map((row) => row.map((v) => (v.type === "null" ? "" : cellText(v))))]
        .map((r) => r.map(csvField).join(","))
        .join("\r\n");
    case "json":
      return JSON.stringify(
        rows.map((row) => Object.fromEntries(columns.map((c, i) => [c.name, jsonValue(row[i])]))),
        null,
        2,
      );
    case "markdown": {
      const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
      return [
        `| ${names.map(cell).join(" | ")} |`,
        `| ${columns.map(() => "---").join(" | ")} |`,
        ...rows.map((row) => `| ${row.map((v) => cell(cellText(v))).join(" | ")} |`),
      ].join("\n");
    }
    case "insert": {
      const list = names.map((n) => quoteIdentifier(n, dialect)).join(", ");
      return rows
        .map((row) => `INSERT INTO ${table} (${list}) VALUES (${row.map((v, i) => sqlLiteral(v, columns[i].dataType, dialect)).join(", ")});`)
        .join("\n");
    }
  }
}
