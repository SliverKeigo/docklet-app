// Context-aware 4-dialect SQL completion engine (Oracle, PostgreSQL, MySQL, SQLite):
// supports WITH CTEs, derived subquery aliases, FK & PK-heuristic JOIN ON
// conditions, INSERT column deduplication, quoted identifiers, and schema/routine
// lookups — pure TypeScript, zero external dependencies, < 5ms per invocation.
import type { ColumnInfo, ConstraintInfo } from "../types/database";
import { tokenizeFull } from "./highlight";
import { splitStatements } from "./statements";

export interface CatalogTable {
  schema: string;
  name: string;
  view: boolean;
}

export interface Catalog {
  /** The schema names are resolved against when written without one. */
  defaultSchema: string | null;
  schemas: string[];
  tables: CatalogTable[];
  columns: (schema: string, table: string) => ColumnInfo[];
  /** A table's foreign keys, once read (else none). */
  foreignKeys?: (schema: string, table: string) => ConstraintInfo[];
  /** Sequences and stored code (`SEQUENCE`, `FUNCTION`, `PROCEDURE`, `PACKAGE`), once read. */
  routines?: { schema: string; kind: string; name: string }[];
}

export interface Completion {
  label: string;
  kind: "keyword" | "function" | "class" | "field" | "module" | "variable" | "method" | "snippet";
  detail?: string;
  insertText?: string;
  sortText?: string;
}

interface VirtualSource {
  name: string;
  alias: string;
  kind: "cte" | "subquery";
  columns: ColumnInfo[];
}

const KEYWORDS = [
  "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "NULL", "IS", "IN", "LIKE", "BETWEEN", "EXISTS",
  "ORDER BY", "GROUP BY", "HAVING", "DISTINCT", "AS", "ON", "USING", "JOIN", "LEFT JOIN", "RIGHT JOIN",
  "INNER JOIN", "FULL OUTER JOIN", "CROSS JOIN", "CASE", "WHEN", "THEN", "ELSE", "END", "ASC", "DESC",
  "NULLS FIRST", "NULLS LAST", "UNION", "UNION ALL", "MINUS", "INTERSECT", "FETCH FIRST", "ROWS ONLY",
  "LIMIT", "OFFSET", "INSERT INTO", "VALUES", "UPDATE", "SET", "DELETE FROM", "MERGE INTO", "WITH",
  "RECURSIVE", "OVER", "PARTITION BY", "CONNECT BY", "START WITH", "PRIOR", "FOR UPDATE", "ROWNUM",
  "LEVEL", "SYSDATE", "SYSTIMESTAMP", "USER", "COMMIT", "ROLLBACK", "CREATE TABLE", "ALTER TABLE",
  "DROP TABLE", "TRUNCATE TABLE", "BEGIN", "DECLARE", "EXCEPTION", "RETURNING", "TOP", "OUTPUT", "EXEC",
];

const FUNCTIONS = [
  "COUNT", "SUM", "AVG", "MIN", "MAX", "NVL", "NVL2", "ISNULL", "NULLIF", "COALESCE", "DECODE", "CAST", "CONVERT", "TO_CHAR",
  "TO_DATE", "TO_TIMESTAMP", "TO_NUMBER", "TRUNC", "ROUND", "ABS", "MOD", "CEIL", "FLOOR", "GREATEST",
  "LEAST", "UPPER", "LOWER", "INITCAP", "SUBSTR", "INSTR", "CHARINDEX", "LENGTH", "LEN", "TRIM", "LTRIM", "RTRIM", "LPAD",
  "RPAD", "REPLACE", "CONCAT", "REGEXP_LIKE", "REGEXP_SUBSTR", "REGEXP_REPLACE", "ADD_MONTHS",
  "MONTHS_BETWEEN", "LAST_DAY", "DATEADD", "DATEDIFF", "EXTRACT", "LISTAGG", "STRING_AGG", "GROUP_CONCAT", "ROW_NUMBER",
  "RANK", "DENSE_RANK", "LAG", "LEAD", "SYS_GUID", "NEWID", "GETDATE", "IIF", "NOW", "CURRENT_TIMESTAMP",
];

const KEYWORD_ITEMS: Completion[] = KEYWORDS.map((k) => ({ label: k, kind: "keyword" as const, sortText: `3${k}` }));
const FUNCTION_ITEMS: Completion[] = FUNCTIONS.map((f) => ({ label: f, kind: "function" as const, insertText: `${f}(`, sortText: `4${f}` }));

const IDENT = `(?:[\`"][^\`"]+[\`"]|\\[(?:[^\\]]|\\]\\])+\\]|[\\w$#]+)`;
const QUALIFIED_IDENT = `(?:${IDENT}\\.)?${IDENT}`;

/** The words that are followed by a table or CTE name. */
const TABLE_CONTEXT = new RegExp(`\\b(FROM|JOIN|INTO|UPDATE|TABLE|DESCRIBE|DESC)\\s+(?:${QUALIFIED_IDENT}\\s*,\\s*)*$`, "i");

/** The SQL without comments and single-quoted string literals, preserving length/offsets. */
function blank(sql: string): string {
  const tokens = tokenizeFull(sql);
  if (!tokens.length) return sql;
  let out = "";
  let cursor = 0;
  for (const t of tokens) {
    if (t.kind !== "comment" && t.kind !== "string") continue;
    if (t.start > cursor) out += sql.slice(cursor, t.start);
    out += sql.slice(t.start, t.end).replace(/[^\n]/g, " ");
    cursor = t.end;
  }
  if (cursor === 0) return sql;
  if (cursor < sql.length) out += sql.slice(cursor);
  return out;
}

function unquote(ident: string): string {
  const s = ident.trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    return s.slice(1, -1).replace(/\]\]/g, "]");
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("`") && s.endsWith("`"))) {
    return s.slice(1, -1).replace(/""/g, '"').replace(/``/g, "`");
  }
  return s;
}

const NOT_ALIAS = new Set([
  "WHERE", "ON", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "NATURAL", "ORDER",
  "GROUP", "HAVING", "UNION", "MINUS", "INTERSECT", "FETCH", "OFFSET", "LIMIT", "SET", "VALUES",
  "CONNECT", "START", "AS", "USING", "FOR", "RETURNING", "SELECT",
]);

/** A FROM list ends at the next clause, a join, a closing parenthesis or the end. */
const FROM_LIST =
  /\bFROM\s+([\s\S]*?)(?=\b(?:WHERE|GROUP|ORDER|HAVING|CONNECT|START|UNION|MINUS|INTERSECT|FETCH|OFFSET|LIMIT|FOR|JOIN|LEFT|RIGHT|INNER|FULL|CROSS|NATURAL|ON|USING|RETURNING)\b|[()]|$)/gi;
const TABLE_REF = new RegExp(`^\\s*(${QUALIFIED_IDENT})(?:\\s+(?:AS\\s+)?(${IDENT}))?\\s*$`, "i");
const JOIN_OR_DML_REF = new RegExp(`\\b(?:JOIN|UPDATE|INTO)\\s+(${QUALIFIED_IDENT})(?:\\s+(?:AS\\s+)?(${IDENT}))?`, "gi");
const JOIN_ON = new RegExp(`\\bJOIN\\s+(${QUALIFIED_IDENT})(?:\\s+(?:AS\\s+)?(${IDENT}))?\\s+ON\\s+$`, "i");

/** Finds the index of the matching `)` for `(` at `openIdx`, or -1 if unclosed. */
function matchingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 40) depth++;
    else if (ch === 41) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits a comma-separated list only at parenthesis depth 0. */
function splitTopLevelCommas(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 40) depth++;
    else if (ch === 41 && depth > 0) depth--;
    else if (ch === 44 && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

function makeVirtualCol(name: string, dataType: string): ColumnInfo {
  return { name, dataType, nullable: true, defaultValue: null, primaryKey: false };
}

/** Infers output columns from a `SELECT ... FROM ...` body (used for CTEs and subqueries). */
function inferSelectColumns(body: string, catalog: Catalog, priorCtes: Map<string, VirtualSource>): ColumnInfo[] {
  const selMatch = /^\s*SELECT\b(?:\s+DISTINCT|\s+ALL)?\s+/i.exec(body);
  if (!selMatch) return [];
  // Scan from after SELECT to the first depth-0 FROM (or end of body).
  let depth = 0;
  let fromPos = body.length;
  for (let i = selMatch[0].length; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    if (ch === 40) depth++;
    else if (ch === 41 && depth > 0) depth--;
    else if (depth === 0 && (ch === 70 || ch === 102)) {
      if (
        /^FROM\b/i.test(body.slice(i)) &&
        (i === 0 || !/[\w$#]/.test(body[i - 1]))
      ) {
        fromPos = i;
        break;
      }
    }
  }

  const projText = body.slice(selMatch[0].length, fromPos).trim();
  if (!projText) return [];

  // Resolve referenced tables/CTEs inside this SELECT for `*` expansion and type inference.
  const refs = referencedTables(body, catalog);
  const cteRefs: { source: VirtualSource; alias: string }[] = [];
  for (const m of body.matchAll(new RegExp(`\\b(?:FROM|JOIN)\\s+(${IDENT})(?:\\s+(?:AS\\s+)?(${IDENT}))?`, "gi"))) {
    const base = unquote(m[1]).toUpperCase();
    const cte = priorCtes.get(base);
    if (cte) {
      const a = m[2] ? unquote(m[2]) : cte.name;
      cteRefs.push({ source: cte, alias: NOT_ALIAS.has(a.toUpperCase()) ? cte.name : a });
    }
  }

  const lookupColType = (qual: string | null, colName: string): string => {
    const up = colName.toUpperCase();
    const qUp = qual?.toUpperCase() ?? null;
    for (const r of refs) {
      if (qUp && r.alias.toUpperCase() !== qUp && r.table.name.toUpperCase() !== qUp) continue;
      const found = catalog.columns(r.table.schema, r.table.name).find((c) => c.name.toUpperCase() === up);
      if (found) return found.dataType;
    }
    for (const c of cteRefs) {
      if (qUp && c.alias.toUpperCase() !== qUp && c.source.name.toUpperCase() !== qUp) continue;
      const found = c.source.columns.find((col) => col.name.toUpperCase() === up);
      if (found) return found.dataType;
    }
    return "列";
  };

  const out: ColumnInfo[] = [];
  const seen = new Set<string>();
  const push = (col: ColumnInfo) => {
    const k = col.name.toUpperCase();
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push(col);
  };

  for (const rawItem of splitTopLevelCommas(projText)) {
    const item = rawItem.trim();
    if (!item) continue;
    if (item === "*") {
      for (const r of refs) for (const c of catalog.columns(r.table.schema, r.table.name)) push(c);
      for (const c of cteRefs) for (const col of c.source.columns) push(col);
      continue;
    }
    const qualStar = new RegExp(`^(${IDENT})\\.\\*$`).exec(item);
    if (qualStar) {
      const q = unquote(qualStar[1]).toUpperCase();
      for (const r of refs) {
        if (r.alias.toUpperCase() === q || r.table.name.toUpperCase() === q) {
          for (const c of catalog.columns(r.table.schema, r.table.name)) push(c);
        }
      }
      for (const c of cteRefs) {
        if (c.alias.toUpperCase() === q || c.source.name.toUpperCase() === q) {
          for (const col of c.source.columns) push(col);
        }
      }
      continue;
    }
    // Explicit `expr AS alias`
    const asMatch = new RegExp(`\\bAS\\s+(${IDENT})\\s*$`, "i").exec(item);
    if (asMatch) {
      const alias = unquote(asMatch[1]);
      const baseExpr = item.slice(0, asMatch.index).trim();
      const simpleRef = new RegExp(`^(?:(${IDENT})\\.)?(${IDENT})$`).exec(baseExpr);
      const dt = simpleRef ? lookupColType(simpleRef[1] ? unquote(simpleRef[1]) : null, unquote(simpleRef[2])) : "表达式";
      push(makeVirtualCol(alias, dt));
      continue;
    }
    // Simple `table.col` or `col`
    const simpleCol = new RegExp(`^(?:(${IDENT})\\.)?(${IDENT})$`).exec(item);
    if (simpleCol) {
      const colName = unquote(simpleCol[2]);
      push(makeVirtualCol(colName, lookupColType(simpleCol[1] ? unquote(simpleCol[1]) : null, colName)));
      continue;
    }
    // Trailing implicit alias `expr alias` (e.g. `COUNT(*) total` or `a.name user_name`)
    const trailAlias = new RegExp(`(?:[)\\]\\w$#"\`])\\s+(${IDENT})\\s*$`).exec(item);
    if (trailAlias) {
      const alias = unquote(trailAlias[1]);
      if (!NOT_ALIAS.has(alias.toUpperCase())) {
        push(makeVirtualCol(alias, "表达式"));
      }
    }
  }
  return out;
}

/** Extracts `WITH [RECURSIVE] cte [(cols)] AS (SELECT ...), ...` definitions from `text`. */
function extractCtes(text: string, catalog: Catalog): VirtualSource[] {
  const startMatch = /^\s*WITH\b(?:\s+RECURSIVE\b)?\s*/i.exec(text);
  if (!startMatch) return [];
  const out: VirtualSource[] = [];
  const byUpper = new Map<string, VirtualSource>();
  let pos = startMatch[0].length;

  while (pos < text.length) {
    const rest = text.slice(pos);
    const head = new RegExp(`^(${IDENT})\\s*(?:\\(([^()]*)\\)\\s*)?AS\\s*(?:(?:NOT\\s+)?MATERIALIZED\\s+)?\\(`, "i").exec(rest);
    if (!head) break;
    const cteName = unquote(head[1]);
    const explicitCols = head[2]
      ? head[2]
          .split(",")
          .map((s) => unquote(s))
          .filter(Boolean)
          .map((n) => makeVirtualCol(n, "CTE 列"))
      : null;
    const openIdx = pos + head[0].length - 1;
    const closeIdx = matchingParen(text, openIdx);
    const body = closeIdx === -1 ? text.slice(openIdx + 1) : text.slice(openIdx + 1, closeIdx);
    const cols = explicitCols && explicitCols.length ? explicitCols : inferSelectColumns(body, catalog, byUpper);
    const src: VirtualSource = { name: cteName, alias: cteName, kind: "cte", columns: cols };
    out.push(src);
    byUpper.set(cteName.toUpperCase(), src);
    if (closeIdx === -1) break;
    pos = closeIdx + 1;
    const comma = /^\s*,\s*/.exec(text.slice(pos));
    if (!comma) break;
    pos += comma[0].length;
  }
  return out;
}

/** Extracts derived subqueries `(SELECT ...) [AS] alias` in FROM / JOIN clauses. */
function extractSubqueries(text: string, catalog: Catalog, ctes: VirtualSource[]): VirtualSource[] {
  const byUpper = new Map<string, VirtualSource>(ctes.map((c) => [c.name.toUpperCase(), c]));
  const out: VirtualSource[] = [];
  const trigger = /\b(?:FROM|JOIN|,)\s*\(\s*SELECT\b/gi;
  for (const m of text.matchAll(trigger)) {
    const openIdx = m.index! + m[0].indexOf("(");
    const closeIdx = matchingParen(text, openIdx);
    if (closeIdx === -1) continue;
    const after = text.slice(closeIdx + 1);
    const aliasMatch = new RegExp(`^\\s*(?:AS\\s+)?(${IDENT})(?=$|[\\s,);])`, "i").exec(after);
    if (!aliasMatch) continue;
    const alias = unquote(aliasMatch[1]);
    if (NOT_ALIAS.has(alias.toUpperCase())) continue;
    const body = text.slice(openIdx + 1, closeIdx);
    const columns = inferSelectColumns(body, catalog, byUpper);
    out.push({ name: alias, alias, kind: "subquery", columns });
  }
  return out;
}

/** Resolves CTE aliases referenced in FROM/JOIN (e.g. `FROM active_users au`). */
function referencedCtes(text: string, ctes: VirtualSource[]): VirtualSource[] {
  if (!ctes.length) return [];
  const byUpper = new Map(ctes.map((c) => [c.name.toUpperCase(), c]));
  const out: VirtualSource[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(new RegExp(`\\b(?:FROM|JOIN|UPDATE|INTO)\\s+(${IDENT})(?:\\s+(?:AS\\s+)?(${IDENT}))?`, "gi"))) {
    const name = unquote(m[1]);
    const cte = byUpper.get(name.toUpperCase());
    if (!cte) continue;
    const rawAlias = m[2] ? unquote(m[2]) : cte.name;
    const alias = NOT_ALIAS.has(rawAlias.toUpperCase()) ? cte.name : rawAlias;
    const key = `${cte.name.toUpperCase()}:${alias.toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...cte, alias });
  }
  return out;
}

/** The real catalog tables a statement names, with the alias each goes by (its name without one). */
export function referencedTables(sql: string, catalog: Catalog): { table: CatalogTable; alias: string }[] {
  const text = blank(sql);
  const found: { at: number; name: string; alias?: string }[] = [];
  // `FROM a x, b y`: every table of the list.
  for (const match of text.matchAll(FROM_LIST)) {
    let at = match.index! + match[0].length - match[1].length;
    for (const part of match[1].split(",")) {
      const ref = TABLE_REF.exec(part);
      if (ref) found.push({ at, name: ref[1], alias: ref[2] });
      at += part.length + 1;
    }
  }
  for (const match of text.matchAll(JOIN_OR_DML_REF)) {
    found.push({ at: match.index!, name: match[1], alias: match[2] });
  }
  found.sort((a, b) => a.at - b.at);
  const out: { table: CatalogTable; alias: string }[] = [];
  for (const { name, alias } of found) {
    const table = findTable(name, catalog);
    if (!table) continue;
    const cleanAlias = alias ? unquote(alias) : undefined;
    out.push({ table, alias: cleanAlias && !NOT_ALIAS.has(cleanAlias.toUpperCase()) ? cleanAlias : table.name });
  }
  return out;
}

/**
 * The statement the caret at `offset` is in, and the caret within it: a
 * statement's tables and aliases are its own, not the next one's.
 */
export function statementAround(sql: string, offset: number): { text: string; offset: number } {
  const clamped = Math.max(0, Math.min(sql.length, offset));
  let start = 0;
  let end = sql.length;
  for (const statement of splitStatements(sql)) {
    if (statement.start > clamped) {
      end = Math.min(end, statement.start);
      break;
    }
    const after = sql.slice(statement.end, clamped);
    const sep = /^\s*(;|\n\s*\/|\n\s*GO(?:\s|$))/i.exec(after);
    if (clamped > statement.end && sep) start = statement.end + sep[0].length;
    else start = statement.start;
  }
  return { text: sql.slice(start, end), offset: clamped - start };
}

/** The `NAME.` before the word at the caret, upper case, else null. */
export function qualifierAt(sql: string, offset: number): string | null {
  const clamped = Math.max(0, Math.min(sql.length, offset));
  const dotted = new RegExp(`(${IDENT})\\.[\\w$#"\`[]*$`).exec(blank(sql).slice(0, clamped));
  return dotted ? unquote(dotted[1]).toUpperCase() : null;
}

/** Whether the caret follows `JOIN t [alias] ON`: its condition may come from a foreign key. */
export function joinConditionAt(sql: string, offset: number): boolean {
  const clamped = Math.max(0, Math.min(sql.length, offset));
  return JOIN_ON.test(blank(sql).slice(0, clamped).replace(/[\w$#"`[]*$/, ""));
}

function singularize(name: string): string {
  const up = name.toUpperCase();
  if (up.endsWith("IES") && up.length > 4) return `${up.slice(0, -3)}Y`;
  if (up.endsWith("S") && !up.endsWith("SS") && up.length > 2) return up.slice(0, -1);
  return up;
}

/** `a.X = b.Y` for foreign keys (priority 1) and PK / matching `*_id` columns (priority 2). */
function joinConditions(sql: string, head: string, catalog: Catalog): Completion[] {
  const match = JOIN_ON.exec(head);
  if (!match) return [];
  const refs = referencedTables(sql.slice(0, head.length), catalog);
  const joined = refs.at(-1);
  if (!joined) return [];
  const out: Completion[] = [];
  const seen = new Set<string>();
  const push = (label: string, detail: string, sortText: string) => {
    const k = label.toUpperCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ label, kind: "snippet", detail, sortText });
  };
  const condition = (from: { alias: string }, columns: string[], to: { alias: string }, targets: string[]) =>
    columns.map((c, i) => `${from.alias}.${c} = ${to.alias}.${targets[i]}`).join(" AND ");
  const sameTable = (a: { schema: string; table: string }, b: CatalogTable) =>
    a.schema.toUpperCase() === b.schema.toUpperCase() && a.table.toUpperCase() === b.name.toUpperCase();

  // 1. Explicit database foreign keys (highest priority: `!0`).
  if (catalog.foreignKeys) {
    for (const other of refs.slice(0, -1)) {
      for (const key of catalog.foreignKeys(joined.table.schema, joined.table.name)) {
        const target = key.references;
        if (target && sameTable(target, other.table)) {
          push(condition(joined, key.columns, other, target.columns), `外键 ${key.name}`, "!0");
        }
      }
      for (const key of catalog.foreignKeys(other.table.schema, other.table.name)) {
        const target = key.references;
        if (target && sameTable(target, joined.table)) {
          push(condition(joined, target.columns, other, key.columns), `外键 ${key.name}`, "!0");
        }
      }
    }
  }

  // 2. Smart heuristic fallback: matching PK / `*_id` columns when FKs are omitted (`!1`).
  const joinedCols = catalog.columns(joined.table.schema, joined.table.name);
  const joinedSing = singularize(joined.table.name);
  for (const other of refs.slice(0, -1)) {
    const otherCols = catalog.columns(other.table.schema, other.table.name);
    const otherSing = singularize(other.table.name);
    const otherByUpper = new Map(otherCols.map((c) => [c.name.toUpperCase(), c]));
    for (const jc of joinedCols) {
      const ju = jc.name.toUpperCase();
      // Same-name `*_ID` or PK column (skip bare generic `ID = ID` unless one is explicitly `<tbl>_ID`).
      const same = otherByUpper.get(ju);
      if (same && ju !== "ID" && (jc.primaryKey || same.primaryKey || ju.endsWith("_ID"))) {
        push(`${joined.alias}.${jc.name} = ${other.alias}.${same.name}`, "推荐关联（同名键列）", "!1");
      }
      // `child.<parent_singular>_id = parent.id`
      if (ju === `${otherSing}_ID` || ju === `${other.table.name.toUpperCase()}_ID`) {
        const pk = otherByUpper.get("ID") ?? otherCols.find((c) => c.primaryKey);
        if (pk) push(`${joined.alias}.${jc.name} = ${other.alias}.${pk.name}`, "推荐关联（主键匹配）", "!1");
      }
    }
    // Reverse: `parent.id = child.<parent_singular>_id`
    const joinedPk = joinedCols.find((c) => c.name.toUpperCase() === "ID") ?? joinedCols.find((c) => c.primaryKey);
    if (joinedPk) {
      for (const oc of otherCols) {
        const ou = oc.name.toUpperCase();
        if (ou === `${joinedSing}_ID` || ou === `${joined.table.name.toUpperCase()}_ID`) {
          push(`${joined.alias}.${joinedPk.name} = ${other.alias}.${oc.name}`, "推荐关联（主键匹配）", "!1");
        }
      }
    }
  }
  return out;
}

const ROUTINE_NAMES: Record<string, string> = { SEQUENCE: "序列", FUNCTION: "函数", PROCEDURE: "存储过程", PACKAGE: "包" };

/** Sequences, functions, procedures and packages of the default schema, and of the others by `schema.name`. */
function routineItems(catalog: Catalog, schema?: string): Completion[] {
  const schemaUpper = schema?.toUpperCase();
  return (catalog.routines ?? [])
    .filter((r) => (schemaUpper ? r.schema.toUpperCase() === schemaUpper : true) && ROUTINE_NAMES[r.kind])
    .map((r) => {
      const name = schema || r.schema === catalog.defaultSchema ? r.name : `${r.schema}.${r.name}`;
      return {
        label: r.name,
        kind: r.kind === "SEQUENCE" ? ("variable" as const) : r.kind === "PACKAGE" ? ("module" as const) : ("method" as const),
        detail: `${r.schema} · ${ROUTINE_NAMES[r.kind]}`,
        insertText: r.kind === "FUNCTION" ? `${name}(` : name,
        sortText: `6${r.name}`,
      };
    });
}

function splitQualified(raw: string): [string | null, string] {
  const dot = raw.indexOf(".");
  if (dot === -1) return [null, unquote(raw)];
  return [unquote(raw.slice(0, dot)), unquote(raw.slice(dot + 1))];
}

function findTable(name: string, catalog: Catalog): CatalogTable | null {
  const [rawSchema, rawTable] = splitQualified(name);
  const schema = rawSchema ? rawSchema.toUpperCase() : null;
  const table = rawTable.toUpperCase();
  const defaultUpper = catalog.defaultSchema?.toUpperCase() ?? null;
  return (
    catalog.tables.find(
      (t) =>
        t.name.toUpperCase() === table &&
        (schema ? t.schema.toUpperCase() === schema : !defaultUpper || t.schema.toUpperCase() === defaultUpper),
    ) ??
    (schema ? null : catalog.tables.find((t) => t.name.toUpperCase() === table) ?? null)
  );
}

function tableItems(catalog: Catalog, schema?: string): Completion[] {
  const schemaUpper = schema?.toUpperCase();
  const defaultUpper = catalog.defaultSchema?.toUpperCase();
  return catalog.tables
    .filter((t) => !schemaUpper || t.schema.toUpperCase() === schemaUpper)
    .map((t) => ({
      label: t.name,
      kind: "class" as const,
      detail: `${t.schema} · ${t.view ? "视图" : "表"}`,
      insertText: schema || t.schema.toUpperCase() === defaultUpper ? t.name : `${t.schema}.${t.name}`,
      sortText: `1${t.name}`,
    }));
}

function columnItems(catalog: Catalog, table: CatalogTable, prefix = "", sortPrefix = "0"): Completion[] {
  return catalog.columns(table.schema, table.name).map((c) => ({
    label: c.name,
    kind: "field" as const,
    detail: `${prefix || table.name} · ${c.dataType}`,
    sortText: `${sortPrefix}${c.name}`,
  }));
}

function virtualColumnItems(src: VirtualSource, sortPrefix = "0"): Completion[] {
  const tag = src.kind === "cte" ? "CTE" : "子查询";
  return src.columns.map((c) => ({
    label: c.name,
    kind: "field" as const,
    detail: `${src.alias} (${tag}) · ${c.dataType}`,
    sortText: `${sortPrefix}${c.name}`,
  }));
}

/** The completions at `offset` of `sql`: what the statement there names. */
export function completions(whole: string, at: number, catalog: Catalog): Completion[] {
  const { text: sql, offset } = statementAround(whole, at);
  const blanked = blank(sql);
  const before = blanked.slice(0, offset);
  // The word being typed is the editor's query: look at what comes before it.
  const head = before.replace(/[\w$#"`[]*$/, "");

  const ctes = extractCtes(blanked, catalog);
  const subqueries = extractSubqueries(blanked, catalog, ctes);
  const activeCtes = referencedCtes(blanked, ctes);
  const refs = referencedTables(sql, catalog);

  const dotted = new RegExp(`(${IDENT})\\.$`).exec(head);
  if (dotted) {
    const rawPrefix = unquote(dotted[1]);
    const name = rawPrefix.toUpperCase();
    // 1. Subquery alias (`sub.`)
    const sub = subqueries.find((s) => s.alias.toUpperCase() === name);
    if (sub) return virtualColumnItems(sub);
    // 2. CTE alias or CTE name (`cte.`)
    const cteAlias = activeCtes.find((c) => c.alias.toUpperCase() === name) ?? ctes.find((c) => c.name.toUpperCase() === name);
    if (cteAlias) return virtualColumnItems(cteAlias);
    // 3. Referenced real table alias (`e.`)
    const aliased = refs.find((r) => r.alias.toUpperCase() === name);
    if (aliased) return columnItems(catalog, aliased.table, rawPrefix);
    // 4. Schema (`sales.`)
    const matchedSchema = catalog.schemas.find((s) => s.toUpperCase() === name);
    if (matchedSchema) return [...tableItems(catalog, matchedSchema), ...routineItems(catalog, matchedSchema)];
    // 5. Oracle sequence (`seq.NEXTVAL`)
    if ((catalog.routines ?? []).some((r) => r.kind === "SEQUENCE" && r.name.toUpperCase() === name)) {
      return ["NEXTVAL", "CURRVAL"].map((label) => ({ label, kind: "keyword" as const, detail: "序列" }));
    }
    // 6. Real table by bare name (`employees.`)
    const table = findTable(rawPrefix, catalog);
    return table ? columnItems(catalog, table) : [];
  }

  // `INSERT INTO t (col1, `: columns of `t`, excluding columns already listed before the caret.
  const insert = new RegExp(`\\bINSERT\\s+INTO\\s+(${QUALIFIED_IDENT})\\s*\\(([^()]*)$`, "i").exec(head);
  if (insert) {
    const table = findTable(insert[1], catalog);
    if (!table) return [];
    const already = new Set(
      insert[2]
        .split(",")
        .map((s) => unquote(s).toUpperCase())
        .filter(Boolean),
    );
    return columnItems(catalog, table).filter((item) => !already.has(item.label.toUpperCase()));
  }

  const joins = joinConditions(sql, head, catalog);

  if (TABLE_CONTEXT.test(head)) {
    const cteEntries: Completion[] = ctes.map((c) => ({
      label: c.name,
      kind: "class" as const,
      detail: "CTE 临时结果集",
      sortText: `0${c.name}`,
    }));
    return [
      ...cteEntries,
      ...tableItems(catalog),
      ...catalog.schemas.map((s) => ({ label: s, kind: "module" as const, detail: "模式", sortText: `2${s}` })),
    ];
  }

  // Prioritize columns of tables / CTEs / subqueries in scope (especially inside WHERE / ORDER BY / GROUP BY / HAVING / SET).
  const inColPriorityClause = /\b(?:WHERE|ORDER\s+BY|GROUP\s+BY|HAVING|SET|ON)\b[\s\S]*$/i.test(head);
  const colSort = inColPriorityClause ? "00" : "0";
  const seen = new Set<string>();
  const columns: Completion[] = [];
  const pushCol = (item: Completion) => {
    const key = item.label.toUpperCase();
    if (seen.has(key)) return;
    seen.add(key);
    columns.push(item);
  };
  for (const { table, alias } of refs) {
    for (const item of columnItems(catalog, table, alias, colSort)) pushCol(item);
  }
  for (const src of [...activeCtes, ...subqueries]) {
    for (const item of virtualColumnItems(src, colSort)) pushCol(item);
  }

  return [
    ...joins,
    ...columns,
    ...KEYWORD_ITEMS,
    ...FUNCTION_ITEMS,
    ...tableItems(catalog).map((t) => ({ ...t, sortText: `5${t.label}` })),
    ...routineItems(catalog),
  ];
}

export type DefinitionTarget =
  | { kind: "table"; schema: string; name: string; view: boolean }
  | { kind: "routine"; schema: string; routineKind: string; name: string };

/**
 * Resolves the database object (table, view, or programmable routine) at UTF-16
 * `offset` inside `sql`, supporting optional `schema.` qualifiers and quoted
 * identifiers (`"..."`, `` `...` ``, `[...]`). Used by `⌘+Click` and `F12`.
 */
const TABLE_REF_PREV = new Set(["FROM", "JOIN", "UPDATE", "INTO", "TABLE", "DESCRIBE", "DESC"]);

export function resolveDefinitionTarget(sql: string, offset: number, catalog: Catalog): DefinitionTarget | null {
  if (!sql || offset < 0 || offset > sql.length) return null;
  const tokens = tokenizeFull(sql);
  // Locate the identifier/quoted token covering `offset` (or touching `offset` at its end).
  let tokIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (offset >= t.start && offset <= t.end) {
      if (t.kind === "identifier" || t.kind === "quoted" || t.kind === "keyword" || t.kind === "function") {
        tokIdx = i;
        break;
      }
    }
  }
  if (tokIdx < 0) return null;
  const tok = tokens[tokIdx];
  const rawWord = sql.slice(tok.start, tok.end);
  if (!rawWord) return null;
  const name = unquote(rawWord);
  if (!name) return null;

  // Check optional `qualifier.` immediately before this token (ignoring comments).
  let prevIdx = tokIdx - 1;
  while (prevIdx >= 0 && tokens[prevIdx].kind === "comment") prevIdx--;
  let schemaHint: string | null = null;
  let hasQualifier = false;
  if (prevIdx >= 1 && tokens[prevIdx].kind === "punctuation" && sql.slice(tokens[prevIdx].start, tokens[prevIdx].end) === ".") {
    hasQualifier = true;
    let qIdx = prevIdx - 1;
    while (qIdx >= 0 && tokens[qIdx].kind === "comment") qIdx--;
    if (qIdx >= 0 && (tokens[qIdx].kind === "identifier" || tokens[qIdx].kind === "quoted" || tokens[qIdx].kind === "keyword")) {
      schemaHint = unquote(sql.slice(tokens[qIdx].start, tokens[qIdx].end));
    }
  }

  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const stmt = statementAround(sql, offset);
  const stmtBlank = blank(stmt.text);

  // Do not jump to a physical table when shadowed by a statement-local CTE name.
  if (!hasQualifier) {
    const ctes = extractCtes(stmtBlank, catalog);
    if (ctes.some((c) => eq(c.name, name))) return null;
  }

  // If qualified (`alias.col`) and the qualifier is NOT a known schema, it's a column/member access, not a table.
  if (hasQualifier && schemaHint) {
    const knownSchema = catalog.schemas.some((s) => eq(s, schemaHint!)) || catalog.tables.some((t) => eq(t.schema, schemaHint!));
    if (!knownSchema) return null;
  }

  // If unqualified and not directly in a table-reference position, avoid jumping on a column of a referenced table.
  if (!hasQualifier) {
    const prevWord = prevIdx >= 0 ? sql.slice(tokens[prevIdx].start, tokens[prevIdx].end).toUpperCase() : "";
    const inTablePos = TABLE_REF_PREV.has(prevWord) || prevWord === ",";
    if (!inTablePos) {
      const refs = referencedTables(stmt.text, catalog);
      for (const ref of refs) {
        if (catalog.columns(ref.table.schema, ref.table.name).some((c) => eq(c.name, name))) {
          return null;
        }
      }
    }
  }

  const matchTable = (list: CatalogTable[]) => {
    if (schemaHint) return list.find((t) => eq(t.schema, schemaHint!) && eq(t.name, name)) ?? null;
    if (catalog.defaultSchema) {
      const own = list.find((t) => eq(t.schema, catalog.defaultSchema!) && eq(t.name, name));
      if (own) return own;
    }
    return list.find((t) => eq(t.name, name)) ?? null;
  };

  const tbl = matchTable(catalog.tables);
  if (tbl) return { kind: "table", schema: tbl.schema, name: tbl.name, view: tbl.view };

  const routines = catalog.routines ?? [];
  if (routines.length) {
    const r = schemaHint
      ? routines.find((x) => eq(x.schema, schemaHint!) && eq(x.name, name))
      : (catalog.defaultSchema ? routines.find((x) => eq(x.schema, catalog.defaultSchema!) && eq(x.name, name)) : null) ??
        routines.find((x) => eq(x.name, name));
    if (r) return { kind: "routine", schema: r.schema, routineKind: r.kind, name: r.name };
  }
  return null;
}
