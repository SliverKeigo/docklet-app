// End-to-end headless UI tests for Redis connections:
// URI quick-paste, passwordless & password connect, sidebar db key counts,
// RedisBrowser (SCAN, prefix tree, String/JSON edit with KEEPTTL, Hash CRUD,
// New Key modal, TTL update, Delete confirmation, read-only guard), and Redis command console.
import { expect, open as openApp, test } from "nsh/test";
import { withDrivers } from "./testDrivers";
import { withPaging } from "./testPaging";
import type { DriverInfo } from "./src/types/database";

const REDIS_DRIVER: DriverInfo = {
  id: "redis",
  kind: "redis",
  name: "Redis",
  description: "Redis 5 至 7 / Valkey",
  version: "0.1.0",
  apiVersion: "0.1.7",
  executable: "docklet-driver-redis",
  settings: [],
  dir: "/drivers/redis",
  enabled: true,
  status: "ready",
  values: {},
};

const fail = (error: object) => {
  throw new Error(JSON.stringify(error));
};

function redisStubs(opts: { initialConnections?: unknown[]; passwords?: Record<string, string>; log?: string[] } = {}) {
  let saved: unknown[] = opts.initialConnections ? [...opts.initialConnections] : [];
  const passwords: Record<string, string> = { ...(opts.passwords ?? {}) };
  const log = opts.log ?? [];

  type Entry =
    | { type: "string"; value: string; pttl: number }
    | { type: "hash"; fields: Record<string, string>; pttl: number }
    | { type: "list"; items: string[]; pttl: number }
    | { type: "zset"; items: { member: string; score: string }[]; pttl: number };

  const store: Record<number, Record<string, Entry>> = {
    0: {
      "user:1": { type: "string", value: '{"name":"Alice"}', pttl: 60000 },
      "user:2": { type: "string", value: "bob", pttl: -1 },
      "order:9": { type: "hash", fields: { status: "paid", total: "128.5" }, pttl: -1 },
      "rank:daily": { type: "zset", items: [{ member: "alice", score: "99.5" }], pttl: -1 },
    },
    2: {
      "cache:home": { type: "string", value: "ok", pttl: 30000 },
    },
  };

  const unquote = (s: string) => s.replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
  const splitArgs = (line: string) => {
    const out: string[] = [];
    const re = /"((?:\\.|[^"])*)"|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line))) out.push(m[1] !== undefined ? unquote(`"${m[1]}"`) : m[2]);
    return out;
  };

  const reply = (queryId: string, columns: { name: string; dataType: string }[], rows: unknown[][]) =>
    JSON.stringify({ queryId, columns, rows, rowsAffected: null, truncated: false, elapsedMs: 1 });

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
      "Database.connectSaved": (_cfg: string, id: string) => {
        if (passwords[id] === "secret" || !(id in passwords)) {
          return JSON.stringify({ id: "redis-1", kind: "redis", serverVersion: "Redis 7.2.4" });
        }
        return fail({ code: "authenticationFailed" });
      },
      "Database.connect": () => JSON.stringify({ id: "redis-1", kind: "redis", serverVersion: "Redis 7.2.4" }),
      "Database.testConnection": () => JSON.stringify({ id: "test", kind: "redis", serverVersion: "Redis 7.2.4" }),
      "Database.disconnect": () => "null",
      "Database.listSchemas": () => JSON.stringify(Array.from({ length: 16 }, (_, i) => ({ name: `db${i}` }))),
      "Database.listTables": () => "[]",
      "Database.listViews": () => "[]",
      "Database.executeQuery": (_conn: string, json: string) => {
        const req = JSON.parse(json) as { queryId: string; sql: string; allowMutation?: boolean };
        log.push(req.sql);
        const args = splitArgs(req.sql.trim());
        const head = (args[0] ?? "").toUpperCase();

        if (head === "@KEYSPACE") {
          const rows = Array.from({ length: 16 }, (_, i) => {
            const count = Object.keys(store[i] ?? {}).length;
            return [
              { type: "int", value: i },
              { type: "text", value: `db${i}` },
              { type: "int", value: count },
              { type: "int", value: 0 },
              { type: "int", value: 0 },
            ];
          });
          return reply(
            req.queryId,
            [
              { name: "db", dataType: "INT" },
              { name: "name", dataType: "TEXT" },
              { name: "keys", dataType: "INT" },
              { name: "expires", dataType: "INT" },
              { name: "avg_ttl", dataType: "INT" },
            ],
            rows,
          );
        }

        if (head === "@SCAN") {
          const db = Number(args[1] ?? "0");
          const pat = args[3] ?? "*";
          const re = new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
          const dbMap = store[db] ?? {};
          const rows = Object.entries(dbMap)
            .filter(([k]) => re.test(k))
            .map(([k, v]) => [
              { type: "text", value: "0" },
              { type: "text", value: k },
              { type: "text", value: v.type },
              { type: "int", value: v.pttl },
            ]);
          return reply(
            req.queryId,
            [
              { name: "cursor", dataType: "TEXT" },
              { name: "key", dataType: "TEXT" },
              { name: "key_type", dataType: "TEXT" },
              { name: "pttl", dataType: "INT" },
            ],
            rows,
          );
        }

        if (head === "@INSPECT") {
          const db = Number(args[1] ?? "0");
          const key = args[2] ?? "";
          const entry = (store[db] ?? {})[key];
          const cols = [
            { name: "key_type", dataType: "TEXT" },
            { name: "pttl", dataType: "INT" },
            { name: "memory_bytes", dataType: "INT" },
            { name: "length", dataType: "INT" },
            { name: "field", dataType: "TEXT" },
            { name: "value", dataType: "TEXT" },
            { name: "score", dataType: "TEXT" },
          ];
          if (!entry) return reply(req.queryId, cols, []);
          if (entry.type === "string") {
            return reply(req.queryId, cols, [
              [
                { type: "text", value: "string" },
                { type: "int", value: entry.pttl },
                { type: "int", value: 96 },
                { type: "int", value: entry.value.length },
                { type: "null" },
                { type: "text", value: entry.value },
                { type: "null" },
              ],
            ]);
          }
          if (entry.type === "hash") {
            const entries = Object.entries(entry.fields);
            return reply(
              req.queryId,
              cols,
              entries.map(([f, v]) => [
                { type: "text", value: "hash" },
                { type: "int", value: entry.pttl },
                { type: "int", value: 192 },
                { type: "int", value: entries.length },
                { type: "text", value: f },
                { type: "text", value: v },
                { type: "null" },
              ]),
            );
          }
          if (entry.type === "zset") {
            return reply(
              req.queryId,
              cols,
              entry.items.map((it) => [
                { type: "text", value: "zset" },
                { type: "int", value: entry.pttl },
                { type: "int", value: 128 },
                { type: "int", value: entry.items.length },
                { type: "null" },
                { type: "text", value: it.member },
                { type: "text", value: it.score },
              ]),
            );
          }
          return reply(req.queryId, cols, []);
        }

        // Unwrap optional @DB <n> prefix
        let db = 0;
        let cmdArgs = args;
        if (head === "@DB") {
          db = Number(args[1] ?? "0");
          cmdArgs = args.slice(2);
        }
        const op = (cmdArgs[0] ?? "").toUpperCase();
        const isMut = ["SET", "DEL", "UNLINK", "EXPIRE", "PERSIST", "RENAME", "HSET", "HDEL"].includes(op);
        if (isMut && !req.allowMutation) return fail({ code: "mutationNotConfirmed" });

        const dbMap = (store[db] ??= {});
        if (op === "GET") {
          const e = dbMap[cmdArgs[1] ?? ""];
          return reply(req.queryId, [{ name: "result", dataType: "TEXT" }], [[e?.type === "string" ? { type: "text", value: e.value } : { type: "null" }]]);
        }
        if (op === "SET") {
          const k = cmdArgs[1] ?? "";
          const v = cmdArgs[2] ?? "";
          const keepTtl = cmdArgs.some((a) => a.toUpperCase() === "KEEPTTL");
          const prevPttl = keepTtl && dbMap[k] ? dbMap[k].pttl : -1;
          dbMap[k] = { type: "string", value: v, pttl: prevPttl };
          return reply(req.queryId, [{ name: "result", dataType: "TEXT" }], [[{ type: "text", value: "OK" }]]);
        }
        if (op === "HSET") {
          const k = cmdArgs[1] ?? "";
          const f = cmdArgs[2] ?? "";
          const v = cmdArgs[3] ?? "";
          const cur = dbMap[k];
          if (cur && cur.type === "hash") cur.fields[f] = v;
          else dbMap[k] = { type: "hash", fields: { [f]: v }, pttl: -1 };
          return reply(req.queryId, [{ name: "result", dataType: "TEXT" }], [[{ type: "int", value: 1 }]]);
        }
        if (op === "EXPIRE") {
          const e = dbMap[cmdArgs[1] ?? ""];
          if (e) e.pttl = Number(cmdArgs[2] ?? "0") * 1000;
          return reply(req.queryId, [{ name: "result", dataType: "TEXT" }], [[{ type: "int", value: e ? 1 : 0 }]]);
        }
        if (op === "PERSIST") {
          const e = dbMap[cmdArgs[1] ?? ""];
          if (e) e.pttl = -1;
          return reply(req.queryId, [{ name: "result", dataType: "TEXT" }], [[{ type: "int", value: e ? 1 : 0 }]]);
        }
        if (op === "INFO") {
          return reply(
            req.queryId,
            [{ name: "section", dataType: "TEXT" }, { name: "key", dataType: "TEXT" }, { name: "value", dataType: "TEXT" }],
            [
              [{ type: "text", value: "Server" }, { type: "text", value: "redis_version" }, { type: "text", value: "8.0.1" }],
              [{ type: "text", value: "Server" }, { type: "text", value: "redis_mode" }, { type: "text", value: "standalone" }],
              [{ type: "text", value: "Server" }, { type: "text", value: "uptime_in_days" }, { type: "text", value: "12" }],
              [{ type: "text", value: "Memory" }, { type: "text", value: "used_memory_human" }, { type: "text", value: "13.5M" }],
              [{ type: "text", value: "Memory" }, { type: "text", value: "used_memory_peak_human" }, { type: "text", value: "18.2M" }],
              [{ type: "text", value: "Clients" }, { type: "text", value: "connected_clients" }, { type: "text", value: "6" }],
              [{ type: "text", value: "Stats" }, { type: "text", value: "instantaneous_ops_per_sec" }, { type: "text", value: "42" }],
              [{ type: "text", value: "Stats" }, { type: "text", value: "keyspace_hits" }, { type: "text", value: "900" }],
              [{ type: "text", value: "Stats" }, { type: "text", value: "keyspace_misses" }, { type: "text", value: "100" }],
            ],
          );
        }
        if (op === "SLOWLOG") {
          return reply(
            req.queryId,
            [{ name: "index", dataType: "INT" }, { name: "value", dataType: "TEXT" }],
            [
              [{ type: "int", value: 0 }, { type: "text", value: JSON.stringify([9, 1734400000, 15250, ["KEYS", "*"], "127.0.0.1:5001", "cli"]) }],
            ],
          );
        }
        if (op === "DEL" || op === "UNLINK") {
          let removed = 0;
          for (const k of cmdArgs.slice(1)) {
            if (k in dbMap) {
              delete dbMap[k];
              removed++;
            }
          }
          return reply(req.queryId, [{ name: "result", dataType: "TEXT" }], [[{ type: "int", value: removed }]]);
        }
        return reply(req.queryId, [{ name: "result", dataType: "TEXT" }], [[{ type: "text", value: "PONG" }]]);
      },
      },
      [REDIS_DRIVER],
    ),
  );
  return base;
}

const open = (modules: object) =>
  openApp("./App.tsx", { platform: "macos", width: 1280, height: 800, modules: { "docklet-native": modules as never } });

test("Redis end-to-end: URI quick-paste, sidebar DB counts, Key Browser CRUD, prefix tree, and command console", async () => {
  const log: string[] = [];
  const app = await open(redisStubs({ log }));

  // 1. Create a Redis connection using URI quick-paste.
  await app.press("新建连接");
  await app.type("连接 URI", "redis://:secret@127.0.0.1:6379/0");
  await app.press("解析填充");
  expect(app.texts()).toContain("已自动填充 Redis 连接字段（含密码）");
  await app.press("保存");

  // 2. Connect via sidebar: shows db0 (4 键), db2 (1 键), and hidden empty DBs hint.
  await app.press("Redis 127.0.0.1:6379");
  expect(app.texts()).toContain("db0 (4 键)");
  expect(app.texts()).toContain("db2 (1 键)");
  expect(app.texts()).toContain("另有 14 个空库未显示 · 点击选择");

  // 3. Open db0 in the dedicated Redis Key Browser.
  await app.press("db0 (4 键)");
  expect(app.texts()).toContain("已加载 4 个键");
  expect(app.texts()).toContain("user:1");
  expect(app.texts()).toContain("order:9");

  // Verify every top toolbar control in RedisBrowser shares the exact same height & vertical centerline.
  const barLayouts = ["选择 Redis 库", "扫描", "按类型筛选", "平铺", "新建键", "命令终端", "刷新键列表与库统计"]
    .map((sel) => ({ sel, box: app.layout(sel) }));
  for (const { box } of barLayouts) {
    expect(box).not.toBeNull();
  }
  const refCenter = barLayouts[0].box!.y + barLayouts[0].box!.height / 2;
  for (const { sel, box } of barLayouts) {
    const center = box!.y + box!.height / 2;
    expect(Math.abs(center - refCenter)).toBeLessThanOrEqual(1);
    if (sel !== "平铺") {
      expect(Math.abs(box!.height - barLayouts[0].box!.height)).toBeLessThanOrEqual(1);
    }
  }

  // Toggle prefix tree (`:` grouping): user:1 & user:2 fold under user:*.
  await app.press("分层");
  expect(app.texts()).toContain("user:*");
  await app.press("平铺");

  // Inspect Hash key `order:9`, verify header & inline-form geometry alignment, and add a new field.
  await app.press("Redis 键 order:9");
  expect(app.texts()).toContain("paid");
  const headerControls = ["复制键名", "重新读取当前键", "修改 TTL", "重命名", "删除键"].map((sel) => ({ sel, box: app.layout(sel) }));
  const headerRefY = headerControls[0].box!.y + headerControls[0].box!.height / 2;
  for (const { box } of headerControls) {
    expect(box).not.toBeNull();
    expect(Math.abs(box!.y + box!.height / 2 - headerRefY)).toBeLessThanOrEqual(1);
    expect(Math.abs(box!.height - headerControls[0].box!.height)).toBeLessThanOrEqual(1);
  }
  const formControls = ["字段名", "新值或成员", "写入字段"].map((sel) => ({ sel, box: app.layout(sel) }));
  const formRefY = formControls[0].box!.y + formControls[0].box!.height / 2;
  for (const { box } of formControls) {
    expect(box).not.toBeNull();
    expect(Math.abs(box!.y + box!.height / 2 - formRefY)).toBeLessThanOrEqual(1);
    expect(Math.abs(box!.height - formControls[0].box!.height)).toBeLessThanOrEqual(1);
  }

  // Filtering items inside one key resets automatically when switching to another key.
  await app.type("筛选当前键内部项", "paid");
  expect(app.texts()).toContain("共 1 项");
  await app.press("Redis 键 rank:daily");
  expect(app.texts()).toContain("alice");
  expect(app.texts()).toContain("共 1 项");
  await app.press("Redis 键 order:9");
  expect(app.texts()).toContain("共 2 项");

  await app.type("字段名", "note");
  await app.type("新值或成员", "vip");
  await app.press("写入字段");
  expect(app.texts()).toContain("vip");
  expect(log.some((c) => c.includes('@DB 0 HSET "order:9" "note" "vip"'))).toBe(true);

  // Clicking hidden empty DBs hint opens Redis-specific logical DB picker (not SQL schema wording).
  await app.press("另有 14 个空库未显示 · 点击选择");
  expect(app.texts()).toContain("选择显示的逻辑库");
  expect(app.texts()).toContain("默认库");
  expect(app.texts()).toContain("4 键");
  expect(app.texts()).toContain("只选非空库");
  expect(app.texts()).not.toContain("当前用户");
  await app.press("取消");

  // Create a new key via the New Key modal (with TTL).
  await app.press("新建键");
  await app.type("新键名", "session:new");
  await app.type("初始值", "ready");
  await app.type("过期秒数", "600");
  await app.press("创建并写入");
  expect(app.texts()).toContain("session:new");
  expect(log.some((c) => c.includes('@DB 0 SET "session:new" "ready"'))).toBe(true);
  expect(log.some((c) => c.includes('@DB 0 EXPIRE "session:new" 600'))).toBe(true);

  // Delete `session:new` via confirmation dialog.
  app.onDialog(() => "确认执行");
  await app.press("删除键");
  expect(log.some((c) => c.includes('@DB 0 DEL "session:new"'))).toBe(true);

  // 4. Open Redis command console from RedisBrowser and run a native Redis command.
  await app.press("命令终端");
  expect(app.texts()).toContain("键浏览器");
  await app.type("SQL 编辑器", "GET user:2");
  await app.press("运行");
  expect(app.texts()).toContain("bob");
  expect(log.some((c) => c === "@DB 0 GET user:2")).toBe(true);
});

test("read-only Redis connection disables write controls in Key Browser and blocks console mutations", async () => {
  const log: string[] = [];
  const app = await open(
    redisStubs({
      log,
      initialConnections: [
        {
          id: "c-ro-redis",
          name: "生产缓存",
          environment: "prod",
          readOnly: true,
          config: { kind: "redis", host: "10.0.0.8", port: 6379, database: 0 },
        },
      ],
    }),
  );

  await app.press("生产缓存");
  await app.press("db0 (4 键)");
  expect(app.texts()).toContain("只读保护已开启：当前仅可浏览键值，禁止修改、重命名与删除。");
  expect(app.enabled("新建键")).toBe(false);
  expect(app.enabled("删除键")).toBe(false);
  expect(app.enabled("开启多选批量删除")).toBe(false);
  expect(app.enabled("按模式批量删除键")).toBe(false);

  // Console mutation must be blocked by read-only protection.
  await app.press("命令终端");
  expect(app.texts()).toContain("键浏览器");
  await app.type("SQL 编辑器", "SET foo bar");
  await app.press("运行");
  expect(app.texts()).toContain("当前连接已开启「只读保护」，已拦截写入或结构修改操作");
});

test("RedisBrowser top toolbar and key header fit without clipping at narrow 900x600 viewport", async () => {
  const app = await openApp("./App.tsx", {
    platform: "macos",
    width: 900,
    height: 600,
    modules: {
      "docklet-native": redisStubs({
        initialConnections: [
          {
            id: "c-narrow-redis",
            name: "本机 Redis",
            config: { kind: "redis", host: "127.0.0.1", port: 6379, database: 0 },
          },
        ],
      }) as never,
    },
  });

  await app.press("本机 Redis");
  await app.press("db0 (4 键)");
  expect(app.texts()).toContain("已加载 4 个键");

  const topControls = ["选择 Redis 库", "扫描", "按类型筛选", "平铺", "新建键", "命令终端", "刷新键列表与库统计"];
  const boxes = topControls.map((sel) => ({ sel, box: app.layout(sel) }));
  const refCenter = boxes[0].box!.y + boxes[0].box!.height / 2;
  for (const { box } of boxes) {
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(10);
    expect(box!.x + box!.width).toBeLessThanOrEqual(900);
    expect(Math.abs(box!.y + box!.height / 2 - refCenter)).toBeLessThanOrEqual(1);
  }
  const subBarBoxes = ["开启多选批量删除", "按模式批量删除键"].map((sel) => app.layout(sel));
  for (const box of subBarBoxes) {
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(10);
    expect(box!.x + box!.width).toBeLessThanOrEqual(900);
  }
  expect(
    Math.abs((subBarBoxes[0]!.y + subBarBoxes[0]!.height / 2) - (subBarBoxes[1]!.y + subBarBoxes[1]!.height / 2)),
  ).toBeLessThanOrEqual(1);
});

test("Redis batch key deletion: multi-select UNLINK, prefix folder batch delete, and pattern modal stale/wildcard guards", async () => {
  const log: string[] = [];
  const app = await open(
    redisStubs({
      log,
      initialConnections: [
        {
          id: "c-batch-redis",
          name: "测试缓存",
          config: { kind: "redis", host: "127.0.0.1", port: 6379, database: 0 },
        },
      ],
    }),
  );

  await app.press("测试缓存");
  await app.press("db0 (4 键)");
  expect(app.texts()).toContain("已加载 4 个键");

  // 1. Prefix folder delete in tree view: click folder trash icon on `user:*`, preview 2 keys, delete via UNLINK.
  await app.press("分层");
  expect(app.texts()).toContain("user:*");
  await app.press("按前缀批量删除 user:*");
  expect(app.texts()).toContain("按模式批量删除 Redis 键");
  expect(app.texts()).toContain("共匹配 2 个键");
  expect(app.enabled("永久删除 2 个键")).toBe(true);

  // Editing pattern invalidates stale preview until re-scanned (prevents accidental mismatched delete).
  await app.press("清除匹配模式");
  await app.type("批量删除匹配模式", "order:*");
  expect(app.texts()).toContain("匹配模式已修改，请点击「扫描匹配键」刷新预览");
  expect(app.enabled("永久删除 2 个键")).toBe(false);
  await app.press("扫描匹配键");
  expect(app.texts()).toContain("共匹配 1 个键");
  expect(app.enabled("永久删除 1 个键")).toBe(true);
  await app.press("永久删除 1 个键");

  expect(log.some((c) => c === '@DB 0 UNLINK "order:9"')).toBe(true);
  expect(app.texts()).toContain("已加载 3 个键");
  expect(app.texts()).not.toContain("order:9");

  // 2. Multi-select mode in flat view: select 2 keys and UNLINK them together in one command.
  await app.press("平铺");
  await app.press("开启多选批量删除");
  expect(app.enabled("删除已选 (0)")).toBe(false);
  await app.press("选择键 user:1");
  await app.press("选择键 user:2");
  expect(app.enabled("删除已选 (2)")).toBe(true);
  app.onDialog(() => "永久删除 2 个键");
  await app.press("删除已选 (2)");

  expect(log.some((c) => c === '@DB 0 UNLINK "user:1" "user:2"')).toBe(true);
  expect(app.texts()).toContain("已加载 1 个键");
  expect(app.texts()).toContain("rank:daily");

  // 3. Pattern delete with `*` shows wildcard danger warning and requires explicit confirmation dialog.
  await app.press("按模式批量删除键");
  expect(app.texts()).toContain("警告：模式「*」将匹配 db0 中的全部键，请确认这不是误操作。");
  expect(app.texts()).toContain("共匹配 1 个键");
  app.onDialog(() => "确认永久删除 1 个键");
  await app.press("永久删除 1 个键");

  expect(log.some((c) => c === '@DB 0 UNLINK "rank:daily"')).toBe(true);
  expect(app.texts()).toContain("已加载 0 个键");
});

test("Redis polish & Cloudflare Access tunnel: command paste, collection full-value editor, batch TTL, and INFO/SLOWLOG modal", async () => {
  const log: string[] = [];
  let savedConns: unknown[] = [];
  const stubs = redisStubs({ log }) as Record<string, (...args: any[]) => unknown>;
  const origSave = stubs["Vault.saveConnections"];
  stubs["Vault.saveConnections"] = (json: string) => {
    savedConns = JSON.parse(json);
    return origSave(json);
  };
  const app = await open(stubs);

  // 1. Configure Cloudflare Access TCP tunnel by pasting the full `cloudflared access tcp` command.
  await app.press("新建连接");
  await app.press("网络隧道类型：Cloudflare Access");
  await app.type("Cloudflare Access 域名", "cloudflared access tcp --hostname redis.sliverkeigo.fun --url localhost:6379");
  await app.press("保存");
  expect(app.texts()).toContain("Redis redis.sliverkeigo.fun");
  const cfConn = savedConns[0] as { tunnel?: { enabled: boolean; kind?: string; cfHostname?: string } };
  expect(cfConn.tunnel?.enabled).toBe(true);
  expect(cfConn.tunnel?.kind).toBe("cloudflared");
  expect(cfConn.tunnel?.cfHostname).toBe("redis.sliverkeigo.fun");

  // 2. Connect & open db0.
  await app.press("Redis redis.sliverkeigo.fun");
  await app.press("db0 (4 键)");

  // 3. Open Server Status & Slowlog modal: verify INFO cards and SLOWLOG tab.
  await app.press("服务状态与慢日志");
  expect(app.texts()).toContain("13.5M");
  expect(app.texts()).toContain("90.0%");
  await app.press("慢日志 (1)");
  expect(app.texts()).toContain("KEYS *");
  expect(app.texts()).toContain("15.25 ms");
  await app.press("关闭");

  // 4. Open Hash field in full-value modal editor, save updated value via HSET.
  await app.press("Redis 键 order:9");
  await app.press("查看完整值 >> nth=0");
  expect(app.texts()).toContain("查看并编辑完整值");
  await app.type("集合项完整值编辑器", "v2_");
  await app.press("保存修改");
  expect(log.some((c) => c.includes('@DB 0 HSET "order:9" "status"') && c.includes("v2_"))).toBe(true);

  // 5. Multi-select batch TTL: set EXPIRE 1800 across 2 selected keys.
  await app.press("开启多选批量删除");
  await app.press("选择键 user:1");
  await app.press("选择键 user:2");
  await app.press("批量修改已选键的 TTL");
  await app.type("批量 TTL 秒数", "1800");
  await app.press("确认写入");
  expect(log.some((c) => c === '@DB 0 EXPIRE "user:1" 1800')).toBe(true);
  expect(log.some((c) => c === '@DB 0 EXPIRE "user:2" 1800')).toBe(true);
});
