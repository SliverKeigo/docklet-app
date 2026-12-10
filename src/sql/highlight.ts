// A small SQL lexer for the editor's highlighting. It only classifies text for
// colour; it never decides what a statement does (that is the driver's job).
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
    "CREATE CROSS CURRENT CURSOR DECLARE DEFAULT DELETE DESC DISTINCT DROP ELSE ELSIF END EXCEPT EXCEPTION EXISTS " +
    "EXIT EXPLAIN FETCH FIRST FOR FOREIGN FROM FULL FUNCTION GRANT GROUP HAVING IF IN INDEX INNER INSERT INTERSECT " +
    "INTO IS JOIN KEY LAST LEFT LEVEL LIKE LIMIT LOOP MERGE MINUS NATURAL NEXT NOT NULL NULLS OF OFFSET ON ONLY OR " +
    "ORDER OUTER OVER PACKAGE PARTITION PLAN PRIMARY PRIOR PROCEDURE PURGE REFERENCES RENAME REPLACE RETURN " +
    "RETURNING REVOKE RIGHT ROLLBACK ROW ROWS SAVEPOINT SELECT SEQUENCE SET START TABLE THEN TO TRIGGER TRUNCATE " +
    "UNION UNIQUE UPDATE USING VALUES VIEW WHEN WHERE WITH TRUE FALSE"
  ).split(" "),
);

const FUNCTIONS = new Set(
  (
    "ABS AVG CAST CEIL COALESCE CONCAT COUNT DECODE DENSE_RANK EXTRACT FLOOR GREATEST INITCAP INSTR LAG LEAD LEAST " +
    "LENGTH LISTAGG LOWER LPAD LTRIM MAX MIN MOD MONTHS_BETWEEN NULLIF NVL NVL2 RANK REGEXP_LIKE REGEXP_REPLACE " +
    "REGEXP_SUBSTR ROUND ROW_NUMBER RPAD RTRIM SIGN SUBSTR SUM SYSDATE SYSTIMESTAMP SYS_CONTEXT TO_CHAR TO_DATE " +
    "TO_NUMBER TO_TIMESTAMP TRIM TRUNC UPPER USER"
  ).split(" "),
);

const TYPES = new Set(
  (
    "BFILE BINARY_DOUBLE BINARY_FLOAT BLOB BOOLEAN CHAR CLOB DATE DECIMAL FLOAT INT INTEGER INTERVAL LONG NCHAR " +
    "NCLOB NUMBER NUMERIC NVARCHAR2 RAW REAL ROWID SMALLINT TIMESTAMP VARCHAR VARCHAR2 XMLTYPE"
  ).split(" "),
);

const isWordStartCode = (code: number) =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128;
const isWordCode = (code: number) =>
  isWordStartCode(code) || (code >= 48 && code <= 57) || code === 36 || code === 35;
const isDigitCode = (code: number) => code >= 48 && code <= 57;
const isOpChar = (code: number) =>
  code === 61 || code === 60 || code === 62 || code === 33 || code === 124 || code === 43 || code === 45 || code === 42 || code === 47 || code === 37;
const isMultiOpStart = (code: number) => code === 61 || code === 60 || code === 62 || code === 33 || code === 124;

export function tokenize(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const len = sql.length;
  const push = (kind: SqlTokenKind, start: number, end: number) => tokens.push({ kind, start, end });

  while (i < len) {
    const code = sql.charCodeAt(i);
    const start = i;

    if (code === 32 || code === 9 || code === 10 || code === 13) {
      i++;
    } else if (code === 45 && sql.charCodeAt(i + 1) === 45) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? len : end;
      push("comment", start, i);
    } else if (code === 47 && sql.charCodeAt(i + 1) === 42) {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      push("comment", start, i);
    } else if (code === 39 || code === 34) {
      // '' (or "") inside the literal is an escaped quote.
      i++;
      while (i < len) {
        if (sql.charCodeAt(i) === code) {
          if (sql.charCodeAt(i + 1) === code) i += 2;
          else {
            i++;
            break;
          }
        } else i++;
      }
      push(code === 39 ? "string" : "quoted", start, i);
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
      push("number", start, i);
    } else if (code === 58 && i + 1 < len && isWordCode(sql.charCodeAt(i + 1))) {
      i++;
      while (i < len && isWordCode(sql.charCodeAt(i))) i++;
      push("bind", start, i);
    } else if (isWordStartCode(code)) {
      while (i < len && isWordCode(sql.charCodeAt(i))) i++;
      const word = sql.slice(start, i).toUpperCase();
      // A name after a dot is a column or table, whatever it spells.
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
      push(kind, start, i);
    } else if (code === 40 || code === 41 || code === 44 || code === 59 || code === 46) {
      i++;
      push("punctuation", start, i);
    } else {
      i++;
      if (isMultiOpStart(code)) {
        while (i < len && isOpChar(sql.charCodeAt(i))) i++;
      }
      push("operator", start, i);
    }
  }
  return tokens;
}

/** Colours per token kind, for light and dark mode. Identifiers keep the text colour. */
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

/** Names the connection knows, upper-cased as Oracle stores them, coloured as what they are. */
export interface KnownNames {
  /** Tables, views and schemas. */
  tables: Set<string>;
  /** The columns of the tables the SQL names. */
  columns: Set<string>;
}

const TABLE_CLASS = "text-code-table font-medium";
const COLUMN_CLASS = "text-code-column";

/** An identifier's class when `names` knows it: bare names match upper-cased, quoted ones as written. */
function nameClass(sql: string, token: SqlToken, names: KnownNames | undefined): string | undefined {
  if (!names || (token.kind !== "identifier" && token.kind !== "quoted")) return undefined;
  const text = sql.slice(token.start, token.end);
  const name = token.kind === "quoted" ? text.slice(1, -1) : text.toUpperCase();
  if (names.tables.has(name)) return TABLE_CLASS;
  if (names.columns.has(name)) return COLUMN_CLASS;
  return undefined;
}

/** Editor decorations colouring `sql`, with positions as lines and columns. */
export function highlight(sql: string, names?: KnownNames): EditorDecoration[] {
  // Tokens arrive in strictly increasing offset order, so tracking the current
  // line forward avoids binary-searching lineStarts per token.
  const lineStarts = [0];
  for (let i = 0; i < sql.length; i++) if (sql.charCodeAt(i) === 10) lineStarts.push(i + 1);
  let line = 0;
  const lineCount = lineStarts.length;

  const decorations: EditorDecoration[] = [];
  for (const token of tokenize(sql)) {
    const cls = nameClass(sql, token, names) ?? CLASSES[token.kind];
    if (!cls) continue;
    // A block comment or string can span lines; one decoration per line keeps
    // each range on its row.
    let from = token.start;
    while (from < token.end) {
      while (line + 1 < lineCount && lineStarts[line + 1] <= from) line++;
      const lineStart = lineStarts[line];
      const lineEnd = line + 1 < lineCount ? lineStarts[line + 1] - 1 : sql.length;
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
