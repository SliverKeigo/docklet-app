// Five-dialect SQL template generator for sidebar table/view quick actions
// (SELECT with real columns & row cap, COUNT, INSERT, UPDATE, DELETE).
import type { ColumnInfo, DatabaseKind } from "../types/database";
import { qualifyTable, quoteIdentifier } from "./ddl";

export type SqlTemplateKind = "select" | "count" | "insert" | "update" | "delete";

export const SQL_TEMPLATE_LABELS: Record<SqlTemplateKind, string> = {
  select: "SELECT 查询模板（前 100 行）",
  count: "SELECT COUNT(*) 统计行数",
  insert: "INSERT 插入模板",
  update: "UPDATE 更新模板（带 WHERE）",
  delete: "DELETE 删除模板（带 WHERE）",
};

function placeholderFor(col: ColumnInfo, dialect: DatabaseKind): string {
  const up = col.dataType.trim().toUpperCase();
  const base = up.split("(")[0].trim();
  if (base === "BOOLEAN" || base === "BOOL") return dialect === "postgres" || dialect === "mysql" ? "TRUE" : "1";
  if (base === "BIT") return "1";
  if (base.includes("TIMESTAMP") || base.includes("DATETIME")) {
    return dialect === "oracle" ? "TIMESTAMP '2026-01-01 00:00:00'" : "'2026-01-01 00:00:00'";
  }
  if (base === "DATE") return dialect === "oracle" ? "DATE '2026-01-01'" : "'2026-01-01'";
  if (base === "TIME") return "'00:00:00'";
  if (base === "UNIQUEIDENTIFIER") return dialect === "mssql" ? "NEWID()" : "''";
  if (base === "VARBINARY" || base === "BINARY" || base === "IMAGE" || base === "BYTEA" || base === "BLOB" || base === "RAW") {
    return dialect === "mssql" ? "0x" : "''";
  }
  if (
    /^(?:TINY|SMALL|MEDIUM|BIG)?INT(?:EGER|\d+)?$/.test(base) ||
    base === "SERIAL" ||
    base === "BIGSERIAL" ||
    base === "SMALLSERIAL" ||
    base.startsWith("NUMBER") ||
    base.startsWith("NUMERIC") ||
    base.startsWith("DECIMAL") ||
    base.startsWith("FLOAT") ||
    base.startsWith("DOUBLE") ||
    base === "REAL" ||
    base === "MONEY" ||
    base === "SMALLMONEY"
  ) {
    return "0";
  }
  return dialect === "mssql" && base.startsWith("N") ? "N''" : "''";
}

function whereClause(columns: ColumnInfo[], dialect: DatabaseKind): string {
  const pks = columns.filter((c) => c.primaryKey);
  const keys = pks.length > 0 ? pks : columns.slice(0, 1);
  if (keys.length === 0) return "WHERE /* 请补充筛选条件 */ 1 = 0";
  return `WHERE ${keys.map((c) => `${quoteIdentifier(c.name, dialect)} = ${placeholderFor(c, dialect)}`).join("\n  AND ")}`;
}

/** Builds an editable, dialect-accurate SQL template for `schema.table`. */
export function buildTableSqlTemplate(
  kind: SqlTemplateKind,
  schema: string,
  table: string,
  columns: ColumnInfo[],
  dialect: DatabaseKind,
  limit = 100,
): string {
  const target = qualifyTable(schema, table, dialect);
  const q = (name: string) => quoteIdentifier(name, dialect);

  if (kind === "count") {
    return `SELECT COUNT(*) AS total_rows\nFROM ${target};`;
  }

  if (kind === "select") {
    const selectCols = columns.length > 0 ? columns.map((c) => `  ${q(c.name)}`).join(",\n") : "  *";
    if (dialect === "mssql") {
      return `SELECT TOP (${limit})\n${selectCols}\nFROM ${target};`;
    }
    if (dialect === "oracle") {
      return `SELECT\n${selectCols}\nFROM ${target}\nFETCH FIRST ${limit} ROWS ONLY;`;
    }
    return `SELECT\n${selectCols}\nFROM ${target}\nLIMIT ${limit};`;
  }

  if (kind === "insert") {
    if (columns.length === 0) {
      return `INSERT INTO ${target} (\n  /* 列名 */\n) VALUES (\n  /* 值 */\n);`;
    }
    const colLines = columns.map((c) => `  ${q(c.name)}`).join(",\n");
    const valLines = columns
      .map((c, idx) => {
        const comma = idx < columns.length - 1 ? "," : "";
        const req = c.nullable ? "可空" : "必填";
        return `  ${placeholderFor(c, dialect)}${comma} -- ${c.name} (${c.dataType || "ANY"}, ${req})`;
      })
      .join("\n");
    return `INSERT INTO ${target} (\n${colLines}\n) VALUES (\n${valLines}\n);`;
  }

  if (kind === "update") {
    const nonPk = columns.filter((c) => !c.primaryKey);
    const setCols = nonPk.length > 0 ? nonPk : columns;
    const setLines =
      setCols.length > 0
        ? setCols
            .map((c, idx) => {
              const comma = idx < setCols.length - 1 ? "," : "";
              return `  ${q(c.name)} = ${placeholderFor(c, dialect)}${comma} -- ${c.dataType || "ANY"}`;
            })
            .join("\n")
        : "  /* 列名 = 新值 */";
    return `UPDATE ${target}\nSET\n${setLines}\n${whereClause(columns, dialect)};`;
  }

  return `DELETE FROM ${target}\n${whereClause(columns, dialect)};`;
}
