// Exporting tables and schemas: structure, rows, or both, as SQL, CSV or Excel.
import { expect, open as openApp, test } from "nsh/test";
import { sampleDatabase, sampleDisk } from "./testdata/sampleDatabase";
import { withPaging } from "./testPaging";

type Stubs = Record<string, (...args: any[]) => unknown>;

async function connected(stubs: Stubs = sampleDatabase()) {
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": withPaging(stubs) as Stubs } });
  await app.press("HR");
  await app.waitFor("text:EMPLOYEES");
  return app;
}

async function openContextItem(app: Awaited<ReturnType<typeof openApp>>, target: string, item: string) {
  await app.waitFor(target);
  for (let attempt = 0; attempt < 4; attempt++) {
    await app.rightClick(target);
    if (app.texts().includes(item)) break;
    await app.longPress(target);
    if (app.texts().includes(item)) break;
    await app.wait(80);
  }
  await app.waitFor(`text:${item}`);
  await app.press(item);
}

const statusOf = (texts: string[]) => texts.find((t) => t.startsWith("已导出") || t.startsWith("导出失败") || t.startsWith("已取消")) ?? "";

test("a table exports as its CREATE, its rows as INSERTs, then its foreign keys", async () => {
  sampleDisk.reset();
  sampleDisk.saveAs = "/out/EMPLOYEES.sql";
  const app = await connected();
  await openContextItem(app, "text:EMPLOYEES", "导出表…");
  expect(app.texts()).toContain("导出 HR.EMPLOYEES");
  expect(app.texts()).toContain("已选 1 张表");
  await app.press("导出…");
  expect(statusOf(app.texts())).toBe("已导出 1 个对象的结构、1 张表共 22 行数据到「EMPLOYEES.sql」");
  const script = sampleDisk.files["/out/EMPLOYEES.sql"];
  const at = (text: string) => script.indexOf(text);
  expect(at('CREATE TABLE "HR"."EMPLOYEES"')).toBeGreaterThan(0);
  expect(at("INSERT INTO HR.EMPLOYEES (EMPLOYEE_ID, FIRST_NAME")).toBeGreaterThan(at('CREATE TABLE "HR"."EMPLOYEES"'));
  expect(script).toContain("VALUES (100, 'Steven', 'King'");
  expect(script).toContain("TIMESTAMP '2003-06-17 00:00:00'");
  expect(at("COMMIT;")).toBeGreaterThan(at("INSERT INTO"));
  expect(at("FOREIGN KEY")).toBeGreaterThan(at("COMMIT;"));
  // The dialog closes once written.
  expect(app.texts()).not.toContain("导出 HR.EMPLOYEES");
});

test("a schema exports every kind of object, tables filled in foreign key order", async () => {
  sampleDisk.reset();
  sampleDisk.saveAs = "/out/HR.sql";
  const app = await connected();
  await openContextItem(app, "text:表 (6)", "导出模式…");
  expect(app.texts()).toContain("导出模式 HR");
  expect(app.texts()).toContain("已选 6 张表、3 个其他对象");
  await app.press("导出…");
  const script = sampleDisk.files["/out/HR.sql"];
  const at = (text: string) => script.indexOf(text);
  expect(at("-- 序列（1）")).toBeLessThan(at("-- 表（6）"));
  const filled = ["REGIONS", "COUNTRIES", "LOCATIONS", "DEPARTMENTS", "EMPLOYEES"].map((t) => at(`INSERT INTO HR.${t} `));
  expect(filled.every((i, n) => i > 0 && (n === 0 || i > filled[n - 1]))).toBe(true);
  expect(at("-- 外键")).toBeGreaterThan(filled[4]);
  // PL/SQL ends at a line of `/`, after the rows.
  expect(at('CREATE OR REPLACE PROCEDURE "HR"."ADD_JOB_HISTORY"')).toBeGreaterThan(at("-- 外键"));
  expect(script).toContain("END;\n/");
});

test("structure alone writes no rows; data alone writes no CREATE", async () => {
  sampleDisk.reset();
  sampleDisk.saveAs = "/out/HR.sql";
  const app = await connected();
  await openContextItem(app, "text:表 (6)", "导出模式…");
  await app.press("导出内容：仅结构");
  await app.press("导出…");
  expect(sampleDisk.files["/out/HR.sql"]).not.toContain("INSERT INTO");
  expect(sampleDisk.files["/out/HR.sql"]).toContain("CREATE TABLE");

  await openContextItem(app, "text:表 (6)", "导出模式…");
  await app.press("导出内容：仅数据");
  // Only tables have rows to choose from.
  expect(app.texts()).toContain("已选 6 张表");
  await app.press("导出…");
  expect(sampleDisk.files["/out/HR.sql"]).not.toContain("CREATE TABLE");
  expect(sampleDisk.files["/out/HR.sql"]).toContain("INSERT INTO HR.JOBS");
});

test("CSV writes one file per table, Excel one sheet per table", async () => {
  sampleDisk.reset();
  sampleDisk.saveAs = "/out/csv";
  const app = await connected();
  await openContextItem(app, "text:表 (6)", "导出模式…");
  await app.press("导出格式：CSV");
  expect(app.texts()).toContain("只导出数据：每张表一个 CSV 文件，放在你选择的文件夹里。");
  await app.press("导出…");
  const rows = Object.values(sampleDisk.parts).reduce((n, p) => n + p.length - 1, 0);
  expect(statusOf(app.texts())).toBe(`已导出 6 张表共 ${rows} 行数据到文件夹「csv」（6 个文件）`);
  // Column names first, then the rows.
  expect(sampleDisk.parts.EMPLOYEES[0]).toContain("FIRST_NAME");
  expect(sampleDisk.parts.EMPLOYEES.length).toBe(23);

  sampleDisk.reset();
  sampleDisk.saveAs = "/out/HR.xlsx";
  await openContextItem(app, "text:表 (6)", "导出模式…");
  await app.press("导出格式：Excel");
  await app.press("导出…");
  expect(statusOf(app.texts())).toBe(`已导出 6 张表共 ${rows} 行数据到「HR.xlsx」`);
  expect(Object.keys(sampleDisk.parts).length).toBe(6);
});

test("cancelling the save dialog writes nothing", async () => {
  sampleDisk.reset();
  const app = await connected();
  await openContextItem(app, "text:EMPLOYEES", "导出表…");
  await app.press("导出…");
  expect(statusOf(app.texts())).toBe("已取消导出");
  expect(app.texts()).toContain("导出 HR.EMPLOYEES");
});

test("an older driver that cannot export says to update it", async () => {
  const stubs = sampleDatabase();
  stubs["Database.listObjects"] = () => {
    throw new Error(JSON.stringify({ code: "unsupported", kind: "oracle", operation: "listObjects" }));
  };
  const app = await connected(stubs);
  await openContextItem(app, "text:表 (6)", "导出模式…");
  expect(app.texts()).toContain("当前驱动版本不支持导出表结构。请在「设置 → 驱动」中更新驱动后重新连接。");
});

test("export dialog filters objects by name without dropping other selections", async () => {
  const app = await connected();
  await openContextItem(app, "text:表 (6)", "导出模式…");
  expect(app.texts()).toContain("表（6 / 6）");
  await app.type("筛选导出对象", "emp");
  expect(app.texts()).toContain("表（1 / 1）");
  expect(app.texts()).toContain("EMPLOYEES");
  // All 6 tables + 3 other objects stay selected even while filtered down to matching names.
  expect(app.texts()).toContain("已选 6 张表、3 个其他对象");
  await app.press("清除对象筛选");
  expect(app.texts()).toContain("表（6 / 6）");
});
