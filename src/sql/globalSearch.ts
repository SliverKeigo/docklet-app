// Multi-dialect Global Search SQL builders and result matchers:
// 1. Structure Search (tables, views, comments, columns, column comments, indexes, constraints)
// 2. Cross-Table Data Search (type-safe per-table SELECT with exact/fuzzy matching)
import type { ColumnInfo, DatabaseKind, QueryColumn, Value } from "../types/database";
import { cellText } from "../state/gridText";
import { qualifyTable, quoteIdentifier } from "./ddl";
import { isBinary } from "./edits";
import { DATE_LITERAL, NUMBER_LITERAL, quoteSqlString } from "./literals";
import { columnKind } from "./select";

export type StructureHitKind = "table" | "view" | "column" | "index" | "constraint";
export type DataMatchMode = "contains" | "exact";

export interface StructureHit {
  kind: StructureHitKind;
  schema: string;
  table: string;
  /** Column / index / constraint name; empty for table & view hits. */
  item: string;
  /** Table/column comment, index type, or human-readable constraint type. */
  detail: string;
  /** Column data type or index uniqueness. */
  extra: string;
}

export interface DataTableHit {
  schema: string;
  table: string;
  matchedRows: number;
  capped: boolean;
  matchedColumns: string[];
  sampleColumn: string;
  sampleValue: string;
  /** Exact SQL WHERE condition used to reopen this table filtered to the hits. */
  whereClause: string;
}

/** Escapes LIKE wildcards with `!` (avoids MySQL backslash double-escaping) and wraps in `%...%`. */
export function likeLiteral(keyword: string, dialect: DatabaseKind): string {
  let escaped = keyword.replace(/!/g, "!!").replace(/%/g, "!%").replace(/_/g, "!_");
  if (dialect === "mssql") escaped = escaped.replace(/\[/g, "![");
  return quoteSqlString(`%${escaped}%`, dialect);
}

function inList(values: string[], dialect: DatabaseKind): string {
  return values.map((v) => quoteSqlString(v, dialect)).join(", ");
}

/** Builds a single read-only catalog query that searches tables, views, comments, columns, indexes and constraints. */
export function buildStructureSearchSql(
  dialect: DatabaseKind,
  schemas: string[],
  keyword: string,
  limit = 300,
): string | null {
  const q = keyword.trim();
  if (!q) return null;
  const cap = Math.max(1, Math.min(1000, Math.trunc(limit)));
  const pat = likeLiteral(q, dialect);

  switch (dialect) {
    case "oracle": {
      const ownerWhere = schemas.length
        ? `IN (${inList(schemas, "oracle")})`
        : `NOT IN ('SYS','SYSTEM','OUTLN','DIP','DBSNMP','WMSYS','EXFSYS','CTXSYS','XDB','ANONYMOUS','MDSYS','OLAPSYS','ORDDATA','ORDSYS','SI_INFORMTN_SCHEMA','APEX_030200','APEX_040200','AUDSYS','GSMADMIN_INTERNAL','LBACSYS','OJVMSYS','REMOTE_SCHEDULER_AGENT')`;
      const like = `LIKE UPPER(${pat}) ESCAPE '!'`;
      return [
        "SELECT * FROM (",
        `  SELECT 'table' AS kind, t.OWNER AS schema_name, t.TABLE_NAME AS table_name, '' AS item_name, NVL(c.COMMENTS, '') AS detail, '' AS extra`,
        `  FROM ALL_TABLES t`,
        `  LEFT JOIN ALL_TAB_COMMENTS c ON c.OWNER = t.OWNER AND c.TABLE_NAME = t.TABLE_NAME`,
        `  WHERE t.OWNER ${ownerWhere} AND (UPPER(t.TABLE_NAME) ${like} OR UPPER(NVL(c.COMMENTS, '')) ${like})`,
        "  UNION ALL",
        `  SELECT 'view', v.OWNER, v.VIEW_NAME, '', NVL(c.COMMENTS, ''), ''`,
        `  FROM ALL_VIEWS v`,
        `  LEFT JOIN ALL_TAB_COMMENTS c ON c.OWNER = v.OWNER AND c.TABLE_NAME = v.VIEW_NAME`,
        `  WHERE v.OWNER ${ownerWhere} AND (UPPER(v.VIEW_NAME) ${like} OR UPPER(NVL(c.COMMENTS, '')) ${like})`,
        "  UNION ALL",
        `  SELECT 'column', col.OWNER, col.TABLE_NAME, col.COLUMN_NAME, NVL(cc.COMMENTS, ''), col.DATA_TYPE`,
        `  FROM ALL_TAB_COLUMNS col`,
        `  LEFT JOIN ALL_COL_COMMENTS cc ON cc.OWNER = col.OWNER AND cc.TABLE_NAME = col.TABLE_NAME AND cc.COLUMN_NAME = col.COLUMN_NAME`,
        `  WHERE col.OWNER ${ownerWhere} AND (UPPER(col.COLUMN_NAME) ${like} OR UPPER(NVL(cc.COMMENTS, '')) ${like})`,
        "  UNION ALL",
        `  SELECT 'index', i.OWNER, i.TABLE_NAME, i.INDEX_NAME, NVL(i.INDEX_TYPE, ''), NVL(i.UNIQUENESS, '')`,
        `  FROM ALL_INDEXES i`,
        `  WHERE i.OWNER ${ownerWhere} AND UPPER(i.INDEX_NAME) ${like}`,
        "  UNION ALL",
        `  SELECT 'constraint', con.OWNER, con.TABLE_NAME, con.CONSTRAINT_NAME, NVL(con.CONSTRAINT_TYPE, ''), ''`,
        `  FROM ALL_CONSTRAINTS con`,
        `  WHERE con.OWNER ${ownerWhere} AND UPPER(con.CONSTRAINT_NAME) ${like}`,
        `) WHERE ROWNUM <= ${cap}`,
      ].join("\n");
    }

    case "postgres": {
      const schemaCond = schemas.length
        ? `n.nspname IN (${inList(schemas, "postgres")})`
        : `n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND n.nspname NOT LIKE 'pg_temp_%'`;
      const idxSchemaCond = schemas.length
        ? `schemaname IN (${inList(schemas, "postgres")})`
        : `schemaname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')`;
      const like = `LIKE LOWER(${pat}) ESCAPE '!'`;
      return [
        "SELECT * FROM (",
        `  SELECT CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END AS kind, n.nspname AS schema_name, c.relname AS table_name, '' AS item_name, COALESCE(obj_description(c.oid, 'pg_class'), '') AS detail, '' AS extra`,
        `  FROM pg_catalog.pg_class c`,
        `  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`,
        `  WHERE c.relkind IN ('r', 'p', 'v', 'm') AND ${schemaCond} AND (LOWER(c.relname) ${like} OR LOWER(COALESCE(obj_description(c.oid, 'pg_class'), '')) ${like})`,
        "  UNION ALL",
        `  SELECT 'column', n.nspname, c.relname, a.attname, COALESCE(col_description(c.oid, a.attnum), ''), pg_catalog.format_type(a.atttypid, a.atttypmod)`,
        `  FROM pg_catalog.pg_attribute a`,
        `  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid`,
        `  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`,
        `  WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm') AND ${schemaCond} AND (LOWER(a.attname) ${like} OR LOWER(COALESCE(col_description(c.oid, a.attnum), '')) ${like})`,
        "  UNION ALL",
        `  SELECT 'index', schemaname, tablename, indexname, '', ''`,
        `  FROM pg_catalog.pg_indexes`,
        `  WHERE ${idxSchemaCond} AND LOWER(indexname) ${like}`,
        "  UNION ALL",
        `  SELECT 'constraint', n.nspname, c.relname, con.conname, con.contype::text, ''`,
        `  FROM pg_catalog.pg_constraint con`,
        `  JOIN pg_catalog.pg_class c ON c.oid = con.conrelid`,
        `  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace`,
        `  WHERE ${schemaCond} AND LOWER(con.conname) ${like}`,
        `) AS hits LIMIT ${cap}`,
      ].join("\n");
    }

    case "mysql": {
      const schemaCond = schemas.length
        ? `TABLE_SCHEMA IN (${inList(schemas, "mysql")})`
        : `TABLE_SCHEMA NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')`;
      const like = `LIKE LOWER(${pat}) ESCAPE '!'`;
      return [
        "SELECT * FROM (",
        `  SELECT CASE WHEN TABLE_TYPE = 'VIEW' THEN 'view' ELSE 'table' END AS kind, TABLE_SCHEMA AS schema_name, TABLE_NAME AS table_name, '' AS item_name, COALESCE(TABLE_COMMENT, '') AS detail, '' AS extra`,
        `  FROM information_schema.TABLES`,
        `  WHERE ${schemaCond} AND (LOWER(TABLE_NAME) ${like} OR LOWER(COALESCE(TABLE_COMMENT, '')) ${like})`,
        "  UNION ALL",
        `  SELECT 'column', TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COALESCE(COLUMN_COMMENT, ''), COALESCE(COLUMN_TYPE, DATA_TYPE)`,
        `  FROM information_schema.COLUMNS`,
        `  WHERE ${schemaCond} AND (LOWER(COLUMN_NAME) ${like} OR LOWER(COALESCE(COLUMN_COMMENT, '')) ${like})`,
        "  UNION ALL",
        `  SELECT DISTINCT 'index', TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, COALESCE(INDEX_TYPE, ''), CASE WHEN NON_UNIQUE = 0 THEN 'UNIQUE' ELSE 'NONUNIQUE' END`,
        `  FROM information_schema.STATISTICS`,
        `  WHERE ${schemaCond} AND LOWER(INDEX_NAME) ${like}`,
        "  UNION ALL",
        `  SELECT 'constraint', TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, COALESCE(CONSTRAINT_TYPE, ''), ''`,
        `  FROM information_schema.TABLE_CONSTRAINTS`,
        `  WHERE ${schemaCond} AND LOWER(CONSTRAINT_NAME) ${like}`,
        `) AS hits LIMIT ${cap}`,
      ].join("\n");
    }

    case "mssql": {
      const schemaCond = schemas.length
        ? `s.name IN (${inList(schemas, "mssql")})`
        : `s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')`;
      const like = `LIKE LOWER(${pat}) ESCAPE '!'`;
      return [
        `SELECT TOP (${cap}) * FROM (`,
        `  SELECT CASE WHEN o.type = 'V' THEN 'view' ELSE 'table' END AS kind, s.name AS schema_name, o.name AS table_name, '' AS item_name, ISNULL(CAST(ep.value AS NVARCHAR(4000)), '') AS detail, '' AS extra`,
        `  FROM sys.objects o`,
        `  JOIN sys.schemas s ON s.schema_id = o.schema_id`,
        `  LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = 'MS_Description'`,
        `  WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 AND ${schemaCond} AND (LOWER(o.name) ${like} OR LOWER(ISNULL(CAST(ep.value AS NVARCHAR(4000)), '')) ${like})`,
        "  UNION ALL",
        `  SELECT 'column', s.name, o.name, c.name, ISNULL(CAST(ep.value AS NVARCHAR(4000)), ''), UPPER(t.name)`,
        `  FROM sys.columns c`,
        `  JOIN sys.objects o ON o.object_id = c.object_id`,
        `  JOIN sys.schemas s ON s.schema_id = o.schema_id`,
        `  JOIN sys.types t ON t.user_type_id = c.user_type_id`,
        `  LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'`,
        `  WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 AND ${schemaCond} AND (LOWER(c.name) ${like} OR LOWER(ISNULL(CAST(ep.value AS NVARCHAR(4000)), '')) ${like})`,
        "  UNION ALL",
        `  SELECT 'index', s.name, o.name, i.name, ISNULL(i.type_desc, ''), CASE WHEN i.is_unique = 1 THEN 'UNIQUE' ELSE 'NONUNIQUE' END`,
        `  FROM sys.indexes i`,
        `  JOIN sys.objects o ON o.object_id = i.object_id`,
        `  JOIN sys.schemas s ON s.schema_id = o.schema_id`,
        `  WHERE o.type = 'U' AND i.index_id > 0 AND i.name IS NOT NULL AND ${schemaCond} AND LOWER(i.name) ${like}`,
        "  UNION ALL",
        `  SELECT 'constraint', s.name, p.name, c.name, RTRIM(c.type), ''`,
        `  FROM sys.objects c`,
        `  JOIN sys.objects p ON p.object_id = c.parent_object_id`,
        `  JOIN sys.schemas s ON s.schema_id = p.schema_id`,
        `  WHERE c.type IN ('PK', 'UQ', 'F', 'C') AND ${schemaCond} AND LOWER(c.name) ${like}`,
        `) AS hits`,
      ].join("\n");
    }

    case "sqlite": {
      const schema = schemas[0] || "main";
      const schemaLit = quoteSqlString(schema, "sqlite");
      const like = `LIKE LOWER(${pat}) ESCAPE '!'`;
      return [
        "SELECT * FROM (",
        `  SELECT CASE WHEN type = 'view' THEN 'view' ELSE 'table' END AS kind, ${schemaLit} AS schema_name, name AS table_name, '' AS item_name, '' AS detail, '' AS extra`,
        `  FROM sqlite_master`,
        `  WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND LOWER(name) ${like}`,
        "  UNION ALL",
        `  SELECT 'column', ${schemaLit}, m.name, p.name, '', COALESCE(p.type, '')`,
        `  FROM sqlite_master m JOIN pragma_table_info(m.name) p`,
        `  WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite_%' AND LOWER(p.name) ${like}`,
        "  UNION ALL",
        `  SELECT 'index', ${schemaLit}, tbl_name, name, '', ''`,
        `  FROM sqlite_master`,
        `  WHERE type = 'index' AND name NOT LIKE 'sqlite_%' AND LOWER(name) ${like}`,
        `) LIMIT ${cap}`,
      ].join("\n");
    }

    case "redis":
    case "mongodb":
      return null;
  }
}

const CONSTRAINT_TYPE_LABEL: Record<string, string> = {
  P: "主键",
  p: "主键",
  PK: "主键",
  "PRIMARY KEY": "主键",
  R: "外键",
  f: "外键",
  F: "外键",
  "FOREIGN KEY": "外键",
  U: "唯一约束",
  u: "唯一约束",
  UQ: "唯一约束",
  UNIQUE: "唯一约束",
  C: "检查约束",
  c: "检查约束",
  CHECK: "检查约束",
  x: "排他约束",
};

/** Parses raw catalog rows returned by `buildStructureSearchSql` into typed hits. */
export function parseStructureSearchRows(rows: Value[][]): StructureHit[] {
  const out: StructureHit[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const rawKind = cellText(row[0]).toLowerCase();
    const kind: StructureHitKind =
      rawKind === "view" || rawKind === "column" || rawKind === "index" || rawKind === "constraint" ? rawKind : "table";
    const schema = cellText(row[1]);
    const table = cellText(row[2]);
    const item = cellText(row[3]);
    let detail = cellText(row[4]);
    const extra = cellText(row[5]);
    if (!table) continue;
    if (kind === "constraint" && detail in CONSTRAINT_TYPE_LABEL) {
      detail = CONSTRAINT_TYPE_LABEL[detail];
    }
    const dedupKey = `${kind}|${schema}|${table}|${item}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({ kind, schema, table, item, detail, extra });
  }
  return out;
}

const ORACLE_UNSEARCHABLE = /^(LONG|XMLTYPE|SDO_|BFILE|BLOB|RAW)/i;
const ORACLE_CLOB = /^(CLOB|NCLOB)/i;
const DATE_PREFIX = /^\d{4}(-\d{2})?(-\d{2})?$/;

function predicateForColumn(
  column: ColumnInfo,
  keyword: string,
  matchMode: DataMatchMode,
  dialect: DatabaseKind,
  isNumeric: boolean,
  isDate: boolean,
  isDatePrefix: boolean,
): string | null {
  if (isBinary(column.dataType)) return null;
  if (dialect === "oracle" && ORACLE_UNSEARCHABLE.test(column.dataType)) return null;

  const qCol = quoteIdentifier(column.name, dialect);
  const kind = columnKind(column.dataType);

  if (kind === "number") {
    if (!isNumeric) return null;
    if (matchMode === "exact") return `${qCol} = ${keyword}`;
    const pat = likeLiteral(keyword, dialect);
    if (dialect === "oracle") return `TO_CHAR(${qCol}) LIKE ${pat} ESCAPE '!'`;
    if (dialect === "mysql") return `CAST(${qCol} AS CHAR) LIKE ${pat} ESCAPE '!'`;
    if (dialect === "mssql") return `CAST(${qCol} AS NVARCHAR(MAX)) LIKE ${pat} ESCAPE '!'`;
    return `CAST(${qCol} AS TEXT) LIKE ${pat} ESCAPE '!'`;
  }

  if (kind === "date") {
    if (matchMode === "exact") {
      if (!isDate) return null;
      if (dialect === "oracle") {
        return keyword.length === 10 ? `${qCol} = DATE '${keyword}'` : `${qCol} = TIMESTAMP '${keyword}'`;
      }
      return `${qCol} = ${quoteSqlString(keyword, dialect)}`;
    }
    if (!isDate && !isDatePrefix) return null;
    const pat = likeLiteral(keyword, dialect);
    if (dialect === "oracle") return `TO_CHAR(${qCol}, 'YYYY-MM-DD HH24:MI:SS') LIKE ${pat} ESCAPE '!'`;
    if (dialect === "mysql") return `CAST(${qCol} AS CHAR) LIKE ${pat} ESCAPE '!'`;
    if (dialect === "mssql") return `CONVERT(NVARCHAR(30), ${qCol}, 120) LIKE ${pat} ESCAPE '!'`;
    return `CAST(${qCol} AS TEXT) LIKE ${pat} ESCAPE '!'`;
  }

  // Text / JSON / UUID / Boolean / Enum columns
  if (matchMode === "exact") {
    if (dialect === "oracle" && ORACLE_CLOB.test(column.dataType)) {
      return `DBMS_LOB.COMPARE(${qCol}, ${quoteSqlString(keyword, "oracle")}) = 0`;
    }
    if (dialect === "postgres") {
      return `CAST(${qCol} AS TEXT) = ${quoteSqlString(keyword, "postgres")}`;
    }
    if (dialect === "mssql") {
      return `CAST(${qCol} AS NVARCHAR(MAX)) = ${quoteSqlString(keyword, "mssql")}`;
    }
    return `${qCol} = ${quoteSqlString(keyword, dialect)}`;
  }

  const pat = likeLiteral(keyword, dialect);
  if (dialect === "oracle") {
    if (ORACLE_CLOB.test(column.dataType)) {
      return `DBMS_LOB.INSTR(LOWER(${qCol}), LOWER(${quoteSqlString(keyword, "oracle")})) > 0`;
    }
    return `UPPER(${qCol}) LIKE UPPER(${pat}) ESCAPE '!'`;
  }
  if (dialect === "mysql") {
    return `LOWER(CAST(${qCol} AS CHAR)) LIKE LOWER(${pat}) ESCAPE '!'`;
  }
  if (dialect === "mssql") {
    return `LOWER(CAST(${qCol} AS NVARCHAR(MAX))) LIKE LOWER(${pat}) ESCAPE '!'`;
  }
  return `LOWER(CAST(${qCol} AS TEXT)) LIKE LOWER(${pat}) ESCAPE '!'`;
}

/**
 * Builds a single type-safe capped SELECT for searching `keyword` across compatible columns of one table.
 * Returns `null` when no columns in the table can validly match `keyword` (e.g. non-numeric text on an all-INT table).
 */
export function buildTableDataSearchSql(
  dialect: DatabaseKind,
  schema: string,
  table: string,
  columns: ColumnInfo[],
  keyword: string,
  matchMode: DataMatchMode,
  limit = 20,
): { sql: string; searchedColumns: ColumnInfo[]; whereClause: string } | null {
  const trimmed = keyword.trim();
  if (!trimmed || !columns.length) return null;

  const isNumeric = NUMBER_LITERAL.test(trimmed);
  const isDate = DATE_LITERAL.test(trimmed);
  const isDatePrefix = DATE_PREFIX.test(trimmed);

  const searchedColumns: ColumnInfo[] = [];
  const predicates: string[] = [];
  for (const col of columns) {
    const pred = predicateForColumn(col, trimmed, matchMode, dialect, isNumeric, isDate, isDatePrefix);
    if (pred) {
      searchedColumns.push(col);
      predicates.push(pred);
    }
  }
  if (!predicates.length) return null;

  const cap = Math.max(1, Math.min(200, Math.trunc(limit)));
  const whereClause = predicates.join(" OR ");
  const colList = searchedColumns.map((c) => quoteIdentifier(c.name, dialect)).join(", ");
  const target = qualifyTable(schema, table, dialect);
  const inner = `SELECT ${colList} FROM ${target} WHERE ${whereClause}`;
  const sql =
    dialect === "oracle"
      ? `SELECT * FROM (${inner}) WHERE ROWNUM <= ${cap}`
      : dialect === "mssql"
        ? `SELECT TOP (${cap}) ${colList} FROM ${target} WHERE ${whereClause}`
        : `${inner} LIMIT ${cap}`;
  return { sql, searchedColumns, whereClause };
}

/** Inspects rows returned by `buildTableDataSearchSql` to identify exact matched columns and a preview sample. */
export function summarizeDataSearchHits(
  schema: string,
  table: string,
  columns: QueryColumn[],
  rows: Value[][],
  keyword: string,
  matchMode: DataMatchMode,
  whereClause: string,
  limit = 20,
): DataTableHit | null {
  if (!rows.length) return null;
  const needle = keyword.trim().toLowerCase();
  const matchedColSet = new Set<string>();
  let sampleColumn = columns[0]?.name ?? "";
  let sampleValue = "";

  for (const row of rows) {
    for (let c = 0; c < columns.length; c++) {
      const v = row[c];
      if (!v || v.type === "null") continue;
      const text = cellText(v);
      const lower = text.toLowerCase();
      const matched = matchMode === "exact" ? lower === needle : lower.includes(needle);
      if (matched) {
        const colName = columns[c].name;
        matchedColSet.add(colName);
        if (!sampleValue) {
          sampleColumn = colName;
          sampleValue = text.length > 100 ? `${text.slice(0, 100)}…` : text;
        }
      }
    }
  }

  // Fallback sample if DB collation/formatting matched slightly differently than JS lowercase check.
  if (!sampleValue && rows[0]) {
    for (let c = 0; c < columns.length; c++) {
      const v = rows[0][c];
      if (v && v.type !== "null") {
        sampleColumn = columns[c].name;
        const text = cellText(v);
        sampleValue = text.length > 100 ? `${text.slice(0, 100)}…` : text;
        matchedColSet.add(sampleColumn);
        break;
      }
    }
  }

  return {
    schema,
    table,
    matchedRows: rows.length,
    capped: rows.length >= limit,
    matchedColumns: [...matchedColSet],
    sampleColumn,
    sampleValue,
    whereClause,
  };
}
