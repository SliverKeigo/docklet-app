// Canonical SQL string, number, date, and binary literal helpers shared by
// select, edits, dump, ddl, objects, diff, and copyFormats.
import type { DatabaseKind } from "../types/database";

export const NUMBER_LITERAL = /^-?\d+(\.\d+)?(E[+-]?\d+)?$/i;
export const DATE_LITERAL =
  /^(?:\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}| [+-]\d{2}:\d{2}| [A-Za-z_/]+)?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

/** Single-quoted SQL string literal, escaping `\` on MySQL and prefixing `N` for non-ASCII on SQL Server. */
export function quoteSqlString(text: string, dialect: DatabaseKind = "oracle"): string {
  const escaped = dialect === "mysql" ? text.replace(/\\/g, "\\\\").replace(/'/g, "''") : text.replace(/'/g, "''");
  if (dialect === "mssql" && /[^\x00-\x7f]/.test(text)) return `N'${escaped}'`;
  return `'${escaped}'`;
}

/** Uppercase hex string for a byte array. */
export function bytesToHex(bytes: number[]): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out.toUpperCase();
}

/** Formats a finite JS number or NULL for non-finite `NaN`/`Infinity`. */
export function numericLiteral(n: number): string {
  return Number.isFinite(n) ? String(n) : "NULL";
}
