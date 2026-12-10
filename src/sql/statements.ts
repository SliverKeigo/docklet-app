// Statements in an editor's text: which one the caret is in (⌘↵ runs it, not
// the whole script), and a layout for 格式化 that only changes whitespace and
// the case of keywords, never what the SQL says.
import { type SqlToken, tokenize } from "./highlight";

export interface Statement {
  /** Offsets into the text, `end` excluded; the text is trimmed, without its `;`. */
  start: number;
  end: number;
  text: string;
}

/** What `CREATE [OR REPLACE] [EDITIONABLE]` makes that is PL/SQL. */
const PLSQL_UNITS = new Set(["PROCEDURE", "FUNCTION", "PACKAGE", "TRIGGER", "TYPE", "LIBRARY"]);

/** Whether a statement starting with `words` (upper case) is PL/SQL: an anonymous block or a stored unit. */
export function isPlsql(words: string[]): boolean {
  if (words[0] === "BEGIN" || words[0] === "DECLARE") return true;
  if (words[0] !== "CREATE") return false;
  let i = 1;
  if (words[i] === "OR" && words[i + 1] === "REPLACE") i += 2;
  if (words[i] === "EDITIONABLE" || words[i] === "NONEDITIONABLE") i++;
  return PLSQL_UNITS.has(words[i]);
}

/** Whether the text from `start` to `end` is all there is on its line. */
function aloneOnLine(sql: string, start: number, end: number): boolean {
  const before = sql.lastIndexOf("\n", start - 1) + 1;
  const after = sql.indexOf("\n", end);
  return !sql.slice(before, start).trim() && !sql.slice(end, after < 0 ? sql.length : after).trim();
}

/**
 * The statements of `sql`, as SQL*Plus and SQL Developer split a script: at
 * the `;`s outside strings and comments, and at a line holding only `/`.
 * PL/SQL (`BEGIN … END;`, `CREATE PROCEDURE …`) has `;`s inside it, so it
 * ends only at a `/` line or the end of the text, and keeps its last `;`.
 */
export function splitStatements(sql: string): Statement[] {
  const out: Statement[] = [];
  let from = 0;
  let words: string[] = [];
  let plsql = false;
  const push = (to: number) => {
    const raw = sql.slice(from, to);
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (text && tokenize(text).some((t) => t.kind !== "comment")) out.push({ start: from + lead, end: from + lead + text.length, text });
  };
  const next = (at: number) => {
    from = at;
    words = [];
    plsql = false;
  };
  for (const token of tokenize(sql)) {
    if (token.kind === "comment") continue;
    const text = sql.slice(token.start, token.end);
    if (text === "/" && aloneOnLine(sql, token.start, token.end)) {
      push(token.start);
      next(token.end);
    } else if (token.kind === "punctuation" && text === ";" && !plsql) {
      push(token.start);
      next(token.end);
    } else if (words.length < 5 && /^[A-Za-z_]/.test(text)) {
      words.push(text.toUpperCase());
      plsql = isPlsql(words);
    }
  }
  push(sql.length);
  return out;
}

/** The statement the caret at `offset` is in or just after (a caret after `;` runs the statement before it). */
export function statementAt(sql: string, offset: number): Statement | null {
  const statements = splitStatements(sql);
  let best: Statement | null = null;
  for (const statement of statements) {
    if (statement.start <= offset) best = statement;
  }
  return best ?? statements[0] ?? null;
}

/** Clauses that start a line of their own (at the top level of a statement). */
const CLAUSES = new Set(["SELECT", "FROM", "WHERE", "GROUP", "ORDER", "HAVING", "UNION", "MINUS", "INTERSECT", "FETCH", "OFFSET", "VALUES", "SET", "UPDATE", "DELETE", "INSERT", "WITH"]);
/** Words that start a join, so `LEFT OUTER JOIN` starts one line, not three. */
const JOINS = new Set(["LEFT", "RIGHT", "INNER", "FULL", "CROSS", "NATURAL", "JOIN"]);

/** `sql` laid out one clause per line; keywords and functions upper case. */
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
      prev = null;
      continue;
    }

    let space = line.length > 0 && !/\s$/.test(line);
    if (token.kind === "punctuation" && (word === "," || word === ")" || word === ".")) space = false;
    if (p === "(" || p === ".") space = false;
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

/** `{ line, column }` (from 0) of `offset` in `text`. */
export function positionOf(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const line = before.split("\n").length - 1;
  return { line, column: offset - (before.lastIndexOf("\n") + 1) };
}

/** The offset of `{ line, column }` in `text` (clamped to its lines). */
export function offsetOf(text: string, position: { line: number; column: number }): number {
  const lines = text.split("\n");
  let offset = 0;
  for (let i = 0; i < Math.min(position.line, lines.length - 1); i++) offset += lines[i].length + 1;
  return offset + Math.min(position.column, lines[Math.min(position.line, lines.length - 1)].length);
}

/** The first word of a statement, upper-cased, past comments and opening parentheses. */
export function firstKeyword(sql: string): string {
  const text = sql.replace(/^(?:\s|\(|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, "");
  return /^[A-Za-z_]+/.exec(text)?.[0].toUpperCase() ?? "";
}

const DDL = new Set(["CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "GRANT", "REVOKE", "COMMENT", "ANALYZE", "PURGE", "FLASHBACK", "AUDIT", "NOAUDIT"]);

/** Statements Oracle commits around by itself: they cannot wait in a transaction. */
export const isDdl = (sql: string) => DDL.has(firstKeyword(sql));
