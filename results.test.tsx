import { withPaging } from "./testPaging";
// A saved real connection, end to end through the UI: the password prompt, the
// saved password, the tree, a table's pages and the confirmation before a change.
// The database calls are stand-ins shaped as the Oracle driver answers (its
// real behaviour is checked against the test database in docklet-ext-oracle);
// the saved connections and passwords are in memory.
import { expect, open as openApp, test } from "nsh/test";

const CONFIG = { kind: "oracle", host: "db.example.com", port: 1521, serviceName: "orcl", connectBy: "sid", user: "app_user" };
const TOTAL = 120;
const COLS = 30;
/** Rows `select * from big` returns in all: more than one 500-row fetch. */
const BIG = 60000;
const COLUMNS = Array.from({ length: COLS }, (_, c) => ({ name: `COL_${c}`, dataType: c % 3 ? "VARCHAR2(100)" : "NUMBER" }));
const bigRows = (start: number, end: number) =>
  Array.from({ length: Math.max(0, end - start) }, (_, i) =>
    COLUMNS.map((_, c) => (c % 5 === 4 ? { type: "null" } : { type: "text", value: `${start + i}-${c}-示例内容 Row-Data` })),
  );

const fail = (error: object) => {
  throw new Error(JSON.stringify(error));
};

function stubs(passwords: Record<string, string> = {}, log: string[] = []) {
  let saved: unknown[] = [{ id: "c-test", name: "测试库", config: CONFIG }];
  const result = (columns: { name: string; dataType: string }[], rows: unknown[][], rowsAffected: number | null = null, truncated = false) =>
    JSON.stringify({ queryId: "q", columns, rows, rowsAffected, truncated, elapsedMs: 3 });
  return {
    // `select * from big` as the native side has it: rows made only when asked for.
    "Database.executePaged": (_c: string, json: string, firstRows: number) => {
      const request = JSON.parse(json) as { sql: string; queryId: string };
      log.push(request.sql);
      return JSON.stringify({ queryId: request.queryId, columns: COLUMNS, rows: bigRows(0, firstRows), rowsAffected: null, truncated: false, elapsedMs: 3, totalRows: BIG });
    },
    "Database.fetchRows": (_q: string, start: number, end: number) => JSON.stringify(bigRows(start, Math.min(end, BIG))),
    "Vault.listConnections": () => JSON.stringify(saved),
    "Vault.saveConnections": (json: string) => {
      saved = JSON.parse(json);
      return "null";
    },
    "Vault.setPassword": (id: string, password: string) => {
      passwords[id] = password;
      return "null";
    },
    "Vault.hasPassword": (id: string) => JSON.stringify(id in passwords),
    "Vault.deletePassword": (id: string) => {
      delete passwords[id];
      return "null";
    },
    "Database.connectSaved": (_config: string, id: string) =>
      passwords[id] === "secret" ? JSON.stringify({ id: "oracle-1", kind: "oracle", serverVersion: "Oracle Database 19c" }) : fail({ code: "authenticationFailed" }),
    "Database.connect": (_config: string, password: string) =>
      password === "secret" ? JSON.stringify({ id: "oracle-1", kind: "oracle", serverVersion: "Oracle Database 19c" }) : fail({ code: "authenticationFailed" }),
    "Database.disconnect": () => "null",
    "Database.listSchemas": () => JSON.stringify([{ name: "AUDIT" }, { name: "APP_USER" }]),
    "Database.listTables": (_c: string, schema: string) =>
      JSON.stringify(["TB_ASSETS", "TB_USERS"].map((name) => ({ schema, name, kind: "table" }))),
    "Database.listViews": () => "[]",
    "Database.describeTable": (_c: string, schema: string, table: string) =>
      JSON.stringify({
        table: { schema, name: table, kind: "table" },
        columns: [
          { name: "ID", dataType: "NUMBER(20)", nullable: false, primaryKey: true, defaultValue: null },
          { name: "SERIAL_NO", dataType: "NVARCHAR2(64)", nullable: true, primaryKey: false, defaultValue: null },
        ],
      }),
    "Database.executeQuery": (_c: string, json: string) => {
      const request = JSON.parse(json) as { sql: string; maxRows: number; allowMutation?: boolean };
      log.push(request.sql);
      // `select * from big` a page at a time, and counted.
      if (request.sql === "SELECT COUNT(*) FROM (\nselect * from big\n)") return result([{ name: "COUNT(*)", dataType: "NUMBER" }], [[{ type: "int", value: BIG }]]);
      const bigPage = /^select \* from big\nOFFSET (\d+) ROWS FETCH NEXT (\d+) ROWS ONLY$/.exec(request.sql);
      if (bigPage) {
        const offset = Number(bigPage[1]);
        return result(COLUMNS, bigRows(offset, Math.min(BIG, offset + Number(bigPage[2]))));
      }
      if (/^SELECT COUNT\(\*\)/.test(request.sql)) return result([{ name: "COUNT(*)", dataType: "NUMBER" }], [[{ type: "text", value: String(TOTAL) }]]);
      const page = /OFFSET (\d+) ROWS FETCH NEXT (\d+) ROWS ONLY/.exec(request.sql);
      if (page) {
        const offset = Number(page[1]);
        const rows = Array.from({ length: Math.max(0, Math.min(Number(page[2]), TOTAL - offset)) }, (_, i) => [
          { type: "text", value: String(offset + i + 1) },
          { type: "text", value: `SN-${offset + i + 1}` },
        ]);
        return result([{ name: "ID", dataType: "NUMBER(20)" }, { name: "SERIAL_NO", dataType: "NVARCHAR2(64)" }], rows);
      }
      if (/^\s*delete/i.test(request.sql)) {
        return request.allowMutation ? result([], [], 3) : fail({ code: "mutationNotConfirmed" });
      }
      return result(COLUMNS, bigRows(0, Math.min(BIG, request.maxRows)), null, request.maxRows < BIG);
    },
  };
}

const open = (modules: object) =>
  openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": withPaging(modules) as never } });


async function runBig() {
  const app = await open(stubs({ "c-test": "secret" }));
  await app.press("测试库");
  await app.press("TB_ASSETS");
  await app.keyboard.press("mod+d");
  await app.press("查询 1");
  await app.type("SQL 编辑器", "select * from big");
  await app.press("运行");
  return app;
}

test("a SELECT's result comes a page at a time, with the total counted", async () => {
  const app = await runBig();
  const shown = (pattern: RegExp) => app.texts().some((t) => pattern.test(t));
  expect(app.texts()).toContain("共 60000 行 · 3 ms");
  expect(app.texts()).toContain("1–1000");
  expect(app.texts()).toContain("第 1 / 60 页");
  expect(shown(/^999-0-/)).toBe(false);

  await app.press("下一页");
  expect(app.texts()).toContain("1001–2000");
  expect(app.texts()).toContain("第 2 / 60 页");
  expect(shown(/^1000-0-/)).toBe(true);

  // A table tab hides the query view; coming back finds the same page.
  await app.press("TB_ASSETS >> nth=1");
  await app.press("查询 1");
  expect(app.texts()).toContain("第 2 / 60 页");
});

test("all rows at once: they stay native and come as the grid scrolls to them", async () => {
  const app = await runBig();
  const shown = (pattern: RegExp) => app.texts().some((t) => pattern.test(t));
  await app.press("每页行数");
  await app.press("全部行");
  expect(app.texts()).toContain("60000 行 · 3 ms");
  expect(shown(/^3\d\d-0-/)).toBe(false);

  // Past the 200 rows JS got first: the rows there come from the native side.
  await app.scroll("查询结果", 300 * 26);
  expect(shown(/^3\d\d-0-/)).toBe(true);
});

test("a selected column, or a cell's row, copies as CSV, JSON and INSERT", async () => {
  const app = await runBig();
  // A column's title selects the whole column: here the page's 1000 rows.
  await app.press("COL_1");
  expect(app.texts()).toContain("已选 1000 行 × 1 列 · ⌘C 复制 · 右键多格式复制");

  await app.rightClick("1-1-示例内容 Row-Data");
  await app.chooseMenuItem("复制选中（1000 行 × 1 列）为 > CSV");
  const csv = app.clipboard()!.split("\r\n");
  expect(csv.length).toBe(1001);
  expect(csv.slice(0, 3)).toEqual(["COL_1", "0-1-示例内容 Row-Data", "1-1-示例内容 Row-Data"]);

  await app.rightClick("1-1-示例内容 Row-Data");
  await app.chooseMenuItem("复制选中（1000 行 × 1 列）为 > JSON");
  expect(JSON.parse(app.clipboard()!)[1]).toEqual({ COL_1: "1-1-示例内容 Row-Data" });

  // A lone cell copies its row; INSERT names the table the query read.
  await app.press("0-0-示例内容 Row-Data");
  await app.rightClick("0-0-示例内容 Row-Data");
  await app.chooseMenuItem("复制此行为 > INSERT 语句");
  expect(app.clipboard()!.startsWith("INSERT INTO big (COL_0, COL_1, COL_2, COL_3, COL_4,")).toBe(true);
  expect(app.clipboard()!).toContain("VALUES ('0-0-示例内容 Row-Data', '0-1-示例内容 Row-Data', '0-2-示例内容 Row-Data', '0-3-示例内容 Row-Data', NULL,");

  // A lone cell copied as SQL IN (...) keeps only that cell instead of widening to the whole row.
  await app.rightClick("0-0-示例内容 Row-Data");
  await app.chooseMenuItem("复制此行为 > SQL IN (...) 条件");
  expect(app.clipboard()).toBe("IN ('0-0-示例内容 Row-Data')");
});

test("query result grid supports pinning, hiding and restoring columns cleanly", async () => {
  const app = await runBig();
  expect(app.texts()).toContain("COL_0");
  expect(app.texts()).toContain("COL_1");

  // Pin COL_1 via cell context menu.
  await app.rightClick("0-1-示例内容 Row-Data");
  await app.chooseMenuItem("固定「COL_1」到左侧");
  expect(app.texts()).toContain("📌 COL_1");
  expect(app.texts()).toContain("列 (固定 1)");

  // Hide COL_0 via cell context menu.
  await app.rightClick("0-0-示例内容 Row-Data");
  await app.chooseMenuItem("隐藏列「COL_0」");
  expect(app.texts()).not.toContain("COL_0");
  expect(app.texts()).toContain("列 (29/30)");

  // Restore all columns via the ColumnManager popover.
  await app.press("管理查询结果显示的列");
  expect(app.texts()).toContain("恢复默认");
  await app.press("恢复全部列显示并取消固定");
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("COL_0");
  expect(app.texts()).toContain("COL_1");
  expect(app.texts()).not.toContain("📌 COL_1");
});
