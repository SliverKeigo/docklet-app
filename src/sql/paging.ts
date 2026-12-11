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
    const next = tokens[k + 1] ? text.slice(tokens[k + 1].start, tokens[k + 1].end).toUpperCase() : "";
    if (word === "LIMIT") return false;
    if (word === "FETCH" && (next === "FIRST" || next === "NEXT")) return false;
    if (word === "OFFSET" && tokens[k + 2] && /^ROWS?$/i.test(text.slice(tokens[k + 2].start, tokens[k + 2].end))) return false;
    if (word === "FOR" && (next === "UPDATE" || next === "SHARE" || next === "NO" || next === "KEY")) return false;
  }
  return true;
}

export function pageSql(sql: string, index: number, size: number, dialect: DatabaseKind = "oracle"): string {
  const safeIndex = Math.max(0, Math.trunc(index));
  const safeSize = Math.max(1, Math.trunc(size));
  if (dialect === "oracle") {
    return `${body(sql)}\nOFFSET ${safeIndex * safeSize} ROWS FETCH NEXT ${safeSize + 1} ROWS ONLY`;
  }
  return `${body(sql)}\nLIMIT ${safeSize + 1} OFFSET ${safeIndex * safeSize}`;
}

export function countSql(sql: string, dialect: DatabaseKind = "oracle"): string {
  if (dialect === "oracle") return `SELECT COUNT(*) FROM (\n${body(sql)}\n)`;
  return `SELECT COUNT(*) FROM (\n${body(sql)}\n) AS _docklet_count`;
}
