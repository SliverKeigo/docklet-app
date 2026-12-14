import { withPaging } from "./testPaging";
// `nsh test` builds a headless runner with `docklet-native`, so these tests
// exercise the real bridge; the vault (docklet.db) and the database are
// stand-ins: `sampleDatabase` serves two saved Oracle connections, HR and
// Sales, from the sample tables in memory.
import { expect, open as openApp, test } from "nsh/test";
import { sampleDatabase } from "./testdata/sampleDatabase";

type Stubs = Record<string, (...args: any[]) => unknown>;

// Docklet is a desktop app: open it at its window size on macOS.
const open = (stubs: Stubs = sampleDatabase()) =>
  openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": withPaging(stubs) as Stubs } });

/** The app with `names` connected (their passwords are saved). */
async function connected(...names: string[]) {
  const app = await open();
  for (const name of names) await app.press(name);
  return app;
}

const shown = (app: { accessibility(selector: string): unknown }, label: string) => app.accessibility(label) != null;

test("with nothing saved it starts empty: no sample connections", async () => {
  const app = await open(sampleDatabase([]));
  expect(app.texts()).toContain("还没有数据库连接");
  expect(app.texts().some((t) => t.includes("示例"))).toBe(false);
  // A healthy native layer says nothing in the status bar.
  expect(app.texts().some((t) => /本地引擎|本地数据库引擎|Native/.test(t))).toBe(false);
});

test("one tree holds connections and their objects", async () => {
  const app = await connected("HR", "Sales");
  const texts = app.texts();
  expect(texts).toContain("HR");
  expect(texts).toContain("Sales");
  expect(texts).toContain("表 (6)");
  expect(texts).toContain("EMPLOYEES");
  expect(texts).toContain("CUSTOMERS");
});

test("the filter narrows the tree to matching objects", async () => {
  const app = await connected("HR", "Sales");
  await app.type("筛选对象", "cust");
  expect(app.texts()).toContain("CUSTOMERS");
  expect(app.texts()).not.toContain("EMPLOYEES");
});

test("running SQL fills the result grid", async () => {
  const app = await connected("HR");
  await app.type("SQL 编辑器", "select employee_id, first_name from employees where department_id = 90 order by employee_id");
  await app.press("运行");
  expect(app.texts().some((t) => t.startsWith("共 3 行 · "))).toBe(true);
  expect(app.texts()).toContain("Steven");
});

test("a query without a connection says so", async () => {
  const app = await open(sampleDatabase([]));
  await app.type("SQL 编辑器", "select 1 from dual");
  await app.press("运行");
  expect(app.texts()).toContain("这个查询没有连接：先在编辑器上方选择一个连接。");
});

test("query tabs open and close", async () => {
  const app = await open();
  await app.press("新建查询");
  expect(app.texts()).toContain("查询 2");
  await app.press("关闭 查询 2");
  expect(app.texts()).not.toContain("查询 2");
});

test("the last tab closes too, leaving a way to open the next", async () => {
  const app = await open();
  await app.press("关闭 查询 1");
  expect(app.texts()).not.toContain("查询 1");
  expect(app.texts()).toContain("没有打开的标签");
  await app.press("打开表或视图");
  expect(app.texts()).toContain("esc 关闭");
  await app.keyboard.press("escape");
  await app.keyboard.press("mod+t");
  expect(app.texts()).toContain("查询 2");
  expect(app.texts()).not.toContain("没有打开的标签");
});

test("keyboard shortcuts run, open and close tabs", async () => {
  const app = await connected("HR");
  await app.type("SQL 编辑器", "select first_name from employees where employee_id = 100");
  // Headless, the focused editor also takes the Return as a newline; the
  // shortcut itself is what is checked here.
  await app.press("结果");
  await app.keyboard.press("mod+enter");
  expect(app.texts()).toContain("Steven");
  await app.keyboard.press("mod+t");
  expect(app.texts()).toContain("查询 2");
  await app.keyboard.press("mod+w");
  expect(app.texts()).not.toContain("查询 2");
});

test("the result panel folds to its tab bar, and running opens it again", async () => {
  const app = await connected("HR");
  await app.type("SQL 编辑器", "select first_name from employees where employee_id = 100");
  await app.press("运行");
  await app.press("收起结果面板");
  expect(shown(app, "展开结果面板")).toBe(true);
  expect(shown(app, "收起结果面板")).toBe(false);
  await app.keyboard.press("mod+j");
  expect(shown(app, "收起结果面板")).toBe(true);
  expect(app.texts()).toContain("Steven");
  await app.keyboard.press("mod+j");
  expect(shown(app, "展开结果面板")).toBe(true);
  await app.keyboard.press("mod+enter");
  expect(shown(app, "收起结果面板")).toBe(true);
  // Folded on 消息, a tab opens the panel on it.
  await app.press("收起结果面板");
  await app.press("消息");
  expect(app.texts()).toContain("执行成功，返回 1 行。");
});

// The sidebar's right-click menu (`ContextMenu`) is not covered here: a
// headless `rightClick` only reaches `onContextMenu` handlers, so it is
// checked in the running app instead.

test("the connection dialog validates before saving", async () => {
  const app = await open();
  await app.keyboard.press("mod+n");
  expect(app.texts()).toContain("新建连接");
  await app.press("保存");
  expect(app.texts()).toContain("请输入服务名");
  expect(app.texts()).toContain("请输入用户名");
  await app.type("服务名", "FREEPDB1");
  await app.type("用户名", "scott");
  await app.press("保存");
  expect(app.texts()).toContain("scott@localhost");
});

test("an Oracle connection can be named by SID", async () => {
  const app = await open();
  await app.keyboard.press("mod+n");
  await app.press("连接方式：SID");
  expect(app.texts()).toContain("旧式实例标识，如 orcl");
  await app.type("SID", "orcl");
  await app.type("用户名", "demo");
  await app.press("保存");
  expect(app.texts()).toContain("demo@localhost");
});

test("the structure tab lists a table's columns", async () => {
  const app = await connected("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  const texts = app.texts();
  expect(texts).toContain("HR.");
  expect(texts).toContain("HIRE_DATE");
  expect(texts).toContain("NUMBER(8,2)");
});

test("adding a column checks its name", async () => {
  const app = await connected("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("添加列");
  await app.press("添加");
  expect(app.texts()).toContain("请输入列名");
  await app.type("列名", "email");
  expect(app.texts()).toContain("已存在同名列");
});

test("a new column shows as an unapplied change, and undo drops it", async () => {
  const app = await connected("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("添加列");
  await app.type("列名", "middle_name");
  await app.press("添加");
  expect(app.texts()).toContain("1 处结构修改尚未执行");
  expect(app.texts()).toContain("ALTER TABLE HR.EMPLOYEES ADD (MIDDLE_NAME VARCHAR2(100));");
  expect(app.texts()).toContain("新增");
  await app.press("撤销全部修改");
  expect(app.texts()).not.toContain("1 处结构修改尚未执行");
});

test("the data tab shows a table's rows a page at a time", async () => {
  const app = await connected("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("Steven");
  expect(app.texts()).toContain("第 1–22 行，共 22 行");
  expect(app.texts()).not.toContain("清除筛选");
});

test("a condition filters the rows and shows its SQL", async () => {
  const app = await connected("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  await app.press("添加条件");
  await app.type("条件 1 值", "abc");
  expect(app.texts()).toContain("EMPLOYEE_ID 是数值列，请输入数字");
  // The headless `type` appends, so start over with a fresh condition.
  await app.press("移除条件 1");
  await app.press("添加条件");
  await app.type("条件 1 值", "100");
  await app.press("应用筛选");
  expect(app.texts()).toContain("第 1–1 行，共 1 行");
  expect(app.texts()).toContain("SELECT * FROM HR.EMPLOYEES WHERE EMPLOYEE_ID = 100 OFFSET 0 ROWS FETCH NEXT 50 ROWS ONLY");
  await app.press("清除筛选");
  expect(app.texts()).toContain("第 1–22 行，共 22 行");
});

test("a typed WHERE narrows the rows, and a bad column says so", async () => {
  const app = await connected("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  await app.type("WHERE 条件", "SALARY > 15000");
  await app.press("应用");
  expect(app.texts()).toContain("第 1–3 行，共 3 行");
  await app.press("清除 WHERE");
  expect(app.texts()).toContain("第 1–22 行，共 22 行");
  await app.type("WHERE 条件", "NOPE = 1");
  await app.press("应用");
  expect(app.texts().some((t) => t.includes("ORA-00904"))).toBe(true);
  await app.press("清除 WHERE 条件");
  expect(app.texts()).toContain("第 1–22 行，共 22 行");
});

test("large tables page through their rows", async () => {
  const app = await connected("Sales");
  await app.press("ORDERS");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("第 1–50 行，共 230 行");
  await app.press("下一页");
  expect(app.texts()).toContain("第 51–100 行，共 230 行");
  expect(app.texts()).toContain("2 / 5");
});

test("a query runs, and formats", async () => {
  const app = await connected("HR");
  await app.type("SQL 编辑器", "select last_name from employees where salary > 15000");
  await app.press("运行");
  expect(app.texts().some((t) => t.startsWith("共 3 行 · "))).toBe(true);
  expect(app.texts()).toContain("Garcia");
  await app.press("格式化 SQL");
  expect(app.texts()).toContain("SELECT last_name");
  expect(app.texts()).toContain("WHERE salary > 15000");
});

test("closing a table tab with unapplied columns asks first", async () => {
  const app = await connected("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("添加列");
  await app.type("列名", "middle_name");
  await app.press("添加");
  app.onDialog(() => "取消");
  await app.press("关闭 EMPLOYEES");
  expect(app.texts()).toContain("1 处结构修改尚未执行");
  app.onDialog(() => "关闭并丢弃");
  await app.press("关闭 EMPLOYEES");
  expect(app.texts()).not.toContain("HR.EMPLOYEES");
});

test("tabs switch from the keyboard", async () => {
  const app = await open();
  await app.type("SQL 编辑器", "-- the first tab");
  await app.press("新建查询");
  expect(app.texts()).toContain("查询 2");
  expect(app.texts()).not.toContain("-- the first tab");
  await app.keyboard.press("mod+1");
  expect(app.texts()).toContain("-- the first tab");
  await app.keyboard.press("mod+shift+[");
  expect(app.texts()).not.toContain("-- the first tab");
});

test("⌘P opens a table by typing part of its name", async () => {
  const app = await connected("HR", "Sales");
  await app.keyboard.press("mod+p");
  expect(app.texts()).toContain("EMPLOYEES");
  expect(app.texts()).toContain("ADD_JOB_HISTORY（存储过程）");
  expect(app.texts()).toContain("12 个对象");
  await app.type("快速打开", "orders");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("第 1–50 行，共 230 行");
  expect(app.texts()).not.toContain("esc 关闭");
});

test("editing a column stages a MODIFY, and dropping one stages a DROP that can be undone", async () => {
  const app = await connected("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  expect(app.texts()).toContain("编辑");
  // Pick FIRST_NAME (VARCHAR2(20)) through the grid, then edit it.
  await app.press("FIRST_NAME");
  await app.press("编辑列");
  expect(app.texts()).toContain("编辑列 FIRST_NAME");
  await app.type("长度", "0");
  await app.press("确定");
  expect(app.texts()).toContain("ALTER TABLE HR.EMPLOYEES MODIFY (FIRST_NAME VARCHAR2(200));");
  await app.press("撤销修改");
  expect(app.texts()).not.toContain("1 处结构修改尚未执行");
  await app.press("删除列");
  expect(app.texts()).toContain("ALTER TABLE HR.EMPLOYEES DROP COLUMN FIRST_NAME;");
  await app.press("撤销删除");
  expect(app.texts()).not.toContain("1 处结构修改尚未执行");
});

test("in manual commit a change waits for 提交, and 回滚 takes it back", async () => {
  const app = await connected("HR");
  expect(app.texts()).toContain("手动提交");
  await app.type("SQL 编辑器", "delete from employees where employee_id = 100");
  // No confirmation: the change can still be rolled back.
  await app.press("运行");
  expect(app.dialogs().length).toBe(0);
  expect(app.texts().some((t) => t.includes("有未提交的改动"))).toBe(true);
  await app.press("回滚");
  expect(app.texts().some((t) => t.includes("有未提交的改动"))).toBe(false);
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("第 1–22 行，共 22 行");
});

test("a committed change stays, and DDL still asks first", async () => {
  const app = await connected("HR");
  await app.type("SQL 编辑器", "delete from employees where employee_id = 100");
  await app.press("运行");
  await app.press("提交");
  expect(app.texts()).toContain("已提交");
  expect(app.texts()).toContain("手动提交");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("第 1–21 行，共 21 行");
  // DDL commits by itself in Oracle: even in manual commit it asks, saying so.
  await app.press("关闭 EMPLOYEES");
  await app.press("新建查询");
  await app.type("SQL 编辑器", "delete from employees where employee_id = 101");
  await app.press("运行");
  app.onDialog(() => "取消");
  await app.press("新建查询");
  await app.type("SQL 编辑器", "drop table jobs");
  await app.press("运行");
  expect(app.dialogs().at(-1)?.title).toBe("执行会修改数据库的语句？");
  expect(app.dialogs().at(-1)?.message).toContain("当前未提交的改动也会一并提交。");
});

test("auto-commit runs each change at once, after asking", async () => {
  const app = await connected("HR");
  await app.press("手动提交");
  expect(app.texts()).toContain("自动提交");
  app.onDialog(() => "执行");
  await app.type("SQL 编辑器", "delete from employees where employee_id = 100");
  await app.press("运行");
  expect(app.dialogs().at(-1)?.title).toBe("执行会修改数据库的语句？");
  expect(app.texts()).not.toContain("未提交");
});

test("disconnecting and quitting with uncommitted changes ask first", async () => {
  const app = await connected("HR");
  await app.type("SQL 编辑器", "delete from employees where employee_id = 100");
  await app.press("运行");
  app.onDialog(() => "取消");
  await app.quitRequest();
  expect(app.dialogs().at(-1)?.title).toBe("「HR」有未提交的改动");
  expect(app.quit()).toBe(false);
  app.onDialog(() => "回滚");
  await app.quitRequest();
  expect(app.quit()).toBe(true);
});

/** EMPLOYEES' data tab, its first row's FIRST_NAME (Steven) selected. */
async function employeesData() {
  const app = await connected("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  await app.press("text:Steven");
  return app;
}

test("edits to a table's rows are staged, saved together, and rolled back", async () => {
  const app = await employeesData();
  expect(app.texts()).toContain("FIRST_NAME (VARCHAR2(20)) = Steven");
  await app.press("编辑单元格");
  await app.type("值", "X");
  await app.press("确定");
  expect(app.texts()).toContain("1 处修改尚未写入数据库");
  expect(app.texts()).toContain("XSteven");

  await app.press("新增行");
  expect(app.texts()).toContain("必填项未填：EMPLOYEE_ID、LAST_NAME、EMAIL、JOB_ID");
  await app.type("EMPLOYEE_ID", "300");
  await app.type("LAST_NAME", "Lee");
  await app.type("EMAIL", "LEE");
  await app.type("JOB_ID", "IT_PROG");
  await app.press("确定");

  // Any cell of the second row.
  await app.press("text:Neena");
  await app.press("删除选中行");
  expect(app.texts()).toContain("3 处修改尚未写入数据库");
  expect(app.texts()).toContain("修改 1 行 · 新增 1 行 · 删除 1 行");

  await app.press("写入数据库");
  expect(app.dialogs().length).toBe(0);
  expect(app.texts()).toContain("已写入 3 处修改，尚未提交：点工具栏「提交」生效，「回滚」撤销");
  expect(app.texts()).toContain("第 1–22 行，共 22 行");
  expect(app.texts()).toContain("XSteven");
  // 101 deleted, 300 added (past the rows the grid draws).
  expect(app.texts()).not.toContain("Neena");
  expect(app.texts()).not.toContain("1 处修改尚未写入数据库");

  await app.press("回滚");
  expect(app.texts()).toContain("Steven");
  expect(app.texts()).not.toContain("XSteven");
  expect(app.texts()).toContain("Neena");
  expect(app.texts()).toContain("第 1–22 行，共 22 行");
});

test("a value of the wrong type is not staged, and closing with staged edits asks", async () => {
  const app = await employeesData();

  await app.press("新增行");
  await app.type("EMPLOYEE_ID", "abc");
  expect(app.texts()).toContain("EMPLOYEE_ID 是数值列，请输入数字");
  await app.press("取消");
  await app.press("删除选中行");
  expect(app.texts()).toContain("1 处修改尚未写入数据库");
  app.onDialog(() => "取消");
  await app.press("关闭 EMPLOYEES");
  expect(app.dialogs().at(-1)?.message).toContain("有 1 处未保存的修改");
  await app.press("撤销全部修改");
  expect(app.texts()).not.toContain("1 处修改尚未写入数据库");
});

test("a table without a primary key is read-only", async () => {
  const app = await connected("HR");
  await app.press("视图 (1)");
  await app.press("EMP_DETAILS_VIEW");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("此表没有主键，无法直接编辑");
});

test("sidebar collapses with mod+b and tab bar adds new queries", async () => {
  const app = await connected("HR");
  expect(shown(app, "收起侧边栏")).toBe(true);
  await app.keyboard.press("mod+b");
  expect(shown(app, "展开侧边栏")).toBe(true);
  await app.press("展开侧边栏");
  expect(shown(app, "收起侧边栏")).toBe(true);

  await app.press("标签栏新建查询");
  expect(app.texts()).toContain("查询 2");
});

test("WHERE matching no rows shows empty filter state and resets", async () => {
  const app = await connected("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  await app.type("WHERE 条件", "SALARY > 999999");
  await app.press("应用");
  expect(app.texts()).toContain("没有符合条件的行");
  expect(app.texts()).not.toContain("表中没有数据");
  await app.press("清空全部筛选条件");
  expect(app.texts()).toContain("Steven");
});

test("query bar connects an offline connection directly", async () => {
  const app = await open();
  expect(shown(app, "连接当前查询所选数据库")).toBe(true);
  await app.press("连接当前查询所选数据库");
  expect(app.texts()).toContain("表 (6)");
  expect(shown(app, "连接当前查询所选数据库")).toBe(false);
});

test("mod+f opens find only on the active grid", async () => {
  const app = await connected("HR");
  await app.type("SQL 编辑器", "select first_name from employees where employee_id = 100");
  await app.press("运行");
  await app.press("在结果中查找");
  expect(shown(app, "查找值")).toBe(true);
  await app.press("关闭查找");

  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  await app.keyboard.press("mod+f");
  expect(shown(app, "查找值")).toBe(true);
  // Switching back to the query tab: its hidden result grid must not have opened its own find bar.
  await app.press("查询 1");
  expect(shown(app, "查找值")).toBe(false);
});
