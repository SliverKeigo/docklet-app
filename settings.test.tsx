// 设置 → 驱动: the installed drivers, stubbed (`testDrivers.ts`): no test
// reads the real data directory.
import { expect, open as openApp, test } from "nsh/test";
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

test("in-app updater checks GitHub Releases, downloads with verification, and launches installer", async () => {
  const installedPaths: string[] = [];
  const modules = withDrivers(
    {
      ...vault,
      "Updater.check": () =>
        JSON.stringify({
          currentVersion: "0.1.0",
          latestVersion: "0.2.0",
          hasUpdate: true,
          releaseUrl: "https://github.com/SliverKeigo/docklet-app/releases/tag/v0.2.0",
          notes: "新增自动排版 ER 图与表结构对比",
          publishedAt: "2026-12-10T10:00:00Z",
          assetName: "Docklet-0.2.0-macos-arm64.dmg",
          downloadUrl: "https://github.com/SliverKeigo/docklet-app/releases/download/v0.2.0/Docklet-0.2.0-macos-arm64.dmg",
          assetSize: 15 * 1024 * 1024,
          sha256: "a".repeat(64),
        }),
      "Updater.progress": JSON.stringify({ active: false, received: 0, total: 0 }),
      "Updater.download": () =>
        JSON.stringify({ path: "/tmp/Docklet-0.2.0-macos-arm64.dmg", fileName: "Docklet-0.2.0-macos-arm64.dmg", verified: true }),
      "Updater.install": (path: string) => {
        installedPaths.push(path);
        return "null";
      },
    },
    [oracleDriver()],
  );
  const app = await openApp("./App.tsx", { platform: "macos", width: 1200, height: 760, modules: { "docklet-native": modules as never } });
  await app.press("设置");
  await app.press("更新");
  await app.press("检查更新");
  expect(app.texts()).toContain("发现新版本 v0.2.0");
  expect(app.texts()).toContain("新增自动排版 ER 图与表结构对比");
  await app.press("下载新版本");
  expect(app.texts()).toContain("打开安装包升级");
  await app.press("打开安装包升级");
  expect(installedPaths).toEqual(["/tmp/Docklet-0.2.0-macos-arm64.dmg"]);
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
          releaseUrl: "https://github.com/SliverKeigo/docklet-app/releases/tag/v0.2.0",
          notes: "**Full Changelog**: https://github.com/SliverKeigo/docklet-app/compare/v0.1.2...v0.2.0",
          publishedAt: "2026-12-11T10:00:00Z",
          assetName: "Docklet-0.2.0-macos-arm64.dmg",
          downloadUrl: "https://github.com/SliverKeigo/docklet-app/releases/download/v0.2.0/Docklet-0.2.0-macos-arm64.dmg",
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
  expect(app.openedUrls()).toEqual(["https://github.com/SliverKeigo/docklet-app/compare/v0.1.2...v0.2.0"]);
});
