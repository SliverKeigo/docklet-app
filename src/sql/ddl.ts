// Multi-dialect DDL for the table designer and Create Table wizard: column
// types, identifier quoting, and ALTER / CREATE TABLE statement generation.
import type { ColumnInfo, DatabaseKind } from "../types/database";
import { quoteSqlString } from "./literals";

export interface ColumnDraft {
  name: string;
  type: string;
  /** Character or byte length, for types sized by length. */
  length: string;
  /** NUMBER's precision, or TIMESTAMP's fractional seconds. */
  precision: string;
  scale: string;
  nullable: boolean;
  /** A SQL expression (`0`, `SYSDATE`, `'N'`), or empty for none. */
  defaultValue: string;
  /** `COMMENT ON COLUMN`; empty for none. */
  comment?: string;
}

export interface OracleTypeSpec {
  name: string;
  group: string;
  size?: "length" | "precision" | "fraction";
  maxLength?: number;
  defaultLength?: string;
}

export const ORACLE_TYPES: OracleTypeSpec[] = [
  { name: "VARCHAR2", group: "字符", size: "length", maxLength: 4000, defaultLength: "100" },
  { name: "NVARCHAR2", group: "字符", size: "length", maxLength: 2000, defaultLength: "100" },
  { name: "CHAR", group: "字符", size: "length", maxLength: 2000, defaultLength: "1" },
  { name: "CLOB", group: "字符" },
  { name: "NUMBER", group: "数值", size: "precision" },
  { name: "INTEGER", group: "数值" },
  { name: "BINARY_DOUBLE", group: "数值" },
  { name: "DATE", group: "日期时间" },
  { name: "TIMESTAMP", group: "日期时间", size: "fraction" },
  { name: "BLOB", group: "二进制" },
  { name: "RAW", group: "二进制", size: "length", maxLength: 2000, defaultLength: "16" },
];

export const POSTGRES_TYPES: OracleTypeSpec[] = [
  { name: "VARCHAR", group: "字符", size: "length", maxLength: 10485760, defaultLength: "255" },
  { name: "TEXT", group: "字符" },
  { name: "CHAR", group: "字符", size: "length", maxLength: 10485760, defaultLength: "1" },
  { name: "INTEGER", group: "数值" },
  { name: "BIGINT", group: "数值" },
  { name: "SMALLINT", group: "数值" },
  { name: "NUMERIC", group: "数值", size: "precision" },
  { name: "DOUBLE PRECISION", group: "数值" },
  { name: "BOOLEAN", group: "布尔" },
  { name: "DATE", group: "日期时间" },
  { name: "TIMESTAMP", group: "日期时间", size: "fraction" },
  { name: "TIMESTAMPTZ", group: "日期时间", size: "fraction" },
  { name: "UUID", group: "其他" },
  { name: "JSONB", group: "其他" },
  { name: "BYTEA", group: "二进制" },
];

export const MYSQL_TYPES: OracleTypeSpec[] = [
  { name: "VARCHAR", group: "字符", size: "length", maxLength: 65535, defaultLength: "255" },
  { name: "CHAR", group: "字符", size: "length", maxLength: 255, defaultLength: "1" },
  { name: "TEXT", group: "字符" },
  { name: "MEDIUMTEXT", group: "字符" },
  { name: "INT", group: "数值" },
  { name: "BIGINT", group: "数值" },
  { name: "SMALLINT", group: "数值" },
  { name: "TINYINT", group: "数值" },
  { name: "DECIMAL", group: "数值", size: "precision" },
  { name: "DOUBLE", group: "数值" },
  { name: "BOOLEAN", group: "布尔" },
  { name: "DATE", group: "日期时间" },
  { name: "DATETIME", group: "日期时间", size: "fraction" },
  { name: "TIMESTAMP", group: "日期时间", size: "fraction" },
  { name: "JSON", group: "其他" },
  { name: "BLOB", group: "二进制" },
];

export const SQLITE_TYPES: OracleTypeSpec[] = [
  { name: "TEXT", group: "字符" },
  { name: "INTEGER", group: "数值" },
  { name: "REAL", group: "数值" },
  { name: "NUMERIC", group: "数值" },
  { name: "BLOB", group: "二进制" },
];

export const MSSQL_TYPES: OracleTypeSpec[] = [
  { name: "NVARCHAR", group: "字符", size: "length", maxLength: 4000, defaultLength: "100" },
  { name: "VARCHAR", group: "字符", size: "length", maxLength: 8000, defaultLength: "100" },
  { name: "NCHAR", group: "字符", size: "length", maxLength: 4000, defaultLength: "1" },
  { name: "CHAR", group: "字符", size: "length", maxLength: 8000, defaultLength: "1" },
  { name: "NVARCHAR(MAX)", group: "字符" },
  { name: "INT", group: "数值" },
  { name: "BIGINT", group: "数值" },
  { name: "SMALLINT", group: "数值" },
  { name: "TINYINT", group: "数值" },
  { name: "DECIMAL", group: "数值", size: "precision" },
  { name: "FLOAT", group: "数值" },
  { name: "MONEY", group: "数值" },
  { name: "BIT", group: "布尔" },
  { name: "DATE", group: "日期时间" },
  { name: "DATETIME2", group: "日期时间", size: "fraction" },
  { name: "DATETIMEOFFSET", group: "日期时间", size: "fraction" },
  { name: "UNIQUEIDENTIFIER", group: "其他" },
  { name: "VARBINARY", group: "二进制", size: "length", maxLength: 8000, defaultLength: "255" },
];

export function typesFor(dialect: DatabaseKind = "oracle"): OracleTypeSpec[] {
  switch (dialect) {
    case "postgres":
      return POSTGRES_TYPES;
    case "mysql":
      return MYSQL_TYPES;
    case "mssql":
      return MSSQL_TYPES;
    case "sqlite":
      return SQLITE_TYPES;
    default:
      return ORACLE_TYPES;
  }
}

export function typeSpec(name: string, dialect: DatabaseKind = "oracle"): OracleTypeSpec {
  return typesFor(dialect).find((t) => t.name === name) ?? { name, group: "" };
}

export function emptyDraft(dialect: DatabaseKind = "oracle"): ColumnDraft {
  const first = typesFor(dialect)[0];
  return {
    name: "",
    type: first.name,
    length: first.defaultLength ?? "",
    precision: "",
    scale: "",
    nullable: true,
    defaultValue: "",
    comment: "",
  };
}

// Oracle's reserved words: a column named one of them must be quoted.
const RESERVED = new Set(
  (
    "ACCESS ADD ALL ALTER AND ANY AS ASC AUDIT BETWEEN BY CHAR CHECK CLUSTER COLUMN COMMENT COMPRESS CONNECT " +
    "CREATE CURRENT DATE DECIMAL DEFAULT DELETE DESC DISTINCT DROP ELSE EXCLUSIVE EXISTS FILE FLOAT FOR FROM " +
    "GRANT GROUP HAVING IDENTIFIED IMMEDIATE IN INCREMENT INDEX INITIAL INSERT INTEGER INTERSECT INTO IS LEVEL " +
    "LIKE LOCK LONG MAXEXTENTS MINUS MLSLABEL MODE MODIFY NOAUDIT NOCOMPRESS NOT NOWAIT NULL NUMBER OF OFFLINE " +
    "ON ONLINE OPTION OR ORDER PCTFREE PRIOR PUBLIC RAW RENAME RESOURCE REVOKE ROW ROWID ROWNUM ROWS SELECT " +
    "SESSION SET SHARE SIZE SMALLINT START SUCCESSFUL SYNONYM SYSDATE TABLE THEN TO TRIGGER UID UNION UNIQUE " +
    "UPDATE USER VALIDATE VALUES VARCHAR VARCHAR2 VIEW WHENEVER WHERE WITH"
  ).split(" "),
);

const SIMPLE = /^[A-Za-z][A-Za-z0-9_$#]*$/;

/** The name as Oracle stores it: unquoted names are upper-cased. */
export function storedName(name: string): string {
  const trimmed = name.trim();
  return SIMPLE.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

/** The name as DDL writes it: bare when Oracle allows, else quoted. */
export function identifier(name: string): string {
  const stored = storedName(name);
  return SIMPLE.test(stored) && !RESERVED.has(stored) ? stored : `"${stored.replace(/"/g, '""')}"`;
}

/** Quotes an identifier according to the database dialect (preserving case for non-Oracle). */
export function quoteIdentifier(name: string, kind: DatabaseKind = "oracle"): string {
  if (kind === "oracle") return identifier(name);
  const trimmed = name.trim();
  if (kind === "mysql") return `\`${trimmed.replace(/`/g, "``")}\``;
  if (kind === "mssql") return `[${trimmed.replace(/]/g, "]]")}]`;
  return `"${trimmed.replace(/"/g, '""')}"`;
}

/** Qualifies `table` with `schema` when `schema` is non-empty. */
export function qualifyTable(schema: string, table: string, kind: DatabaseKind = "oracle"): string {
  const quotedTable = quoteIdentifier(table, kind);
  return schema.trim() ? `${quoteIdentifier(schema, kind)}.${quotedTable}` : quotedTable;
}

export function columnType(draft: ColumnDraft, dialect: DatabaseKind = "oracle"): string {
  const spec = typeSpec(draft.type, dialect);
  const precision = draft.precision.trim();
  const scale = draft.scale.trim();
  switch (spec.size) {
    case "length":
      return `${spec.name}(${draft.length.trim()})`;
    case "precision":
      if (!precision) return spec.name;
      return scale ? `${spec.name}(${precision},${scale})` : `${spec.name}(${precision})`;
    case "fraction":
      return precision ? `${spec.name}(${precision})` : spec.name;
    default:
      return spec.name;
  }
}

export function columnDefinition(draft: ColumnDraft, dialect: DatabaseKind = "oracle"): string {
  const defaultValue = draft.defaultValue.trim();
  const comment = draft.comment?.trim() ?? "";
  return (
    `${quoteIdentifier(draft.name, dialect)} ${columnType(draft, dialect)}` +
    (defaultValue ? ` DEFAULT ${defaultValue}` : "") +
    (draft.nullable ? "" : " NOT NULL") +
    (dialect === "mysql" && comment ? ` COMMENT ${quoteSqlString(comment, dialect)}` : "")
  );
}

/** One statement adding every draft, so they apply together or not at all. */
export function addColumnSql(schema: string, table: string, drafts: ColumnDraft[], dialect: DatabaseKind = "oracle"): string {
  if (!drafts.length) return "";
  const target = qualifyTable(schema, table, dialect);
  if (dialect === "mssql") {
    return drafts.map((d) => `ALTER TABLE ${target} ADD ${columnDefinition(d, dialect)};`).join("\n");
  }
  if (dialect !== "oracle") {
    return drafts.map((d) => `ALTER TABLE ${target} ADD COLUMN ${columnDefinition(d, dialect)};`).join("\n");
  }
  if (drafts.length === 1) return `ALTER TABLE ${target} ADD (${columnDefinition(drafts[0], dialect)});`;
  return `ALTER TABLE ${target} ADD (\n${drafts.map((d) => `  ${columnDefinition(d, dialect)}`).join(",\n")}\n);`;
}

/** A CREATE TABLE rebuilt from the column list: no constraint names, indexes or storage. */
export function createTableSql(schema: string, table: string, columns: ColumnInfo[], kind: DatabaseKind = "oracle"): string {
  const lines = columns.map(
    (c) =>
      `  ${quoteIdentifier(c.name, kind)} ${c.dataType}` +
      (c.defaultValue ? ` DEFAULT ${c.defaultValue}` : "") +
      (c.nullable ? "" : " NOT NULL"),
  );
  const keys = columns.filter((c) => c.primaryKey).map((c) => quoteIdentifier(c.name, kind));
  if (keys.length) lines.push(`  PRIMARY KEY (${keys.join(", ")})`);
  return `CREATE TABLE ${qualifyTable(schema, table, kind)} (\n${lines.join(",\n")}\n);`;
}

export interface CreateColumnDraft extends ColumnDraft {
  primaryKey: boolean;
}

/** Builds CREATE TABLE (and dialect comments) from the Create Table wizard drafts. */
export function createTableStatements(
  schema: string,
  table: string,
  columns: CreateColumnDraft[],
  tableComment = "",
  dialect: DatabaseKind = "oracle",
): string[] {
  const target = qualifyTable(schema, table, dialect);
  const lines = columns.map((c) => `  ${columnDefinition(c, dialect)}`);
  const keys = columns.filter((c) => c.primaryKey).map((c) => quoteIdentifier(c.name, dialect));
  if (keys.length) lines.push(`  PRIMARY KEY (${keys.join(", ")})`);
  const comment = tableComment.trim();
  const suffix = dialect === "mysql" && comment ? ` COMMENT = ${quoteSqlString(comment, dialect)}` : "";
  const statements = [`CREATE TABLE ${target} (\n${lines.join(",\n")}\n)${suffix};`];
  if (dialect === "oracle" || dialect === "postgres") {
    if (comment) statements.push(`COMMENT ON TABLE ${target} IS ${quoteSqlString(comment, dialect)};`);
    for (const c of columns) {
      const colComment = c.comment?.trim();
      if (colComment) {
        statements.push(`COMMENT ON COLUMN ${target}.${quoteIdentifier(c.name, dialect)} IS ${quoteSqlString(colComment, dialect)};`);
      }
    }
  } else if (dialect === "mssql") {
    const schemaName = schema.trim() || "dbo";
    if (comment) {
      statements.push(
        `EXEC sp_addextendedproperty N'MS_Description', N'${comment.replace(/'/g, "''")}', N'SCHEMA', N'${schemaName.replace(/'/g, "''")}', N'TABLE', N'${table.trim().replace(/'/g, "''")}';`,
      );
    }
    for (const c of columns) {
      const colComment = c.comment?.trim();
      if (colComment) {
        statements.push(
          `EXEC sp_addextendedproperty N'MS_Description', N'${colComment.replace(/'/g, "''")}', N'SCHEMA', N'${schemaName.replace(/'/g, "''")}', N'TABLE', N'${table.trim().replace(/'/g, "''")}', N'COLUMN', N'${c.name.trim().replace(/'/g, "''")}';`,
        );
      }
    }
  }
  return statements;
}

export type DraftField = "name" | "length" | "precision" | "scale";

export interface DraftCheck {
  errors: Partial<Record<DraftField, string>>;
  /** Allowed, but likely to fail or surprise. */
  warnings: string[];
}

const isInt = (text: string) => /^-?\d+$/.test(text.trim());

export function validateDraft(draft: ColumnDraft, existingNames: string[], dialect: DatabaseKind = "oracle"): DraftCheck {
  const errors: DraftCheck["errors"] = {};
  const warnings: string[] = [];
  const name = draft.name.trim();
  const spec = typeSpec(draft.type, dialect);

  if (!name) errors.name = "请输入列名";
  else if (name.includes('"') || (dialect === "mysql" && name.includes("`"))) errors.name = "列名不能包含引号";
  else if (name.length > 128) errors.name = "列名最长 128 个字符";
  else if (
    existingNames.some((n) =>
      dialect === "oracle" ? storedName(n) === storedName(name) : n.trim().toLowerCase() === name.toLowerCase(),
    )
  ) {
    errors.name = "已存在同名列";
  }

  if (spec.size === "length") {
    const length = Number(draft.length);
    if (!isInt(draft.length) || length < 1 || length > (spec.maxLength ?? 4000)) {
      errors.length = `长度应为 1–${spec.maxLength ?? 4000}`;
    }
  }
  if (spec.size === "precision") {
    const precision = draft.precision.trim();
    const scale = draft.scale.trim();
    const maxPrecision = dialect === "mysql" ? 65 : dialect === "postgres" ? 1000 : 38;
    if (precision && (!isInt(precision) || Number(precision) < 1 || Number(precision) > maxPrecision)) {
      errors.precision = `精度应为 1–${maxPrecision}`;
    }
    if (scale) {
      const minScale = dialect === "mysql" || dialect === "mssql" ? 0 : -84;
      const maxScale = dialect === "mysql" ? Math.min(30, Number(precision) || 30) : dialect === "mssql" ? Math.min(38, Number(precision) || 38) : 127;
      if (!precision) errors.scale = "填写小数位前请先填写精度";
      else if (!isInt(scale) || Number(scale) < minScale || Number(scale) > maxScale) errors.scale = `小数位应为 ${minScale}–${maxScale}`;
    }
  }
  if (spec.size === "fraction") {
    const precision = draft.precision.trim();
    const maxFraction = dialect === "oracle" ? 9 : dialect === "mssql" ? 7 : 6;
    if (precision && (!isInt(precision) || Number(precision) < 0 || Number(precision) > maxFraction)) {
      errors.precision = `秒精度应为 0–${maxFraction}`;
    }
  }
  if (!draft.nullable && !draft.defaultValue.trim()) {
    warnings.push(
      dialect === "oracle"
        ? "表中已有数据时，不带默认值的 NOT NULL 列会被 Oracle 拒绝（ORA-01758）。"
        : "表中已有数据时，新增不带默认值的 NOT NULL 列可能会被数据库拒绝。",
    );
  }
  return { errors, warnings };
}

// --- Structure changes: what the table editor stages before applying ---

/** One staged change of a table's columns. `original` is the column as the database has it. */
export type StructureChange =
  | { kind: "add"; column: ColumnDraft }
  | { kind: "modify"; original: ColumnInfo; column: ColumnDraft }
  | { kind: "drop"; original: ColumnInfo };

/** A column as the editor's form holds it: its type split into its parts. */
export function draftOf(column: ColumnInfo, dialect: DatabaseKind = "oracle"): ColumnDraft {
  // Keep CHAR length semantics (`VARCHAR2(100 CHAR)`) and wildcard precision (`NUMBER(*,2)`) whole so edits never silently downgrade them.
  const trimmed = column.dataType.trim();
  const match = /^([A-Z_0-9 ]+?)\s*(?:\(\s*(\d+)\s*(?:BYTE)?\s*(?:,\s*(-?\d+)\s*)?\))?$/i.exec(trimmed);
  const base = match?.[1].trim().toUpperCase() ?? "";
  const spec = typesFor(dialect).find((t) => t.name === base);
  const fields = { name: column.name, nullable: column.nullable, defaultValue: column.defaultValue?.trim() ?? "", comment: column.comment ?? "" };
  if (!spec || !match) return { ...fields, type: trimmed, length: "", precision: "", scale: "" };
  const size = match[2] ?? "";
  if (spec.size === "length") return { ...fields, type: spec.name, length: size, precision: "", scale: "" };
  return { ...fields, type: spec.name, length: "", precision: size, scale: match[3] ?? "" };
}

const normalType = (type: string) => type.replace(/\(\s*(\d+)\s+BYTE\s*\)/gi, "($1)").replace(/\s+/g, "").toUpperCase();

/** What a modification changes, compared with the column as it is. */
export function modifiedParts(original: ColumnInfo, column: ColumnDraft, dialect: DatabaseKind = "oracle") {
  return {
    rename: dialect === "oracle" ? storedName(column.name) !== original.name : column.name.trim() !== original.name,
    type: normalType(columnType(column, dialect)) !== normalType(original.dataType),
    defaultValue: column.defaultValue.trim() !== (original.defaultValue?.trim() ?? ""),
    nullable: column.nullable !== original.nullable,
    comment: (column.comment ?? "").trim() !== (original.comment ?? "").trim(),
  };
}

/** Builds SQL Server extended-property upsert SQL for a column comment. */
export function mssqlColumnCommentSql(schema: string, table: string, column: string, comment: string): string {
  const s = (schema.trim() || "dbo").replace(/'/g, "''");
  const t = table.trim().replace(/'/g, "''");
  const c = column.trim().replace(/'/g, "''");
  const v = comment.trim().replace(/'/g, "''");
  return (
    `IF EXISTS (SELECT 1 FROM fn_listextendedproperty(N'MS_Description', N'SCHEMA', N'${s}', N'TABLE', N'${t}', N'COLUMN', N'${c}')) ` +
    `EXEC sp_updateextendedproperty N'MS_Description', N'${v}', N'SCHEMA', N'${s}', N'TABLE', N'${t}', N'COLUMN', N'${c}' ` +
    `ELSE EXEC sp_addextendedproperty N'MS_Description', N'${v}', N'SCHEMA', N'${s}', N'TABLE', N'${t}', N'COLUMN', N'${c}';`
  );
}

/** The statements of one change, in order, in the dialect of `dialect`. */
export function changeSql(schema: string, table: string, change: StructureChange, dialect: DatabaseKind = "oracle"): string[] {
  const target = qualifyTable(schema, table, dialect);
  const comment = (column: ColumnDraft) =>
    dialect === "mssql"
      ? mssqlColumnCommentSql(schema, table, column.name, column.comment ?? "")
      : `COMMENT ON COLUMN ${target}.${quoteIdentifier(column.name, dialect)} IS ${quoteSqlString((column.comment ?? "").trim(), dialect)};`;

  if (change.kind === "add") {
    if (dialect === "oracle") {
      const add = `ALTER TABLE ${target} ADD (${columnDefinition(change.column, dialect)});`;
      return change.column.comment?.trim() ? [add, comment(change.column)] : [add];
    }
    if (dialect === "mssql") {
      const add = `ALTER TABLE ${target} ADD ${columnDefinition(change.column, dialect)};`;
      return change.column.comment?.trim() ? [add, comment(change.column)] : [add];
    }
    const add = `ALTER TABLE ${target} ADD COLUMN ${columnDefinition(change.column, dialect)};`;
    return dialect === "postgres" && change.column.comment?.trim() ? [add, comment(change.column)] : [add];
  }
  if (change.kind === "drop") {
    return [`ALTER TABLE ${target} DROP COLUMN ${quoteIdentifier(change.original.name, dialect)};`];
  }

  const parts = modifiedParts(change.original, change.column, dialect);
  const statements: string[] = [];
  const oldCol = quoteIdentifier(change.original.name, dialect);
  const newCol = parts.rename ? quoteIdentifier(change.column.name, dialect) : oldCol;

  if (dialect === "oracle") {
    if (parts.rename) statements.push(`ALTER TABLE ${target} RENAME COLUMN ${oldCol} TO ${newCol};`);
    const clauses = [
      parts.type ? columnType(change.column, dialect) : "",
      parts.defaultValue ? `DEFAULT ${change.column.defaultValue.trim() || "NULL"}` : "",
      // Oracle refuses NULL or NOT NULL that does not change the column (ORA-01451, ORA-01442).
      parts.nullable ? (change.column.nullable ? "NULL" : "NOT NULL") : "",
    ].filter(Boolean);
    if (clauses.length) statements.push(`ALTER TABLE ${target} MODIFY (${newCol} ${clauses.join(" ")});`);
    if (parts.comment) statements.push(comment(change.column));
    return statements;
  }

  if (dialect === "postgres") {
    if (parts.rename) statements.push(`ALTER TABLE ${target} RENAME COLUMN ${oldCol} TO ${newCol};`);
    if (parts.type) statements.push(`ALTER TABLE ${target} ALTER COLUMN ${newCol} TYPE ${columnType(change.column, dialect)};`);
    if (parts.defaultValue) {
      const def = change.column.defaultValue.trim();
      statements.push(def ? `ALTER TABLE ${target} ALTER COLUMN ${newCol} SET DEFAULT ${def};` : `ALTER TABLE ${target} ALTER COLUMN ${newCol} DROP DEFAULT;`);
    }
    if (parts.nullable) {
      statements.push(`ALTER TABLE ${target} ALTER COLUMN ${newCol} ${change.column.nullable ? "DROP NOT NULL" : "SET NOT NULL"};`);
    }
    if (parts.comment) statements.push(comment(change.column));
    return statements;
  }

  if (dialect === "mysql") {
    if (parts.rename) {
      statements.push(`ALTER TABLE ${target} CHANGE COLUMN ${oldCol} ${columnDefinition(change.column, dialect)};`);
    } else if (parts.type || parts.defaultValue || parts.nullable || parts.comment) {
      statements.push(`ALTER TABLE ${target} MODIFY COLUMN ${columnDefinition(change.column, dialect)};`);
    }
    return statements;
  }

  if (dialect === "mssql") {
    if (parts.rename) {
      const fullCol = `${qualifyTable(schema, table, "mssql")}.${quoteIdentifier(change.original.name, "mssql")}`;
      statements.push(`EXEC sp_rename ${quoteSqlString(fullCol, "mssql")}, ${quoteSqlString(change.column.name.trim(), "mssql")}, 'COLUMN';`);
    }
    if (parts.type || parts.nullable) {
      statements.push(`ALTER TABLE ${target} ALTER COLUMN ${newCol} ${columnType(change.column, dialect)} ${change.column.nullable ? "NULL" : "NOT NULL"};`);
    }
    if (parts.defaultValue) {
      const colRaw = (parts.rename ? change.column.name : change.original.name).trim();
      const sEsc = (schema.trim() || "dbo").replace(/'/g, "''");
      const tEsc = table.trim().replace(/'/g, "''");
      const cEsc = colRaw.replace(/'/g, "''");
      const def = change.column.defaultValue.trim();
      const dropOld =
        `DECLARE @df sysname; ` +
        `SELECT @df = dc.name FROM sys.default_constraints dc ` +
        `JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id ` +
        `JOIN sys.tables t ON t.object_id = c.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id ` +
        `WHERE s.name = N'${sEsc}' AND t.name = N'${tEsc}' AND c.name = N'${cEsc}'; ` +
        `IF @df IS NOT NULL EXEC(N'ALTER TABLE ${target.replace(/'/g, "''")} DROP CONSTRAINT ' + QUOTENAME(@df));`;
      statements.push(dropOld);
      if (def) {
        statements.push(`ALTER TABLE ${target} ADD DEFAULT ${def} FOR ${newCol};`);
      }
    }
    if (parts.comment) {
      statements.push(mssqlColumnCommentSql(schema, table, parts.rename ? change.column.name : change.original.name, change.column.comment ?? ""));
    }
    return statements;
  }

  // SQLite supports RENAME COLUMN in place (3.25+); altering type/default/nullability requires table rebuild.
  if (parts.rename) statements.push(`ALTER TABLE ${target} RENAME COLUMN ${oldCol} TO ${newCol};`);
  return statements;
}

/** Every staged change as statements: drops last, so a renamed column is never dropped by its old name. */
export function orderedChanges(changes: StructureChange[]): StructureChange[] {
  const order = { modify: 0, add: 1, drop: 2 } as const;
  return [...changes].sort((a, b) => order[a.kind] - order[b.kind]);
}

export function structureSql(schema: string, table: string, changes: StructureChange[], dialect: DatabaseKind = "oracle"): string[] {
  return orderedChanges(changes).flatMap((c) => changeSql(schema, table, c, dialect));
}
