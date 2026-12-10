// Builds SELECT / COUNT queries for a table's data view: filters, sorting,
// and dialect-specific paging (Oracle, PostgreSQL, MySQL, SQLite).
import type { ColumnInfo, DatabaseKind } from "../types/database";
import { qualifyTable, quoteIdentifier } from "./ddl";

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
  /** A WHERE clause typed as SQL, ANDed with the conditions; empty for none. */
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
  if (/^(NUMBER|INT|INTEGER|BIGINT|SMALLINT|TINYINT|MEDIUMINT|FLOAT|DOUBLE|REAL|DECIMAL|NUMERIC|BINARY_|SERIAL|BIGSERIAL)/i.test(dataType)) return "number";
  if (/^(DATE|DATETIME|TIMESTAMP)/i.test(dataType)) return "date";
  return "text";
}

const NUMBER = /^-?\d+(\.\d+)?$/;
const DATE_TEXT = /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/;

/** Why a condition cannot run, or null. A condition without a value is skipped, not an error. */
export function validateFilter(filter: Filter, dataType: string): string | null {
  const value = filter.value.trim();
  if (!needsValue(filter.op) || !value || filter.op === "LIKE" || filter.op === "NOT LIKE") return null;
  const kind = columnKind(dataType);
  if (kind === "number" && !NUMBER.test(value)) return `${filter.column} 是数值列，请输入数字`;
  if (kind === "date" && !DATE_TEXT.test(value)) return `${filter.column} 是日期列，请按 2005-01-31 或 2005-01-31 13:45:00 填写`;
  return null;
}

/** The conditions that take part: complete ones only. */
export function activeFilters(filters: Filter[]): Filter[] {
  return filters.filter((f) => !needsValue(f.op) || f.value.trim());
}

function literal(value: string, dataType: string, op: FilterOp, dialect: DatabaseKind = "oracle"): string {
  const trimmed = value.trim();
  const kind = columnKind(dataType);
  if (op !== "LIKE" && op !== "NOT LIKE") {
    if (kind === "number" && NUMBER.test(trimmed)) return trimmed;
    if (kind === "date" && DATE_TEXT.test(trimmed)) {
      if (dialect === "oracle") return trimmed.length === 10 ? `DATE '${trimmed}'` : `TIMESTAMP '${trimmed}'`;
      return `'${trimmed}'`;
    }
  }
  return `'${value.replace(/'/g, "''")}'`;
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
  // In parentheses, so an OR typed there stays inside its own condition.
  if (where) parts.push(parts.length ? `(${where})` : where);
  if (parts.length) lines.push(`WHERE ${parts.join("\n  AND ")}`);
  return lines;
}

/** How many rows the view's conditions keep (the footer's total). */
export function buildCountSql(
  schema: string,
  table: string,
  columns: ColumnInfo[],
  query: TableQuery,
  dialect: DatabaseKind = "oracle",
): string {
  return ["SELECT COUNT(*)", ...fromWhere(schema, table, columns, query, dialect)].join("\n");
}

/** The query for the view; `paged` adds dialect-appropriate OFFSET / FETCH or LIMIT / OFFSET. */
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
    const offset = query.page * query.pageSize;
    const limit = query.pageSize + extra;
    lines.push(dialect === "oracle" ? `OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY` : `LIMIT ${limit} OFFSET ${offset}`);
  }
  return lines.join("\n");
}
