// Statement splitting, caret lookup, SQL formatting, and mutation/DDL classification.
import { computeLineStarts, getLastTokenSplice, type SqlToken, tokenize } from "./highlight";

export interface Statement {
  /** Offsets into the text, `end` excluded; the text is trimmed, without its `;`. */
  start: number;
  end: number;
  text: string;
}

const PLSQL_UNITS = new Set(["PROCEDURE", "FUNCTION", "PACKAGE", "TRIGGER", "TYPE", "LIBRARY"]);

export function isPlsql(words: string[]): boolean {
  if (words[0] === "BEGIN" || words[0] === "DECLARE") return true;
  if (words[0] !== "CREATE") return false;
  let i = 1;
  if (words[i] === "OR" && words[i + 1] === "REPLACE") i += 2;
  if (words[i] === "EDITIONABLE" || words[i] === "NONEDITIONABLE" || words[i] === "FORCE") i++;
  return PLSQL_UNITS.has(words[i]);
}

function aloneOnLine(sql: string, start: number, end: number): boolean {
  const before = sql.lastIndexOf("\n", start - 1) + 1;
  const after = sql.indexOf("\n", end);
  return !sql.slice(before, start).trim() && !sql.slice(end, after < 0 ? sql.length : after).trim();
}

function splitRange(sql: string, list: SqlToken[], startOffset: number, endOffset: number): Statement[] {
  const out: Statement[] = [];
  let from = startOffset;
  let words: string[] = [];
  let plsql = false;
  let hasCode = false;
  const push = (to: number) => {
    if (!hasCode) return;
    const raw = sql.slice(from, to);
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (text) out.push({ start: from + lead, end: from + lead + text.length, text });
  };
  const next = (at: number) => {
    from = at;
    words = [];
    plsql = false;
    hasCode = false;
  };
  for (let idx = 0; idx < list.length; idx++) {
    const token = list[idx];
    if (token.kind === "comment") continue;
    const len = token.end - token.start;
    const first = sql.charCodeAt(token.start);
    if (len === 1 && first === 47 && aloneOnLine(sql, token.start, token.end)) {
      push(token.start);
      next(token.end);
    } else if (
      len === 2 &&
      (first === 71 || first === 103) &&
      token.kind === "keyword" &&
      sql.slice(token.start, token.end).toUpperCase() === "GO" &&
      aloneOnLine(sql, token.start, token.end)
    ) {
      push(token.start);
      next(token.end);
    } else if (len === 1 && first === 59 && token.kind === "punctuation" && !plsql) {
      push(token.start);
      next(token.end);
    } else {
      hasCode = true;
      if (words.length < 5 && ((first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95)) {
        words.push(sql.slice(token.start, token.end).toUpperCase());
        plsql = isPlsql(words);
      }
    }
  }
  push(endOffset);
  return out;
}

let stmtCache: { sql: string; statements: Statement[]; hasPlsql: boolean } = { sql: "", statements: [], hasPlsql: false };

/** Stateless full splitter (reference oracle for property tests). */
export function splitStatementsFull(sql: string, tokens?: SqlToken[]): Statement[] {
  return splitRange(sql, tokens ?? tokenize(sql), 0, sql.length);
}

/**
 * Splits `sql` into statements in a single lexer pass (accepting pre-lexed `tokens`).
 * Reuses unchanged prefix/suffix statements on incremental edits when no PL/SQL blocks are present.
 */
export function splitStatements(sql: string, tokens?: SqlToken[]): Statement[] {
  if (sql === stmtCache.sql) return stmtCache.statements;
  const list = tokens ?? tokenize(sql);
  const splice = getLastTokenSplice();
  if (splice && !stmtCache.hasPlsql && splice.prevSql === stmtCache.sql && splice.nextSql === sql) {
    const { safeStart, safeEndOld, safeEndNew, midTokens } = splice;
    const prev = stmtCache.statements;
    const delta = safeEndNew - safeEndOld;
    const midStmts = splitRange(sql, midTokens, safeStart, safeEndNew);
    const midHasPlsql = midStmts.some((s) => isPlsql(s.text.slice(0, 64).toUpperCase().split(/\s+/).slice(0, 5)));
    if (!midHasPlsql) {
      let preEnd = 0;
      while (preEnd < prev.length && prev[preEnd].end <= safeStart) preEnd++;
      let sufStart = preEnd;
      while (sufStart < prev.length && prev[sufStart].start < safeEndOld) sufStart++;
      const merged = new Array<Statement>(preEnd + midStmts.length + (prev.length - sufStart));
      for (let i = 0; i < preEnd; i++) merged[i] = prev[i];
      for (let i = 0; i < midStmts.length; i++) merged[preEnd + i] = midStmts[i];
      const base = preEnd + midStmts.length;
      for (let i = sufStart; i < prev.length; i++) {
        const s = prev[i];
        merged[base + i - sufStart] = delta === 0 ? s : { start: s.start + delta, end: s.end + delta, text: s.text };
      }
      stmtCache = { sql, statements: merged, hasPlsql: false };
      return merged;
    }
  }
  const out = splitRange(sql, list, 0, sql.length);
  const hasPlsql = out.some((s) => isPlsql(s.text.slice(0, 64).toUpperCase().split(/\s+/).slice(0, 5)));
  stmtCache = { sql, statements: out, hasPlsql };
  return out;
}

export function statementAt(sql: string, offset: number, preSplit?: Statement[]): Statement | null {
  const statements = preSplit ?? splitStatements(sql);
  let best: Statement | null = null;
  for (const statement of statements) {
    if (statement.start <= offset) best = statement;
  }
  return best ?? statements[0] ?? null;
}

const CLAUSES = new Set(["SELECT", "FROM", "WHERE", "GROUP", "ORDER", "HAVING", "UNION", "MINUS", "INTERSECT", "FETCH", "OFFSET", "VALUES", "SET", "UPDATE", "DELETE", "INSERT", "WITH"]);
const JOINS = new Set(["LEFT", "RIGHT", "INNER", "FULL", "CROSS", "NATURAL", "JOIN"]);

/** Formats `sql` one clause per line without corrupting `:=`, `::`, `->`, or `->>`. */
export function formatSql(sql: string): string {
  const tokens = tokenize(sql);
  let out = "";
  let line = "";
  let depth = 0;
  let clause = "";
  let between = false;
  let prev: SqlToken | null = null;

  const text = (t: SqlToken) => {
    const raw = sql.slice(t.start, t.end);
    return t.kind === "keyword" || t.kind === "function" || t.kind === "type" ? raw.toUpperCase() : raw;
  };
  const newline = (indent = "") => {
    if (line.trim()) out += `${line.trimEnd()}\n`;
    line = indent;
  };

  for (const token of tokens) {
    const word = text(token);
    const upper = word.toUpperCase();
    const p = prev ? sql.slice(prev.start, prev.end) : "";
    const prevUpper = prev ? text(prev).toUpperCase() : "";

    if (token.kind === "punctuation" && word === ";") {
      line = line.trimEnd() + ";";
      newline();
      out += "\n";
      depth = 0;
      clause = "";
      between = false;
      prev = null;
      continue;
    }

    if (token.kind === "keyword" && upper === "GO" && aloneOnLine(sql, token.start, token.end)) {
      newline();
      out += "GO\n\n";
      depth = 0;
      clause = "";
      between = false;
      prev = null;
      continue;
    }

    let space = line.length > 0 && !/\s$/.test(line);
    if (token.kind === "punctuation" && (word === "," || word === ")" || word === ".")) space = false;
    if (p === "(" || p === "." || p === "::" || word === "::") space = false;
    if (word === "(" && prev && (prev.kind === "function" || prev.kind === "identifier" || prev.kind === "type")) space = false;

    if (depth === 0 && token.kind === "keyword") {
      const startsJoin = JOINS.has(upper) && !JOINS.has(prevUpper);
      if ((CLAUSES.has(upper) && !(upper === "SELECT" && prevUpper === "UNION")) || startsJoin) {
        if (!(upper === "UPDATE" && prevUpper === "FOR")) {
          newline();
          space = false;
          clause = startsJoin ? "JOIN" : upper;
        }
      } else if ((upper === "AND" || upper === "OR") && !between && (clause === "WHERE" || clause === "HAVING" || clause === "JOIN")) {
        newline("  ");
        space = false;
      }
    }
    if (upper === "BETWEEN") between = true;
    else if (upper === "AND" && between) between = false;

    if (token.kind === "comment" && word.startsWith("--")) {
      line += (space ? " " : "") + word;
      newline();
      prev = token;
      continue;
    }

    line += (space ? " " : "") + word;
    if (word === "(") depth++;
    if (word === ")") depth = Math.max(0, depth - 1);
    if (word === "," && depth === 0 && clause === "SELECT") newline("       ");
    prev = token;
  }
  newline();
  return out.replace(/\n{3,}/g, "\n\n").trimEnd();
}

/** Clamped `{ line, column }` (from 0) of `offset` in `text` via $O(\log L)$ binary search. */
export function positionOf(text: string, offset: number, preStarts?: number[]): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(text.length, Math.trunc(Number.isFinite(offset) ? offset : 0)));
  const starts = preStarts ?? computeLineStarts(text);
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= clamped) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo, column: clamped - starts[lo] };
}

/** Clamped UTF-16 offset of `{ line, column }` in `text` (total & panic-free for any input). */
export function offsetOf(text: string, position: { line: number; column: number }, preStarts?: number[]): number {
  const starts = preStarts ?? computeLineStarts(text);
  const line = Math.max(0, Math.min(starts.length - 1, Math.trunc(Number.isFinite(position.line) ? position.line : 0)));
  const lineStart = starts[line];
  const lineEnd = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
  const col = Math.max(0, Math.min(lineEnd - lineStart, Math.trunc(Number.isFinite(position.column) ? position.column : 0)));
  return lineStart + col;
}

export function firstKeyword(sql: string): string {
  const text = sql.replace(/^(?:\s|\(|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, "");
  return /^[A-Za-z_]+/.exec(text)?.[0].toUpperCase() ?? "";
}

const READ_ONLY_STARTS = new Set(["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "PRAGMA", "VALUES"]);
const MUTATION_KEYWORDS = new Set([
  "INSERT", "UPDATE", "DELETE", "MERGE", "UPSERT", "REPLACE",
  "CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "GRANT", "REVOKE", "CALL", "DO", "EXEC", "EXECUTE", "BEGIN", "DECLARE",
]);

/**
 * True if `sql` can mutate data or schema. Handles PostgreSQL data-modifying CTEs
 * (`WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d`) so read-only & prod guards cannot be bypassed.
 */
export function isModifyingStatement(sql: string): boolean {
  const first = firstKeyword(sql);
  if (!first) return false;
  if (first === "SELECT") {
    // Detect SQL Server / PostgreSQL `SELECT ... INTO new_table` and row-locking `FOR UPDATE/SHARE`.
    let depth = 0;
    let sawFrom = false;
    const tokens = tokenize(sql);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.kind === "comment") continue;
      const w = sql.slice(token.start, token.end).toUpperCase();
      if (w === "(") { depth++; continue; }
      if (w === ")") { depth = Math.max(0, depth - 1); continue; }
      if (depth > 0 || (token.kind !== "keyword" && token.kind !== "identifier")) continue;
      if (w === "FROM") sawFrom = true;
      else if (w === "INTO" && !sawFrom) return true;
      else if (w === "FOR") {
        let j = i + 1;
        while (j < tokens.length && tokens[j].kind === "comment") j++;
        const next = tokens[j] ? sql.slice(tokens[j].start, tokens[j].end).toUpperCase() : "";
        if (next === "UPDATE" || next === "SHARE") return true;
      }
    }
    return false;
  }
  if (first === "EXPLAIN") {
    // `EXPLAIN ANALYZE <DML>` executes the inner statement; flag it if it mutates data/schema.
    const tokens = tokenize(sql);
    let sawAnalyze = false;
    for (const token of tokens) {
      if (token.kind !== "keyword" && token.kind !== "identifier") continue;
      const w = sql.slice(token.start, token.end).toUpperCase();
      if (w === "ANALYZE" || w === "ANALYSE") sawAnalyze = true;
      else if (sawAnalyze && MUTATION_KEYWORDS.has(w)) return true;
    }
    return false;
  }
  if (READ_ONLY_STARTS.has(first)) return false;
  if (first !== "WITH") return true;
  // A WITH statement is read-only only if none of its keyword tokens perform DML/DDL.
  for (const token of tokenize(sql)) {
    if (token.kind === "keyword" || token.kind === "identifier") {
      if (MUTATION_KEYWORDS.has(sql.slice(token.start, token.end).toUpperCase())) return true;
    }
  }
  return false;
}

const DDL = new Set(["CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "GRANT", "REVOKE", "COMMENT", "ANALYZE", "PURGE", "FLASHBACK", "AUDIT", "NOAUDIT"]);

export const isDdl = (sql: string) => DDL.has(firstKeyword(sql));

export interface LineCommentEdit {
  line: number;
  startCol: number;
  endCol: number;
  text: string;
}

/**
 * Computes atomic line-level `-- ` toggle edits for 0-based inclusive lines `[startLine..=endLine]`.
 * If every non-empty line in the range already starts with `--` (after leading spaces), uncomments them
 * preserving indentation; otherwise prefixes each non-empty line at their common minimum indent.
 */
export function computeCommentEdits(sql: string, startLine: number, endLine: number): LineCommentEdit[] {
  const lines = sql.split("\n");
  if (lines.length === 0) return [];
  const lo = Math.max(0, Math.min(lines.length - 1, Math.min(startLine, endLine)));
  const hi = Math.max(0, Math.min(lines.length - 1, Math.max(startLine, endLine)));

  const nonEmpty: number[] = [];
  for (let i = lo; i <= hi; i++) {
    if (lines[i].trim().length > 0) nonEmpty.push(i);
  }
  if (nonEmpty.length === 0) {
    if (lo !== hi) return [];
    const col = lines[lo].length;
    return [{ line: lo, startCol: col, endCol: col, text: "-- " }];
  }

  const allCommented = nonEmpty.every((i) => /^\s*--/.test(lines[i]));
  if (allCommented) {
    return nonEmpty.map((i) => {
      const line = lines[i];
      const indent = line.length - line.trimStart().length;
      const len = line.startsWith("-- ", indent) ? 3 : 2;
      return { line: i, startCol: indent, endCol: indent + len, text: "" };
    });
  }

  let minIndent = Infinity;
  for (const i of nonEmpty) {
    const indent = lines[i].length - lines[i].trimStart().length;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;
  return nonEmpty.map((i) => ({ line: i, startCol: minIndent, endCol: minIndent, text: "-- " }));
}

/** Pure text application of `computeCommentEdits` (used by unit/property tests and fallbacks). */
export function toggleLineComments(sql: string, startLine: number, endLine: number): string {
  const edits = computeCommentEdits(sql, startLine, endLine);
  if (edits.length === 0) return sql;
  const lines = sql.split("\n");
  for (const e of edits) {
    const line = lines[e.line];
    lines[e.line] = line.slice(0, e.startCol) + e.text + line.slice(e.endCol);
  }
  return lines.join("\n");
}
