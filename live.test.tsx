import { withPaging } from "./testPaging";
// A saved real connection, end to end through the UI: the password prompt, the
// saved password, the tree, a table's pages and the confirmation before a change.
// The database calls are stand-ins shaped as the Oracle driver answers (its
// real behaviour is checked against the test database in docklet-ext-oracle);
// the saved connections and passwords are in memory.
import { expect, open as openApp, test } from "nsh/test";

const CONFIG = { kind: "oracle", host: "db.example.com", port: 1521, serviceName: "orcl", connectBy: "sid", user: "app_user" };
const TOTAL = 120;

const fail = (error: object) => {
  throw new Error(JSON.stringify(error));
};

function stubs(passwords: Record<string, string> = {}, log: string[] = []) {
  let saved: unknown[] = [{ id: "c-test", name: "测试库", config: CONFIG }];
  const result = (columns: { name: string; dataType: string }[], rows: unknown[][], rowsAffected: number | null = null) =>
    JSON.stringify({ queryId: "q", columns, rows, rowsAffected, truncated: false, elapsedMs: 3 });
  return {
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
      return result([{ name: "N", dataType: "NUMBER" }], [[{ type: "text", value: "1" }]]);
    },
  };
}

const open = (modules: object) =>
  openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": withPaging(modules) as never } });

test("a saved connection asks for its password once, then lists its tables", async () => {
  const passwords: Record<string, string> = {};
  const app = await open(stubs(passwords));
  expect(app.texts()).toContain("测试库");
  await app.press("测试库");
  expect(app.texts()).toContain("连接「测试库」");
  await app.type("密码", "wrong");
  await app.press("连接");
  expect(app.texts()).toContain("用户名或密码错误");
  await app.press("取消");

  await app.press("测试库");
  await app.type("密码", "secret");
  await app.press("连接");
  expect(app.texts()).toContain("TB_ASSETS");
  expect(app.texts()).toContain("表 (2)");
  expect(passwords["c-test"]).toBe("secret");
});

test("with a saved password it connects without asking", async () => {
  const app = await open(stubs({ "c-test": "secret" }));
  await app.press("测试库");
  expect(app.texts()).not.toContain("连接「测试库」");
  expect(app.texts()).toContain("TB_ASSETS");
});

test("a real table is read a page at a time with its total", async () => {
  const log: string[] = [];
  const app = await open(stubs({ "c-test": "secret" }, log));
  await app.press("测试库");
  await app.press("TB_ASSETS");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("第 1–50 行，共 120 行");
  expect(app.texts()).toContain("SN-1");
  await app.press("下一页");
  expect(app.texts()).toContain("第 51–100 行，共 120 行");
  expect(log).toContain("SELECT *\nFROM APP_USER.TB_ASSETS\nOFFSET 50 ROWS FETCH NEXT 50 ROWS ONLY");
  // Turning pages reuses the cached row count instead of scanning COUNT(*) again.
  expect(log.filter((s) => s.startsWith("SELECT COUNT(*)")).length).toBe(1);
  // Switching away to a query tab and back renders from cache with zero extra queries.
  const queriesBeforeSwitch = log.length;
  await app.press("查询 1");
  await app.press("TB_ASSETS >> nth=1");
  expect(app.texts()).toContain("第 51–100 行，共 120 行");
  expect(log.length).toBe(queriesBeforeSwitch);
});

test("a statement that changes data runs only after it is confirmed", async () => {
  const log: string[] = [];
  const app = await open(stubs({ "c-test": "secret" }, log));
  await app.press("测试库");
  await app.press("新建查询");
  await app.type("SQL 编辑器", "delete from tb_assets where 1 = 0");
  app.onDialog(() => "取消");
  await app.press("运行");
  expect(app.texts()).not.toContain("执行成功，影响 3 行，已提交");
  app.onDialog(() => "执行");
  await app.press("运行");
  expect(app.texts()).toContain("执行成功，影响 3 行，已提交");
});

test("only the user's own schema shows until others are chosen, and the choice is saved", async () => {
  const modules = stubs({ "c-test": "secret" });
  const app = await open(modules);
  await app.press("测试库");
  expect(app.texts()).toContain("APP_USER");
  expect(app.texts()).not.toContain("AUDIT");
  expect(app.texts()).toContain("另有 1 个模式未显示 · 点击选择");
  await app.press("另有 1 个模式未显示 · 点击选择");
  expect(app.texts()).toContain("选择显示的模式");
  await app.press("AUDIT");
  await app.press("确定");
  expect(app.texts()).toContain("AUDIT");
  expect(app.texts()).not.toContain("另有 1 个模式未显示 · 点击选择");
  const saved = JSON.parse(modules["Vault.listConnections"]() as string);
  expect(saved[0].schemas).toEqual(["AUDIT", "APP_USER"]);
});

test("⌘F finds a value in the page and steps through the matches", async () => {
  const app = await open(stubs({ "c-test": "secret" }));
  await app.press("测试库");
  await app.press("TB_ASSETS");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  await app.keyboard.press("mod+f");
  await app.type("查找值", "sn-1");
  // SN-1, SN-10 … SN-19 on the first page of 50.
  expect(app.texts()).toContain("1 / 11");
  await app.press("下一个");
  expect(app.texts()).toContain("2 / 11");
  expect(app.texts().some((t) => t.startsWith("SERIAL_NO (NVARCHAR2(64)) = SN-10"))).toBe(true);
  await app.press("关闭查找");
  expect(app.texts()).not.toContain("2 / 11");
});

test("quick open connects a saved connection, then opens its tables", async () => {
  const app = await open(stubs({ "c-test": "secret" }));
  await app.keyboard.press("mod+p");
  expect(app.texts()).not.toContain("TB_USERS");
  await app.press("连接「测试库」");
  // Connected, the palette comes back listing what it read.
  expect(app.texts()).toContain("2 个对象");
  expect(app.texts()).toContain("TB_USERS");
  await app.type("快速打开", "users");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("第 1–50 行，共 120 行");
});

test("unticking 记住密码 connects without saving the password", async () => {
  const passwords: Record<string, string> = {};
  const app = await open(stubs(passwords));
  await app.press("测试库");
  await app.type("密码", "secret");
  await app.press("记住密码");
  await app.press("连接");
  expect(app.texts()).toContain("TB_ASSETS");
  expect("c-test" in passwords).toBe(false);
});

test("creating and connecting a SQLite connection needs no password and pages with LIMIT/OFFSET", async () => {
  const log: string[] = [];
  const base = stubs({}, log);
  let saved: unknown[] = [];
  const modules = {
    ...base,
    "Database.health": JSON.stringify({ status: "ok", nativeVersion: "0.1.0", driverApiVersion: "0.1.2", drivers: ["oracle", "postgres", "mysql", "sqlite"] }),
    "Files.pickSqlite": () => JSON.stringify({ path: "/tmp/demo.db", name: "demo.db" }),
    "Vault.listConnections": () => JSON.stringify(saved),
    "Vault.saveConnections": (json: string) => {
      saved = JSON.parse(json);
      return "null";
    },
    "Database.connect": (configJson: string, password?: string) => {
      const cfg = JSON.parse(configJson);
      if (cfg.kind === "sqlite") {
        expect(password == null).toBe(true);
        return JSON.stringify({ id: "sqlite-1", kind: "sqlite", serverVersion: "SQLite 3.50.0" });
      }
      return base["Database.connect"](configJson, password ?? "");
    },
    "Database.listSchemas": () => JSON.stringify([{ name: "main" }]),
    "Database.listTables": (_c: string, schema: string) => JSON.stringify([{ schema, name: "notes", kind: "table" }]),
    "Database.describeTable": (_c: string, schema: string, table: string) =>
      JSON.stringify({
        table: { schema, name: table, kind: "table" },
        columns: [
          { name: "id", dataType: "INTEGER", nullable: false, primaryKey: true, defaultValue: null },
          { name: "title", dataType: "TEXT", nullable: true, primaryKey: false, defaultValue: null },
        ],
      }),
    "Database.executeQuery": (_c: string, json: string) => {
      const request = JSON.parse(json) as { sql: string };
      log.push(request.sql);
      return JSON.stringify({
        queryId: "q",
        columns: [
          { name: "id", dataType: "INTEGER" },
          { name: "title", dataType: "TEXT" },
        ],
        rows: [[{ type: "int", value: 1 }, { type: "text", value: "hello" }]],
        rowsAffected: null,
        truncated: false,
        elapsedMs: 1,
      });
    },
  };
  const app = await open(modules);
  await app.press("添加第一个连接");
  await app.press("数据库类型：SQLite");
  await app.press("选择已有文件…");
  await app.press("保存");
  expect(app.texts()).toContain("demo.db");
  await app.press("demo.db");
  expect(app.texts()).not.toContain("连接「demo.db」");
  expect(app.texts()).toContain("notes");
  await app.press("notes");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("hello");
  expect(log.some((s) => s.includes('FROM "main"."notes"') && s.includes("LIMIT 51 OFFSET 0"))).toBe(true);
});

test("read-only protection blocks mutations and snippets + explain work end to end", async () => {
  const log: string[] = [];
  const base = stubs({ "c-prod": "secret" }, log);
  const snippets: { id: number; title: string; dialect: string; sql: string; updatedAt: number }[] = [];
  let nextSnippet = 1;
  const prodConn = { id: "c-prod", name: "线上主库", config: CONFIG, environment: "prod", readOnly: true };
  const modules = {
    ...base,
    "Vault.listConnections": () => JSON.stringify([prodConn]),
    "Vault.listSnippets": (search: string) =>
      JSON.stringify(snippets.filter((s) => !search || s.title.includes(search) || s.sql.includes(search))),
    "Vault.saveSnippet": (json: string) => {
      const item = JSON.parse(json);
      const saved = { ...item, id: item.id || nextSnippet++ };
      const idx = snippets.findIndex((s) => s.id === saved.id);
      if (idx >= 0) snippets[idx] = saved;
      else snippets.unshift(saved);
      return JSON.stringify(saved);
    },
    "Vault.deleteSnippet": (id: number) => {
      const idx = snippets.findIndex((s) => s.id === id);
      if (idx >= 0) snippets.splice(idx, 1);
      return "null";
    },
  };
  const app = await open(modules);
  expect(app.texts()).toContain("生产");
  expect(app.texts()).toContain("只读");
  await app.press("线上主库");
  await app.press("新建查询");
  await app.type("SQL 编辑器", "delete from tb_assets where 1 = 0");
  await app.press("运行");
  expect(app.texts()).toContain("当前连接已开启「只读保护」，已拦截写入或结构修改操作");

  await app.press("SQL 常用片段");
  await app.press("新建片段");
  await app.type("片段名称", "查资产总数");
  await app.type("片段 SQL 内容", "SELECT COUNT(*) FROM tb_assets");
  await app.press("保存片段");
  expect(app.texts()).toContain("查资产总数");
  await app.press("新标签打开");
  await app.press("查看执行计划");
  expect(log.some((s) => s.startsWith("EXPLAIN PLAN FOR"))).toBe(true);
});

test("next page is prefetched in the background and QuickOpen runs app commands", async () => {
  const log: string[] = [];
  const app = await open(stubs({ "c-test": "secret" }, log));
  await app.press("测试库");
  await app.press("TB_ASSETS");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("第 1–50 行，共 120 行");
  // Page 1 was already prefetched into cache in the background after page 0 loaded.
  const page1Sql = "SELECT *\nFROM APP_USER.TB_ASSETS\nOFFSET 50 ROWS FETCH NEXT 50 ROWS ONLY";
  expect(log.filter((s) => s === page1Sql).length).toBe(1);
  await app.press("下一页");
  expect(app.texts()).toContain("第 51–100 行，共 120 行");
  // Clicking Next served page 1 directly from the prefetched cache without re-querying it.
  expect(log.filter((s) => s === page1Sql).length).toBe(1);

  // QuickOpen (⌘P) switches tabs and runs quick commands.
  await app.keyboard.press("mod+p");
  await app.type("快速打开", "查询 1");
  await app.keyboard.press("Enter");
  expect(app.texts()).toContain("默认模式 APP_USER");
});

test("workspace tabs restore on launch, env filter narrows sidebar, and scripts show multi-result tabs", async () => {
  const base = stubs({ "c-dev": "secret", "c-prod": "secret" });
  const conns = [
    { id: "c-dev", name: "开发库", config: CONFIG, environment: "dev" },
    { id: "c-prod", name: "生产库", config: CONFIG, environment: "prod" },
  ];
  const savedWorkspace = JSON.stringify({
    tabs: [
      { title: "用户查询", connectionId: "c-dev", sql: "SELECT 1 FROM DUAL;\nSELECT 2 FROM DUAL" },
      { title: "巡检脚本", connectionId: "c-prod", sql: "SELECT 99 FROM DUAL" },
    ],
    activeIndex: 0,
  });
  const app = await open({
    ...base,
    "Vault.listConnections": () => JSON.stringify(conns),
    "Vault.getPreference": (key: string) => (key === "workspace" ? JSON.stringify(savedWorkspace) : "null"),
    "Vault.setPreference": () => "null",
    "Database.executeQuery": (_c: string, json: string) => {
      const { sql } = JSON.parse(json) as { sql: string };
      if (/SELECT 1/i.test(sql)) {
        return JSON.stringify({ queryId: "q1", columns: [{ name: "FIRST_VAL", dataType: "NUMBER" }], rows: [[{ type: "int", value: 111 }]], rowsAffected: null, truncated: false, elapsedMs: 1 });
      }
      return JSON.stringify({ queryId: "q2", columns: [{ name: "SECOND_VAL", dataType: "NUMBER" }], rows: [[{ type: "int", value: 222 }]], rowsAffected: null, truncated: false, elapsedMs: 1 });
    },
  });

  // Both saved query tabs were restored from docklet.db.
  expect(app.texts()).toContain("用户查询");
  expect(app.texts()).toContain("巡检脚本");

  // Environment filter chips narrow the sidebar connection list.
  const devBefore = app.count("text:开发库");
  expect(devBefore).toBeGreaterThanOrEqual(2);
  expect(app.texts()).toContain("生产库");
  await app.press("按环境筛选：生产");
  expect(app.texts()).toContain("生产库");
  expect(app.count("text:开发库")).toBeLessThan(devBefore);
  await app.press("按环境筛选：全部");
  expect(app.count("text:开发库")).toBe(devBefore);

  // Running a multi-SELECT script produces Result 1 & Result 2 tabs that switch cleanly.
  await app.press("运行全部");
  expect(app.texts()).toContain("结果 1 (1 行)");
  expect(app.texts()).toContain("结果 2 (1 行)");
  expect(app.texts()).toContain("222");
  await app.press("结果集 1");
  expect(app.texts()).toContain("111");
});

test("connection refresh reloads tables, and Global Data Search surfaces table-load errors and retries", async () => {
  const base = stubs({ "c-test": "secret" });
  let tableList = ["TB_ASSETS", "TB_USERS"];
  let failTables: string | null = null;

  const app = await open({
    ...base,
    "Database.listTables": (_c: string, schema: string) => {
      if (failTables) fail({ code: "query", message: failTables });
      return JSON.stringify(tableList.map((name) => ({ schema, name, kind: "table" })));
    },
    "Database.executeQuery": (_c: string, json: string) => {
      const req = JSON.parse(json) as { queryId: string; sql: string };
      if (/FROM APP_USER\.TB_ASSETS WHERE /i.test(req.sql) && /SN-1/i.test(req.sql)) {
        return JSON.stringify({
          queryId: req.queryId,
          columns: [
            { name: "ID", dataType: "NUMBER(20)" },
            { name: "SERIAL_NO", dataType: "NVARCHAR2(64)" },
          ],
          rows: [[{ type: "text", value: "1" }, { type: "text", value: "SN-1" }]],
          rowsAffected: null,
          truncated: false,
          elapsedMs: 1,
        });
      }
      return JSON.stringify({
        queryId: req.queryId,
        columns: [],
        rows: [],
        rowsAffected: null,
        truncated: false,
        elapsedMs: 1,
      });
    },
  });

  // 1. Connect cleanly: sidebar loads tables without getting stuck on 加载中….
  await app.press("测试库");
  expect(app.texts()).not.toContain("加载中…");
  expect(app.texts()).toContain("表 (2)");
  expect(app.texts()).toContain("TB_ASSETS");

  // 2. Connection-level Refresh passes force=true and reloads newly added tables.
  tableList = ["TB_ASSETS", "TB_USERS", "TB_NEW_ORDERS"];
  await app.press("刷新已连接的数据库");
  expect(app.texts()).toContain("表 (3)");
  expect(app.texts()).toContain("TB_NEW_ORDERS");

  // 3. When loading a schema's tables fails, Global Data Search surfaces the real error (not "没有可扫描的表") and retries cleanly.
  failTables = "ORA-03113: 通信通道的文件结尾";
  await app.press("刷新已连接的数据库");
  await app.keyboard.press("mod+k");
  await app.press("数据搜索");
  await app.type("全局搜索关键词", "SN-1");
  await app.press("开始搜索");
  expect(app.texts().some((t) => t.includes("读取表列表失败") && t.includes("ORA-03113"))).toBe(true);
  expect(app.texts()).not.toContain("所选模式下没有可扫描的表");

  failTables = null;
  await app.press("开始搜索");
  expect(app.texts()).toContain("APP_USER.TB_ASSETS");
});
