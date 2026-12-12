// Detects SQL bind placeholders (`:name`, `$1`, `?`) using the canonical SQL
// lexer (so strings, comments, `::`, `:=`, and `:NEW.col` trigger refs are
// never misidentified) and safely substitutes typed values per dialect.
import type { DatabaseKind } from "../types/database";
import { tokenizeFull } from "./highlight";
import { quoteSqlString } from "./literals";

export type ParamKind = "named" | "numbered" | "positional";
export type ParamValueMode = "auto" | "text" | "null" | "raw";

export interface ParamOccurrence {
  /** Deduplication key: `:id`, `$1`, or `?1` / `?2` for positional `?`. */
  key: string;
  /** Statement index when scanning a multi-statement script (0 for single statement). */
  statementIndex: number;
  start: number;
  end: number;
}

export interface SqlParam {
  key: string;
  label: string;
  kind: ParamKind;
  count: number;
  /** Compact SQL snippet around the first occurrence to disambiguate `?` placeholders. */
  hint: string;
}

export interface ParamInput {
  value: string;
  mode: ParamValueMode;
}

export interface DetectedParams {
  params: SqlParam[];
  occurrences: ParamOccurrence[];
}

const AUTO_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const POSITIONAL_NUM = /^[1-9]\d*$/;
const TRIGGER_RECORD = /^:(?:NEW|OLD)$/i;

function snippetAround(sql: string, start: number, end: number): string {
  const left = Math.max(0, start - 20);
  const right = Math.min(sql.length, end + 16);
  const raw = sql.slice(left, right).replace(/\s+/g, " ").trim();
  return `${left > 0 ? "…" : ""}${raw}${right < sql.length ? "…" : ""}`;
}

/**
 * Scans one or more SQL statements for bind parameters:
 * - Named/numbered Oracle & SQLite binds: `:id`, `:user_name`, `:1` (skips `:NEW.x` / `:OLD.x`)
 * - PostgreSQL positional binds: `$1`, `$2`, ...
 * - JDBC / MySQL / SQLite positional binds: `?` (skips PostgreSQL JSONB `?|`, `?&`, and `? 'key'`)
 */
export function detectSqlParams(statements: string | readonly string[], dialect: DatabaseKind = "oracle"): DetectedParams {
  const list = typeof statements === "string" ? [statements] : statements;
  const byKey = new Map<string, SqlParam>();
  const occurrences: ParamOccurrence[] = [];
  let positionalIndex = 0;

  const record = (key: string, label: string, kind: ParamKind, stmtIdx: number, sql: string, start: number, end: number) => {
    occurrences.push({ key, statementIndex: stmtIdx, start, end });
    const existing = byKey.get(key);
    if (existing) {
      existing.count++;
    } else {
      byKey.set(key, { key, label, kind, count: 1, hint: snippetAround(sql, start, end) });
    }
  };

  for (let sIdx = 0; sIdx < list.length; sIdx++) {
    const sql = list[sIdx];
    const tokens = tokenizeFull(sql, 0, dialect === "mysql");

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      const text = sql.slice(t.start, t.end);

      // 1. Named / Oracle `:param` (lexer already excludes strings, comments, `::`, and `:=`).
      if (t.kind === "bind") {
        const next = tokens[i + 1];
        if (TRIGGER_RECORD.test(text) && next && next.kind === "punctuation" && sql.slice(next.start, next.end) === ".") {
          continue;
        }
        const key = text;
        record(key, text, "named", sIdx, sql, t.start, t.end);
        continue;
      }

      // 2. PostgreSQL `$1`, `$2` (lexer emits `$` as operator adjacent to a positive integer number).
      if (t.kind === "operator" && text === "$") {
        const next = tokens[i + 1];
        if (next && next.kind === "number" && next.start === t.end) {
          const numText = sql.slice(next.start, next.end);
          if (POSITIONAL_NUM.test(numText)) {
            const key = `$${numText}`;
            record(key, key, "numbered", sIdx, sql, t.start, next.end);
            i++;
            continue;
          }
        }
      }

      // 3. JDBC / MySQL / SQLite positional `?`.
      if (t.kind === "operator" && text === "?") {
        const nextChar = sql[t.end];
        if (nextChar === "|" || nextChar === "&") continue;
        if (dialect === "postgres" && tokens[i + 1]?.kind === "string") continue;
        positionalIndex++;
        const key = `?${positionalIndex}`;
        record(key, `? #${positionalIndex}`, "positional", sIdx, sql, t.start, t.end);
      }
    }
  }

  return { params: [...byKey.values()], occurrences };
}

/** Formats a single parameter value into a safe dialect-specific SQL expression. */
export function formatParamValue(input: ParamInput | undefined, dialect: DatabaseKind = "oracle"): string {
  const mode = input?.mode ?? "auto";
  const raw = input?.value ?? "";
  if (mode === "null") return "NULL";
  if (mode === "raw") return raw.trim() || "NULL";
  if (mode === "text") return quoteSqlString(raw, dialect);

  // `auto` mode: strict numbers & NULL stay unquoted; leading-zero codes and text are safely quoted.
  const trimmed = raw.trim();
  if (/^null$/i.test(trimmed)) return "NULL";
  if (trimmed.length > 0 && AUTO_NUMBER.test(trimmed) && Number.isFinite(Number(trimmed))) {
    return trimmed;
  }
  return quoteSqlString(raw, dialect);
}

/** Replaces every detected placeholder in each statement with its formatted SQL value. */
export function substituteSqlParams(
  statements: readonly string[],
  detected: DetectedParams,
  values: Readonly<Record<string, ParamInput>>,
  dialect: DatabaseKind = "oracle",
): string[] {
  if (!detected.occurrences.length) return [...statements];
  const byStmt: ParamOccurrence[][] = statements.map(() => []);
  for (const occ of detected.occurrences) {
    byStmt[occ.statementIndex]?.push(occ);
  }
  return statements.map((sql, idx) => {
    const occs = byStmt[idx];
    if (!occs.length) return sql;
    let out = "";
    let cursor = 0;
    for (const occ of occs) {
      out += sql.slice(cursor, occ.start);
      out += formatParamValue(values[occ.key], dialect);
      cursor = occ.end;
    }
    out += sql.slice(cursor);
    return out;
  });
}
