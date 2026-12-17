// Running a whole script, the query history, and .sql files.
import { expect, open as openApp, test } from "nsh/test";
import { sampleDatabase, sampleDisk } from "./testdata/sampleDatabase";
type Stubs = Record<string, (...args: any[]) => unknown>;
import { withPaging } from "./testPaging";

async function connected() {
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": withPaging(sampleDatabase()) as Stubs } });
  await app.press("HR");
  return app;
}

const has = (texts: string[], start: string) => texts.some((t) => t.startsWith(start));

test("运行全部 runs every statement in order and lists what each did", async () => {
  const app = await connected();
  await app.type("SQL 编辑器", "select * from employees where employee_id = 100;\ndelete from employees where employee_id = 101;\nselect * from jobs");
  await app.press("运行全部");
  expect(app.dialogs().length).toBe(0);
  expect(app.texts()).toContain("脚本执行完毕：3 条语句全部成功");
  // The last result with rows is shown initially, with named sub-tabs for both SELECTs.
  expect(app.texts()).toContain("JOB_TITLE");
  expect(app.texts()).toContain("结果 1 · employees (1 行)");
  // Switching to Result 1 must actually remount the grid to employees' columns/rows (not stay stuck on jobs).
  await app.press("结果集 1");
  expect(app.texts()).toContain("Steven");
  expect(app.texts()).not.toContain("JOB_TITLE");
  // Steps in 消息 tab jump straight back to any SELECT's result set.
  await app.press("消息 · 3 条语句");
  expect(app.texts()).toContain("共 3 条语句，成功 3 条");
  expect(has(app.texts(), "影响 1 行 · ")).toBe(true);
  expect(has(app.texts(), "返回 1 行 · ")).toBe(true);
  await app.press("查看第 3 条语句结果");
  expect(app.texts()).toContain("JOB_TITLE");
  expect(app.texts()).not.toContain("Steven");
});

test("a script stops at the statement that fails", async () => {
  const app = await connected();
  await app.type("SQL 编辑器", "select * from jobs;\nselect * from nope;\ndelete from employees where employee_id = 100");
  await app.press("运行全部");
  expect(app.texts()).toContain("脚本在第 2 条停止：1 条成功，1 条未执行");
  expect(app.texts()).toContain("共 3 条语句，成功 1 条，失败 1 条，未执行 1 条");
  expect(app.texts()).toContain("未执行：第 2 条失败后停止");
  expect(app.texts().some((t) => t.includes("有未提交的改动"))).toBe(false);
});

test("in auto-commit a script asks once before what commits at once", async () => {
  const app = await connected();
  await app.press("手动提交");
  app.onDialog(() => "取消");
  await app.type("SQL 编辑器", "delete from employees where employee_id = 100;\ndelete from employees where employee_id = 101");
  await app.press("运行全部");
  expect(app.dialogs().length).toBe(1);
  expect(app.dialogs()[0].message).toContain("delete from employees where employee_id = 101;");
  expect(app.texts()).toContain("已取消执行");
});

test("statements run are in the history, and one opens again", async () => {
  const app = await connected();
  await app.type("SQL 编辑器", "select * from jobs");
  await app.press("运行");
  await app.press("查询历史");
  expect(app.texts()).toContain("select * from jobs");
  await app.type("搜索查询历史", "nothing like this");
  expect(app.texts()).toContain("没有找到匹配的语句");
  await app.press("清除搜索");
  await app.press("打开：select * from jobs");
  expect(app.texts()).toContain("查询 2");
  await app.press("运行");
  expect(app.texts()).toContain("AD_PRES");
});

test("a .sql file opens in a tab, and closing it changed asks to save", async () => {
  sampleDisk.reset();
  sampleDisk.files["/scripts/jobs.sql"] = "select * from jobs";
  sampleDisk.open = "/scripts/jobs.sql";
  const app = await connected();
  await app.press("打开 SQL 文件");
  expect(app.texts()).toContain("jobs.sql");
  expect(app.texts()).not.toContain("查询 1");
  await app.type("SQL 编辑器", " where 1 = 1");
  app.onDialog(() => "保存");
  await app.press("关闭 jobs.sql");
  expect(app.dialogs().at(-1)?.title).toBe("「jobs.sql」有未保存的修改");
  expect(sampleDisk.files["/scripts/jobs.sql"]).toContain("where 1 = 1");
  expect(app.texts()).not.toContain("jobs.sql");
});

test("a new query is saved where the user picks, and quitting with changes asks", async () => {
  sampleDisk.reset();
  sampleDisk.saveAs = "/scripts/new.sql";
  const app = await connected();
  await app.type("SQL 编辑器", "select * from jobs");
  await app.press("保存为 SQL 文件");
  expect(sampleDisk.files["/scripts/new.sql"]).toBe("select * from jobs");
  expect(app.texts()).toContain("new.sql");
  expect(app.texts()).toContain("已保存到「new.sql」");
  await app.type("SQL 编辑器", " where 1 = 1");
  app.onDialog(() => "取消");
  await app.quitRequest();
  expect(app.dialogs().at(-1)?.title).toBe("有 1 个 SQL 文件未保存");
  expect(app.quit()).toBe(false);
  app.onDialog(() => "全部保存");
  await app.quitRequest();
  expect(sampleDisk.files["/scripts/new.sql"]).toContain("where 1 = 1");
});
