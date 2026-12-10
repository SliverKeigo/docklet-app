// Streams rows from a CSV/Excel file on the native side, validates them, and
// inserts in dialect-specific batches. A failed batch falls back to row-by-row
// inserts so one bad row does not block the rest. Nothing auto-commits here.
import { signal } from "nsh";
import { insertRows, type Mapping, rowValues } from "../sql/load";
import type { ColumnInfo } from "../types/database";
import type { Typed } from "../sql/edits";
import { errorText, execute, transactionOf } from "./live";
import { files, type ImportFile } from "./native";
import { connectionKindOf, isReadOnlyConnection, status, tableDataRevision } from "./store";

export interface ImportPlan {
  connectionId: string;
  schema: string;
  table: string;
  file: ImportFile;
  headerRow: boolean;
  columns: ColumnInfo[];
  mapping: Mapping;
}

export interface FailedRow {
  /** Row number in the file, counting from 1 as a spreadsheet does. */
  row: number;
  message: string;
}

export interface ImportOutcome {
  inserted: number;
  failed: FailedRow[];
  /** Rows that failed beyond those listed. */
  failedCount: number;
  stopped: boolean;
}

/** Rows read from the file at a time. */
const READ = 500;
/** Rows per batch INSERT statement. */
const BATCH = 100;
/** Failed rows kept to show. */
const LISTED = 500;

export const importProgress = signal<{ done: number; total: number; inserted: number; failed: number } | null>(null);
let stopping = false;

export function stopImport() {
  stopping = true;
}

export async function runImport(plan: ImportPlan): Promise<ImportOutcome> {
  if (isReadOnlyConnection(plan.connectionId)) {
    status.set("当前连接已开启「只读保护」，无法导入数据");
    return { inserted: 0, failed: [{ row: 0, message: "当前连接已开启「只读保护」，禁止写入数据" }], failedCount: 1, stopped: true };
  }
  const columns = plan.columns.filter((c) => plan.mapping[c.name] != null);
  const first = plan.headerRow ? 1 : 0;
  const total = Math.max(0, plan.file.rowCount - first);
  const outcome: ImportOutcome = { inserted: 0, failed: [], failedCount: 0, stopped: false };
  const fail = (row: number, message: string) => {
    outcome.failedCount++;
    if (outcome.failed.length < LISTED) outcome.failed.push({ row, message });
  };
  const dialect = connectionKindOf(plan.connectionId);
  const insert = (rows: Typed[][]) =>
    execute(plan.connectionId, insertRows(plan.schema, plan.table, columns, rows, dialect), { allowMutation: true });

  stopping = false;
  importProgress.set({ done: 0, total, inserted: 0, failed: 0 });
  try {
    for (let from = first; from < plan.file.rowCount && !stopping; from += READ) {
      const rows = await files.importRows(plan.file.id, from, READ);
      const ready: { row: number; values: Typed[] }[] = [];
      rows.forEach((cells, i) => {
        const checked = rowValues(cells, plan.columns, plan.mapping);
        if ("problem" in checked) fail(from + i + 1, checked.problem);
        else ready.push({ row: from + i + 1, values: checked.values });
      });
      for (let at = 0; at < ready.length && !stopping; at += BATCH) {
        const batch = ready.slice(at, at + BATCH);
        try {
          await insert(batch.map((r) => r.values));
          outcome.inserted += batch.length;
        } catch {
          for (const one of batch) {
            try {
              await insert([one.values]);
              outcome.inserted++;
            } catch (error) {
              fail(one.row, errorText(error));
            }
          }
        }
        importProgress.set({ done: Math.min(total, from - first + at + batch.length), total, inserted: outcome.inserted, failed: outcome.failedCount });
      }
      importProgress.set({ done: Math.min(total, from - first + rows.length), total, inserted: outcome.inserted, failed: outcome.failedCount });
    }
  } finally {
    outcome.stopped = stopping;
    importProgress.set(null);
    if (outcome.inserted) tableDataRevision.set(tableDataRevision() + 1);
  }
  status.set(importSummary(plan, outcome));
  return outcome;
}

/** What the import did, and what is left to do: commit when auto-commit is off. */
export function importSummary(plan: Pick<ImportPlan, "connectionId" | "schema" | "table">, outcome: ImportOutcome): string {
  const target = `${plan.schema}.${plan.table}`;
  const parts = [`${outcome.stopped ? "已停止导入，" : ""}已插入 ${outcome.inserted} 行到 ${target}`];
  if (outcome.failedCount) parts.push(`${outcome.failedCount} 行没有导入`);
  let text = parts.join("，");
  if (outcome.inserted && transactionOf(plan.connectionId)?.pending) text += "。尚未提交：点工具栏「提交」写入数据库，或点「回滚」全部撤销";
  return text;
}
