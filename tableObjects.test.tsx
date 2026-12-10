import { withPaging } from "./testPaging";
// A table's indexes, constraints, foreign keys, triggers, information and
// DDL, on a saved connection whose database calls are stand-ins shaped as the
// Oracle driver answers. Changes are checked by the SQL they run.
import { expect, open as openApp, test } from "nsh/test";

const CONFIG = { kind: "oracle", host: "db.example.com", port: 1521, serviceName: "orcl", connectBy: "sid", user: "app_user" };

const DETAILS = {
  comment: "资产主表",
  indexes: [
    { name: "PK_TB_ASSETS", columns: [{ name: "ID", descending: false, expression: false }], unique: true, indexType: "NORMAL", status: "VALID", constraint: "PK_TB_ASSETS" },
    { name: "IDX_ASSETS_DEPT", columns: [{ name: "DEPT_ID", descending: false, expression: false }, { name: "CREATED_AT", descending: true, expression: false }], unique: false, indexType: "NORMAL", status: "UNUSABLE", constraint: null },
  ],
  constraints: [
    { name: "PK_TB_ASSETS", kind: "primaryKey", columns: ["ID"], enabled: true, validated: true, generatedName: false, condition: null, references: null },
    { name: "CK_ASSETS_STATUS", kind: "check", columns: ["STATUS"], enabled: false, validated: false, generatedName: false, condition: "STATUS IN ('A','D')", references: null },
    { name: "FK_ASSETS_DEPT", kind: "foreignKey", columns: ["DEPT_ID"], enabled: true, validated: true, generatedName: false, condition: null, references: { schema: "APP_USER", table: "TB_USERS", columns: ["ID"], onDelete: "SET NULL" } },
  ],
  referencedBy: [{ name: "FK_LOGS_ASSET", schema: "APP_USER", table: "TB_ASSET_LOGS", columns: ["ASSET_ID"], referencedColumns: ["ID"], onDelete: "CASCADE", enabled: true }],
  triggers: [{ name: "TRG_ASSETS_AUDIT", timing: "BEFORE EACH ROW", event: "UPDATE", enabled: true, source: "CREATE OR REPLACE TRIGGER TRG_ASSETS_AUDIT\nBEFORE UPDATE ON TB_ASSETS\nFOR EACH ROW\nBEGIN\n  :new.updated_at := SYSDATE;\nEND;" }],
  stats: { numRows: 28706, sizeBytes: 12 * 1024 * 1024, tablespace: "USERS", partitioned: false, temporary: false, created: "2024-01-02 03:04:05", lastDdl: "2026-12-01 10:00:00", lastAnalyzed: "2026-12-08 22:00:01" },
  viewQuery: null,
};

const fail = (error: object) => {
  throw new Error(JSON.stringify(error));
};

function stubs(log: string[]) {
  const passwords: Record<string, string> = { "c-test": "secret" };
  const columns = [
    { name: "ID", dataType: "NUMBER(20)", nullable: false, primaryKey: true, defaultValue: null, comment: "主键" },
    { name: "DEPT_ID", dataType: "NUMBER(20)", nullable: true, primaryKey: false, defaultValue: null },
    { name: "CREATED_AT", dataType: "DATE", nullable: true, primaryKey: false, defaultValue: null },
  ];
  return {
    "Vault.listConnections": () => JSON.stringify([{ id: "c-test", name: "测试库", config: CONFIG }]),
    "Vault.saveConnections": () => "null",
    "Vault.setPassword": () => "null",
    "Vault.hasPassword": (id: string) => JSON.stringify(id in passwords),
    "Vault.deletePassword": () => "null",
    "Database.connectSaved": () => JSON.stringify({ id: "oracle-1", kind: "oracle", serverVersion: "Oracle Database 19c" }),
    "Database.disconnect": () => "null",
    "Database.listSchemas": () => JSON.stringify([{ name: "APP_USER" }]),
    "Database.listTables": (_c: string, schema: string) => JSON.stringify(["TB_ASSETS", "TB_USERS"].map((name) => ({ schema, name, kind: "table" }))),
    "Database.listViews": () => "[]",
    "Database.describeTable": (_c: string, schema: string, table: string) =>
      JSON.stringify({ table: { schema, name: table, kind: "table" }, columns: table === "TB_USERS" ? [{ name: "ID", dataType: "NUMBER(20)", nullable: false, primaryKey: true, defaultValue: null }] : columns }),
    "Database.describeDetails": () => JSON.stringify(DETAILS),
    "Database.objectDdl": () => JSON.stringify('CREATE TABLE "APP_USER"."TB_ASSETS"\n( "ID" NUMBER(20,0) NOT NULL ENABLE\n);'),
    "Database.executeQuery": (_c: string, json: string) => {
      const request = JSON.parse(json) as { sql: string; allowMutation?: boolean };
      if (!request.allowMutation) return fail({ code: "mutationNotConfirmed" });
      log.push(request.sql);
      return JSON.stringify({ queryId: "q", columns: [], rows: [], rowsAffected: 0, truncated: false, elapsedMs: 1 });
    },
  };
}

const open = (log: string[]) =>
  openApp("./App.tsx", { platform: "macos", width: 1280, height: 800, modules: { "docklet-native": withPaging(stubs(log)) as never } });

async function structure(log: string[]) {
  const app = await open(log);
  await app.press("测试库");
  await app.press("TB_ASSETS");
  await app.keyboard.press("mod+d");
  app.onDialog(() => "执行");
  return app;
}

test("indexes: listed with their keys, created from picked columns, dropped", async () => {
  const log: string[] = [];
  const app = await structure(log);
  expect(app.texts()).toContain("主键"); // the column comment, in the column list
  await app.press("索引");
  expect(app.texts()).toContain("DEPT_ID, CREATED_AT DESC");
  expect(app.texts()).toContain("UNUSABLE");

  await app.press("新建索引");
  // The name starts as IDX_<table>_.
  await app.type("索引名称", "created");
  await app.press("索引列 CREATED_AT");
  await app.press("索引列 ID");
  await app.press("CREATED_AT 降序");
  await app.press("创建");
  expect(log).toEqual(["CREATE INDEX APP_USER.IDX_TB_ASSETS_CREATED ON APP_USER.TB_ASSETS (CREATED_AT DESC, ID);"]);

  await app.press("IDX_ASSETS_DEPT");
  await app.press("删除索引");
  expect(log[1]).toBe("DROP INDEX APP_USER.IDX_ASSETS_DEPT;");
});

test("constraints and foreign keys both ways", async () => {
  const log: string[] = [];
  const app = await structure(log);
  await app.press("约束");
  expect(app.texts()).toContain("STATUS IN ('A','D')");
  expect(app.texts()).not.toContain("FK_ASSETS_DEPT");
  await app.press("CK_ASSETS_STATUS");
  await app.press("启用约束");
  expect(log).toEqual(["ALTER TABLE APP_USER.TB_ASSETS ENABLE CONSTRAINT CK_ASSETS_STATUS;"]);

  await app.press("外键");
  expect(app.texts()).toContain("APP_USER.TB_USERS");
  expect(app.texts()).toContain("置为 NULL（SET NULL）");
  expect(app.texts()).toContain("APP_USER.TB_ASSET_LOGS");

  await app.press("新建外键");
  await app.press("外键列 DEPT_ID");
  await app.press("被引用的表");
  // The tree lists TB_USERS too; the open picker's option is matched first.
  await app.press("TB_USERS >> nth=0");
  await app.type("外键名称", "DEPT");
  expect(app.texts()).toContain("ALTER TABLE APP_USER.TB_ASSETS ADD CONSTRAINT FK_TB_ASSETS_DEPT FOREIGN KEY (DEPT_ID) REFERENCES APP_USER.TB_USERS (ID);");
});

test("information, comment, and the database's DDL", async () => {
  const log: string[] = [];
  const app = await structure(log);
  await app.press("信息");
  expect(app.texts()).toContain("28,706");
  expect(app.texts()).toContain("12.0 MB");
  await app.type("表注释", "，含报废");
  await app.press("保存注释");
  expect(log).toEqual(["COMMENT ON TABLE APP_USER.TB_ASSETS IS '资产主表，含报废';"]);

  await app.press("触发器");
  expect(app.texts()).toContain("BEFORE EACH ROW");

  await app.press("DDL");
  expect(app.texts()).toContain("DBMS_METADATA");
});
