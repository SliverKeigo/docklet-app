// SQL lexer and syntax highlighter supporting Oracle, PostgreSQL, MySQL, and SQLite
// with provably-exact statement-bounded incremental lexing & decoration reuse.
import type { EditorDecoration } from "nsh/base";

export type SqlTokenKind =
  | "keyword"
  | "function"
  | "type"
  | "string"
  | "number"
  | "comment"
  | "bind"
  | "identifier"
  | "quoted"
  | "operator"
  | "punctuation";

export interface SqlToken {
  kind: SqlTokenKind;
  /** UTF-16 offsets into the text, end excluded. */
  start: number;
  end: number;
}

const KEYWORDS = new Set(
  (
    "ADD ALL ALTER AND ANY AS ASC BEGIN BETWEEN BY CASCADE CASE CHECK COLUMN COMMENT COMMIT CONNECT CONSTRAINT " +
    "CREATE CROSS CURRENT CURSOR DECLARE DEFAULT DELETE DESC DISTINCT DROP ELSE ELSIF END EXCEPT EXCEPTION EXEC EXECUTE EXISTS " +
    "EXIT EXPLAIN FETCH FIRST FOR FOREIGN FROM FULL FUNCTION GO GRANT GROUP HAVING IDENTITY IF IN INDEX INNER INSERT INTERSECT " +
    "INTO IS JOIN KEY LAST LEFT LEVEL LIKE LIMIT LOOP MERGE MINUS NATURAL NEXT NOT NULL NULLS OF OFFSET ON ONLY OR " +
    "ORDER OUTER OUTPUT OVER PACKAGE PARTITION PLAN PRIMARY PRIOR PROCEDURE PURGE REFERENCES RENAME REPLACE RETURN " +
    "RETURNING REVOKE RIGHT ROLLBACK ROW ROWS SAVEPOINT SELECT SEQUENCE SET SHARE START TABLE THEN TO TOP TRAN TRANSACTION TRIGGER TRUNCATE " +
    "UNION UNIQUE UPDATE USING VALUES VIEW WHEN WHERE WITH TRUE FALSE"
  ).split(" "),
);

const FUNCTIONS = new Set(
  (
    "ABS AVG CAST CEIL CHARINDEX COALESCE CONCAT CONVERT COUNT DATEADD DATEDIFF DATENAME DATEPART DECODE DENSE_RANK EXTRACT FLOOR GETDATE GETUTCDATE GREATEST IIF INITCAP INSTR ISNULL LAG LEAD LEAST " +
    "LEN LENGTH LISTAGG LOWER LPAD LTRIM MAX MIN MOD MONTHS_BETWEEN NEWID NULLIF NVL NVL2 RANK REGEXP_LIKE REGEXP_REPLACE " +
    "REGEXP_SUBSTR ROUND ROW_NUMBER RPAD RTRIM SCOPE_IDENTITY SIGN STRING_AGG SUBSTR SUM SYSDATE SYSTIMESTAMP SYS_CONTEXT TO_CHAR TO_DATE " +
    "TO_NUMBER TO_TIMESTAMP TRIM TRUNC UPPER USER"
  ).split(" "),
);

const TYPES = new Set(
  (
    "BFILE BIGINT BINARY BINARY_DOUBLE BINARY_FLOAT BIT BLOB BOOLEAN CHAR CLOB DATE DATETIME DATETIME2 DATETIMEOFFSET DECIMAL FLOAT INT INTEGER INTERVAL LONG MONEY NCHAR " +
    "NCLOB NUMBER NUMERIC NVARCHAR NVARCHAR2 RAW REAL ROWID SMALLDATETIME SMALLINT SMALLMONEY TIMESTAMP TINYINT UNIQUEIDENTIFIER VARBINARY VARCHAR VARCHAR2 XMLTYPE"
  ).split(" "),
);

const isWordStartCode = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 128;
const isWordCode = (c: number) => isWordStartCode(c) || (c >= 48 && c <= 57) || c === 36 || c === 35;
const isDigitCode = (c: number) => c >= 48 && c <= 57;

function closingOracleQuote(open: number): number {
  if (open === 91) return 93;
  if (open === 40) return 41;
  if (open === 123) return 125;
  if (open === 60) return 62;
  return open;
}

/** Pure stateless $O(n)$ SQL lexer with non-overlapping increasing token spans. */
export function tokenizeFull(sql: string, baseOffset = 0, backslashEscape = false): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  let bracketDepth = 0;
  const len = sql.length;

  while (i < len) {
    const code = sql.charCodeAt(i);
    const start = i;

    if (code === 32 || code === 9 || code === 10 || code === 13) {
      i++;
    } else if (code === 45 && sql.charCodeAt(i + 1) === 45) {
      const end = sql.indexOf("\n", i + 2);
      i = end === -1 ? len : end;
      tokens.push({ kind: "comment", start: start + baseOffset, end: i + baseOffset });
    } else if (code === 47 && sql.charCodeAt(i + 1) === 42) {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      tokens.push({ kind: "comment", start: start + baseOffset, end: i + baseOffset });
    } else if ((code === 113 || code === 81) && sql.charCodeAt(i + 1) === 39 && i + 2 < len) {
      const marker = String.fromCharCode(closingOracleQuote(sql.charCodeAt(i + 2))) + "'";
      const end = sql.indexOf(marker, i + 3);
      i = end === -1 ? len : end + 2;
      tokens.push({ kind: "string", start: start + baseOffset, end: i + baseOffset });
    } else if ((code === 110 || code === 78) && sql.charCodeAt(i + 1) === 39) {
      // National Unicode string literal: N'...' (SQL Server / Oracle / ANSI SQL)
      i += 2;
      while (i < len) {
        const ch = sql.charCodeAt(i);
        if (ch === 39) {
          if (sql.charCodeAt(i + 1) === 39) i += 2;
          else { i++; break; }
        } else i++;
      }
      tokens.push({ kind: "string", start: start + baseOffset, end: i + baseOffset });
    } else if (code === 91) {
      // SQL Server / SQLite [bracket] quoted identifier (`]]` escapes `]`).
      // PostgreSQL ARRAY[...] literals and attached subscripts (tags[$1], a[b[1]], (x)[1])
      // use balanced array/subscript punctuation instead so they never swallow `;`, strings, or binds.
      const prev = tokens[tokens.length - 1];
      const attachedSubscript =
        prev !== undefined &&
        prev.end === start + baseOffset &&
        (prev.kind === "identifier" ||
          prev.kind === "quoted" ||
          (prev.kind === "punctuation" && sql.charCodeAt(prev.start - baseOffset) === 41));
      const afterArray =
        prev !== undefined &&
        (prev.kind === "identifier" || prev.kind === "keyword") &&
        prev.end - prev.start === 5 &&
        sql.slice(prev.start - baseOffset, prev.end - baseOffset).toUpperCase() === "ARRAY";
      if (bracketDepth > 0 || attachedSubscript || afterArray) {
        bracketDepth++;
        i++;
        tokens.push({ kind: "punctuation", start: start + baseOffset, end: i + baseOffset });
      } else {
        i++;
        while (i < len) {
          if (sql.charCodeAt(i) === 93) {
            if (sql.charCodeAt(i + 1) === 93) i += 2;
            else {
              i++;
              break;
            }
          } else {
            i++;
          }
        }
        tokens.push({ kind: "quoted", start: start + baseOffset, end: i + baseOffset });
      }
    } else if ((code === 101 || code === 69) && sql.charCodeAt(i + 1) === 39) {
      // PostgreSQL C-style escape string: E'...'
      i += 2;
      while (i < len) {
        const ch = sql.charCodeAt(i);
        if (ch === 92 && i + 1 < len) i += 2;
        else if (ch === 39) {
          if (sql.charCodeAt(i + 1) === 39) i += 2;
          else { i++; break; }
        } else i++;
      }
      tokens.push({ kind: "string", start: start + baseOffset, end: i + baseOffset });
    } else if (code === 39 || code === 34 || code === 96) {
      i++;
      while (i < len) {
        const ch = sql.charCodeAt(i);
        if (code === 39 && backslashEscape && ch === 92 && i + 1 < len) {
          i += 2;
        } else if (ch === code) {
          if (sql.charCodeAt(i + 1) === code) i += 2;
          else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      tokens.push({ kind: code === 39 ? "string" : "quoted", start: start + baseOffset, end: i + baseOffset });
    } else if (code === 36) {
      let j = i + 1;
      while (j < len && isWordCode(sql.charCodeAt(j)) && sql.charCodeAt(j) !== 36) j++;
      if (j < len && sql.charCodeAt(j) === 36) {
        const tag = sql.slice(i, j + 1);
        const end = sql.indexOf(tag, j + 1);
        i = end === -1 ? len : end + tag.length;
        tokens.push({ kind: "string", start: start + baseOffset, end: i + baseOffset });
      } else {
        i++;
        tokens.push({ kind: "operator", start: start + baseOffset, end: i + baseOffset });
      }
    } else if (isDigitCode(code) || (code === 46 && i + 1 < len && isDigitCode(sql.charCodeAt(i + 1)))) {
      while (i < len && (isDigitCode(sql.charCodeAt(i)) || sql.charCodeAt(i) === 46)) i++;
      const exp = sql.charCodeAt(i);
      if (exp === 101 || exp === 69) {
        const next = sql.charCodeAt(i + 1);
        if (isDigitCode(next) || next === 43 || next === 45) {
          i += 2;
          while (i < len && isDigitCode(sql.charCodeAt(i))) i++;
        }
      }
      tokens.push({ kind: "number", start: start + baseOffset, end: i + baseOffset });
    } else if (code === 58 && (sql.charCodeAt(i + 1) === 58 || sql.charCodeAt(i + 1) === 61)) {
      i += 2;
      tokens.push({ kind: "operator", start: start + baseOffset, end: i + baseOffset });
    } else if (code === 58 && i + 1 < len && isWordCode(sql.charCodeAt(i + 1))) {
      i++;
      while (i < len && isWordCode(sql.charCodeAt(i))) i++;
      tokens.push({ kind: "bind", start: start + baseOffset, end: i + baseOffset });
    } else if ((code === 64 || code === 35) && i + 1 < len) {
      // T-SQL / MySQL @variable, @@global, and SQL Server #temp / ##global_temp tables.
      let j = i + 1;
      if (sql.charCodeAt(j) === code) j++;
      if (j < len && isWordStartCode(sql.charCodeAt(j))) {
        while (j < len && isWordCode(sql.charCodeAt(j))) j++;
        i = j;
        tokens.push({ kind: "identifier", start: start + baseOffset, end: i + baseOffset });
      } else {
        i++;
        tokens.push({ kind: "operator", start: start + baseOffset, end: i + baseOffset });
      }
    } else if (isWordStartCode(code)) {
      while (i < len && isWordCode(sql.charCodeAt(i))) i++;
      const word = sql.slice(start, i).toUpperCase();
      const afterDot = tokens.length > 0 && sql.charCodeAt(start - 1) === 46;
      let next = i;
      while (next < len && (sql.charCodeAt(next) === 32 || sql.charCodeAt(next) === 9)) next++;
      const kind: SqlTokenKind = afterDot
        ? "identifier"
        : FUNCTIONS.has(word) && (sql.charCodeAt(next) === 40 || word === "SYSDATE" || word === "SYSTIMESTAMP" || word === "USER")
          ? "function"
          : KEYWORDS.has(word)
            ? "keyword"
            : TYPES.has(word)
              ? "type"
              : "identifier";
      tokens.push({ kind, start: start + baseOffset, end: i + baseOffset });
    } else if (code === 40 || code === 41 || code === 44 || code === 59 || code === 46 || code === 93) {
      if (code === 93 && bracketDepth > 0) bracketDepth--;
      else if (code === 59) bracketDepth = 0;
      i++;
      tokens.push({ kind: "punctuation", start: start + baseOffset, end: i + baseOffset });
    } else {
      const next = sql.charCodeAt(i + 1);
      if (
        (code === 45 && next === 62) ||
        (code === 60 && (next === 61 || next === 62)) ||
        (code === 62 && next === 61) ||
        (code === 33 && next === 61) ||
        (code === 124 && next === 124) ||
        (code === 61 && next === 62)
      ) {
        i += code === 45 && next === 62 && sql.charCodeAt(i + 2) === 62 ? 3 : 2;
      } else {
        i++;
      }
      tokens.push({ kind: "operator", start: start + baseOffset, end: i + baseOffset });
    }
  }
  return tokens;
}

export interface TokenSplice {
  prevSql: string;
  nextSql: string;
  safeStart: number;
  safeEndOld: number;
  safeEndNew: number;
  midTokens: SqlToken[];
}

let tokCache: { sql: string; tokens: SqlToken[] } = { sql: "", tokens: [] };
let lastSplice: TokenSplice | null = null;

/** Exposes the latest statement-bounded token splice so `splitStatements` can reuse unchanged statements. */
export function getLastTokenSplice(): TokenSplice | null {
  return lastSplice;
}

/** $O(\log N)$ common prefix/suffix diff bounds using native C slice equality. */
function commonDiffBounds(a: string, b: string): [number, number, number] {
  const minLen = Math.min(a.length, b.length);
  let lo = 0;
  let hi = minLen;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (a.slice(lo, mid) === b.slice(lo, mid)) lo = mid;
    else hi = mid - 1;
  }
  const pre = lo;

  const maxSuf = minLen - pre;
  let slo = 0;
  let shi = maxSuf;
  while (slo < shi) {
    const mid = (slo + shi + 1) >> 1;
    if (a.slice(a.length - mid, a.length - slo) === b.slice(b.length - mid, b.length - slo)) slo = mid;
    else shi = mid - 1;
  }
  const suf = slo;
  return [pre, a.length - suf, b.length - suf];
}

/**
 * Statement-bounded incremental SQL lexer.
 * Provably identical to `tokenizeFull(sql)`: only re-lexes between the surrounding
 * ground-state `;` punctuation boundaries, falling back to `tokenizeFull` whenever
 * an unclosed string/comment/dollar-quote crosses the closing `;`.
 */
export function tokenize(sql: string): SqlToken[] {
  if (sql === tokCache.sql) return tokCache.tokens;
  const prev = tokCache.sql;
  const prevToks = tokCache.tokens;

  if (sql.length >= 256 && prev.length >= 256 && prevToks.length > 0) {
    const [diffStart, diffEndOld] = commonDiffBounds(prev, sql);
    // Binary search last token with end <= diffStart, then scan backward to nearest `;` punctuation.
    let lo = 0, hi = prevToks.length - 1, idx = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (prevToks[m].end <= diffStart) { idx = m; lo = m + 1; } else hi = m - 1;
    }
    let preSemi = -1;
    for (let k = idx; k >= 0; k--) {
      if (prevToks[k].kind === "punctuation" && prev.charCodeAt(prevToks[k].start) === 59) { preSemi = k; break; }
    }
    // Binary search first token with start >= diffEndOld, then scan forward to nearest `;` punctuation.
    lo = Math.max(0, preSemi + 1); hi = prevToks.length - 1;
    let sufStart = prevToks.length;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (prevToks[m].start >= diffEndOld) { sufStart = m; hi = m - 1; } else lo = m + 1;
    }
    let sufSemi = -1;
    for (let k = sufStart; k < prevToks.length; k++) {
      if (prevToks[k].kind === "punctuation" && prev.charCodeAt(prevToks[k].start) === 59) { sufSemi = k; break; }
    }

    const safeStart = preSemi >= 0 ? prevToks[preSemi].end : 0;
    const delta = sql.length - prev.length;
    if (sufSemi >= 0) {
      const safeEndOld = prevToks[sufSemi].end;
      const safeEndNew = safeEndOld + delta;
      if (safeEndNew > safeStart && safeEndNew - safeStart < sql.length * 0.5) {
        const midTokens = tokenizeFull(sql.slice(safeStart, safeEndNew), safeStart);
        const lastMid = midTokens[midTokens.length - 1];
        // Soundness gate: closing `;` at safeEndNew - 1 must remain ground-state punctuation.
        if (lastMid && lastMid.kind === "punctuation" && lastMid.start === safeEndNew - 1 && lastMid.end === safeEndNew) {
          const preCount = preSemi + 1;
          const sufCount = prevToks.length - (sufSemi + 1);
          const merged = new Array<SqlToken>(preCount + midTokens.length + sufCount);
          for (let i = 0; i < preCount; i++) merged[i] = prevToks[i];
          for (let i = 0; i < midTokens.length; i++) merged[preCount + i] = midTokens[i];
          const base = preCount + midTokens.length;
          if (delta === 0) {
            for (let i = 0; i < sufCount; i++) merged[base + i] = prevToks[sufSemi + 1 + i];
          } else {
            for (let i = 0; i < sufCount; i++) {
              const t = prevToks[sufSemi + 1 + i];
              merged[base + i] = { kind: t.kind, start: t.start + delta, end: t.end + delta };
            }
          }
          lastSplice = { prevSql: prev, nextSql: sql, safeStart, safeEndOld, safeEndNew, midTokens };
          tokCache = { sql, tokens: merged };
          return merged;
        }
      }
    } else if (preSemi >= 0 && sql.length - safeStart < sql.length * 0.5) {
      // Tail edit after the last ground-state `;` (no trailing semicolon yet):
      // everything before `safeStart` is byte-identical & ground-state closed.
      const midTokens = tokenizeFull(sql.slice(safeStart), safeStart);
      const preCount = preSemi + 1;
      const merged = new Array<SqlToken>(preCount + midTokens.length);
      for (let i = 0; i < preCount; i++) merged[i] = prevToks[i];
      for (let i = 0; i < midTokens.length; i++) merged[preCount + i] = midTokens[i];
      lastSplice = { prevSql: prev, nextSql: sql, safeStart, safeEndOld: prev.length, safeEndNew: sql.length, midTokens };
      tokCache = { sql, tokens: merged };
      return merged;
    }
  }

  lastSplice = null;
  const full = tokenizeFull(sql);
  tokCache = { sql, tokens: full };
  return full;
}

const CLASSES: Partial<Record<SqlTokenKind, string>> = {
  keyword: "text-code-keyword font-medium",
  function: "text-code-function",
  type: "text-code-type",
  string: "text-code-string",
  number: "text-code-number",
  comment: "text-code-comment italic",
  bind: "text-pink-700 dark:text-pink-300",
  quoted: "text-foreground",
  operator: "text-muted-foreground",
  punctuation: "text-muted-foreground",
};

export interface KnownNames {
  tables: Set<string>;
  columns: Set<string>;
}

const TABLE_CLASS = "text-code-table font-medium";
const COLUMN_CLASS = "text-code-column";

function nameClass(sql: string, token: SqlToken, names: KnownNames): string | undefined {
  if (token.kind === "identifier") {
    const upper = sql.slice(token.start, token.end).toUpperCase();
    if (names.tables.has(upper)) return TABLE_CLASS;
    if (names.columns.has(upper)) return COLUMN_CLASS;
    return undefined;
  }
  if (token.kind === "quoted") {
    const quote = sql.charCodeAt(token.start);
    let raw = sql.slice(token.start + 1, token.end - 1);
    if (quote === 34) raw = raw.replace(/""/g, '"');
    else if (quote === 96) raw = raw.replace(/``/g, "`");
    else if (quote === 91) raw = raw.replace(/]]/g, "]");
    const upper = raw.toUpperCase();
    if (names.tables.has(raw) || names.tables.has(upper)) return TABLE_CLASS;
    if (names.columns.has(raw) || names.columns.has(upper)) return COLUMN_CLASS;
  }
  return undefined;
}

let lineStartsCache: { sql: string; starts: number[] } = { sql: "", starts: [0] };

/** Computes UTF-16 line start offsets once for $O(\log L)$ position lookups (incremental on tail/spliced edits). */
export function computeLineStarts(sql: string): number[] {
  if (sql === lineStartsCache.sql) return lineStartsCache.starts;
  if (lastSplice && lastSplice.prevSql === lineStartsCache.sql && lastSplice.nextSql === sql && lastSplice.safeEndOld === lastSplice.prevSql.length) {
    // Tail edit: preserve every line start <= safeStart and scan only the edited tail.
    const prev = lineStartsCache.starts;
    const cut = lineOfOffset(prev, lastSplice.safeStart) + 1;
    const starts = prev.slice(0, cut);
    let pos = sql.indexOf("\n", lastSplice.safeStart);
    while (pos !== -1) {
      starts.push(pos + 1);
      pos = sql.indexOf("\n", pos + 1);
    }
    lineStartsCache = { sql, starts };
    return starts;
  }
  const starts = [0];
  let pos = sql.indexOf("\n");
  while (pos !== -1) {
    starts.push(pos + 1);
    pos = sql.indexOf("\n", pos + 1);
  }
  lineStartsCache = { sql, starts };
  return starts;
}

function lineOfOffset(starts: number[], offset: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function highlightSlice(sql: string, list: SqlToken[], starts: number[], names?: KnownNames): EditorDecoration[] {
  const lineCount = starts.length;
  const decorations: EditorDecoration[] = [];
  let line = list.length ? lineOfOffset(starts, list[0].start) : 0;

  for (let idx = 0; idx < list.length; idx++) {
    const token = list[idx];
    const cls = (names ? nameClass(sql, token, names) : undefined) ?? CLASSES[token.kind];
    if (!cls) continue;
    let from = token.start;
    while (from < token.end) {
      while (line + 1 < lineCount && starts[line + 1] <= from) line++;
      const lineStart = starts[line];
      const lineEnd = line + 1 < lineCount ? starts[line + 1] - 1 : sql.length;
      const to = token.end < lineEnd ? token.end : lineEnd;
      if (to > from) {
        decorations.push({
          range: { start: { line, column: from - lineStart }, end: { line, column: to - lineStart } },
          class: cls,
        });
      }
      from = to + 1;
    }
  }
  return decorations;
}

let hlCache: { sql: string; names: KnownNames | undefined; starts: number[]; decs: EditorDecoration[] } = {
  sql: "",
  names: undefined,
  starts: [0],
  decs: [],
};

/** Full stateless syntax highlight (reference oracle for property tests). */
export function highlightFull(sql: string, names?: KnownNames): EditorDecoration[] {
  const starts = computeLineStarts(sql);
  return highlightSlice(sql, tokenizeFull(sql), starts, names);
}

/** Editor decorations colouring `sql` with provably-exact incremental reuse on edits. */
export function highlight(sql: string, names?: KnownNames, tokens?: SqlToken[], lineStarts?: number[]): EditorDecoration[] {
  if (sql === hlCache.sql && names === hlCache.names) return hlCache.decs;
  const starts = lineStarts ?? computeLineStarts(sql);
  const list = tokens ?? tokenize(sql);

  if (lastSplice && lastSplice.prevSql === hlCache.sql && lastSplice.nextSql === sql && names === hlCache.names) {
    const { safeStart, safeEndOld, safeEndNew, midTokens } = lastSplice;
    const prevStarts = hlCache.starts;
    const prevDecs = hlCache.decs;
    const startLine = lineOfOffset(prevStarts, safeStart);
    const startCol = safeStart - prevStarts[startLine];
    const endOldLine = lineOfOffset(prevStarts, safeEndOld);
    const endOldCol = safeEndOld - prevStarts[endOldLine];
    const endNewLine = lineOfOffset(starts, safeEndNew);
    const endNewCol = safeEndNew - starts[endNewLine];
    const lineDelta = endNewLine - endOldLine;
    const colDelta = endNewCol - endOldCol;

    // Prefix decorations end at or before (startLine, startCol).
    let preEnd = 0;
    {
      let lo = 0, hi = prevDecs.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        const e = prevDecs[m].range.end;
        if (e.line < startLine || (e.line === startLine && e.column <= startCol)) lo = m + 1;
        else hi = m;
      }
      preEnd = lo;
    }
    // Suffix decorations start at or after (endOldLine, endOldCol).
    let sufStart = prevDecs.length;
    {
      let lo = preEnd, hi = prevDecs.length;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        const s = prevDecs[m].range.start;
        if (s.line > endOldLine || (s.line === endOldLine && s.column >= endOldCol)) hi = m;
        else lo = m + 1;
      }
      sufStart = lo;
    }

    const midDecs = highlightSlice(sql, midTokens, starts, names);
    const sufCount = prevDecs.length - sufStart;
    const merged = new Array<EditorDecoration>(preEnd + midDecs.length + sufCount);
    for (let i = 0; i < preEnd; i++) merged[i] = prevDecs[i];
    for (let i = 0; i < midDecs.length; i++) merged[preEnd + i] = midDecs[i];
    const base = preEnd + midDecs.length;
    for (let i = 0; i < sufCount; i++) {
      const d = prevDecs[sufStart + i];
      const sameEndLine = d.range.start.line === endOldLine;
      if (lineDelta === 0 && (!sameEndLine || colDelta === 0)) {
        merged[base + i] = d;
      } else {
        const sCol = sameEndLine ? d.range.start.column + colDelta : d.range.start.column;
        const eCol = d.range.end.line === endOldLine ? d.range.end.column + colDelta : d.range.end.column;
        merged[base + i] = {
          range: {
            start: { line: d.range.start.line + lineDelta, column: sCol },
            end: { line: d.range.end.line + lineDelta, column: eCol },
          },
          class: d.class,
        };
      }
    }
    hlCache = { sql, names, starts, decs: merged };
    return merged;
  }

  const decs = highlightSlice(sql, list, starts, names);
  hlCache = { sql, names, starts, decs };
  return decs;
}
