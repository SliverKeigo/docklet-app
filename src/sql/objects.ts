// DDL for a table's other objects: indexes, constraints and foreign keys,
// triggers, comments, and the table itself (rename, truncate, drop,
// statistics). Text only; each statement ends in `;` and runs by itself.
import type { ConstraintKind, DatabaseKind } from "../types/database";
import { mssqlColumnCommentSql, qualifyTable, quoteIdentifier, storedName } from "./ddl";
import { quoteSqlString } from "./literals";

export const qualified = (schema: string, name: string, dialect: DatabaseKind = "oracle") => qualifyTable(schema, name, dialect);

export const literal = (text: string, dialect: DatabaseKind = "oracle") => quoteSqlString(text, dialect);

/** Why `name` cannot name a new object; null when it can. Empty is allowed when `optional`. */
export function nameError(name: string, optional = false): string | null {
  const trimmed = name.trim();
  if (!trimmed) return optional ? null : "请输入名称";
  if (trimmed.includes('"')) return "名称不能包含双引号";
  if (trimmed.length > 128) return "名称最长 128 个字符";
  return null;
}

export interface IndexDraft {
  name: string;
  unique: boolean;
  bitmap: boolean;
  columns: { name: string; descending: boolean; expression?: boolean }[];
}

export function createIndexSql(schema: string, table: string, draft: IndexDraft, dialect: DatabaseKind = "oracle"): string {
  const kind = draft.unique ? "UNIQUE " : dialect === "oracle" && draft.bitmap ? "BITMAP " : "";
  const keys = draft.columns
    .map((c) => `${c.expression ? c.name : quoteIdentifier(c.name, dialect)}${c.descending ? " DESC" : ""}`)
    .join(", ");
  if (dialect === "postgres" || dialect === "mysql" || dialect === "mssql") {
    return `CREATE ${kind}INDEX ${quoteIdentifier(draft.name, dialect)} ON ${qualified(schema, table, dialect)} (${keys});`;
  }
  if (dialect === "sqlite") {
    return `CREATE ${kind}INDEX ${qualified(schema, draft.name, dialect)} ON ${quoteIdentifier(table, dialect)} (${keys});`;
  }
  return `CREATE ${kind}INDEX ${qualified(schema, draft.name, dialect)} ON ${qualified(schema, table, dialect)} (${keys});`;
}

export const dropIndexSql = (schema: string, name: string, dialect: DatabaseKind = "oracle", table?: string) =>
  (dialect === "mysql" || dialect === "mssql") && table
    ? `DROP INDEX ${quoteIdentifier(name, dialect)} ON ${qualified(schema, table, dialect)};`
    : `DROP INDEX ${qualified(schema, name, dialect)};`;

export const rebuildIndexSql = (schema: string, name: string, dialect: DatabaseKind = "oracle", table?: string) => {
  if (dialect === "postgres" || dialect === "sqlite") {
    return dialect === "postgres"
      ? `REINDEX INDEX ${qualified(schema, name, dialect)};`
      : `REINDEX ${qualified(schema, name, dialect)};`;
  }
  if (dialect === "mssql" && table) {
    return `ALTER INDEX ${quoteIdentifier(name, dialect)} ON ${qualified(schema, table, dialect)} REBUILD;`;
  }
  return `ALTER INDEX ${qualified(schema, name, dialect)} REBUILD;`;
};

export type OnDelete = "NO ACTION" | "CASCADE" | "SET NULL";

export interface ConstraintDraft {
  kind: ConstraintKind;
  /** Empty: the database names it. */
  name: string;
  columns: string[];
  /** A check constraint's condition. */
  condition: string;
  /** A foreign key's target. */
  references: { schema: string; table: string; columns: string[]; onDelete: OnDelete } | null;
}

const columnList = (columns: string[], dialect: DatabaseKind = "oracle") => `(${columns.map((c) => quoteIdentifier(c, dialect)).join(", ")})`;

export function addConstraintSql(schema: string, table: string, draft: ConstraintDraft, dialect: DatabaseKind = "oracle"): string {
  const named = draft.name.trim() ? `CONSTRAINT ${quoteIdentifier(draft.name, dialect)} ` : "";
  let body: string;
  switch (draft.kind) {
    case "primaryKey":
      body = `PRIMARY KEY ${columnList(draft.columns, dialect)}`;
      break;
    case "unique":
      body = `UNIQUE ${columnList(draft.columns, dialect)}`;
      break;
    case "check":
      body = `CHECK (${draft.condition.trim()})`;
      break;
    case "foreignKey": {
      if (!draft.references) return "";
      const target = draft.references;
      const action = target.onDelete === "NO ACTION" ? "" : ` ON DELETE ${target.onDelete}`;
      body = `FOREIGN KEY ${columnList(draft.columns, dialect)} REFERENCES ${qualified(target.schema, target.table, dialect)} ${columnList(target.columns, dialect)}${action}`;
      break;
    }
  }
  return `ALTER TABLE ${qualified(schema, table, dialect)} ADD ${named}${body};`;
}

export function constraintErrors(draft: ConstraintDraft): string[] {
  const errors: string[] = [];
  const name = nameError(draft.name, true);
  if (name) errors.push(name);
  if (draft.kind === "check") {
    if (!draft.condition.trim()) errors.push("请输入检查条件");
  } else if (!draft.columns.length) errors.push("至少选择一列");
  if (draft.kind === "foreignKey") {
    const target = draft.references;
    if (!target?.table) errors.push("请选择被引用的表");
    else if (target.columns.length !== draft.columns.length) errors.push(`被引用的列要和本表的列一样多（现在是 ${target.columns.length} 对 ${draft.columns.length}）`);
  }
  return errors;
}

export const dropConstraintSql = (schema: string, table: string, name: string, dialect: DatabaseKind = "oracle", kind?: ConstraintKind) => {
  const target = qualified(schema, table, dialect);
  if (dialect === "mysql") {
    if (kind === "primaryKey") return `ALTER TABLE ${target} DROP PRIMARY KEY;`;
    if (kind === "foreignKey") return `ALTER TABLE ${target} DROP FOREIGN KEY ${quoteIdentifier(name, dialect)};`;
    if (kind === "unique") return `ALTER TABLE ${target} DROP INDEX ${quoteIdentifier(name, dialect)};`;
    return `ALTER TABLE ${target} DROP CHECK ${quoteIdentifier(name, dialect)};`;
  }
  return `ALTER TABLE ${target} DROP CONSTRAINT ${quoteIdentifier(name, dialect)};`;
};

export const constraintEnabledSql = (schema: string, table: string, name: string, enabled: boolean, dialect: DatabaseKind = "oracle") =>
  dialect === "mssql"
    ? `ALTER TABLE ${qualified(schema, table, dialect)} ${enabled ? "WITH CHECK CHECK" : "NOCHECK"} CONSTRAINT ${quoteIdentifier(name, dialect)};`
    : `ALTER TABLE ${qualified(schema, table, dialect)} ${enabled ? "ENABLE" : "DISABLE"} CONSTRAINT ${quoteIdentifier(name, dialect)};`;

export const triggerEnabledSql = (schema: string, name: string, enabled: boolean, dialect: DatabaseKind = "oracle", table?: string) =>
  dialect === "postgres" && table
    ? `ALTER TABLE ${qualified(schema, table, dialect)} ${enabled ? "ENABLE" : "DISABLE"} TRIGGER ${quoteIdentifier(name, dialect)};`
    : dialect === "mssql" && table
      ? `${enabled ? "ENABLE" : "DISABLE"} TRIGGER ${qualified(schema, name, dialect)} ON ${qualified(schema, table, dialect)};`
      : `ALTER TRIGGER ${qualified(schema, name, dialect)} ${enabled ? "ENABLE" : "DISABLE"};`;

export const dropTriggerSql = (schema: string, name: string, dialect: DatabaseKind = "oracle", table?: string) =>
  dialect === "postgres" && table
    ? `DROP TRIGGER ${quoteIdentifier(name, dialect)} ON ${qualified(schema, table, dialect)};`
    : `DROP TRIGGER ${qualified(schema, name, dialect)};`;

export const tableCommentSql = (schema: string, table: string, comment: string, dialect: DatabaseKind = "oracle") => {
  if (dialect === "mysql") {
    return `ALTER TABLE ${qualified(schema, table, dialect)} COMMENT = ${literal(comment.trim(), dialect)};`;
  }
  if (dialect === "mssql") {
    const s = (schema.trim() || "dbo").replace(/'/g, "''");
    const t = table.trim().replace(/'/g, "''");
    const c = comment.trim().replace(/'/g, "''");
    return (
      `IF EXISTS (SELECT 1 FROM fn_listextendedproperty(N'MS_Description', N'SCHEMA', N'${s}', N'TABLE', N'${t}', NULL, NULL)) ` +
      `EXEC sp_updateextendedproperty N'MS_Description', N'${c}', N'SCHEMA', N'${s}', N'TABLE', N'${t}' ` +
      `ELSE EXEC sp_addextendedproperty N'MS_Description', N'${c}', N'SCHEMA', N'${s}', N'TABLE', N'${t}';`
    );
  }
  return `COMMENT ON TABLE ${qualified(schema, table, dialect)} IS ${literal(comment.trim(), dialect)};`;
};

export const columnCommentSql = (schema: string, table: string, column: string, comment: string, dialect: DatabaseKind = "oracle") => {
  if (dialect === "mssql") return mssqlColumnCommentSql(schema, table, column, comment);
  return `COMMENT ON COLUMN ${qualified(schema, table, dialect)}.${quoteIdentifier(column, dialect)} IS ${literal(comment.trim(), dialect)};`;
};

export const renameTableSql = (schema: string, table: string, to: string, dialect: DatabaseKind = "oracle") =>
  dialect === "mysql"
    ? `RENAME TABLE ${qualified(schema, table, dialect)} TO ${qualified(schema, to, dialect)};`
    : dialect === "mssql"
      ? `EXEC sp_rename ${literal(qualified(schema, table, "mssql"), "mssql")}, ${literal(to.trim(), "mssql")};`
      : `ALTER TABLE ${qualified(schema, table, dialect)} RENAME TO ${quoteIdentifier(to, dialect)};`;

export const truncateTableSql = (schema: string, table: string, dialect: DatabaseKind = "oracle") =>
  dialect === "sqlite"
    ? `DELETE FROM ${qualified(schema, table, dialect)};`
    : `TRUNCATE TABLE ${qualified(schema, table, dialect)};`;

export const dropTableSql = (schema: string, table: string, view: boolean, dialect: DatabaseKind = "oracle") =>
  `DROP ${view ? "VIEW" : "TABLE"} ${qualified(schema, table, dialect)};`;

export const gatherStatsSql = (schema: string, table: string, dialect: DatabaseKind = "oracle") => {
  if (dialect === "postgres" || dialect === "sqlite") return `ANALYZE ${qualified(schema, table, dialect)};`;
  if (dialect === "mysql") return `ANALYZE TABLE ${qualified(schema, table, dialect)};`;
  if (dialect === "mssql") return `UPDATE STATISTICS ${qualified(schema, table, dialect)};`;
  return `BEGIN DBMS_STATS.GATHER_TABLE_STATS(ownname => ${literal(storedName(schema))}, tabname => ${literal(storedName(table))}); END;`;
};

export const CONSTRAINT_LABELS: Record<ConstraintKind, string> = {
  primaryKey: "主键",
  unique: "唯一",
  check: "检查",
  foreignKey: "外键",
};

export const ON_DELETE_LABELS: Record<string, string> = {
  "NO ACTION": "禁止删除（NO ACTION）",
  CASCADE: "级联删除（CASCADE）",
  "SET NULL": "置为 NULL（SET NULL）",
};

/** Bytes as people read them. */
export function sizeText(bytes: number | null): string {
  if (bytes == null) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit ? value.toFixed(value < 10 ? 2 : 1) : value} ${units[unit]}`;
}
