// A stand-in Oracle database for the app tests: two saved connections (HR and
// SALES, passwords saved) answering `Database.*` from the sample tables in
// memory. It understands the single-table SELECTs the app and the tests send:
// columns (or NVL(column, literal)) with aliases, WHERE conditions joined by
// AND, one ORDER BY column, OFFSET / FETCH and COUNT(*); and single-table
// INSERT, UPDATE and DELETE of literals, held in a transaction per session
// while it is in manual commit (rolled back on disconnect). Anything else
// fails as the database would.
import { columnKind, type Filter, type FilterOp } from "../src/sql/select";
import type { ColumnInfo, Value } from "../src/types/database";
import { type Cell, ROWS } from "./sampleRows";
import { COLUMNS, SCHEMAS } from "./sampleSchema";

const NAME = String.raw`(?:[A-Za-z_][\w$#]*\.)?[A-Za-z_][\w$#]*`;
const LITERAL = String.raw`'(?:[^']|'')*'|-?\d+(?:\.\d+)?|NULL`;
const unquote = (literal: string) => (literal.startsWith("'") ? literal.slice(1, -1).replace(/''/g, "'") : literal);
const bare = (name: string) => name.split(".").pop()!.toUpperCase();

function parseConditions(where: string): Filter[] | null {
  const filters: Filter[] = [];
  for (const part of where.split(/\s+AND\s+/i)) {
    const match = new RegExp(String.raw`^(${NAME})\s*(=|<>|!=|>=|<=|>|<|NOT\s+LIKE|LIKE|IS\s+NOT\s+NULL|IS\s+NULL)\s*(${LITERAL})?$`, "i").exec(part.trim());
    if (!match) return null;
    const op = match[2].toUpperCase().replace(/\s+/g, " ").replace("!=", "<>") as FilterOp;
    const isNull = op === "IS NULL" || op === "IS NOT NULL";
    if (isNull !== (match[3] === undefined)) return null;
    filters.push({ column: bare(match[1]), op, value: isNull ? "" : unquote(match[3]) });
  }
  return filters;
}

const fail = (code: string, message: string): never => {
  throw new Error(JSON.stringify({ code, message }));
};

function toValue(cell: Cell): Value {
  if (cell === null) return { type: "null" };
  if (typeof cell === "number") return Number.isInteger(cell) ? { type: "int", value: cell } : { type: "float", value: cell };
  return { type: "text", value: cell };
}

function likeRegex(pattern: string): RegExp {
  const body = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".");
  return new RegExp(`^${body}$`, "s");
}

function compare(a: Cell, b: Cell, kind: string): number {
  if (kind === "number") return Number(a) - Number(b);
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/** Oracle's semantics: NULL matches no comparison, LIKE is case-sensitive. */
function matches(cell: Cell, filter: Filter, dataType: string): boolean {
  if (filter.op === "IS NULL") return cell === null;
  if (filter.op === "IS NOT NULL") return cell !== null;
  if (cell === null) return false;
  if (filter.op === "LIKE") return likeRegex(filter.value).test(String(cell));
  if (filter.op === "NOT LIKE") return !likeRegex(filter.value).test(String(cell));
  const kind = columnKind(dataType);
  const text = filter.value.trim();
  const value: Cell = kind === "number" ? Number(text) : kind === "date" && text.length === 10 ? `${text} 00:00:00` : text;
  const order = compare(cell, value, kind);
  switch (filter.op) {
    case "=": return order === 0;
    case "<>": return order !== 0;
    case ">": return order > 0;
    case ">=": return order >= 0;
    case "<": return order < 0;
    case "<=": return order <= 0;
  }
}

interface Output {
  column: string;
  name: string;
  /** NVL's second argument. */
  fallback: string | null;
}

function selectList(list: string, columns: string[]): Output[] {
  if (list.trim() === "*") return columns.map((c) => ({ column: c, name: c, fallback: null }));
  return list.split(/,(?![^(]*\))/).map((item) => {
    const match = new RegExp(String.raw`^(?:(${NAME})|NVL\s*\(\s*(${NAME})\s*,\s*(${LITERAL})\s*\))(?:\s+(?:AS\s+)?([A-Za-z_][\w$#]*))?$`, "i").exec(item.trim());
    if (!match) return fail("query", `ORA-00904: "${item.trim()}": 标识符无效`);
    const column = bare(match[1] ?? match[2]);
    if (!columns.includes(column)) fail("query", `ORA-00904: "${column}": 标识符无效`);
    return { column, name: (match[4] ?? (match[1] ? column : `NVL(${column},${match[3]})`)).toUpperCase(), fallback: match[3] ? unquote(match[3]) : null };
  });
}

/** One statement's result, as the driver answers `executeQuery`. */
interface Answer {
  columns: { name: string; dataType: string }[];
  rows: Value[][];
  truncated: boolean;
}

type Tables = Record<string, Cell[][]>;

const copy = (tables: Tables): Tables => Object.fromEntries(Object.entries(tables).map(([k, rows]) => [k, rows.map((r) => [...r])]));

const normalize = (sql: string) =>
  sql
    .replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ")
    .replace(/"/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/;$/, "");

function tableOf(name: string, defaultSchema: string) {
  const [schema, table] = name.includes(".") ? name.toUpperCase().split(".") : [defaultSchema, name.toUpperCase()];
  const key = `${schema}.${table}`;
  const columns = COLUMNS[key];
  if (!columns) return fail("query", "ORA-00942: 表或视图不存在");
  return { key, columns, names: columns.map((c) => c.name) };
}

/** A literal as the sample rows hold it: DATE / TIMESTAMP literals as their text, dates at midnight. */
function cellOf(literal: string, dataType: string): Cell {
  const text = literal.trim().replace(/^(?:DATE|TIMESTAMP) '/i, "'");
  if (/^NULL$/i.test(text)) return null;
  const value = text.startsWith("'") ? unquote(text) : text;
  if (columnKind(dataType) === "number") {
    if (!/^-?\d+(\.\d+)?$/.test(value.trim())) return fail("query", "ORA-01722: 无效数字");
    return Number(value);
  }
  if (columnKind(dataType) === "date" && value.length === 10) return `${value} 00:00:00`;
  return value;
}

function rowsWhere(where: string | undefined, columns: ColumnInfo[]): (row: Cell[]) => boolean {
  const names = columns.map((c) => c.name);
  const clean = (where ?? "").replace(/\(([^()']*)\)/g, "$1").replace(/\b(?:DATE|TIMESTAMP) '/gi, "'");
  const filters = clean ? parseConditions(clean) : [];
  if (!filters) return fail("query", "ORA-00920: 关系运算符无效");
  const unknown = filters.find((f) => !names.includes(f.column));
  if (unknown) return fail("query", `ORA-00904: "${unknown.column}": 标识符无效`);
  return (row) => filters.every((f) => matches(row[names.indexOf(f.column)], f, columns[names.indexOf(f.column)].dataType));
}

/** Splits `a, 'b, c', d` at the commas outside quotes. */
const listOf = (text: string) => text.match(/(?:'(?:[^']|'')*'|[^,])+/g)?.map((p) => p.trim()) ?? [];

/** INSERT, UPDATE or DELETE on `tables` (changed in place); the rows it changed. */
function change(sql: string, defaultSchema: string, tables: Tables): number {
  const text = normalize(sql);
  // INSERT ALL: every row or none, as one statement.
  const all = /^INSERT ALL (.+) SELECT 1 FROM DUAL$/i.exec(text);
  if (all) {
    const work = { ...tables };
    const rows = all[1].split(/ (?=INTO \S+ \()/i).map((into) => change(`INSERT ${into.trim()}`, defaultSchema, work));
    Object.assign(tables, work);
    return rows.reduce((a, b) => a + b, 0);
  }
  let match = new RegExp(String.raw`^INSERT INTO (${NAME}) \((.+?)\) VALUES \((.+)\)$`, "i").exec(text);
  if (match) {
    const t = tableOf(match[1], defaultSchema);
    const names = listOf(match[2]).map(bare);
    const values = listOf(match[3]);
    if (names.length !== values.length) return fail("query", "ORA-00913: 值过多");
    // Columns left out take their default (SYSDATE as a fixed day).
    const row: Cell[] = t.columns.map((c) =>
      c.defaultValue == null ? null : cellOf(/^SYSDATE$/i.test(c.defaultValue.trim()) ? "'2026-01-01 00:00:00'" : c.defaultValue.trim(), c.dataType),
    );
    names.forEach((name, i) => {
      const at = t.names.indexOf(name);
      if (at < 0) fail("query", `ORA-00904: "${name}": 标识符无效`);
      row[at] = cellOf(values[i], t.columns[at].dataType);
    });
    const missing = t.columns.find((c, i) => !c.nullable && row[i] === null);
    if (missing) return fail("query", `ORA-01400: 无法将 NULL 插入 ("${t.key.replace(".", '"."')}"."${missing.name}")`);
    const key = t.columns.map((c, i) => (c.primaryKey ? i : -1)).filter((i) => i >= 0);
    if (key.length && (tables[t.key] ?? []).some((r) => key.every((i) => r[i] === row[i])))
      return fail("query", `ORA-00001: 违反唯一约束条件 (${t.key}_PK)`);
    tables[t.key] = [...(tables[t.key] ?? []), row];
    return 1;
  }
  match = new RegExp(String.raw`^UPDATE (${NAME}) SET (.+?)(?: WHERE (.+))?$`, "i").exec(text);
  if (match) {
    const t = tableOf(match[1], defaultSchema);
    const sets = listOf(match[2]).map((part) => {
      const [name, value] = part.split(/\s*=\s*(.*)/s);
      const at = t.names.indexOf(bare(name));
      if (at < 0) fail("query", `ORA-00904: "${bare(name)}": 标识符无效`);
      return { at, value: cellOf(value, t.columns[at].dataType) };
    });
    const hit = rowsWhere(match[3], t.columns);
    let n = 0;
    tables[t.key] = (tables[t.key] ?? []).map((row) => {
      if (!hit(row)) return row;
      n++;
      const next = [...row];
      for (const { at, value } of sets) next[at] = value;
      return next;
    });
    return n;
  }
  match = new RegExp(String.raw`^DELETE FROM (${NAME})(?: WHERE (.+))?$`, "i").exec(text);
  if (match) {
    const t = tableOf(match[1], defaultSchema);
    const hit = rowsWhere(match[2], t.columns);
    const before = tables[t.key] ?? [];
    tables[t.key] = before.filter((row) => !hit(row));
    return before.length - tables[t.key].length;
  }
  return fail("query", "ORA-01031: 权限不足");
}

function run(sql: string, defaultSchema: string, maxRows: number, tables: Tables = ROWS): Answer {
  const text = normalize(sql);
  if (!/^SELECT\b/i.test(text)) return fail("query", "ORA-01031: 权限不足");
  // A query tab's total: COUNT(*) over the statement.
  const counted = /^SELECT COUNT\(\*\) FROM \((.+)\)$/i.exec(text);
  if (counted) {
    const rows: number = run(counted[1], defaultSchema, Number.MAX_SAFE_INTEGER, tables).rows.length;
    return { columns: [{ name: "COUNT(*)", dataType: "NUMBER" }], rows: [[toValue(rows)]], truncated: false };
  }
  const match = new RegExp(
    String.raw`^SELECT (.+?) FROM (${NAME})(?: (?:AS )?(?!WHERE\b|ORDER\b|FETCH\b|OFFSET\b)([A-Za-z_][\w$#]*))?(?: WHERE (.+?))?(?: ORDER BY (${NAME})(?: (ASC|DESC))?)?(?: OFFSET (\d+) ROWS?)?(?: FETCH (?:FIRST|NEXT) (\d+) ROWS? ONLY)?$`,
    "i",
  ).exec(text);
  if (!match) return fail("query", "ORA-00933: SQL 命令未正确结束");

  const [schema, table] = match[2].includes(".") ? match[2].toUpperCase().split(".") : [defaultSchema, match[2].toUpperCase()];
  const columns = COLUMNS[`${schema}.${table}`];
  if (!columns) return fail("query", "ORA-00942: 表或视图不存在");
  const names = columns.map((c) => c.name);

  // The data view puts a typed WHERE in parentheses when it joins conditions.
  const where = (match[4] ?? "").replace(/\(([^()']*)\)/g, "$1").replace(/\b(?:DATE|TIMESTAMP) '/gi, "'");
  const filters = where ? parseConditions(where) : [];
  if (!filters) return fail("query", "ORA-00920: 关系运算符无效");
  const unknown = filters.find((f) => !names.includes(f.column));
  if (unknown) return fail("query", `ORA-00904: "${unknown.column}": 标识符无效`);

  let rows = tables[`${schema}.${table}`] ?? [];
  for (const filter of filters) {
    const i = names.indexOf(filter.column);
    rows = rows.filter((row) => matches(row[i], filter, columns[i].dataType));
  }
  if (/^COUNT\(\*\)$/i.test(match[1].trim())) {
    return { columns: [{ name: "COUNT(*)", dataType: "NUMBER" }], rows: [[{ type: "int", value: rows.length }]], truncated: false };
  }
  const outputs = selectList(match[1], names);
  // ROWID: the order rows are kept in.
  if (match[5] && bare(match[5]) !== "ROWID") {
    const i = names.indexOf(bare(match[5]));
    if (i < 0) fail("query", `ORA-00904: "${bare(match[5])}": 标识符无效`);
    const descending = (match[6] ?? "").toUpperCase() === "DESC";
    const kind = columnKind(columns[i].dataType);
    rows = [...rows].sort((a, b) => {
      if (a[i] === null || b[i] === null) return a[i] === b[i] ? 0 : (a[i] === null ? 1 : -1) * (descending ? -1 : 1);
      return compare(a[i], b[i], kind) * (descending ? -1 : 1);
    });
  }
  const offset = Number(match[7] ?? 0);
  const fetched = rows.slice(offset, match[8] ? offset + Number(match[8]) : undefined);
  const indices = outputs.map((o) => names.indexOf(o.column));
  return {
    columns: outputs.map((o, i) => ({ name: o.name, dataType: columns[indices[i]].dataType })),
    rows: fetched.slice(0, maxRows).map((row) =>
      outputs.map((o, i) => {
        const cell = row[indices[i]];
        return cell === null && o.fallback !== null ? toValue(columns[indices[i]].dataType.startsWith("NUMBER") ? Number(o.fallback) : o.fallback) : toValue(cell);
      }),
    ),
    truncated: fetched.length > maxRows,
  };
}

const CONNECTIONS = [
  { id: "c-hr", name: "HR", config: { kind: "oracle", host: "localhost", port: 1521, serviceName: "FREEPDB1", user: "hr" } },
  { id: "c-sales", name: "Sales", config: { kind: "oracle", host: "db.internal", port: 1521, serviceName: "SALES", user: "sales" } },
];

/**
 * The files the stand-in dialogs see: `open` is the path the open dialog
 * picks next, `saveAs` the path the save dialog gives next (`null`: the user
 * cancels), `exported` what was exported. Reset it in each test that uses it.
 */
export const sampleDisk = {
  files: {} as Record<string, string>,
  open: null as string | null,
  saveAs: null as string | null,
  exported: [] as { format: string; name: string; data: { columns: string[]; rows: unknown[][] } }[],
  /** Exports written a part at a time: CSV files and sheets by name, their rows. */
  parts: {} as Record<string, unknown[][]>,
  /** The CSV or Excel file the import dialog picks next (`null`: cancelled): its sheets by name. */
  importFile: null as { name: string; sheets: Record<string, (string | null)[][]> } | null,
  reset() {
    this.importFile = null;
    this.files = {};
    this.open = null;
    this.saveAs = null;
    this.exported = [];
    this.parts = {};
  },
};

const baseName = (path: string) => path.split("/").pop() ?? path;

/** The sample's foreign keys: a table and the tables it points to. */
const REFERENCES: Record<string, string[]> = {
  "HR.EMPLOYEES": ["DEPARTMENTS", "JOBS", "EMPLOYEES"],
  "HR.DEPARTMENTS": ["LOCATIONS"],
  "HR.LOCATIONS": ["COUNTRIES"],
  "HR.COUNTRIES": ["REGIONS"],
};

/** The vault (saved connections and passwords, in memory) and the database. */
export function sampleDatabase(saved: unknown[] = CONNECTIONS): Record<string, (...args: any[]) => unknown> {
  let list = saved;
  const passwords: Record<string, string> = { "c-hr": "secret", "c-sales": "secret" };
  // The committed rows, and each session's: its user's schema, its commit mode, its open transaction.
  let committed: Tables = copy(ROWS);
  const sessions: Record<string, { schema: string; autoCommit: boolean; tx: Tables | null }> = {};
  const schemaOf = (session: string) => sessions[session]?.schema ?? "HR";
  const seen = (session: string) => sessions[session]?.tx ?? committed;
  let next = 1;
  let queries = 1;
  const history: { id: number; sql: string }[] = [];
  const sinks: Record<string, { format: string; part: string | null }> = {};
  const imports: Record<string, (string | null)[][]> = {};
  const importOpened = (path: string, name: string, sheets: Record<string, (string | null)[][]>, sheet: string) => {
    const id = `import-${next++}`;
    const rows = sheets[sheet];
    imports[id] = rows;
    const many = Object.keys(sheets).length > 1 || name.endsWith(".xlsx");
    return JSON.stringify({
      id,
      path,
      name,
      sheets: many ? Object.keys(sheets) : [],
      sheet: many ? sheet : "",
      rowCount: rows.length,
      columnCount: Math.max(0, ...rows.map((r) => r.length)),
      preview: rows.slice(0, 20),
    });
  };
  return {
    "Vault.listConnections": () => JSON.stringify(list),
    "Vault.saveConnections": (json: string) => {
      list = JSON.parse(json);
      return "null";
    },
    "Vault.setPassword": (id: string, password: string) => {
      passwords[id] = password;
      return "null";
    },
    "Vault.hasPassword": (id: string) => JSON.stringify(id in passwords),
    "Vault.deletePassword": (id: string) => {
      delete passwords[id];
      return "null";
    },
    "Vault.addHistory": (json: string) => {
      history.unshift({ ...JSON.parse(json), id: history.length + 1 });
      return "null";
    },
    "Vault.listHistory": (search: string, limit: number) =>
      JSON.stringify(history.filter((e) => e.sql.toLowerCase().includes(search.toLowerCase())).slice(0, limit)),
    "Vault.clearHistory": () => {
      history.length = 0;
      return "null";
    },
    "Files.openImport": () => {
      const f = sampleDisk.importFile;
      if (!f) return "null";
      return importOpened(`/in/${f.name}`, f.name, f.sheets, Object.keys(f.sheets)[0]);
    },
    "Files.readImport": (path: string, sheet: string) => importOpened(path, baseName(path), sampleDisk.importFile!.sheets, sheet),
    "Files.importRows": (id: string, from: number, count: number) => JSON.stringify(imports[id].slice(from, from + count)),
    "Files.closeImport": (id: string) => {
      delete imports[id];
      return "null";
    },
    "Files.beginExport": (format: string, _name: string, folder: boolean) => {
      const to = sampleDisk.saveAs;
      if (!to) return "null";
      sinks[to] = { format, part: null };
      if (format === "sql") sampleDisk.files[to] = "";
      return JSON.stringify({ id: to, path: to, name: baseName(to), folder });
    },
    "Files.writePart": (id: string, name: string, columns: string) => {
      sinks[id].part = name;
      sampleDisk.parts[name] = [JSON.parse(columns)];
      return "null";
    },
    "Files.writeRows": (id: string, rows: string) => {
      sampleDisk.parts[sinks[id].part!].push(...JSON.parse(rows));
      return "null";
    },
    "Files.writeText": (id: string, text: string) => {
      sampleDisk.files[id] += text;
      return "null";
    },
    "Files.finishExport": (id: string) => {
      const files = sinks[id].format === "csv" ? Object.keys(sampleDisk.parts).length : 1;
      delete sinks[id];
      return JSON.stringify({ path: id, name: baseName(id), files });
    },
    "Files.abortExport": (id: string) => {
      delete sinks[id];
      delete sampleDisk.files[id];
      return "null";
    },
    "Database.listObjects": (_session: string, schema: string) => {
      const found = SCHEMAS[schema];
      if (!found) return "[]";
      return JSON.stringify([
        ...found.tables.map((name) => ({ kind: "TABLE", name, references: REFERENCES[`${schema}.${name}`] ?? [] })),
        ...found.views.map((name) => ({ kind: "VIEW", name, references: [] })),
        ...(schema === "HR" ? [{ kind: "SEQUENCE", name: "EMPLOYEES_SEQ", references: [] }, { kind: "PROCEDURE", name: "ADD_JOB_HISTORY", references: [] }] : []),
      ]);
    },
    "Database.exportDdl": (_session: string, schema: string, kind: string, name: string) => {
      if (kind === "PROCEDURE") {
        return JSON.stringify({ ddl: `CREATE OR REPLACE PROCEDURE "${schema}"."${name}" AS\nBEGIN\n  NULL;\nEND;\n/`, foreignKeys: "" });
      }
      if (kind === "TABLE") {
        const columns = COLUMNS[`${schema}.${name}`] ?? [];
        const ddl = `CREATE TABLE "${schema}"."${name}" (\n${columns.map((c) => `  "${c.name}" ${c.dataType}`).join(",\n")}\n);`;
        const refs = REFERENCES[`${schema}.${name}`] ?? [];
        const foreignKeys = refs.map((r, i) => `ALTER TABLE "${schema}"."${name}" ADD CONSTRAINT "${name}_FK${i + 1}" FOREIGN KEY ("X") REFERENCES "${schema}"."${r}" ("X");`).join("\n");
        return JSON.stringify({ ddl, foreignKeys });
      }
      return JSON.stringify({ ddl: `CREATE ${kind} "${schema}"."${name}";`, foreignKeys: "" });
    },
    "Files.openSql": () => {
      const path = sampleDisk.open;
      return path == null ? "null" : JSON.stringify({ path, name: baseName(path), text: sampleDisk.files[path] ?? "" });
    },
    "Files.saveSql": (path: string, _name: string, text: string) => {
      const to = path || sampleDisk.saveAs;
      if (!to) return "null";
      sampleDisk.files[to] = text;
      return JSON.stringify({ path: to, name: baseName(to) });
    },
    "Files.exportRows": (format: string, name: string, data: string) => {
      if (!sampleDisk.saveAs) return "null";
      sampleDisk.exported.push({ format, name, data: JSON.parse(data) });
      return JSON.stringify({ path: sampleDisk.saveAs, name: baseName(sampleDisk.saveAs) });
    },
    "Database.connectSaved": (config: string, id: string) => {
      if (passwords[id] !== "secret") return fail("authenticationFailed", "");
      const session = `oracle-${next++}`;
      sessions[session] = { schema: (JSON.parse(config) as { user: string }).user.toUpperCase(), autoCommit: true, tx: null };
      return JSON.stringify({ id: session, kind: "oracle", serverVersion: "Oracle Database 19c" });
    },
    "Database.disconnect": (session: string) => {
      delete sessions[session];
      return "null";
    },
    "Database.setAutoCommit": (session: string, on: boolean) => {
      if (on && sessions[session].tx) committed = sessions[session].tx!;
      sessions[session] = { ...sessions[session], autoCommit: on, tx: on ? null : sessions[session].tx };
      return "null";
    },
    "Database.commit": (session: string) => {
      if (sessions[session].tx) committed = sessions[session].tx!;
      sessions[session].tx = null;
      return "null";
    },
    "Database.rollback": (session: string) => {
      sessions[session].tx = null;
      return "null";
    },
    "Database.listSchemas": () => JSON.stringify(Object.keys(SCHEMAS).map((name) => ({ name }))),
    "Database.listTables": (_c: string, schema: string) =>
      JSON.stringify((SCHEMAS[schema]?.tables ?? []).map((name) => ({ schema, name, kind: "table" }))),
    "Database.listViews": (_c: string, schema: string) =>
      JSON.stringify((SCHEMAS[schema]?.views ?? []).map((name) => ({ schema, name, kind: "view" }))),
    "Database.describeTable": (_c: string, schema: string, table: string) => {
      const columns: ColumnInfo[] | undefined = COLUMNS[`${schema}.${table}`];
      if (!columns) return fail("query", "ORA-00942: 表或视图不存在");
      return JSON.stringify({ table: { schema, name: table, kind: SCHEMAS[schema]?.views.includes(table) ? "view" : "table" }, columns });
    },
    "Database.executeQuery": (session: string, json: string) => {
      const request = JSON.parse(json) as { sql: string; maxRows: number; allowMutation?: boolean };
      const started = Date.now();
      const state = sessions[session];
      const queryId = `q-${queries++}`;
      const keyword = normalize(request.sql).split(" ")[0].toUpperCase();
      if (keyword === "COMMIT" || keyword === "ROLLBACK") {
        if (keyword === "COMMIT" && state.tx) committed = state.tx;
        state.tx = null;
        return JSON.stringify({ queryId, columns: [], rows: [], rowsAffected: null, truncated: false, elapsedMs: 0, inTransaction: false });
      }
      if (keyword !== "SELECT") {
        if (!request.allowMutation) return fail("mutationNotConfirmed", "");
        // A working copy holds the transaction's changes until commit or rollback.
        const tables = state.autoCommit ? copy(committed) : (state.tx ??= copy(committed));
        const rowsAffected = change(request.sql, schemaOf(session), tables);
        if (state.autoCommit) committed = tables;
        return JSON.stringify({ queryId, columns: [], rows: [], rowsAffected, truncated: false, elapsedMs: 0, inTransaction: !!state.tx });
      }
      const result = run(request.sql, schemaOf(session), request.maxRows || 100000, seen(session));
      return JSON.stringify({ queryId, ...result, rowsAffected: null, elapsedMs: Date.now() - started, inTransaction: !!state.tx });
    },
  };
}
