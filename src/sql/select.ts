// Builds SELECT / COUNT queries for a table's data view: filters, sorting,
// and dialect-specific paging (Oracle, PostgreSQL, MySQL, SQLite).
import type { ColumnInfo, DatabaseKind } from "../types/database";
import { qualifyTable, quoteIdentifier } from "./ddl";
import { DATE_LITERAL, NUMBER_LITERAL, quoteSqlString } from "./literals";

export type FilterOp = "=" | "<>" | ">" | ">=" | "<" | "<=" | "LIKE" | "NOT LIKE" | "IS NULL" | "IS NOT NULL";

export const FILTER_OPS: { value: FilterOp; label: string }[] = [
  { value: "=", label: "等于" },
  { value: "<>", label: "不等于" },
  { value: ">", label: "大于" },
  { value: ">=", label: "大于等于" },
  { value: "<", label: "小于" },
  { value: "<=", label: "小于等于" },
  { value: "LIKE", label: "匹配" },
  { value: "NOT LIKE", label: "不匹配" },
  { value: "IS NULL", label: "为空" },
  { value: "IS NOT NULL", label: "不为空" },
];

export interface Filter {
  column: string;
  op: FilterOp;
  value: string;
}

export interface TableQuery {
  filters: Filter[];
  sort: { column: string; descending: boolean } | null;
  page: number;
  pageSize: number;
  where?: string;
}

export const PAGE_SIZES = [50, 100, 500];

export function defaultTableQuery(): TableQuery {
  return { filters: [], sort: null, page: 0, pageSize: 50 };
}

export function needsValue(op: FilterOp): boolean {
  return op !== "IS NULL" && op !== "IS NOT NULL";
}

export type ColumnKind = "number" | "date" | "text";

export function columnKind(dataType: string): ColumnKind {
  if (/^(NUMBER|INT|INTEGER|BIGINT|SMALLINT|TINYINT|MEDIUMINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC|MONEY|SMALLMONEY|BINARY_|SERIAL|BIGSERIAL)/i.test(dataType)) return "number";
  if (/^(DATE|DATETIME|SMALLDATETIME|DATETIMEOFFSET|TIMESTAMP|TIME)/i.test(dataType)) return "date";
  return "text";
}

export function validateFilter(filter: Filter, dataType: string): string | null {
  const value = filter.value.trim();
  if (!needsValue(filter.op) || !value || filter.op === "LIKE" || filter.op === "NOT LIKE") return null;
  const kind = columnKind(dataType);
  if (kind === "number" && !NUMBER_LITERAL.test(value)) return `${filter.column} 是数值列，请输入数字`;
  if (kind === "date" && !DATE_LITERAL.test(value)) return `${filter.column} 是日期列，请按 2005-01-31 或 2005-01-31 13:45:00 填写`;
  return null;
}

export function activeFilters(filters: Filter[]): Filter[] {
  return filters.filter((f) => !needsValue(f.op) || f.value.trim());
}

function literal(value: string, dataType: string, op: FilterOp, dialect: DatabaseKind = "oracle"): string {
  const trimmed = value.trim();
  const kind = columnKind(dataType);
  if (op !== "LIKE" && op !== "NOT LIKE") {
    if (kind === "number" && NUMBER_LITERAL.test(trimmed)) return trimmed;
    if (kind === "date" && DATE_LITERAL.test(trimmed)) {
      if (dialect === "oracle") return trimmed.length === 10 ? `DATE '${trimmed}'` : `TIMESTAMP '${trimmed}'`;
      return quoteSqlString(trimmed, dialect);
    }
  }
  return quoteSqlString(value, dialect);
}

function condition(filter: Filter, columns: ColumnInfo[], dialect: DatabaseKind = "oracle"): string {
  const column = quoteIdentifier(filter.column, dialect);
  if (!needsValue(filter.op)) return `${column} ${filter.op}`;
  const dataType = columns.find((c) => c.name === filter.column)?.dataType ?? "";
  return `${column} ${filter.op} ${literal(filter.value, dataType, filter.op, dialect)}`;
}

function fromWhere(schema: string, table: string, columns: ColumnInfo[], query: TableQuery, dialect: DatabaseKind = "oracle"): string[] {
  const lines = [`FROM ${qualifyTable(schema, table, dialect)}`];
  const parts = activeFilters(query.filters).map((f) => condition(f, columns, dialect));
  const where = query.where?.trim();
  // Newline before `)` prevents a trailing `--` line comment from swallowing the closing paren.
  if (where) parts.push(parts.length ? (where.includes("--") ? `(${where}\n)` : `(${where})`) : where);
  if (parts.length) lines.push(`WHERE ${parts.join("\n  AND ")}`);
  return lines;
}

export function buildCountSql(
  schema: string,
  table: string,
  columns: ColumnInfo[],
  query: TableQuery,
  dialect: DatabaseKind = "oracle",
): string {
  return ["SELECT COUNT(*)", ...fromWhere(schema, table, columns, query, dialect)].join("\n");
}

export function buildSelectSql(
  schema: string,
  table: string,
  columns: ColumnInfo[],
  query: TableQuery,
  paged = true,
  extra = 0,
  dialect: DatabaseKind = "oracle",
): string {
  const lines = ["SELECT *", ...fromWhere(schema, table, columns, query, dialect)];
  if (query.sort) lines.push(`ORDER BY ${quoteIdentifier(query.sort.column, dialect)} ${query.sort.descending ? "DESC" : "ASC"}`);
  if (paged) {
    const offset = Math.max(0, Math.trunc(query.page)) * Math.max(1, Math.trunc(query.pageSize));
    const limit = Math.max(1, Math.trunc(query.pageSize)) + Math.max(0, Math.trunc(extra));
    if (dialect === "mssql") {
      if (!query.sort) lines.push("ORDER BY (SELECT NULL)");
      lines.push(`OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`);
    } else if (dialect === "oracle") {
      lines.push(`OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`);
    } else {
      lines.push(`LIMIT ${limit} OFFSET ${offset}`);
    }
  }
  return lines.join("\n");
}
