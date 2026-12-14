// Exporting a schema's objects: a SQL script of their DDL and the INSERTs of
// their rows (or one of them), or the rows as CSV or Excel. Rows are read a
// batch at a time and written as they come, so a big table never sits in
// memory whole. One export runs at a time; it can be stopped.
import { signal } from "nsh";
import { batchSql, insertStatements, KIND_NAMES, orderByReferences, tooLong } from "../sql/dump";
import { qualifyTable } from "../sql/ddl";
import type { QueryColumn, SchemaObject, Value } from "../types/database";
import { connect } from "./commands";
import { exportCell } from "./exporting";
import { errorText, execute, openNativeId } from "./live";
import { files, native, NativeError } from "./native";
import { connectionKindOf, connections, status } from "./store";

export type DumpContent = "both" | "structure" | "data";
export type DumpFormat = "sql" | "csv" | "xlsx";

export interface DumpOptions {
  connectionId: string;
  schema: string;
  objects: SchemaObject[];
  content: DumpContent;
  format: DumpFormat;
}

/** Rows read and written at a time. */
const BATCH = 5000;

/** What the running export is at; null when none runs. */
export const dumpProgress = signal<{ step: number; steps: number; text: string } | null>(null);
let stopping = false;

/** Asks the running export to stop after the batch it is on. */
export function stopDump() {
  stopping = true;
}

class Stopped extends Error {}

const pad = (n: number) => String(n).padStart(2, "0");
function now(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const CONTENT_NAMES: Record<DumpContent, string> = { both: "结构和数据", structure: "仅结构", data: "仅数据" };

/** Tables whose rows are written, in an order their foreign keys are met. */
export function dataTables(objects: SchemaObject[]): string[] {
  const tables = objects.filter((o) => o.kind === "TABLE");
  return orderByReferences(
    tables.map((t) => t.name),
    Object.fromEntries(tables.map((t) => [t.name, t.references])),
  );
}

/** Runs an export; true when it was written whole. */
export async function runDump(options: DumpOptions): Promise<boolean> {
  if (dumpProgress()) return false;
  const { connectionId, schema, format } = options;
  const content: DumpContent = format === "sql" ? options.content : "data";
  const withStructure = content !== "data";
  const withData = content !== "structure";
  const objects = withStructure ? options.objects : options.objects.filter((o) => o.kind === "TABLE");
  const tables = withData ? dataTables(objects) : [];
  if (!objects.length) {
    status.set("没有选择要导出的对象");
    return false;
  }
  if (!(await connect(connectionId))) return false;
  const nativeId = openNativeId(connectionId)!;

  const single = objects.length === 1 ? objects[0].name : schema;
  const folder = format === "csv" && tables.length > 1;
  const target = await files.beginExport(format, `${single}.${format}`, folder).catch((error) => {
    status.set(`导出失败：${errorText(error)}`);
    return null;
  });
  if (!target) {
    if (target === null) status.set("已取消导出");
    return false;
  }

  stopping = false;
  const steps = (withStructure ? objects.length : 0) + tables.length;
  let step = 0;
  const show = (text: string) => dumpProgress.set({ step, steps, text });
  const check = () => {
    if (stopping) throw new Stopped();
  };
  const write = (text: string) => files.writeText(target.id, text);
  let rowsWritten = 0;
  let skippedBinary = 0;

  try {
    const byKind = (kind: string) => objects.filter((o) => o.kind === kind).sort((a, b) => a.name.localeCompare(b.name));
    const ddlOf = new Map<string, { ddl: string; foreignKeys: string }>();
    if (format === "sql") {
      const connection = connections().find((c) => c.id === connectionId)?.name ?? "";
      await write(
        [
          `-- Docklet 导出：${schema}（${CONTENT_NAMES[content]}）`,
          `-- 连接：${connection}  时间：${now()}`,
          "-- 导入：在 Docklet 中打开这个文件，点「运行全部」。",
          "",
          "",
        ].join("\n"),
      );
    }

    // Structure first, in the order things depend on each other; a table's
    // rows go in before its foreign keys and triggers exist.
    const ddl = async (object: SchemaObject) => {
      check();
      step++;
      show(`正在读取${KIND_NAMES[object.kind] ?? object.kind} ${object.name} 的定义`);
      const got = await native.exportDdl(nativeId, schema, object.kind, object.name);
      ddlOf.set(`${object.kind}:${object.name}`, got);
      return got;
    };
    const section = (title: string) => write(`-- ${title}\n\n`);
    if (withStructure) {
      for (const kind of ["TYPE", "SEQUENCE", "TABLE"]) {
        const list = byKind(kind);
        if (list.length) await section(`${KIND_NAMES[kind]}（${list.length}）`);
        for (const object of list) await write(`${(await ddl(object)).ddl}\n\n`);
      }
    }

    if (withData) {
      const dialect = connectionKindOf(connectionId);
      for (const table of tables) {
        check();
        step++;
        show(`正在统计 ${table} 的行数`);
        const counted = await execute(connectionId, `SELECT COUNT(*) FROM ${qualifyTable(schema, table, dialect)}`, { maxRows: 1 });
        const first = counted.rows[0]?.[0];
        const total = first && (first.type === "int" || first.type === "float") ? first.value : Number(first && first.type === "text" ? first.value : 0);
        if (format === "sql" && total > 0) await section(`${table} 的数据（${total} 行）`);
        let columns: QueryColumn[] | null = null;
        for (let offset = 0; offset < total || columns === null; offset += BATCH) {
          check();
          show(`正在导出 ${table}：${Math.min(offset, total)} / ${total} 行`);
          const batch = await execute(connectionId, batchSql(schema, table, offset, BATCH, dialect), { maxRows: BATCH });
          if (columns === null) {
            columns = batch.columns;
            if (format !== "sql") await files.writePart(target.id, table, columns.map((c) => c.name));
          }
          if (!batch.rows.length) break;
          if (format === "sql" && dialect === "oracle") {
            skippedBinary += batch.rows.reduce((n, row) => n + row.filter(tooLong).length, 0);
          }
          if (format === "sql") await write(insertStatements(schema, table, columns, batch.rows, dialect));
          else await files.writeRows(target.id, batch.rows.map((row: Value[]) => row.map((v, i) => exportCell(v, columns![i]?.dataType ?? ""))));
          rowsWritten += batch.rows.length;
          if (batch.rows.length < BATCH) break;
        }
        if (format === "sql" && total > 0) await write("COMMIT;\n\n");
      }
    }

    if (withStructure) {
      const keys = byKind("TABLE")
        .map((t) => ddlOf.get(`TABLE:${t.name}`)?.foreignKeys ?? "")
        .filter((k) => k);
      if (keys.length) await section(`外键（${keys.length} 张表）`);
      for (const k of keys) await write(`${k}\n\n`);
      for (const kind of ["VIEW", "FUNCTION", "PROCEDURE", "PACKAGE", "TRIGGER"]) {
        const list = byKind(kind);
        if (list.length) await section(`${KIND_NAMES[kind]}（${list.length}）`);
        for (const object of list) await write(`${(await ddl(object)).ddl}\n\n`);
      }
    }

    const done = await files.finishExport(target.id);
    const what = [
      withStructure ? `${objects.length} 个对象的结构` : "",
      withData ? `${tables.length} 张表共 ${rowsWritten} 行数据` : "",
    ]
      .filter((t) => t)
      .join("、");
    const where = folder ? `文件夹「${done.name}」（${done.files} 个文件）` : `「${done.name}」`;
    const lost = skippedBinary ? `；${skippedBinary} 个超过 2000 字节的二进制值无法写成 INSERT，已写为 NULL` : "";
    status.set(`已导出 ${what}到${where}${lost}`);
    return true;
  } catch (error) {
    await files.abortExport(target.id).catch(() => null);
    if (error instanceof Stopped) status.set("已停止导出，写了一半的文件已删除");
    else if (error instanceof NativeError && error.error.code === "unsupported")
      status.set("导出失败：当前驱动版本不支持导出表结构，请在「设置 → 驱动」中更新驱动");
    else status.set(`导出失败，写了一半的文件已删除：${errorText(error)}`);
    return false;
  } finally {
    dumpProgress.set(null);
    stopping = false;
  }
}

