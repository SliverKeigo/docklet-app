// Extracts 1-based editor line & column locations from database query errors
// across Oracle, PostgreSQL, MySQL, SQL Server, and SQLite.

export interface SqlErrorLocation {
  /** 1-based line number inside `fullSql` (ready for `goToLine(line - 1)`). */
  line: number;
  /** Optional 1-based column number. */
  column?: number;
}

function lineColumnAt(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, column: clamped - lastNl };
}

function baseLineOffset(stmtSql: string, fullSql?: string): number {
  if (!fullSql || !stmtSql) return 0;
  const idx = fullSql.indexOf(stmtSql);
  if (idx <= 0) return 0;
  let extra = 0;
  for (let i = 0; i < idx; i++) {
    if (fullSql.charCodeAt(i) === 10) extra++;
  }
  return extra;
}

/**
 * Parses a database error message and returns the 1-based line (and optional column)
 * in `fullSql` (or `stmtSql` if `fullSql` is omitted). Returns `null` when the error
 * carries no positional clue.
 */
export function parseSqlErrorLocation(error: string, stmtSql: string, fullSql?: string): SqlErrorLocation | null {
  if (!error) return null;
  const maxLine = Math.max(1, (fullSql ?? stmtSql).split("\n").length);
  const offset = baseLineOffset(stmtSql, fullSql);
  const clamp = (line: number, column?: number): SqlErrorLocation => ({
    line: Math.max(1, Math.min(maxLine, line)),
    ...(column != null && column >= 1 ? { column } : {}),
  });

  // 1. Oracle / PG / generic explicit "line N, column M" or "第 N 行，第 M 列"
  const lineCol = /\bline\s+(\d+)\s*,\s*col(?:umn)?\s+(\d+)\b/i.exec(error) ?? /第\s*(\d+)\s*行[,，\s]+第\s*(\d+)\s*列/.exec(error);
  if (lineCol) {
    return clamp(Number(lineCol[1]) + offset, Number(lineCol[2]));
  }

  // 2. PostgreSQL character position ("Position: 45" or "at character 45")
  const pgPos = /\b(?:at\s+character|position\s*:)\s*(\d+)\b/i.exec(error);
  if (pgPos && stmtSql) {
    const pos = Math.max(0, Number(pgPos[1]) - 1);
    const lc = lineColumnAt(stmtSql, pos);
    return clamp(lc.line + offset, lc.column);
  }

  // 3. Explicit line number: PG "LINE 3:", MySQL "at line 3", SQL Server "Line 5", Oracle "at line 4", Chinese "第 3 行"
  const explicitLine =
    /\b(?:at\s+line|line)\s+(\d+)\b/i.exec(error) ??
    /\bLINE\s+(\d+)\s*:/i.exec(error) ??
    /第\s*(\d+)\s*行/.exec(error);
  if (explicitLine) {
    const ln = Number(explicitLine[1]);
    if (ln >= 1) return clamp(ln + offset);
  }

  // 4. SQLite / MySQL / SQL Server `near [the keyword] "token"` or `Invalid column/object name 'token'` fallback.
  const near =
    /\bnear\s+(?:the\s+keyword\s+)?["'`]([^"'`\n]{1,64})["'`]/i.exec(error) ??
    /\bInvalid\s+(?:column|object)\s+name\s+['"]([^'"\n]{1,64})['"]/i.exec(error);
  if (near && stmtSql) {
    const idx = stmtSql.indexOf(near[1]);
    if (idx >= 0) {
      const lc = lineColumnAt(stmtSql, idx);
      return clamp(lc.line + offset, lc.column);
    }
  }

  return null;
}
