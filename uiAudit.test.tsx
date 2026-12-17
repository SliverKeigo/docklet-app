// Headless UI regression suite covering Phase 2 (multi-viewport responsiveness,
// dark/light themes, focus-loss reactivity fixes, modal Escape & multi-tab
// shortcut isolation, self-explanatory labels) and Phase 4 (`query` extension slot).
import { expect, open as openApp, test } from "nsh/test";
import { sampleDatabase } from "./testdata/sampleDatabase";
import { withPaging } from "./testPaging";

type Stubs = Record<string, (...args: any[]) => unknown>;

const open = (stubs: Stubs = sampleDatabase(), opts: { width?: number; height?: number; colorScheme?: "light" | "dark" } = {}) =>
  openApp("./App.tsx", {
    platform: "macos",
    width: opts.width ?? 1280,
    height: opts.height ?? 800,
    colorScheme: opts.colorScheme ?? "light",
    modules: { "docklet-native": withPaging(stubs) as Stubs },
  });

function expectWithinViewport(
  layout: { x: number; y: number; width: number; height: number; hidden: boolean; clipped: boolean } | null,
  vw: number,
  vh: number,
  label: string,
) {
  expect(layout).not.toBeNull();
  expect(layout!.hidden).toBe(false);
  expect(layout!.width).toBeGreaterThan(0);
  expect(layout!.height).toBeGreaterThan(0);
  if (layout!.x < -1 || layout!.y < -1 || layout!.x + layout!.width > vw + 1 || layout!.y + layout!.height > vh + 1) {
    throw new Error(`${label} overflowed ${vw}x${vh}: ${JSON.stringify(layout)}`);
  }
}

test("multi-viewport (900x600, 1280x800, 1600x1000) & light/dark modes keep toolbar and modals within bounds", async () => {
  const app = await open(sampleDatabase(), { width: 900, height: 600, colorScheme: "light" });
  await app.press("HR");

  for (const [w, h, scheme] of [
    [900, 600, "light"],
    [900, 600, "dark"],
    [1280, 800, "light"],
    [1600, 1000, "dark"],
  ] as const) {
    await app.setViewport(w, h);
    await app.setColorScheme(scheme);

    expectWithinViewport(app.layout("收起侧边栏"), w, h, `收起侧边栏@${w}x${h}`);
    expectWithinViewport(app.layout("新建连接"), w, h, `新建连接@${w}x${h}`);
    expectWithinViewport(app.layout("新建查询"), w, h, `新建查询@${w}x${h}`);
    expectWithinViewport(app.layout("快速打开"), w, h, `快速打开@${w}x${h}`);
    expectWithinViewport(app.layout("查询历史"), w, h, `查询历史@${w}x${h}`);
    expectWithinViewport(app.layout("SQL 常用片段"), w, h, `SQL 常用片段@${w}x${h}`);
    expectWithinViewport(app.layout("设置"), w, h, `设置@${w}x${h}`);
    expectWithinViewport(app.layout("运行"), w, h, `运行@${w}x${h}`);
    expectWithinViewport(app.layout("格式化 SQL"), w, h, `格式化 SQL@${w}x${h}`);
    // SQL execution actions live below the 44pt window TitleBar inside QueryBar.
    expect(app.layout("运行")!.y).toBeGreaterThanOrEqual(44);
    expect(app.layout("新建连接")!.y).toBeLessThan(44);
  }

  // Verify key modal dialogs fit completely inside the narrow 900x600 viewport.
  await app.setViewport(900, 600);

  // SettingsDialog fits & closes with Escape; backup checkbox renders visible text (SwitchField bug regression).
  await app.press("设置");
  expectWithinViewport(app.layout("通用"), 900, 600, "SettingsDialog通用@900x600");
  await app.press("通用");
  expect(app.texts()).toContain("同时加密导出已保存的数据库和 SSH 密码");
  await app.keyboard.press("escape");
  expect(app.texts()).not.toContain("连接备份与跨设备迁移");

  // GlobalSearchDialog fits inside 900x600 & closes cleanly with Escape.
  await app.keyboard.press("mod+k");
  expectWithinViewport(app.layout("text:关闭"), 900, 600, "GlobalSearchDialog关闭@900x600");
  expect(app.texts().some((t) => t.includes("盘點"))).toBe(false);
  await app.keyboard.press("escape");
  expect(app.texts()).not.toContain("跨表检索结构与注释");

  // ConnectionDialog fits inside 900x600 & URI Enter parses instead of closing/saving.
  await app.press("新建连接");
  expectWithinViewport(app.layout("保存"), 900, 600, "ConnectionDialog保存@900x600");
  await app.type("连接 URI", "postgres://alice:secret@db.internal:5433/orders\n");
  expect(app.texts()).toContain("保存");
  expect(app.texts().some((t) => t.includes("PostgreSQL"))).toBe(true);
  await app.keyboard.press("escape");
  expect(app.texts()).not.toContain("测试连接");
});

test("focus-loss regression: continuous typing in CreateTableDialog, ColumnDialog, InfoPane, and RowInspector", async () => {
  const app = await open({
    ...sampleDatabase(),
    "Database.describeDetails": () =>
      JSON.stringify({
        comment: "员工表",
        indexes: [],
        constraints: [],
        referencedBy: [],
        triggers: [],
        stats: { numRows: 22, sizeBytes: 65536, tablespace: "USERS", partitioned: false, temporary: false, created: "2026-01-01", lastDdl: "2026-01-02", lastAnalyzed: "2026-01-02" },
        viewQuery: null,
      }),
  });
  await app.press("HR");

  // 1. CreateTableDialog: per-row signals prevent remounting inputs on every keystroke.
  await app.rightClick("text:表 (6)");
  await app.press("新建表…");
  await app.type("新表名", "ORDERS_NEW");
  await app.clear("第 1 列名称");
  await app.type("第 1 列名称", "ORDER_ID");
  await app.clear("第 2 列名称");
  await app.type("第 2 列名称", "CUSTOMER_EMAIL");
  await app.clear("第 2 列长度");
  await app.type("第 2 列长度", "128");
  await app.type("第 2 列默认值", "'none'");
  expect(app.value("新表名")).toBe("ORDERS_NEW");
  expect(app.value("第 1 列名称")).toBe("ORDER_ID");
  expect(app.value("第 2 列名称")).toBe("CUSTOMER_EMAIL");
  expect(app.value("第 2 列长度")).toBe("128");
  expect(app.value("第 2 列默认值")).toBe("'none'");
  await app.keyboard.press("escape");

  // 2. ColumnDialog: typing length continuously never unmounts the input.
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("添加列");
  await app.type("列名", "NICKNAME_EXT");
  await app.clear("长度");
  await app.type("长度", "256");
  await app.type("默认值", "'anon'");
  expect(app.value("列名")).toBe("NICKNAME_EXT");
  expect(app.value("长度")).toBe("256");
  expect(app.value("默认值")).toBe("'anon'");
  await app.keyboard.press("escape");

  // 3. TableObjects InfoPane: typing new table name continuously keeps full value.
  await app.press("信息");
  await app.type("新表名", "EMPLOYEES_V2");
  expect(app.value("新表名")).toBe("EMPLOYEES_V2");

  // 4. RowInspector: editing a filtered field stays pinned even when new value no longer matches filter & exceeds 145 chars.
  await app.press("数据");
  await app.press("text:Steven");
  await app.keyboard.press("mod+i");
  await app.type("筛选行详情字段", "Steven");
  expect(app.accessibility("字段 FIRST_NAME")).not.toBeNull();
  await app.clear("字段 FIRST_NAME");
  const longText = "CompletelyDifferentValue_" + "x".repeat(140);
  await app.type("字段 FIRST_NAME", longText);
  expect(app.accessibility("字段 FIRST_NAME")).not.toBeNull();
  expect(app.value("字段 FIRST_NAME")).toBe(longText);
});

test("multi-tab shortcut isolation: hidden table tab does not swallow mod+f for active tab", async () => {
  const app = await open();
  await app.press("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");

  // Open a second table tab, then switch back to EMPLOYEES via previous-tab shortcut.
  await app.press("DEPARTMENTS");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  await app.keyboard.press("mod+shift+[");

  // Press mod+f: active tab EMPLOYEES must receive it (not hidden tab DEPARTMENTS).
  await app.keyboard.press("mod+f");
  expect(app.accessibility("查找值")).not.toBeNull();
  await app.type("查找值", "Steven");
  expect(app.texts()).toContain("1 / 1");
  await app.keyboard.press("escape");
  expect(app.accessibility("查找值")).toBeNull();
});

test("Phase 4 query extension slot: hidden when uninstalled, mounts in ResultHeader and passes queryContext when installed", async () => {
  // With 0 extensions installed, ResultHeader stays completely uncluttered.
  const bare = await open();
  await bare.press("HR");
  expect(bare.accessibility("可视化执行计划诊断")).toBeNull();

  // With explain-visualizer installed, ResultHeader mounts the query slot command and invokes with queryContext.
  let invokedPayload: any = null;
  const explainExt = {
    id: "explain-visualizer",
    name: "执行计划诊断 (Explain)",
    description: "可视化执行计划树与风险分析",
    version: "0.1.0",
    apiVersion: "0.1.0",
    executable: "docklet-ext-explain",
    dir: "/extensions/explain-visualizer",
    enabled: true,
    status: "ready",
    values: {},
    settings: [],
    commands: [
      {
        id: "analyze-plan",
        label: "可视化执行计划诊断",
        description: "解析当前查询结果中的执行计划",
        slot: "query",
        display: "tab",
        inputs: ["queryContext"],
        options: [],
      },
    ],
  };

  const stubs: Stubs = {
    ...sampleDatabase(),
    "Extensions.list": () => JSON.stringify([explainExt]),
    "Extensions.invoke": (_extId: string, reqJson: string) => {
      invokedPayload = JSON.parse(reqJson);
      return JSON.stringify({
        ok: true,
        title: "执行计划诊断",
        subtitle: "1 个执行节点 · 1 处性能风险",
        views: [
          {
            kind: "report",
            label: "执行计划分析",
            summary: "检测到全表扫描风险（TABLE ACCESS FULL）",
            sections: [
              {
                title: "执行计划树",
                items: [
                  {
                    title: "TABLE ACCESS FULL · EMPLOYEES",
                    badge: "全表扫描",
                    tone: "warning",
                    meta: "Cost 42",
                    share: 0.85,
                  },
                ],
              },
            ],
          },
        ],
        exports: [],
      });
    },
  };

  const app = await open(stubs);
  await app.press("HR");
  await app.type("SQL 编辑器", "select employee_id, first_name from employees");
  await app.press("运行");
  expect(app.accessibility("可视化执行计划诊断")).not.toBeNull();

  await app.press("可视化执行计划诊断");
  expect(invokedPayload).not.toBeNull();
  expect(invokedPayload.command).toBe("analyze-plan");
  expect(invokedPayload.data.queryContext.sql).toContain("select employee_id, first_name from employees");
  expect(invokedPayload.data.queryContext.dialect).toBe("oracle");
  expect(invokedPayload.data.queryContext.result.columns.length).toBe(2);
  expect(invokedPayload.data.queryContext.result.rows.length).toBeGreaterThan(0);

  expect(app.texts()).toContain("检测到全表扫描风险（TABLE ACCESS FULL）");
  expect(app.texts()).toContain("TABLE ACCESS FULL · EMPLOYEES");
  expect(app.texts()).toContain("全表扫描");
});

test("connection groups, pinned favorite tables, and wide-table column pin/hide work end-to-end", async () => {
  const app = await open();

  // 1. Add a grouped connection and verify group filter pill isolates it.
  await app.press("新建连接");
  await app.type("主机", "erp.internal");
  await app.type("服务名", "ERPDB");
  await app.type("用户名", "erp_user");
  await app.type("连接名称", "ERP 主库");
  await app.type("连接分组", "资产系统");
  await app.press("保存");
  expect(app.texts()).toContain("资产系统");
  await app.press("按分组筛选：资产系统");
  expect(app.texts()).toContain("ERP 主库");
  expect(app.texts()).not.toContain("Sales");
  await app.press("按分组筛选：全部分组");
  expect(app.texts()).toContain("Sales");

  // 2. Pin EMPLOYEES as favorite via sidebar right-click and verify Favorites section.
  await app.press("HR");
  await app.rightClick("text:EMPLOYEES");
  await app.press("置顶收藏");
  expect(app.texts()).toContain("常用收藏 (1)");
  await app.press("打开收藏 EMPLOYEES");
  expect(app.texts()).toContain("Steven");

  // 3. Pin & hide columns on TableDataView via right-click and restore via toolbar button.
  await app.rightClick("text:Steven");
  await app.chooseMenuItem("固定「FIRST_NAME」到左侧");
  expect(app.texts()).toContain("📌 FIRST_NAME");
  await app.rightClick("text:Steven");
  await app.chooseMenuItem("隐藏列「FIRST_NAME」");
  expect(app.texts()).not.toContain("📌 FIRST_NAME");
  expect(app.texts().some((t) => t.startsWith("列 ("))).toBe(true);
  await app.press("管理显示和固定的列");
  await app.press("恢复全部列显示并取消固定");
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("FIRST_NAME");
});

test("A1+A2: sidebar programmable objects source viewer, pinned result comparison, and SQL error line jump", async () => {
  const base = sampleDatabase() as Stubs;
  const origExec = base["Database.executeQuery"] as (conn: string, json: string) => string;
  const stubs: Stubs = {
    ...base,
    "Database.listObjects": () =>
      JSON.stringify([
        { kind: "TABLE", name: "EMPLOYEES", references: [] },
        { kind: "PROCEDURE", name: "SYNC_PAYROLL", references: [] },
        { kind: "FUNCTION", name: "CALC_BONUS", references: [] },
      ]),
    "Database.objectDdl": (_conn: string, schema: string, name: string) =>
      JSON.stringify(`CREATE OR REPLACE PROCEDURE ${schema}.${name} AS\nBEGIN\n  NULL;\nEND;`),
    "Database.executeQuery": (conn: string, json: string) => {
      const req = JSON.parse(json) as { sql: string };
      if (/bad_syntax_trigger/i.test(req.sql)) {
        throw new Error(JSON.stringify({ code: "query", message: "ORA-00942: table or view does not exist at line 2", sqlState: "ORA-00942" }));
      }
      return origExec(conn, json);
    },
  };

  const app = await open(stubs);
  await app.press("HR");

  // 1. Programmable object folders show cleanly under schema and open ObjectSourceView.
  expect(app.texts()).toContain("存储过程 (1)");
  expect(app.texts()).toContain("函数 (1)");
  await app.press("存储过程 (1)");
  await app.press("SYNC_PAYROLL");
  await app.keyboard.press("Enter");
  expect(app.texts()).toContain("存储过程");
  expect(app.texts()).toContain("HR.SYNC_PAYROLL");
  expect(app.texts().some((t) => t.includes("CREATE OR REPLACE PROCEDURE HR.SYNC_PAYROLL"))).toBe(true);

  // 2. Pin query result snapshot, re-run another query, and verify pinned tab stays intact.
  await app.press("查询 1");
  await app.type("SQL 编辑器", "select employee_id, first_name from employees");
  await app.press("运行");
  expect(app.texts()).toContain("固定结果");
  await app.press("固定当前查询结果用于对比");
  expect(app.texts().some((t) => t.startsWith("📌 固定 1"))).toBe(true);
  expect(app.texts()).toContain("取消固定");

  // Switch back to live result and run a failing multi-line query -> error line jump button appears.
  await app.press("结果");
  await app.type("SQL 编辑器", "SELECT *\nFROM bad_syntax_trigger");
  await app.press("运行");
  expect(app.texts()).toContain("定位到第 2 行");
  await app.press("定位到第 2 行");

  // Pinned snapshot still holds the earlier result rows!
  const pinLabel = app.texts().find((t) => t.startsWith("📌 固定 1"))!;
  await app.press(pinLabel);
  expect(app.texts()).toContain("Steven");
  await app.press("关闭当前固定结果快照");
  expect(app.texts().some((t) => t.startsWith("📌 固定 1"))).toBe(false);

  // 3. C1: Table right-click submenu generates column-aware dialect SQL templates.
  await app.rightClick("text:EMPLOYEES");
  await app.press("生成 SQL 模板");
  await app.press("UPDATE 更新模板（带 WHERE）");
  expect(app.texts()).toContain("EMPLOYEES UPDATE");
  expect(app.texts().some((t) => t.includes("UPDATE HR.EMPLOYEES"))).toBe(true);
  expect(app.texts().some((t) => t.includes("WHERE EMPLOYEE_ID = 0;"))).toBe(true);
});

test("D1+D2+D4: SQL editor find & replace, pinned vs current Result Diff, and Chart extension view", async () => {
  let runNum = 0;
  const base = sampleDatabase() as Stubs;
  const stubs: Stubs = {
    ...base,
    "Database.executeQuery": () => {
      runNum++;
      if (runNum === 1) {
        return JSON.stringify({
          queryId: "q-1",
          columns: [
            { name: "dept", dataType: "VARCHAR" },
            { name: "total", dataType: "INTEGER" },
          ],
          rows: [
            [{ type: "text", value: "研发" }, { type: "int", value: 100 }],
            [{ type: "text", value: "销售" }, { type: "int", value: 80 }],
          ],
          rowsAffected: null,
          elapsedMs: 3,
          truncated: false,
        });
      }
      return JSON.stringify({
        queryId: "q-2",
        columns: [
          { name: "dept", dataType: "VARCHAR" },
          { name: "total", dataType: "INTEGER" },
        ],
        rows: [
          [{ type: "text", value: "研发" }, { type: "int", value: 125 }],
          [{ type: "text", value: "运营" }, { type: "int", value: 60 }],
        ],
        rowsAffected: null,
        elapsedMs: 4,
        truncated: false,
      });
    },
    "Extensions.list": () =>
      JSON.stringify([
        {
          id: "query-chart",
          name: "查询结果图表可视化 (Chart)",
          description: "查询结果图表可视化",
          version: "0.1.0",
          apiVersion: "0.1.0",
          executable: "docklet-ext-chart",
          commands: [
            { id: "visualize-result", label: "可视化图表", description: "将当前查询结果绘制为图表", slot: "query", display: "tab", inputs: ["queryContext"], options: [] },
          ],
          settings: [],
          dir: "/tmp/ext/query-chart",
          enabled: true,
          status: "ready",
          values: {},
        },
      ]),
    "Extensions.invoke": () =>
      JSON.stringify({
        ok: true,
        title: "total 按 dept 分布",
        subtitle: "柱状图 · 共 2 行",
        views: [
          {
            kind: "chart",
            label: "图表 (柱状图)",
            chart: {
              chartType: "bar",
              title: "total 按 dept 分布",
              subtitle: "柱状图 · 共 2 行",
              categories: ["研发", "运营"],
              series: [{ name: "total", values: [125, 60], color: "#2563eb" }],
            },
          },
        ],
        exports: [],
      }),
  };

  const app = await open(stubs);
  await app.press("HR");

  // 1. SQL Editor Find & Replace (⌘⌥F / QueryBar icon button)
  await app.type("SQL 编辑器", "SELECT old_tbl.id, old_tbl.name FROM old_tbl");
  await app.press("在 SQL 中查找和替换");
  expect(app.accessibility("查找 SQL")).not.toBeNull();
  await app.type("查找 SQL", "old_tbl");
  expect(app.texts()).toContain("1 / 3");
  await app.type("替换为", "new_tbl");
  await app.press("全部替换");
  expect(app.texts().some((t) => t.includes("new_tbl.id"))).toBe(true);
  await app.press("关闭 SQL 查找");
  expect(app.accessibility("查找 SQL")).toBeNull();

  // 2. Pin run 1, run 2, and open Result Diff comparing pinned baseline vs current result.
  await app.press("运行");
  await app.press("固定当前查询结果用于对比");
  await app.press("结果");
  await app.press("运行");
  const pinLabel = app.texts().find((t) => t.startsWith("📌 固定 1"))!;
  await app.press(pinLabel);
  await app.press("与当前查询结果对比差异");
  expect(app.texts()).toContain("新增 +1");
  expect(app.texts()).toContain("删除 -1");
  expect(app.texts()).toContain("修改 ~1");
  expect(app.texts()).toContain("100 → 125");
  await app.press("退出差异对比");

  // 3. Invoke Chart extension and confirm GPU ChartCanvas mounts cleanly.
  await app.press("结果");
  await app.press("可视化图表");
  expect(app.accessibility("total 按 dept 分布")).not.toBeNull();
  expect(app.texts()).toContain("柱状图 · 共 2 行");
  expect(app.texts()).toContain("导出高清 PNG");
});

test("E2: ExtensionView tableRows hook reads source & target rows read-only for data-diff extension", async () => {
  let received: any = null;
  const base = sampleDatabase() as Stubs;
  const stubs: Stubs = {
    ...base,
    "Extensions.list": () =>
      JSON.stringify([
        {
          id: "data-diff",
          name: "表数据对比与同步 (Data Diff)",
          description: "跨表数据行比对",
          version: "0.1.0",
          apiVersion: "0.1.0",
          executable: "docklet-ext-data-diff",
          commands: [
            {
              id: "diff-data",
              label: "表数据对比与同步…",
              description: "比对数据差异",
              slot: "table",
              display: "dialog",
              inputs: ["tableMetadata", "targetTable", "tableRows"],
              options: [{ key: "maxRows", label: "行数", type: "select", default: "500", choices: [{ value: "500", label: "500" }] }],
            },
          ],
          settings: [],
          dir: "/tmp/ext/data-diff",
          enabled: true,
          status: "ready",
          values: {},
        },
      ]),
    "Extensions.invoke": (_id: string, payloadJson: string) => {
      received = JSON.parse(payloadJson);
      return JSON.stringify({
        ok: true,
        title: "数据对比",
        subtitle: "+0 / ~1 / -0",
        views: [{ kind: "report", label: "差异报告", summary: "按主键比对完成", sections: [] }],
        exports: [],
      });
    },
  };

  const app = await open(stubs);
  await app.press("HR");
  await app.rightClick("text:EMPLOYEES");
  await app.press("表数据对比与同步…");
  await app.press("重新运行");
  expect(received).not.toBeNull();
  expect(received.data.sourceRows.rows.length).toBeGreaterThan(0);
  expect(received.data.targetRows.rows.length).toBeGreaterThan(0);
  expect(app.texts()).toContain("按主键比对完成");
});

test("ColumnManager popover supports non-closing multi-toggle, search batch actions, reordering, and per-table persistence", async () => {
  const savedPrefs: Record<string, string> = {};
  const base = sampleDatabase() as Stubs;
  const stubs: Stubs = {
    ...base,
    "Vault.getPreference": (key: string) => JSON.stringify(savedPrefs[key] ?? null),
    "Vault.setPreference": (key: string, value: string) => {
      savedPrefs[key] = value;
      return "null";
    },
  };

  const app = await open(stubs);
  await app.press("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("FIRST_NAME");
  expect(app.texts()).toContain("SALARY");

  // Open ColumnManager popover and verify it stays open across multiple toggles.
  await app.press("管理显示和固定的列");
  expect(app.texts()).toContain("恢复默认");
  expect(app.texts()).toContain("全部显示");

  // Search for "NAME" continuously without losing focus, then batch-hide matching columns.
  await app.type("搜索列", "NAME");
  expect(app.texts()).toContain("隐藏匹配 (2)");
  await app.press("隐藏匹配 (2)");
  // Popover stays open so user can immediately inspect hidden tab or adjust other columns.
  expect(app.texts()).toContain("已隐藏 (2)");
  await app.press("清除列搜索");

  // Reorder EMAIL upward and pin SALARY inside the same open popover.
  await app.press("上移列 EMAIL");
  await app.press("固定列 SALARY 到左侧");
  await app.keyboard.press("escape");

  expect(app.texts()).toContain("📌 SALARY");
  expect(app.texts()).toContain("列 (9/11)");
  expect(savedPrefs.tableColumnLayouts).toBeTruthy();

  // Close the EMPLOYEES tab and reopen it: persisted hidden/pinned/order layout is restored automatically.
  await app.keyboard.press("mod+w");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("📌 SALARY");
  expect(app.texts()).toContain("列 (9/11)");

  // Reset back to default inside popover.
  await app.press("管理显示和固定的列");
  await app.press("恢复全部列显示并取消固定");
  await app.keyboard.press("escape");
  expect(app.texts()).toContain("FIRST_NAME");
  expect(app.texts()).not.toContain("📌 SALARY");
});

test("ConnectionDialog pins test result above footer without scrolling, reuses saved password when editing, and warns on edge whitespace", async () => {
  const testCalls: { config: any; password: unknown; savedId: unknown }[] = [];
  const base = sampleDatabase() as Stubs;
  const stubs: Stubs = {
    ...base,
    "Vault.hasPassword": () => "true",
    "Database.testConnection": (configJson: string, password: unknown, _tunnel: unknown, _sshPassword: unknown, savedId: unknown) => {
      testCalls.push({ config: JSON.parse(configJson), password, savedId });
      return JSON.stringify({ id: "test", kind: "oracle", serverVersion: "Oracle 19c SE2" });
    },
  };

  // Use narrow 900x600 viewport to prove the pinned result is immediately visible without scrolling.
  const app = await open(stubs, { width: 900, height: 600 });
  await app.rightClick("text:HR >> nth=0");
  await app.press("编辑连接…");

  // 1. Editing with blank password reuses savedId in native testConnection and shows result immediately in viewport.
  await app.press("测试连接");
  expect(testCalls.length).toBe(1);
  expect(testCalls[0].password == null).toBe(true);
  expect(testCalls[0].savedId).toBe("c-hr");
  expect(app.texts()).toContain("连接成功 · Oracle 19c SE2");
  expectWithinViewport(app.layout("text:连接成功 · Oracle 19c SE2"), 900, 600, "pinnedTestResult@900x600");
  expectWithinViewport(app.layout("保存"), 900, 600, "ConnectionDialogFooter@900x600");

  // 2. Typing a password with trailing space shows warning without losing focus, trims via 1-click button, and supports Show/Hide toggle.
  await app.type("密码", "s3cr3t ");
  expect(app.texts()).toContain("检测到首尾包含空格或换行，可能导致认证失败");
  await app.press("去除首尾空白");
  expect(app.texts()).not.toContain("检测到首尾包含空格或换行，可能导致认证失败");

  await app.press("显示密码");
  expect(app.accessibility("隐藏密码")).not.toBeNull();
  await app.press("隐藏密码");
  expect(app.accessibility("显示密码")).not.toBeNull();

  // 3. After typing a new password (trimmed to "s3cr3t"), testConnection sends the new password explicitly.
  await app.press("测试连接");
  expect(testCalls.length).toBe(2);
  expect(testCalls[1].password).toBe("s3cr3t");
  expect(testCalls[1].savedId).toBe("c-hr");
});

test("UI polish regressions: GlobalSearchDialog long connection name stays single-line without overlap, and narrow dialogs keep footers visible", async () => {
  const base = sampleDatabase() as Stubs;
  const longError =
    "连接失败：ORA-12514 TNS:listener does not currently know of service requested in connect descriptor（请检查服务名、端口与网络策略，确认目标实例监听状态正常）";
  const stubs: Stubs = {
    ...base,
    "Vault.listConnections": () =>
      JSON.stringify([
        {
          id: "c-hr",
          name: "IHM AMS",
          environment: "dev",
          config: { kind: "oracle", host: "db.dev.local", port: 1521, serviceName: "orcl", connectBy: "sid", user: "hr" },
        },
      ]),
    "Database.testConnection": () => {
      throw new Error(JSON.stringify({ code: "connect", message: longError }));
    },
  };

  const app = await open(stubs, { width: 900, height: 600 });
  await app.press("IHM AMS");

  for (const [w, h] of [
    [900, 600],
    [1280, 800],
  ] as const) {
    await app.setViewport(w, h);
    await app.keyboard.press("mod+k");

    const modeSeg = app.layout("结构搜索");
    const connSelect = app.layout("搜索连接");
    const schemaSelect = app.layout("搜索模式范围");
    const searchInput = app.layout("全局搜索关键词");

    expectWithinViewport(modeSeg, w, h, `结构搜索@${w}x${h}`);
    expectWithinViewport(connSelect, w, h, `搜索连接@${w}x${h}`);
    expectWithinViewport(schemaSelect, w, h, `搜索模式范围@${w}x${h}`);
    expectWithinViewport(searchInput, w, h, `全局搜索关键词@${w}x${h}`);

    // Connection & schema triggers must remain strictly single-line and never collide with each other or the input below.
    expect(connSelect!.height).toBeLessThanOrEqual(32);
    expect(schemaSelect!.height).toBeLessThanOrEqual(32);
    expect(connSelect!.x + connSelect!.width).toBeLessThanOrEqual(schemaSelect!.x + 1);
    expect(connSelect!.y + connSelect!.height).toBeLessThanOrEqual(searchInput!.y + 1);
    expect(modeSeg!.x + modeSeg!.width).toBeLessThanOrEqual(connSelect!.x + 1);

    // Opening the SelectField popup opens below the trigger (cover=false) and keeps the long option single-line.
    await app.press("搜索连接");
    const optionLayout = app.layout("text:IHM AMS（Oracle · 开发） >> nth=1") ?? app.layout("text:IHM AMS（Oracle · 开发）");
    expect(optionLayout).not.toBeNull();
    expect(optionLayout!.height).toBeLessThanOrEqual(32);
    expect(optionLayout!.y).toBeGreaterThanOrEqual(connSelect!.y + connSelect!.height - 1);
    await app.keyboard.press("escape");
    await app.keyboard.press("escape");
  }

  // Narrow 900x600 ConnectionDialog with a multi-line test error keeps both Notice and footer buttons inside viewport.
  await app.setViewport(900, 600);
  await app.rightClick("text:IHM AMS >> nth=0");
  await app.press("编辑连接…");
  await app.press("测试连接");
  expectWithinViewport(app.layout(`text:${longError}`), 900, 600, "ConnectionDialogLongError@900x600");
  expectWithinViewport(app.layout("保存"), 900, 600, "ConnectionDialogSaveWithLongError@900x600");
  expectWithinViewport(app.layout("测试连接"), 900, 600, "ConnectionDialogTestWithLongError@900x600");
  await app.keyboard.press("escape");

  // Settings → Extensions stacks SearchField above status Segmented cleanly at 900x600.
  await app.press("设置");
  await app.press("扩展");
  const extSearch = app.layout("搜索扩展");
  const allTabLabel = app.texts().find((t) => t.startsWith("全部 ("))!;
  const extAll = app.layout(allTabLabel);
  expectWithinViewport(extSearch, 900, 600, "SettingsExtSearch@900x600");
  expectWithinViewport(extAll, 900, 600, "SettingsExtAll@900x600");
  expect(extSearch!.y + extSearch!.height).toBeLessThanOrEqual(extAll!.y + 1);
  await app.keyboard.press("escape");
});

test("TableDataView PasteRowsModal parses Excel TSV with auto-detected headers into staged inserts", async () => {
  const app = await open();
  await app.press("HR");
  await app.press("EMPLOYEES");
  await app.keyboard.press("mod+d");
  await app.press("数据");
  expect(app.texts()).toContain("Steven");

  await app.press("粘贴多行数据");
  expect(app.texts()).toContain("粘贴多行数据到「EMPLOYEES」");
  await app.type("粘贴多行数据文本框", "EMPLOYEE_ID\tFIRST_NAME\tLAST_NAME\tSALARY\n901\tAda\tLovelace\t18000\n902\tGrace\tHopper\t19500");
  expect(app.texts()).toContain("已识别 TSV (Excel) · 2 行 · 4 列");
  await app.press("加入待写入列表 (2 行)");
  expect(app.texts()).toContain("新增 2 行");
  expect(app.texts()).toContain("第 1–22 行，共 22 行");
  await app.press("查看将执行的 SQL");
  expect(app.texts().some((t) => t.includes("901") && t.includes("Ada") && t.includes("Lovelace"))).toBe(true);
  expect(app.texts().some((t) => t.includes("902") && t.includes("Grace") && t.includes("Hopper"))).toBe(true);
  await app.press("关闭");
});
