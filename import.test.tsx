// Importing a CSV or Excel file into a table.
import { expect, open as openApp, test } from "nsh/test";
import { sampleDatabase, sampleDisk } from "./testdata/sampleDatabase";
import { withPaging } from "./testPaging";

type Stubs = Record<string, (...args: any[]) => unknown>;

async function importInto(table: string, stubs: Stubs = sampleDatabase()) {
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": withPaging(stubs) as Stubs } });
  await app.press("HR");
  await app.waitFor(`text:${table}`);
  for (let attempt = 0; attempt < 4; attempt++) {
    await app.rightClick(`text:${table}`);
    if (app.texts().includes("导入数据…")) break;
    await app.longPress(`text:${table}`);
    if (app.texts().includes("导入数据…")) break;
    await app.wait(80);
  }
  await app.waitFor("text:导入数据…");
  await app.press("导入数据…");
  return app;
}

test("rows go in by matching column names; bad rows are listed and the rest wait for commit", async () => {
  sampleDisk.reset();
  sampleDisk.importFile = {
    name: "jobs.csv",
    sheets: {
      "": [
        ["job_id", "Job Title", "max salary", "MIN_SALARY", "备注"],
        ["DB_ADMIN", "Database Administrator", "9000", "4,000", "x"],
        ["DB_DEV", "Database Developer", null, "3500", null],
        ["BAD_NUM", "Bad", "1", "abc", null],
        ["AD_PRES", "Duplicate", "1", "1", null],
        ["QA", "Tester", "5000", "2000", null],
      ],
    },
  };
  const app = await importInto("JOBS");
  expect(app.texts()).toContain("导入数据到 HR.JOBS");
  await app.press("选择文件…");
  expect(app.texts()).toContain("jobs.csv · 6 行");
  expect(app.texts()).toContain("将把 5 行导入到 4 列");
  // Samples of the first data rows show which file column feeds each table column.
  expect(app.texts()).toContain("4,000  ·  3500  ·  abc");
  expect(app.texts()).toContain("导入后不会自动提交：确认数据无误后，点工具栏「提交」写入数据库，或点「回滚」全部撤销。");
  await app.press("开始导入");
  expect(app.texts()).toContain("已插入 3 行到 HR.JOBS，2 行没有导入");
  expect(app.texts()).toContain("第 4 行：MIN_SALARY 是数值列，请输入数字");
  expect(app.texts().some((t) => t.startsWith("第 5 行：") && t.includes("ORA-00001"))).toBe(true);
  expect(app.texts()).toContain("这些行尚未提交：确认无误后点工具栏「提交」写入数据库，或点「回滚」全部撤销。");
  await app.press("关闭");
  expect(app.texts()).not.toContain("导入数据到 HR.JOBS");
  expect(app.texts().some((t) => t.startsWith("已插入 3 行到 HR.JOBS，2 行没有导入。尚未提交"))).toBe(true);
});

test("a column that needs a value must be fed before importing", async () => {
  sampleDisk.reset();
  sampleDisk.importFile = { name: "titles.csv", sheets: { "": [["JOB_TITLE"], ["Tester"]] } };
  const app = await importInto("JOBS");
  await app.press("选择文件…");
  expect(app.texts()).toContain("这些列不能为空也没有默认值，请为它们选择文件中的列：JOB_ID");
  expect(app.enabled("开始导入")).toBe(false);
});

test("without a header row, columns map by position and every row imports", async () => {
  sampleDisk.reset();
  sampleDisk.importFile = { name: "regions.xlsx", sheets: { 空表: [], 地区: [["5", "Antarctica"], ["6", "Oceania"]] } };
  const app = await importInto("REGIONS");
  await app.press("选择文件…");
  expect(app.texts()).toContain("regions.xlsx · 空表 · 0 行");
  await app.press("工作表：空表");
  await app.press("工作表：地区");
  expect(app.texts()).toContain("regions.xlsx · 地区 · 2 行");
  await app.press("第一行是列名（不导入）");
  expect(app.texts()).toContain("将把 2 行导入到 2 列");
  await app.press("开始导入");
  expect(app.texts()).toContain("已插入 2 行到 HR.REGIONS");
});

test("cancelling the file dialog leaves the dialog waiting for a file", async () => {
  sampleDisk.reset();
  const app = await importInto("JOBS");
  await app.press("选择文件…");
  expect(app.texts()).toContain("选择要导入的文件");
});
