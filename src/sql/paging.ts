// Dialect-appropriate query paging: checks token stream (ignoring strings & comments)
// and rejects self-paged queries, row-locking clauses, and modifying CTEs.
import type { DatabaseKind } from "../types/database";
import { tokenize } from "./highlight";
import { isModifyingStatement } from "./statements";

function body(sql: string): string {
  return sql.trim().replace(/[;/]\s*$/, "").trimEnd();
}

/** True for read-only SELECT / WITH queries that do not page or lock themselves. */
export function pageable(sql: string): boolean {
  const text = body(sql);
  if (!text) return false;
  const tokens = tokenize(text).filter((t) => t.kind !== "comment");
  if (!tokens.length) return false;
  let i = 0;
  while (i < tokens.length && text.slice(tokens[i].start, tokens[i].end) === "(") i++;
  const first = tokens[i] ? text.slice(tokens[i].start, tokens[i].end).toUpperCase() : "";
  if (first !== "SELECT" && first !== "WITH") return false;
  if (first === "WITH" && isModifyingStatement(text)) return false;

  // Reject top-level LIMIT / FETCH FIRST|NEXT / OFFSET .. ROWS / FOR UPDATE|SHARE.
  let depth = 0;
  for (let k = 0; k < tokens.length; k++) {
    const word = text.slice(tokens[k].start, tokens[k].end).toUpperCase();
    if (word === "(") {
      depth++;
      continue;
    }
    if (word === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0 || (tokens[k].kind !== "keyword" && tokens[k].kind !== "identifier")) continue;
    const prevWord = tokens[k - 1] ? text.slice(tokens[k - 1].start, tokens[k - 1].end).toUpperCase() : "";
    const next = tokens[k + 1] ? text.slice(tokens[k + 1].start, tokens[k + 1].end).toUpperCase() : "";
    if (word === "LIMIT" && tokens[k].kind === "keyword" && prevWord !== "." && prevWord !== "AS") return false;
    if (word === "TOP" && (prevWord === "SELECT" || prevWord === "DISTINCT" || prevWord === "ALL")) return false;
    if (word === "FETCH" && (next === "FIRST" || next === "NEXT")) return false;
    if (word === "OFFSET" && tokens[k + 2] && /^ROWS?$/i.test(text.slice(tokens[k + 2].start, tokens[k + 2].end))) return false;
    if (word === "FOR" && (next === "UPDATE" || next === "SHARE" || next === "NO" || next === "KEY" || next === "JSON" || next === "XML")) return false;
  }
  return true;
}

/** Finds the byte offset of a top-level `ORDER BY` clause (outside parens/strings/comments), or -1. */
function topLevelOrderByIndex(text: string): number {
  const tokens = tokenize(text).filter((t) => t.kind !== "comment");
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const w = text.slice(tokens[i].start, tokens[i].end).toUpperCase();
    if (w === "(") depth++;
    else if (w === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && w === "ORDER") {
      const next = tokens[i + 1] ? text.slice(tokens[i + 1].start, tokens[i + 1].end).toUpperCase() : "";
      if (next === "BY") return tokens[i].start;
    }
  }
  return -1;
}

/** True when a top-level query begins with `SELECT DISTINCT` (MSSQL forbids `ORDER BY (SELECT NULL)` directly on it). */
function startsWithSelectDistinct(text: string): boolean {
  const tokens = tokenize(text).filter((t) => t.kind !== "comment");
  let i = 0;
  while (i < tokens.length && text.slice(tokens[i].start, tokens[i].end) === "(") i++;
  const first = tokens[i] ? text.slice(tokens[i].start, tokens[i].end).toUpperCase() : "";
  const second = tokens[i + 1] ? text.slice(tokens[i + 1].start, tokens[i + 1].end).toUpperCase() : "";
  return first === "SELECT" && second === "DISTINCT";
}

/** Splits a leading `WITH ...` CTE block from its final top-level `SELECT`, or returns null. */
function splitLeadingWith(text: string): { prefix: string; main: string } | null {
  const tokens = tokenize(text).filter((t) => t.kind !== "comment");
  if (!tokens.length || text.slice(tokens[0].start, tokens[0].end).toUpperCase() !== "WITH") return null;
  let depth = 0;
  for (let i = 1; i < tokens.length; i++) {
    const w = text.slice(tokens[i].start, tokens[i].end).toUpperCase();
    if (w === "(") depth++;
    else if (w === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && w === "SELECT") {
      return { prefix: text.slice(0, tokens[i].start).trimEnd(), main: text.slice(tokens[i].start) };
    }
  }
  return null;
}

export function pageSql(sql: string, index: number, size: number, dialect: DatabaseKind = "oracle"): string {
  const safeIndex = Math.max(0, Math.trunc(index));
  const safeSize = Math.max(1, Math.trunc(size));
  const text = body(sql);
  if (dialect === "oracle") {
    return `${text}\nOFFSET ${safeIndex * safeSize} ROWS FETCH NEXT ${safeSize + 1} ROWS ONLY`;
  }
  if (dialect === "mssql") {
    // T-SQL OFFSET/FETCH requires an ORDER BY clause; wrap `SELECT DISTINCT` when unsorted to avoid Msg 145.
    if (topLevelOrderByIndex(text) < 0 && startsWithSelectDistinct(text)) {
      return `SELECT * FROM (\n${text}\n) AS _docklet_page\nORDER BY (SELECT NULL)\nOFFSET ${safeIndex * safeSize} ROWS FETCH NEXT ${safeSize + 1} ROWS ONLY`;
    }
    const orderClause = topLevelOrderByIndex(text) >= 0 ? "" : "\nORDER BY (SELECT NULL)";
    return `${text}${orderClause}\nOFFSET ${safeIndex * safeSize} ROWS FETCH NEXT ${safeSize + 1} ROWS ONLY`;
  }
  return `${text}\nLIMIT ${safeSize + 1} OFFSET ${safeIndex * safeSize}`;
}

export function countSql(sql: string, dialect: DatabaseKind = "oracle"): string {
  const text = body(sql);
  if (dialect === "oracle") return `SELECT COUNT(*) FROM (\n${text}\n)`;
  if (dialect === "mssql") {
    // SQL Server forbids ORDER BY inside a derived table and forbids WITH CTEs inside derived tables.
    const withParts = splitLeadingWith(text);
    if (withParts) {
      const orderIdx = topLevelOrderByIndex(withParts.main);
      const inner = orderIdx >= 0 ? withParts.main.slice(0, orderIdx).trimEnd() : withParts.main;
      return `${withParts.prefix}\nSELECT COUNT(*) FROM (\n${inner}\n) AS _docklet_count`;
    }
    const orderIdx = topLevelOrderByIndex(text);
    const inner = orderIdx >= 0 ? text.slice(0, orderIdx).trimEnd() : text;
    return `SELECT COUNT(*) FROM (\n${inner}\n) AS _docklet_count`;
  }
  return `SELECT COUNT(*) FROM (\n${text}\n) AS _docklet_count`;
}
