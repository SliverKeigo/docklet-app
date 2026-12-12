// Builds SQL export scripts: dialect-specific literals, table INSERTs, and
// $O(T + E)$ topological table ordering by foreign-key dependencies.
import type { DatabaseKind, Value } from "../types/database";
import { qualifyTable, quoteIdentifier } from "./ddl";
import { bytesToHex, DATE_LITERAL, NUMBER_LITERAL, numericLiteral, quoteSqlString } from "./literals";
import { columnKind } from "./select";

const LITERAL_BYTES = 4000;
const RAW_BYTES = 2000;
const UTF8 = new TextEncoder();
const fitsLiteral = (text: string) => text.length <= 1333 || UTF8.encode(text).length <= LITERAL_BYTES;

function literalOf(value: Value, kind: ReturnType<typeof columnKind>, dialect: DatabaseKind = "oracle"): string {
  switch (value.type) {
    case "null":
      return "NULL";
    case "int":
    case "float":
      return numericLiteral(value.value);
    case "bool":
      return dialect === "postgres" ? (value.value ? "TRUE" : "FALSE") : value.value ? "1" : "0";
    case "bytes": {
      if (dialect === "oracle" && (value.value.length === 0 || tooLong(value))) return "NULL";
      const hex = bytesToHex(value.value);
      if (dialect === "oracle") return `HEXTORAW('${hex}')`;
      if (dialect === "postgres") return `decode('${hex}', 'hex')`;
      if (dialect === "mssql") return `0x${hex}`;
      return `X'${hex}'`;
    }
    case "text": {
      const text = value.value;
      if (kind === "number" && NUMBER_LITERAL.test(text.trim())) return text.trim();
      if (kind === "date" && DATE_LITERAL.test(text.trim())) {
        const moment = text.trim();
        if (dialect === "oracle") return moment.length === 10 ? `DATE '${moment}'` : `TIMESTAMP '${moment}'`;
        return quoteSqlString(moment, dialect);
      }
      if (dialect !== "oracle" || fitsLiteral(text)) return quoteSqlString(text, dialect);
      const pieces: string[] = [];
      const chars = Array.from(text);
      for (let i = 0; i < chars.length; i += 1000) pieces.push(`TO_CLOB(${quoteSqlString(chars.slice(i, i + 1000).join(""), dialect)})`);
      return pieces.join(" || ");
    }
  }
}

export function tooLong(value: Value): boolean {
  return value.type === "bytes" && value.value.length > RAW_BYTES;
}

export function exportLiteral(value: Value, dataType: string, dialect: DatabaseKind = "oracle"): string {
  return literalOf(value, columnKind(dataType), dialect);
}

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

/** $O(T + E)$ Kahn topological sort preserving input order; cyclic tables placed last. */
export function orderByReferences(tables: string[], references: Record<string, string[]>): string[] {
  const indexOf = new Map(tables.map((t, i) => [t, i]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const t of tables) {
    inDegree.set(t, 0);
    dependents.set(t, []);
  }
  for (const t of tables) {
    const seen = new Set<string>();
    for (const r of references[t] ?? []) {
      if (r === t || !indexOf.has(r) || seen.has(r)) continue;
      seen.add(r);
      inDegree.set(t, (inDegree.get(t) ?? 0) + 1);
      dependents.get(r)!.push(t);
    }
  }
  const ready = tables.filter((t) => inDegree.get(t) === 0);
  const out: string[] = [];
  const emitted = new Set<string>();
  while (ready.length) {
    // Stable minimum-index order preserves original deterministic tie-breaking.
    let bestIdx = 0;
    for (let i = 1; i < ready.length; i++) {
      if (indexOf.get(ready[i])! < indexOf.get(ready[bestIdx])!) bestIdx = i;
    }
    const [cur] = ready.splice(bestIdx, 1);
    out.push(cur);
    emitted.add(cur);
    for (const dep of dependents.get(cur)!) {
      const next = (inDegree.get(dep) ?? 1) - 1;
      inDegree.set(dep, next);
      if (next === 0) ready.push(dep);
    }
  }
  for (const t of tables) if (!emitted.has(t)) out.push(t);
  return out;
}

export function batchSql(schema: string, table: string, offset: number, size: number, dialect: DatabaseKind = "oracle"): string {
  const target = qualifyTable(schema, table, dialect);
  if (dialect === "oracle") return `SELECT * FROM ${target} ORDER BY ROWID OFFSET ${offset} ROWS FETCH NEXT ${size} ROWS ONLY`;
  if (dialect === "mssql") return `SELECT * FROM ${target} ORDER BY (SELECT NULL) OFFSET ${offset} ROWS FETCH NEXT ${size} ROWS ONLY`;
  return `SELECT * FROM ${target} LIMIT ${size} OFFSET ${offset}`;
}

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
