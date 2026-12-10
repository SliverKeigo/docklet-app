// A query's rows a page at a time: the statement as the user wrote it, with a
// dialect-appropriate row limiting clause after it.
import type { DatabaseKind } from "../types/database";

/** Strips what may trail a statement: a semicolon, blanks. */
function body(sql: string): string {
  return sql.trim().replace(/;\s*$/, "").trimEnd();
}

/** A SELECT or WITH that does not page itself (FETCH FIRST/NEXT, OFFSET, LIMIT, FOR UPDATE). */
export function pageable(sql: string): boolean {
  const text = body(sql);
  if (!/^\(?\s*(select|with)\b/i.test(text)) return false;
  return !/\b(fetch\s+(first|next)\s|offset\s+\S+\s+rows?\b|limit\s+\S+|for\s+update\b)/i.test(text);
}

/**
 * Page `index` of `size` rows, plus one row more: its presence says a next
 * page exists without counting. The newline keeps a trailing `--` comment from
 * swallowing the clause.
 */
export function pageSql(sql: string, index: number, size: number, dialect: DatabaseKind = "oracle"): string {
  if (dialect === "oracle") {
    return `${body(sql)}\nOFFSET ${index * size} ROWS FETCH NEXT ${size + 1} ROWS ONLY`;
  }
  return `${body(sql)}\nLIMIT ${size + 1} OFFSET ${index * size}`;
}

export function countSql(sql: string, dialect: DatabaseKind = "oracle"): string {
  if (dialect === "oracle") return `SELECT COUNT(*) FROM (\n${body(sql)}\n)`;
  return `SELECT COUNT(*) FROM (\n${body(sql)}\n) AS _docklet_count`;
}
