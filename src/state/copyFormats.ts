// Formats result rows for clipboard copy (TSV, CSV, JSON, dialect INSERT, Markdown).
import { quoteIdentifier } from "../sql/ddl";
import { tokenize } from "../sql/highlight";
import { bytesToHex, numericLiteral, quoteSqlString } from "../sql/literals";
import { columnKind } from "../sql/select";
import type { DatabaseKind, QueryColumn, Value } from "../types/database";
import { cellText } from "./gridText";

export type CopyFormat = "tsv" | "csv" | "json" | "insert" | "update" | "where-in" | "markdown";

export const COPY_FORMATS: { format: CopyFormat; label: string }[] = [
  { format: "csv", label: "CSV" },
  { format: "json", label: "JSON" },
  { format: "insert", label: "INSERT 语句" },
  { format: "update", label: "UPDATE 语句" },
  { format: "where-in", label: "SQL IN (...) 条件" },
  { format: "markdown", label: "Markdown 表格" },
  { format: "tsv", label: "TSV（含列名）" },
];

const NULL_VALUE: Value = { type: "null" };

function csvField(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function jsonValue(value: Value | undefined): unknown {
  if (!value || value.type === "null") return null;
  if (value.type === "bytes") return cellText(value);
  return value.value;
}

export function sqlLiteral(value: Value | undefined, dataType: string, dialect: DatabaseKind = "oracle"): string {
  if (!value || value.type === "null") return "NULL";
  switch (value.type) {
    case "int":
    case "float":
      return numericLiteral(value.value);
    case "bool":
      if (dialect === "postgres" || dialect === "mysql") return value.value ? "TRUE" : "FALSE";
      return value.value ? "1" : "0";
    case "bytes": {
      const hex = bytesToHex(value.value);
      if (dialect === "postgres") return `E'\\\\x${hex}'`;
      if (dialect === "mysql" || dialect === "sqlite") return `X'${hex}'`;
      if (dialect === "mssql") return `0x${hex}`;
      return hex ? `HEXTORAW('${hex}')` : "NULL";
    }
    case "text": {
      const kind = columnKind(dataType);
      if (kind === "number" && /^-?\d+(\.\d+)?$/.test(value.value.trim())) return value.value.trim();
      if (kind === "date") {
        const trimmed = value.value.trim();
        if (dialect === "oracle") {
          if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return `DATE '${trimmed}'`;
          if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) return `TO_DATE('${trimmed}', 'YYYY-MM-DD HH24:MI:SS')`;
          if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+$/.test(trimmed)) return `TIMESTAMP '${trimmed}'`;
        }
        return quoteSqlString(trimmed, dialect);
      }
      return quoteSqlString(value.value, dialect);
    }
  }
}

/** Extracts the first top-level table read after `FROM` (supports 1..3 dot-separated parts), skipping parenthesized expressions like `EXTRACT(... FROM col)`. */
export function sourceTable(sql: string): string | null {
  const tokens = tokenize(sql).filter((t) => t.kind !== "comment");
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const word = sql.slice(t.start, t.end);
    if (word === "(") { depth++; continue; }
    if (word === ")") { depth = Math.max(0, depth - 1); continue; }
    if (depth > 0 || t.kind !== "keyword" || word.toUpperCase() !== "FROM") continue;
    const first = tokens[i + 1];
    if (!first || (first.kind !== "identifier" && first.kind !== "quoted")) continue;
    let out = sql.slice(first.start, first.end);
    let pos = i + 2;
    for (let seg = 0; seg < 2; seg++) {
      const dot = tokens[pos];
      const next = tokens[pos + 1];
      if (
        dot &&
        dot.kind === "punctuation" &&
        sql.slice(dot.start, dot.end) === "." &&
        next &&
        (next.kind === "identifier" || next.kind === "quoted")
      ) {
        out += `.${sql.slice(next.start, next.end)}`;
        pos += 2;
      } else {
        break;
      }
    }
    return out;
  }
  return null;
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
      return [names, ...rows.map((row) => columns.map((_, i) => cellText(row[i] ?? NULL_VALUE).replace(/[\t\r\n]/g, " ")))].map((r) => r.join("\t")).join("\n");
    case "csv":
      return [names, ...rows.map((row) => columns.map((_, i) => ((row[i] ?? NULL_VALUE).type === "null" ? "" : cellText(row[i]!))))]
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
        ...rows.map((row) => `| ${columns.map((_, i) => cell(cellText(row[i] ?? NULL_VALUE))).join(" | ")} |`),
      ].join("\n");
    }
    case "insert": {
      const list = names.map((n) => quoteIdentifier(n, dialect)).join(", ");
      const types = columns.map((c) => c.dataType);
      return rows
        .map((row) => `INSERT INTO ${table} (${list}) VALUES (${types.map((dt, i) => sqlLiteral(row[i], dt, dialect)).join(", ")});`)
        .join("\n");
    }
    case "update": {
      const pkIndices = columns.map((c, i) => ((c as QueryColumn & { primaryKey?: boolean }).primaryKey ? i : -1)).filter((i) => i >= 0);
      const whereIdx = pkIndices.length > 0 ? pkIndices : columns.length > 1 ? [0] : [];
      const whereSet = new Set(whereIdx);
      const setIdx = columns.map((_, i) => i).filter((i) => !whereSet.has(i));
      const effectiveSet = setIdx.length > 0 ? setIdx : columns.map((_, i) => i);
      return rows
        .map((row) => {
          const sets = effectiveSet
            .map((i) => `${quoteIdentifier(columns[i].name, dialect)} = ${sqlLiteral(row[i], columns[i].dataType, dialect)}`)
            .join(", ");
          if (whereIdx.length === 0) {
            return `UPDATE ${table} SET ${sets} WHERE /* 请补充条件 */ 1 = 0;`;
          }
          const wheres = whereIdx
            .map((i) => {
              const v = row[i];
              const col = quoteIdentifier(columns[i].name, dialect);
              return !v || v.type === "null" ? `${col} IS NULL` : `${col} = ${sqlLiteral(v, columns[i].dataType, dialect)}`;
            })
            .join(" AND ");
          return `UPDATE ${table} SET ${sets} WHERE ${wheres};`;
        })
        .join("\n");
    }
    case "where-in": {
      if (columns.length === 1) {
        const dt = columns[0].dataType;
        const seen = new Set<string>();
        const literals: string[] = [];
        for (const row of rows) {
          const val = row[0];
          if (!val || val.type === "null") continue;
          const lit = sqlLiteral(val, dt, dialect);
          if (!seen.has(lit)) {
            seen.add(lit);
            literals.push(lit);
          }
        }
        if (literals.length === 0 && rows.length > 0) return "IS NULL";
        return `IN (${literals.join(", ")})`;
      }
      const types = columns.map((c) => c.dataType);
      const seen = new Set<string>();
      if (dialect === "mssql") {
        // SQL Server does not support row-value tuple `IN ((a, b), (c, d))` syntax.
        const clauses: string[] = [];
        for (const row of rows) {
          const cond = `(${columns
            .map((c, i) => {
              const v = row[i];
              const col = quoteIdentifier(c.name, dialect);
              return !v || v.type === "null" ? `${col} IS NULL` : `${col} = ${sqlLiteral(v, types[i], dialect)}`;
            })
            .join(" AND ")})`;
          if (!seen.has(cond)) {
            seen.add(cond);
            clauses.push(cond);
          }
        }
        return clauses.join(" OR ");
      }
      const tuples: string[] = [];
      for (const row of rows) {
        const tuple = `(${types.map((dt, i) => sqlLiteral(row[i], dt, dialect)).join(", ")})`;
        if (!seen.has(tuple)) {
          seen.add(tuple);
          tuples.push(tuple);
        }
      }
      return `IN (${tuples.join(", ")})`;
    }
  }
}
