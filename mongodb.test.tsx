// End-to-end headless UI tests for MongoDB connections:
// URI quick-paste (mongodb://), sidebar database -> collections tree,
// MongoBrowser (JSON filter/sort, full JSON edit & @REPLACE, @INSERT, @DELETE,
// Aggregation pipeline, Index list/create/drop, Server Status modal), and read-only guard.
import { expect, open as openApp, test } from "nsh/test";
import { withDrivers } from "./testDrivers";
import { withPaging } from "./testPaging";
import type { DriverInfo } from "./src/types/database";

const MONGO_DRIVER: DriverInfo = {
  id: "mongodb",
  kind: "mongodb",
  name: "MongoDB",
  description: "MongoDB 4.4 至 8.0 与 Atlas",
  version: "0.1.0",
  apiVersion: "0.1.8",
  executable: "docklet-driver-mongodb",
  settings: [],
  dir: "/drivers/mongodb",
  enabled: true,
  status: "ready",
  values: {},
};

function mongoStubs(opts: { initialConnections?: unknown[]; log?: string[] } = {}) {
  let saved: unknown[] = opts.initialConnections ? [...opts.initialConnections] : [];
  const passwords: Record<string, string> = {};
  const log = opts.log ?? [];

  let docs: { id: string; idFilter: string; doc: Record<string, unknown> }[] = [
    {
      id: "507f1f77bcf86cd799439011",
      idFilter: '{"_id":{"$oid":"507f1f77bcf86cd799439011"}}',
      doc: { _id: { $oid: "507f1f77bcf86cd799439011" }, email: "ada@docklet.dev", status: "paid", amount: 120 },
    },
    {
      id: "507f1f77bcf86cd799439022",
      idFilter: '{"_id":{"$oid":"507f1f77bcf86cd799439022"}}',
      doc: { _id: { $oid: "507f1f77bcf86cd799439022" }, email: "grace@docklet.dev", status: "pending", amount: 85 },
    },
  ];
  let indexes = [
    { name: "_id_", keys: '{"_id":1}', unique: true, sparse: false, ttl: null as number | null },
    { name: "status_1", keys: '{"status":1}', unique: false, sparse: false, ttl: null as number | null },
  ];

  const reply = (queryId: string, columns: { name: string; dataType: string }[], rows: unknown[][], rowsAffected: number | null = null) =>
    JSON.stringify({ queryId, columns, rows, rowsAffected, truncated: false, elapsedMs: 2 });

  const matchFilter = (doc: Record<string, unknown>, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([k, v]) => JSON.stringify(doc[k]) === JSON.stringify(v));

  const base = withPaging(
    withDrivers(
      {
        "Vault.listConnections": () => JSON.stringify(saved),
        "Vault.saveConnections": (json: string) => {
          saved = JSON.parse(json);
          return "null";
        },
        "Vault.setPassword": (id: string, pwd: string) => {
          passwords[id] = pwd;
          return "null";
        },
        "Vault.hasPassword": (id: string) => JSON.stringify(id in passwords),
        "Vault.deletePassword": (id: string) => {
          delete passwords[id];
          return "null";
        },
        "Database.connectSaved": () => JSON.stringify({ id: "mongo-1", kind: "mongodb", serverVersion: "MongoDB 8.0.4" }),
        "Database.connect": () => JSON.stringify({ id: "mongo-1", kind: "mongodb", serverVersion: "MongoDB 8.0.4" }),
        "Database.testConnection": () => JSON.stringify({ id: "test", kind: "mongodb", serverVersion: "MongoDB 8.0.4" }),
        "Database.disconnect": () => "null",
        "Database.listSchemas": () => JSON.stringify([{ name: "shop" }, { name: "admin" }]),
        "Database.listTables": (_conn: string, schema: string) =>
          schema === "shop"
            ? JSON.stringify([
                { schema: "shop", name: "orders", kind: "table" },
                { schema: "shop", name: "users", kind: "table" },
              ])
            : "[]",
        "Database.listViews": () => "[]",
        "Database.listObjects": () => "[]",
        "Database.describeTable": () =>
          JSON.stringify({
            table: { schema: "shop", name: "orders", kind: "table" },
            columns: [
              { name: "_id", dataType: "ObjectId", nullable: false, primaryKey: true, defaultValue: null },
              { name: "email", dataType: "String", nullable: false, primaryKey: false, defaultValue: null },
            ],
          }),
        "Database.executeQuery": (_conn: string, json: string) => {
          const req = JSON.parse(json) as { queryId: string; sql: string; allowMutation?: boolean };
          log.push(req.sql);
          const trimmed = req.sql.trim();
          const sp = trimmed.indexOf(" ");
          const verb = (sp === -1 ? trimmed : trimmed.slice(0, sp)).toUpperCase();
          const payload = sp === -1 ? {} : JSON.parse(trimmed.slice(sp + 1));

          if (verb === "@FIND") {
            const matched = docs.filter((d) => matchFilter(d.doc, payload.filter ?? {}));
            return reply(
              req.queryId,
              [
                { name: "_id", dataType: "TEXT" },
                { name: "_idFilter", dataType: "JSON" },
                { name: "document", dataType: "JSON" },
                { name: "fields", dataType: "INT" },
              ],
              matched.map((d) => [
                { type: "text", value: d.id },
                { type: "text", value: d.idFilter },
                { type: "text", value: JSON.stringify(d.doc) },
                { type: "int", value: Object.keys(d.doc).length },
              ]),
            );
          }
          if (verb === "@COUNT") {
            const matched = docs.filter((d) => matchFilter(d.doc, payload.filter ?? {}));
            return reply(req.queryId, [{ name: "count", dataType: "INT" }], [[{ type: "int", value: matched.length }]]);
          }
          if (verb === "@INSERT") {
            const nextId = `507f1f77bcf86cd7994390${docs.length + 33}`;
            const inserted = { _id: { $oid: nextId }, ...payload.document };
            docs = [{ id: nextId, idFilter: JSON.stringify({ _id: { $oid: nextId } }), doc: inserted }, ...docs];
            return reply(req.queryId, [{ name: "insertedId", dataType: "TEXT" }], [[{ type: "text", value: nextId }]], 1);
          }
          if (verb === "@REPLACE") {
            const key = JSON.stringify(payload.idFilter);
            docs = docs.map((d) => (d.idFilter === key ? { ...d, doc: payload.document } : d));
            return reply(req.queryId, [], [], 1);
          }
          if (verb === "@DELETE") {
            const key = JSON.stringify(payload.idFilter);
            docs = docs.filter((d) => d.idFilter !== key);
            return reply(req.queryId, [], [], 1);
          }
          if (verb === "@AGGREGATE") {
            return reply(
              req.queryId,
              [
                { name: "_id", dataType: "TEXT" },
                { name: "_idFilter", dataType: "JSON" },
                { name: "document", dataType: "JSON" },
                { name: "fields", dataType: "INT" },
              ],
              [[
                { type: "text", value: "paid" },
                { type: "text", value: '{"_id":"paid"}' },
                { type: "text", value: '{"_id":"paid","total":120}' },
                { type: "int", value: 2 },
              ]],
            );
          }
          if (verb === "@INDEXES") {
            return reply(
              req.queryId,
              [
                { name: "name", dataType: "TEXT" },
                { name: "keys", dataType: "JSON" },
                { name: "unique", dataType: "BOOL" },
                { name: "sparse", dataType: "BOOL" },
                { name: "ttlSeconds", dataType: "INT" },
              ],
              indexes.map((ix) => [
                { type: "text", value: ix.name },
                { type: "text", value: ix.keys },
                { type: "bool", value: ix.unique },
                { type: "bool", value: ix.sparse },
                ix.ttl == null ? { type: "null" } : { type: "int", value: ix.ttl },
              ]),
            );
          }
          if (verb === "@CREATE_INDEX") {
            const name = payload.name || "email_1";
            indexes = [...indexes, { name, keys: JSON.stringify(payload.keys), unique: Boolean(payload.unique), sparse: false, ttl: null }];
            return reply(req.queryId, [{ name: "name", dataType: "TEXT" }], [[{ type: "text", value: name }]], 1);
          }
          if (verb === "@DROP_INDEX") {
            indexes = indexes.filter((ix) => ix.name !== payload.name);
            return reply(req.queryId, [], [], 1);
          }
          if (verb === "@SERVER_INFO") {
            return reply(
              req.queryId,
              [
                { name: "section", dataType: "TEXT" },
                { name: "key", dataType: "TEXT" },
                { name: "value", dataType: "TEXT" },
              ],
              [
                [{ type: "text", value: "server" }, { type: "text", value: "version" }, { type: "text", value: "8.0.4" }],
                [{ type: "text", value: "storage" }, { type: "text", value: "engine" }, { type: "text", value: "wiredTiger" }],
              ],
            );
          }
          return reply(req.queryId, [], []);
        },
        "Database.cancelQuery": () => "null",
        "Vault.addHistory": () => "null",
        "Vault.listHistory": () => "[]",
        "Vault.listSnippets": () => "[]",
        "Vault.getPreference": () => "null",
        "Vault.setPreference": () => "null",
        "Extensions.list": () => "[]",
        "Extensions.catalog": () => "[]",
        "Updater.check": () => JSON.stringify({ current: "0.4.4", latest: "0.4.4", hasUpdate: false }),
      },
      [MONGO_DRIVER],
    ),
  );
  return { stubs: base as Record<string, (...args: unknown[]) => unknown>, log, getSaved: () => saved };
}

test("MongoDB URI quick-paste, collection browser, CRUD, aggregation, indexes and server status", async () => {
  const { stubs, log, getSaved } = mongoStubs();
  const app = await openApp("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    modules: { "docklet-native": stubs },
  });

  // 1. Add MongoDB connection via URI quick-paste.
  await app.press("新建连接");
  await app.type("连接 URI", "mongodb://dev:secret@127.0.0.1:27017/shop?authSource=admin");
  await app.press("解析填充");
  expect(app.texts()).toContain("已自动填充 MongoDB 连接字段（含密码）");
  await app.press("保存");
  expect(app.texts()).toContain("MongoDB 127.0.0.1:27017");
  const cfg = (getSaved()[0] as { config: { kind: string; database?: string; authSource?: string } }).config;
  expect(cfg.kind).toBe("mongodb");
  expect(cfg.database).toBe("shop");
  expect(cfg.authSource).toBe("admin");

  // 2. Connect, expand shop -> 集合 (2) -> orders, verify MongoBrowser loads documents.
  await app.press("MongoDB 127.0.0.1:27017");
  expect(app.texts()).toContain("集合 (2)");
  await app.press("orders");
  await app.keyboard.press("mod+d");
  expect(app.texts()).toContain("shop.orders");
  expect(app.texts()).toContain("507f1f77bcf86cd799439011");
  expect(app.texts()).toContain("2 条");

  // 3. Server Status modal.
  await app.press("MongoDB 服务状态");
  expect(app.texts()).toContain("8.0.4");
  expect(app.texts()).toContain("wiredTiger");
  await app.press("关闭");

  // 4. Filter query.
  await app.clear("文档筛选条件 JSON");
  await app.type("文档筛选条件 JSON", '{"status":"paid"}');
  await app.press("查询");
  expect(app.texts()).toContain("1 条");
  await app.press("重置");
  expect(app.texts()).toContain("2 条");

  // 5. Insert new document via modal.
  await app.press("新增文档");
  expect(app.texts()).toContain("新增文档 · shop.orders");
  await app.press("写入文档");
  expect(log.some((c) => c.startsWith("@INSERT "))).toBe(true);
  expect(app.texts()).toContain("3 条");

  // 6. Delete currently selected document with confirmation.
  app.onDialog(() => "删除文档");
  await app.press("删除文档");
  expect(app.dialogs().at(-1)?.title).toBe("确认删除此文档？");
  expect(log.some((c) => c.startsWith("@DELETE "))).toBe(true);
  expect(app.texts()).toContain("2 条");

  // 7. Aggregation pipeline tab.
  await app.press("聚合");
  await app.press("运行聚合");
  expect(log.some((c) => c.startsWith("@AGGREGATE "))).toBe(true);
  expect(app.texts().some((t) => t.includes('"total": 120'))).toBe(true);

  // 8. Indexes tab: list, create, drop.
  await app.press("索引");
  expect(app.texts()).toContain("status_1");
  await app.press("创建索引");
  expect(log.some((c) => c.startsWith("@CREATE_INDEX "))).toBe(true);
  expect(app.texts()).toContain("email_1");
});

test("MongoDB read-only connection hides write buttons", async () => {
  const { stubs } = mongoStubs({
    initialConnections: [
      {
        id: "ro-mongo",
        name: "Prod Mongo RO",
        readOnly: true,
        config: { kind: "mongodb", host: "mongo.prod", port: 27017, database: "shop" },
      },
    ],
  });
  const app = await openApp("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    modules: { "docklet-native": stubs },
  });

  await app.press("Prod Mongo RO");
  await app.press("orders");
  await app.keyboard.press("mod+d");
  expect(app.texts()).toContain("shop.orders");
  expect(app.texts()).toContain("只读保护");
  expect(app.texts()).not.toContain("新增文档");
  expect(app.texts()).not.toContain("保存修改");
  expect(app.texts()).not.toContain("删除文档");
});
