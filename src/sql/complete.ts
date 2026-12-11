// What the SQL editor offers at its caret: tables after FROM / JOIN, the
// columns of a table or alias after its dot, else the columns of the tables
// the statement names, then keywords and functions. The editor filters the
// list by what is typed, so every candidate is returned.
import type { ColumnInfo, ConstraintInfo } from "../types/database";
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

const KEYWORDS = [
  "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "NULL", "IS", "IN", "LIKE", "BETWEEN", "EXISTS",
  "ORDER BY", "GROUP BY", "HAVING", "DISTINCT", "AS", "ON", "USING", "JOIN", "LEFT JOIN", "RIGHT JOIN",
  "INNER JOIN", "FULL OUTER JOIN", "CROSS JOIN", "CASE", "WHEN", "THEN", "ELSE", "END", "ASC", "DESC",
  "NULLS FIRST", "NULLS LAST", "UNION", "UNION ALL", "MINUS", "INTERSECT", "FETCH FIRST", "ROWS ONLY",
  "OFFSET", "INSERT INTO", "VALUES", "UPDATE", "SET", "DELETE FROM", "MERGE INTO", "WITH", "OVER",
  "PARTITION BY", "CONNECT BY", "START WITH", "PRIOR", "FOR UPDATE", "ROWNUM", "LEVEL", "SYSDATE",
  "SYSTIMESTAMP", "USER", "COMMIT", "ROLLBACK", "CREATE TABLE", "ALTER TABLE", "DROP TABLE",
  "TRUNCATE TABLE", "BEGIN", "DECLARE", "EXCEPTION",
];

const FUNCTIONS = [
  "COUNT", "SUM", "AVG", "MIN", "MAX", "NVL", "NVL2", "NULLIF", "COALESCE", "DECODE", "CAST", "TO_CHAR",
  "TO_DATE", "TO_TIMESTAMP", "TO_NUMBER", "TRUNC", "ROUND", "ABS", "MOD", "CEIL", "FLOOR", "GREATEST",
  "LEAST", "UPPER", "LOWER", "INITCAP", "SUBSTR", "INSTR", "LENGTH", "TRIM", "LTRIM", "RTRIM", "LPAD",
  "RPAD", "REPLACE", "CONCAT", "REGEXP_LIKE", "REGEXP_SUBSTR", "REGEXP_REPLACE", "ADD_MONTHS",
  "MONTHS_BETWEEN", "LAST_DAY", "EXTRACT", "LISTAGG", "ROW_NUMBER", "RANK", "DENSE_RANK", "LAG", "LEAD",
  "SYS_GUID",
];

const KEYWORD_ITEMS: Completion[] = KEYWORDS.map((k) => ({ label: k, kind: "keyword" as const, sortText: `3${k}` }));
const FUNCTION_ITEMS: Completion[] = FUNCTIONS.map((f) => ({ label: f, kind: "function" as const, insertText: `${f}(`, sortText: `4${f}` }));

/** The words that are followed by a table name. */
const TABLE_CONTEXT = /\b(FROM|JOIN|INTO|UPDATE|TABLE|DESCRIBE|DESC)\s+(?:[\w$#"]+\s*,\s*)*$/i;

/** The SQL without comments and string literals, the same length (so offsets still match). */
function blank(sql: string): string {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?(\*\/|$)|'(?:[^']|'')*'?/g, (m) => m.replace(/[^\n]/g, " "));
}

const NOT_ALIAS = new Set([
  "WHERE", "ON", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "ORDER", "GROUP", "HAVING",
  "UNION", "FETCH", "OFFSET", "SET", "VALUES", "CONNECT", "START", "AS",
]);

/** A FROM list ends at the next clause, a join, a closing parenthesis or the end. */
const FROM_LIST =
  /\bFROM\s+([\s\S]*?)(?=\b(?:WHERE|GROUP|ORDER|HAVING|CONNECT|START|UNION|MINUS|INTERSECT|FETCH|OFFSET|FOR|JOIN|LEFT|RIGHT|INNER|FULL|CROSS|NATURAL|ON|USING)\b|[()]|$)/gi;
const TABLE_REF = /^\s*((?:[\w$#]+\.)?[\w$#]+)(?:\s+(?:AS\s+)?([\w$#]+))?\s*$/i;

/** The tables a statement names, with the alias each goes by (its name without one). */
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
  for (const match of text.matchAll(/\b(?:JOIN|UPDATE|INTO)\s+((?:[\w$#]+\.)?[\w$#]+)(?:\s+(?:AS\s+)?([\w$#]+))?/gi)) {
    found.push({ at: match.index!, name: match[1], alias: match[2] });
  }
  found.sort((a, b) => a.at - b.at);
  const out: { table: CatalogTable; alias: string }[] = [];
  for (const { name, alias } of found) {
    const table = findTable(name, catalog);
    if (!table) continue;
    out.push({ table, alias: alias && !NOT_ALIAS.has(alias.toUpperCase()) ? alias : table.name });
  }
  return out;
}

/**
 * The statement the caret at `offset` is in, and the caret within it: a
 * statement's tables and aliases are its own, not the next one's.
 */
export function statementAround(sql: string, offset: number): { text: string; offset: number } {
  let start = 0;
  let end = sql.length;
  for (const statement of splitStatements(sql)) {
    if (statement.start > offset) {
      end = Math.min(end, statement.start);
      break;
    }
    // Past its end and its terminator: a new statement is being written.
    const after = sql.slice(statement.end, offset);
    if (offset > statement.end && /^\s*(;|\n\s*\/)/.test(after)) start = statement.end + after.search(/[;/]/) + 1;
    else start = statement.start;
  }
  return { text: sql.slice(start, end), offset: offset - start };
}

/** The `NAME.` before the word at the caret, upper case, else null. */
export function qualifierAt(sql: string, offset: number): string | null {
  const dotted = /([\w$#]+)\.[\w$#]*$/.exec(blank(sql).slice(0, offset));
  return dotted ? dotted[1].toUpperCase() : null;
}

/** Whether the caret follows `JOIN t [alias] ON`: its condition may come from a foreign key. */
export function joinConditionAt(sql: string, offset: number): boolean {
  return JOIN_ON.test(blank(sql).slice(0, offset).replace(/[\w$#]*$/, ""));
}

const JOIN_ON = /\bJOIN\s+((?:[\w$#]+\.)?[\w$#]+)(?:\s+(?:AS\s+)?([\w$#]+))?\s+ON\s+$/i;

/** `a.X = b.Y AND ...` for each foreign key between the table joined and those before it. */
function joinConditions(sql: string, head: string, catalog: Catalog): Completion[] {
  const match = JOIN_ON.exec(head);
  if (!match || !catalog.foreignKeys) return [];
  const refs = referencedTables(sql.slice(0, head.length), catalog);
  const joined = refs.at(-1);
  if (!joined) return [];
  const out: Completion[] = [];
  const condition = (from: { alias: string }, columns: string[], to: { alias: string }, targets: string[]) =>
    columns.map((c, i) => `${from.alias}.${c} = ${to.alias}.${targets[i]}`).join(" AND ");
  for (const other of refs.slice(0, -1)) {
    for (const key of catalog.foreignKeys(joined.table.schema, joined.table.name)) {
      const target = key.references;
      if (target && target.schema === other.table.schema && target.table === other.table.name) {
        out.push({ label: condition(joined, key.columns, other, target.columns), kind: "snippet", detail: `外键 ${key.name}`, sortText: "!0" });
      }
    }
    for (const key of catalog.foreignKeys(other.table.schema, other.table.name)) {
      const target = key.references;
      if (target && target.schema === joined.table.schema && target.table === joined.table.name) {
        out.push({ label: condition(joined, target.columns, other, key.columns), kind: "snippet", detail: `外键 ${key.name}`, sortText: "!0" });
      }
    }
  }
  return out;
}

const ROUTINE_NAMES: Record<string, string> = { SEQUENCE: "序列", FUNCTION: "函数", PROCEDURE: "存储过程", PACKAGE: "包" };

/** Sequences, functions, procedures and packages of the default schema, and of the others by `schema.name`. */
function routineItems(catalog: Catalog, schema?: string): Completion[] {
  return (catalog.routines ?? [])
    .filter((r) => (schema ? r.schema === schema : true) && ROUTINE_NAMES[r.kind])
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

function findTable(name: string, catalog: Catalog): CatalogTable | null {
  const parts = name.toUpperCase().split(".");
  const [schema, table] = parts.length === 2 ? parts : [null, parts[0]];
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

function columnItems(catalog: Catalog, table: CatalogTable, prefix = ""): Completion[] {
  return catalog.columns(table.schema, table.name).map((c) => ({
    label: c.name,
    kind: "field" as const,
    detail: `${prefix || table.name} · ${c.dataType}`,
    sortText: `0${c.name}`,
  }));
}

/** The completions at `offset` of `sql`: what the statement there names. */
export function completions(whole: string, at: number, catalog: Catalog): Completion[] {
  const { text: sql, offset } = statementAround(whole, at);
  const before = blank(sql).slice(0, offset);
  // The word being typed is the editor's query: look at what comes before it.
  const head = before.replace(/[\w$#]*$/, "");

  const dotted = /([\w$#]+)\.$/.exec(head);
  if (dotted) {
    const name = dotted[1].toUpperCase();
    const aliased = referencedTables(sql, catalog).find((r) => r.alias.toUpperCase() === name);
    if (aliased) return columnItems(catalog, aliased.table, dotted[1]);
    const matchedSchema = catalog.schemas.find((s) => s.toUpperCase() === name);
    if (matchedSchema) return [...tableItems(catalog, matchedSchema), ...routineItems(catalog, matchedSchema)];
    if ((catalog.routines ?? []).some((r) => r.kind === "SEQUENCE" && r.name.toUpperCase() === name)) {
      return ["NEXTVAL", "CURRVAL"].map((label) => ({ label, kind: "keyword" as const, detail: "序列" }));
    }
    const table = findTable(name, catalog);
    return table ? columnItems(catalog, table) : [];
  }

  // INSERT INTO t (: the columns of t.
  const insert = /\bINSERT\s+INTO\s+((?:[\w$#]+\.)?[\w$#]+)\s*\(([^()]*)$/i.exec(head);
  if (insert) {
    const table = findTable(insert[1], catalog);
    return table ? columnItems(catalog, table) : [];
  }

  const joins = joinConditions(sql, head, catalog);

  if (TABLE_CONTEXT.test(head)) {
    return [
      ...tableItems(catalog),
      ...catalog.schemas.map((s) => ({ label: s, kind: "module" as const, detail: "模式", sortText: `2${s}` })),
    ];
  }

  const seen = new Set<string>();
  const columns: Completion[] = [];
  for (const { table, alias } of referencedTables(sql, catalog)) {
    for (const item of columnItems(catalog, table, alias)) {
      if (seen.has(item.label)) continue;
      seen.add(item.label);
      columns.push(item);
    }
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
