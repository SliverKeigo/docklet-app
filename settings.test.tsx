// 设置 → 驱动: the installed drivers, stubbed (`testDrivers.ts`): no test
// reads the real data directory.
import { expect, open as openApp, test } from "nsh/test";
import { formatUpdatesTooltip } from "./src/components/SettingsDialog";
import { installedFromCatalog, oracleDriver, withDrivers } from "./testDrivers";
import type { DriverInfo } from "./src/types/database";

const vault = {
  "Vault.listConnections": () => "[]",
  "Vault.saveConnections": () => "null",
  "Vault.setPassword": () => "null",
  "Vault.hasPassword": () => "false",
  "Vault.deletePassword": () => "null",
};

const open = (installed?: DriverInfo[]) =>
  openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": withDrivers(vault, installed) as never } });

test("a driver is set up, checked and turned off in the settings", async () => {
  const app = await open();
  await app.press("设置");
  expect(app.texts()).toContain("Oracle");
  expect(app.texts()).toContain("可用");

  // Checking before the client is set: the driver says what it misses.
  await app.press("Oracle 驱动详情");
  await app.press("检测 Oracle 驱动");
  expect(app.texts()).toContain("找不到 Oracle Instant Client");

  await app.type("Instant Client 目录", "~/oracle/ic");
  await app.press("保存设置");
  expect(app.texts()).toContain("Oracle 驱动的设置已保存");
  await app.press("检测 Oracle 驱动");
  expect(app.texts()).toContain("Oracle Instant Client 23.3.0.23.9");

  await app.press("启用 Oracle 驱动");
  expect(app.texts()).toContain("已停用");
});

test("without a driver, a new connection says where to install one", async () => {
  const app = await open([]);
  await app.press("新建连接");
  expect(app.texts()).toContain("本机还没有安装 Oracle 驱动，请前往 设置 → 驱动 安装。");
  await app.press("打开设置");
  expect(app.texts()).toContain("未安装");
});

test("the catalog downloads a driver, and offers a newer one", async () => {
  const app = await open([]);
  await app.press("设置");
  await app.press("下载安装 Oracle 驱动");
  expect(app.texts()).toContain("已安装 Oracle 驱动 0.2.0");
  expect(app.texts()).toContain("可用");

  const old = await open([oracleDriver({ version: "0.1.0" })]);
  await old.press("设置");
  await old.press("更新到 0.2.0 Oracle 驱动");
  expect(old.texts()).not.toContain("更新到 0.2.0");
});

test("drivers are not auto-updated at launch", async () => {
  const before = installedFromCatalog.length;
  const modules = withDrivers(vault, [oracleDriver({ version: "0.1.1" })]);
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": modules as never } });
  expect(installedFromCatalog.slice(before)).toEqual([]);
  expect(app.texts().some((t) => t.includes("已自动更新驱动"))).toBe(false);
});

test("checking for updates asks GitHub again", async () => {
  const asked: boolean[] = [];
  const modules = withDrivers(vault, [oracleDriver({ version: "0.2.0" })]) as Record<string, unknown>;
  const catalog = modules["Drivers.catalog"] as () => string;
  modules["Drivers.catalog"] = (refresh: boolean) => (asked.push(refresh), catalog());
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": modules as never } });
  await app.press("设置");
  await app.press("检查更新");
  expect(asked).toEqual([false, true]);
});

test("testing a connection without a driver does not auto-download one", async () => {
  const app = await open([]);
  await app.press("新建连接");
  await app.type("主机", "db.example");
  await app.type("服务名", "ORCL");
  await app.type("用户名", "scott");
  const before = installedFromCatalog.length;
  await app.press("测试连接");
  expect(installedFromCatalog.slice(before)).toEqual([]);
  expect(app.texts()).toContain("未安装 Oracle 驱动，请先到 设置 → 驱动 中安装");
});

test("uninstalling asks first", async () => {
  const app = await open([oracleDriver()]);
  await app.press("设置");
  app.onDialog(() => "卸载");
  await app.press("Oracle 驱动详情");
  await app.press("卸载 Oracle 驱动");
  expect(app.texts()).toContain("未安装");
});

test("appearance settings customize theme, typography, null display and persist", async () => {
  const prefs: Record<string, string> = {};
  const modules = withDrivers(
    {
      ...vault,
      "Vault.getPreference": (key: string) => JSON.stringify(prefs[key] ?? null),
      "Vault.setPreference": (key: string, value: string) => {
        prefs[key] = value;
        return "null";
      },
    },
    [oracleDriver()],
  );
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": modules as never } });
  await app.press("设置");
  await app.press("外观");
  expect(app.texts()).toContain("实时预览");
  expect(app.texts()).toContain("主题风格");
  expect(app.texts()).toContain("SQL 编辑器");
  expect(app.texts()).toContain("数据表格");

  await app.press("主题 海洋蓝");
  await app.press("强调色 翠绿");
  await app.press("增大编辑器字号");
  await app.press("(null)");
  expect(app.texts()).toContain("14 px");
  expect(app.texts()).toContain("(null)");
  const saved = JSON.parse(prefs.appearance);
  expect(saved.themePreset).toBe("ocean");
  expect(saved.accent).toBe("emerald");
  expect(saved.editorFontSize).toBe(14);
  expect(saved.nullDisplay).toBe("(null)");

  await app.press("恢复默认外观");
  expect(app.texts()).toContain("已恢复默认外观");
  expect(JSON.parse(prefs.appearance).themePreset).toBe("default");
});

test("in-app updater checks GitHub Releases, downloads with verification, and supports auto-replace relaunch or manual fallback", async () => {
  const installedPaths: string[] = [];
  const checkStub = () =>
    JSON.stringify({
      currentVersion: "0.3.2",
      latestVersion: "0.3.3",
      hasUpdate: true,
      releaseUrl: "https://github.com/docklet-db/docklet-app/releases/tag/v0.3.3",
      notes: "新增左侧可编程对象查看与查询结果固定对比",
      publishedAt: "2026-12-12T10:00:00Z",
      assetName: "Docklet-0.3.3-macos-arm64.zip",
      downloadUrl: "https://github.com/docklet-db/docklet-app/releases/download/v0.3.3/Docklet-0.3.3-macos-arm64.zip",
      assetSize: 11 * 1024 * 1024,
      sha256: "a".repeat(64),
    });
  const progressStub = JSON.stringify({ active: false, received: 0, total: 0 });
  const modules = withDrivers(
    {
      ...vault,
      "Updater.check": checkStub,
      "Updater.progress": progressStub,
      "Updater.download": () =>
        JSON.stringify({
          path: "/tmp/Docklet-0.3.3-macos-arm64.zip",
          fileName: "Docklet-0.3.3-macos-arm64.zip",
          verified: true,
          installMode: "replace_and_relaunch",
        }),
      "Updater.install": (path: string) => {
        installedPaths.push(path);
        return JSON.stringify({ mode: "restarting", message: "正在退出当前版本并自动替换为新版本…" });
      },
    },
    [oracleDriver()],
  );
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": modules as never } });
  await app.press("设置");
  await app.press("更新");
  await app.press("检查更新");
  expect(app.texts()).toContain("发现新版本 v0.3.3");
  expect(app.texts()).toContain("新增左侧可编程对象查看与查询结果固定对比");
  await app.press("下载新版本");
  expect(app.texts()).toContain("安装并重启");
  await app.press("安装并重启");
  expect(installedPaths).toEqual(["/tmp/Docklet-0.3.3-macos-arm64.zip"]);
  expect(app.quit()).toBe(true);

  // Manual fallback (e.g. dev mode or read-only volume) opens installer without quitting.
  const manualPaths: string[] = [];
  const manualModules = withDrivers(
    {
      ...vault,
      "Updater.check": checkStub,
      "Updater.progress": progressStub,
      "Updater.download": () =>
        JSON.stringify({
          path: "/tmp/Docklet-0.3.3-macos-arm64.dmg",
          fileName: "Docklet-0.3.3-macos-arm64.dmg",
          verified: true,
          installMode: "open_manual",
        }),
      "Updater.install": (path: string) => {
        manualPaths.push(path);
        return JSON.stringify({ mode: "opened", message: "已打开安装包「Docklet-0.3.3-macos-arm64.dmg」" });
      },
    },
    [oracleDriver()],
  );
  const manualApp = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": manualModules as never } });
  await manualApp.press("设置");
  await manualApp.press("更新");
  await manualApp.press("检查更新");
  await manualApp.press("下载新版本");
  expect(manualApp.texts()).toContain("打开安装包升级");
  await manualApp.press("打开安装包升级");
  expect(manualPaths).toEqual(["/tmp/Docklet-0.3.3-macos-arm64.dmg"]);
  expect(manualApp.quit()).toBe(false);
});

test("in-app updater formats Markdown release notes and turns Full Changelog into a clickable action", async () => {
  const modules = withDrivers(
    {
      ...vault,
      "Updater.check": () =>
        JSON.stringify({
          currentVersion: "0.1.2",
          latestVersion: "0.2.0",
          hasUpdate: true,
          releaseUrl: "https://github.com/docklet-db/docklet-app/releases/tag/v0.2.0",
          notes: "**Full Changelog**: https://github.com/docklet-db/docklet-app/compare/v0.1.2...v0.2.0",
          publishedAt: "2026-12-11T10:00:00Z",
          assetName: "Docklet-0.2.0-macos-arm64.dmg",
          downloadUrl: "https://github.com/docklet-db/docklet-app/releases/download/v0.2.0/Docklet-0.2.0-macos-arm64.dmg",
          assetSize: 11 * 1024 * 1024,
          sha256: "b".repeat(64),
        }),
      "Updater.progress": JSON.stringify({ active: false, received: 0, total: 0 }),
    },
    [oracleDriver()],
  );
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": modules as never } });
  await app.press("设置");
  await app.press("更新");
  await app.press("检查更新");
  expect(app.texts().some((t) => t.includes("**Full Changelog**"))).toBe(false);
  expect(app.texts()).toContain("v0.1.2 → v0.2.0");
  await app.press("查看完整变更对比");
  expect(app.openedUrls()).toEqual(["https://github.com/docklet-db/docklet-app/compare/v0.1.2...v0.2.0"]);
});

test("extensions manager deduplicates catalog + installed, supports search, tabs, category filters, updates and details", async () => {
  let installedExts = [
    {
      id: "er-diagram",
      name: "ER 关系图",
      description: "自动排版 ER 关系图",
      version: "0.1.0",
      apiVersion: "0.1.0",
      executable: "docklet-ext-er",
      commands: [
        { id: "er", label: "查看 ER 关系图", description: "", slot: "schema", display: "tab", inputs: ["schemaMetadata"], options: [] },
      ],
      settings: [],
      dir: "/tmp/ext/er-diagram",
      enabled: true,
      status: "ready",
      values: {},
    },
  ];
  const catalog = [
    { id: "er-diagram", name: "ER 关系图", description: "自动排版 ER 关系图", version: "0.2.0", apiVersion: "0.1.0", repository: "docklet-db/docklet-ext-er", available: true },
    { id: "explain-visualizer", name: "执行计划诊断", description: "分析 EXPLAIN 慢查询", version: "0.1.0", apiVersion: "0.1.0", repository: "docklet-db/docklet-ext-explain", available: true },
    { id: "codegen", name: "实体类代码生成", description: "生成 Java / TS / Go 实体类", version: "0.1.0", apiVersion: "0.1.0", repository: "docklet-db/docklet-ext-codegen", available: true },
  ];
  const modules = withDrivers(
    {
      ...vault,
      "Extensions.list": () => JSON.stringify(installedExts),
      "Extensions.catalog": () => JSON.stringify(catalog),
      "Extensions.directory": () => "/tmp/ext",
      "Extensions.installFromCatalog": (id: string) => {
        const c = catalog.find((x) => x.id === id)!;
        installedExts = [
          ...installedExts.filter((x) => x.id !== id),
          {
            id: c.id,
            name: c.name,
            description: c.description,
            version: c.version,
            apiVersion: c.apiVersion,
            executable: `docklet-ext-${c.id}`,
            commands: [],
            settings: [],
            dir: `/tmp/ext/${c.id}`,
            enabled: true,
            status: "ready",
            values: {},
          },
        ];
        return JSON.stringify(installedExts);
      },
      "Extensions.setEnabled": (id: string, enabled: boolean) => {
        installedExts = installedExts.map((x) => (x.id === id ? { ...x, enabled, status: enabled ? "ready" : "disabled" } : x));
        return JSON.stringify(installedExts);
      },
      "Extensions.uninstall": (id: string) => {
        installedExts = installedExts.filter((x) => x.id !== id);
        return JSON.stringify(installedExts);
      },
    },
    [oracleDriver()],
  );
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": modules as never } });
  await app.press("设置");
  await app.press("扩展");

  // Single deduplicated list with live counts and update detection.
  expect(app.texts().filter((t) => t === "ER 关系图").length).toBe(1);
  expect(app.texts()).toContain("全部 (3)");
  expect(app.texts()).toContain("已安装 (1)");
  expect(app.texts()).toContain("未安装 (2)");
  expect(app.texts()).toContain("可更新 (1)");

  // Category filter narrows cleanly.
  await app.press("分类筛选 查询与诊断");
  expect(app.texts()).toContain("执行计划诊断");
  expect(app.texts()).not.toContain("实体类代码生成");
  await app.press("分类筛选 全部分类");

  // Search filters across name & description without losing focus.
  await app.type("搜索扩展", "Java");
  expect(app.texts()).toContain("实体类代码生成");
  expect(app.texts()).not.toContain("执行计划诊断");
  await app.press("重置筛选");

  // Expand details drawer and open repository link.
  await app.press("ER 关系图 扩展详情");
  expect(app.texts()).toContain("模式右键 · 查看 ER 关系图");
  await app.press("查看 GitHub 仓库");
  expect(app.openedUrls()).toContain("https://github.com/docklet-db/docklet-ext-er");

  // Update clears the 可更新 badge.
  await app.press("更新 ER 关系图 扩展");
  expect(app.texts()).not.toContain("可更新 (1)");
  expect(app.texts()).toContain("已将扩展「ER 关系图」更新到 0.2.0");

  // Install another extension from catalog directly in the unified list.
  await app.press("安装 实体类代码生成 扩展");
  expect(app.texts()).toContain("已安装 (2)");
});

test("drivers section offers a manual Update All button when 2+ drivers have newer versions", async () => {
  let installedDrivers: DriverInfo[] = [
    oracleDriver({ version: "0.1.7" }),
    {
      ...oracleDriver({ id: "mysql", kind: "mysql", name: "MySQL", version: "0.1.1" }),
      description: "MySQL 驱动",
    },
  ];
  const catalog = [
    { id: "oracle", kind: "oracle", name: "Oracle", description: "Oracle 驱动", version: "0.1.8", apiVersion: "0.1.5", repository: "docklet-db/docklet-ext-oracle", available: true },
    { id: "mysql", kind: "mysql", name: "MySQL", description: "MySQL 驱动", version: "0.1.2", apiVersion: "0.1.5", repository: "docklet-db/docklet-ext-mysql", available: true },
  ];
  const modules = {
    ...withDrivers(vault, installedDrivers),
    "Drivers.list": () => JSON.stringify(installedDrivers),
    "Drivers.catalog": () => JSON.stringify(catalog),
    "Drivers.installFromCatalog": (id: string) => {
      const c = catalog.find((e) => e.id === id)!;
      installedDrivers = installedDrivers.map((d) => (d.id === id ? { ...d, version: c.version } : d));
      return JSON.stringify(installedDrivers);
    },
  };
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": modules as never } });
  await app.press("设置");
  expect(app.texts()).toContain("全部更新 (2)");

  await app.press("全部更新可升级的驱动");
  expect(app.texts()).toContain("已全部更新 2 个驱动");
  expect(app.texts()).not.toContain("全部更新 (2)");
  expect(app.texts()).toContain("0.1.8");
  expect(app.texts()).toContain("0.1.2");
});

test("Settings update badges reflect outdated installed drivers/extensions and clear after updating", async () => {
  expect(formatUpdatesTooltip({ drivers: 0, extensions: 0, app: false, appVersion: null, total: 0 })).toBe("设置");
  expect(formatUpdatesTooltip({ drivers: 2, extensions: 1, app: true, appVersion: "0.4.0", total: 4 })).toBe(
    "设置 · 有可手动更新项：应用新版本 v0.4.0、2 个驱动、1 个扩展",
  );

  let installedDrivers: DriverInfo[] = [oracleDriver({ version: "0.1.7" })];
  const driverCat = [
    { id: "oracle", kind: "oracle", name: "Oracle", description: "Oracle 驱动", version: "0.1.9", apiVersion: "0.1.6", repository: "docklet-db/docklet-ext-oracle", available: true },
  ];
  let installedExts = [
    { id: "er-diagram", name: "ER 关系图", description: "ER 图", version: "0.1.0", apiVersion: "0.1.0", executable: "docklet-ext-er", dir: "/ext/er", enabled: true, status: "ready", commands: [] },
  ];
  const extCat = [
    { id: "er-diagram", name: "ER 关系图", description: "ER 图", version: "0.1.1", apiVersion: "0.1.0", repository: "docklet-db/docklet-ext-er", available: true },
  ];
  const modules = {
    ...withDrivers(vault, installedDrivers),
    "Drivers.list": () => JSON.stringify(installedDrivers),
    "Drivers.catalog": () => JSON.stringify(driverCat),
    "Drivers.installFromCatalog": () => {
      installedDrivers = [oracleDriver({ version: "0.1.9" })];
      return JSON.stringify(installedDrivers);
    },
    "Extensions.list": () => JSON.stringify(installedExts),
    "Extensions.catalog": () => JSON.stringify(extCat),
    "Extensions.installFromCatalog": () => {
      installedExts = [{ ...installedExts[0], version: "0.1.1" }];
      return JSON.stringify(installedExts);
    },
  };

  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": modules as never } });
  await app.press("设置");
  // Both 驱动 and 扩展 nav rows display "1" badges while outdated.
  expect(app.texts().filter((t) => t === "1").length).toBeGreaterThanOrEqual(2);
  await app.press("更新到 0.1.9 Oracle 驱动");
  await app.press("扩展");
  await app.press("更新 ER 关系图 扩展");
  // After updating both, neither nav item displays a pending update badge.
  expect(app.texts()).not.toContain("可更新 (1)");
});

test("ConnectionDialog only lists installed driver types, defaults to first installed, and uses a dropdown when >5 installed", async () => {
  const mk = (id: "oracle" | "postgres" | "mysql" | "mssql" | "sqlite" | "redis" | "mongodb", name: string) =>
    oracleDriver({ id, kind: id, name, executable: `docklet-driver-${id}` });

  // 1. Only MySQL and Redis installed: hides Oracle/PostgreSQL/SQL Server/SQLite and defaults to MySQL (3306).
  const partial = await open([mk("mysql", "MySQL"), mk("redis", "Redis")]);
  await partial.press("新建连接");
  expect(partial.shows("数据库类型：MySQL")).toBe(true);
  expect(partial.shows("数据库类型：Redis")).toBe(true);
  expect(partial.shows("数据库类型：Oracle")).toBe(false);
  expect(partial.shows("数据库类型：PostgreSQL")).toBe(false);
  expect(partial.shows("数据库类型：SQL Server")).toBe(false);
  expect(partial.shows("数据库类型：SQLite")).toBe(false);
  expect(partial.value("端口")).toBe("3306");
  expect(partial.shows("安装更多…")).toBe(true);

  // 2. All 7 drivers installed: switches to compact SelectField dropdown so options never overflow horizontally.
  const all = await open([
    mk("oracle", "Oracle"),
    mk("postgres", "PostgreSQL"),
    mk("mysql", "MySQL"),
    mk("mssql", "SQL Server"),
    mk("sqlite", "SQLite"),
    mk("redis", "Redis"),
    mk("mongodb", "MongoDB"),
  ]);
  await all.press("新建连接");
  expect(all.shows("数据库类型")).toBe(true);
  expect(all.shows("数据库类型：Oracle")).toBe(false);
  expect(all.shows("安装更多…")).toBe(false);
});
