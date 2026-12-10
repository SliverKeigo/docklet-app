// Rows written to a CSV or Excel file the user picks: a query's whole result
// (not only the rows shown) or a table's rows under its conditions.
import { columnKind } from "../sql/select";
import type { QueryColumn, QueryResult, Value } from "../types/database";
import { connect } from "./commands";
import { errorText, execute } from "./live";
import { type ExportCell, files, native } from "./native";
import { status } from "./store";

export type ExportFormat = "csv" | "xlsx";

export const EXPORT_FORMATS: { format: ExportFormat; label: string }[] = [
  { format: "csv", label: "导出为 CSV 文件…" },
  { format: "xlsx", label: "导出为 Excel 文件…" },
];

/** At most 15 digits: what a spreadsheet's number keeps exactly. */
const EXACT_NUMBER = /^-?(?=(?:\D*\d){1,15}\D*$)\d+(\.\d+)?$/;

/** A cell as written: numbers stay numbers (in a numeric column, digits sent as text too). */
export function exportCell(value: Value | undefined, dataType: string): ExportCell {
  if (!value || value.type === "null") return null;
  switch (value.type) {
    case "int":
    case "float":
      return value.value;
    case "bool":
      return value.value ? 1 : 0;
    case "bytes":
      return `0x${value.value.map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
    case "text":
      return columnKind(dataType) === "number" && EXACT_NUMBER.test(value.value) ? Number(value.value) : value.value;
  }
}

/** Every row of `result`, those kept in native memory fetched. */
async function allRows(result: QueryResult): Promise<Value[][]> {
  const total = result.totalRows ?? result.rows.length;
  return total > result.rows.length ? native.fetchRows(result.queryId, 0, total) : result.rows;
}

async function write(format: ExportFormat, name: string, columns: QueryColumn[], rows: Value[][]) {
  status.set(`正在导出 ${rows.length} 行…`);
  const saved = await files.exportRows(format, `${name}.${format}`, {
    columns: columns.map((c) => c.name),
    rows: rows.map((row) => row.map((value, i) => exportCell(value, columns[i]?.dataType ?? ""))),
  });
  status.set(saved ? `已导出 ${rows.length} 行到「${saved.name}」` : "已取消导出");
}

/**
 * A query result's rows. A paged result is one page of its statement, so
 * the statement is run again for all of them.
 */
export async function exportQueryResult(
  format: ExportFormat,
  name: string,
  run: { sql: string; result: QueryResult; paged: boolean },
  connectionId: string | null,
) {
  try {
    if (!run.paged) {
      await write(format, name, run.result.columns, await allRows(run.result));
      return;
    }
    if (!connectionId || !(await connect(connectionId))) return;
    status.set("正在读取全部结果…");
    const full = await execute(connectionId, run.sql);
    await write(format, name, full.columns, full.rows);
  } catch (error) {
    status.set(`导出失败：${errorText(error)}`);
  }
}

/** A table's rows under `sql` (its conditions and order, without paging). */
export async function exportTableRows(format: ExportFormat, name: string, connectionId: string, sql: string) {
  try {
    if (!(await connect(connectionId))) return;
    status.set("正在读取全部行…");
    const result = await execute(connectionId, sql);
    await write(format, name, result.columns, result.rows);
  } catch (error) {
    status.set(`导出失败：${errorText(error)}`);
  }
}
