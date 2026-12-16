// ⌘P: universal quick switcher for open tabs, tables/views, offline connections and app commands.
import { colorScheme, computed, Text, View } from "nsh";
import { Command, Dialog } from "nsh/base";
import { updateAppearance } from "../state/appearance";
import { connect, newQuery, openNewConnection } from "../state/commands";
import { defaultSchemaOf, sessions } from "../state/live";
import { activeQuerySql, activeTab, activeTabId, connectionKindOf, connectionOf, connectionOfNode, connections, globalSearchDialog, historyOpen, objectOfNode, openableObjects, openExtension, openRoutine, openTable, openTableOf, pinnedTables, PROGRAMMABLE_KIND_LABELS, queryTab, quickOpen, routineOfNode, schemaOfNode, schemaOfTablesNode, selectedNodeId, selectNode, settingsOpen, snippetsOpen, tabs } from "../state/store";
import { extensionCommandsFor } from "../state/extensions";
import { Icon, type IconName } from "../ui/Icon";
import { Kbd } from "../ui/Button";
import { SHORTCUTS } from "./MainToolbar";

interface PaletteCommand {
  id: string;
  label: string;
  icon: IconName;
  keys?: string;
  keywords: string[];
  run: () => void;
}

export function QuickOpen() {
  const offline = computed(() =>
    connections().filter((c) => sessions()[c.id]?.state !== "open"),
  );
  const openTabs = computed(() => tabs().filter((t) => t.id !== activeTabId()));
  const commands = computed<PaletteCommand[]>(() => [
    { id: "cmd:newQuery", label: "新建查询", icon: "query", keys: SHORTCUTS.newQuery, keywords: ["query", "sql", "new", "新建查询"], run: newQuery },
    { id: "cmd:globalSearch", label: "全局搜索（字段 / 注释 / 数据）", icon: "search", keys: SHORTCUTS.globalSearch, keywords: ["search", "find", "column", "comment", "data", "全局搜索", "搜字段", "搜注释", "搜数据"], run: () => globalSearchDialog.set({}) },
    { id: "cmd:snippets", label: "SQL 常用片段", icon: "file-code", keys: SHORTCUTS.snippets, keywords: ["snippet", "template", "片段", "常用"], run: () => snippetsOpen.set(true) },
    { id: "cmd:history", label: "查询历史", icon: "history", keys: SHORTCUTS.history, keywords: ["history", "历史"], run: () => historyOpen.set(true) },
    { id: "cmd:newConn", label: "新建连接", icon: "plus", keys: SHORTCUTS.newConnection, keywords: ["connection", "connect", "新建连接"], run: openNewConnection },
    {
      id: "cmd:theme",
      label: colorScheme() === "dark" ? "切换到浅色主题" : "切换到深色主题",
      icon: colorScheme() === "dark" ? "sun" : "moon",
      keywords: ["theme", "dark", "light", "深色", "浅色", "主题"],
      run: () => updateAppearance({ colorMode: colorScheme() === "dark" ? "light" : "dark" }),
    },
    { id: "cmd:settings", label: "设置与驱动/扩展管理", icon: "settings", keys: SHORTCUTS.settings, keywords: ["settings", "driver", "extension", "设置", "驱动", "扩展"], run: () => settingsOpen.set(true) },
    ...(() => {
      const out: PaletteCommand[] = [];
      const tab = activeTab();
      const selNode = selectedNodeId();
      const openSess = sessions();
      const candidateConn = tab?.connectionId ?? (selNode ? connectionOfNode(selNode) : null) ?? connections().find((c) => openSess[c.id]?.state === "open")?.id ?? null;
      const ctxConnId = candidateConn && openSess[candidateConn]?.state === "open" ? candidateConn : null;
      const ctxConn = connectionOf(ctxConnId);
      const ctxTable = tab?.object ?? (selNode ? objectOfNode(selNode) : null);
      const ctxSchema = ctxTable?.schema ?? (selNode ? (schemaOfNode(selNode) ?? schemaOfTablesNode(selNode)) : null) ?? (ctxConn ? defaultSchemaOf(ctxConn) : null);

      for (const { extension, command } of extensionCommandsFor("global")) {
        out.push({
          id: `cmd:ext:global:${extension.id}:${command.id}`,
          label: `${extension.name}：${command.label}`,
          icon: "folder",
          keywords: ["ext", "extension", extension.id, extension.name, command.label],
          run: () => openExtension({ extension, command, connectionId: ctxConnId }),
        });
      }
      const qt = queryTab();
      if (qt) {
        for (const { extension, command } of extensionCommandsFor("query")) {
          out.push({
            id: `cmd:ext:query:${extension.id}:${command.id}`,
            label: `${command.label}（${qt.title}）`,
            icon: "query",
            keywords: ["ext", "extension", "query", "explain", extension.id, extension.name, command.label],
            run: () => {
              const cid = qt.connectionId ?? ctxConnId;
              const sql = qt.run?.sql || activeQuerySql();
              openExtension({
                extension,
                command,
                connectionId: cid,
                sql,
                queryContext: { sql, dialect: connectionKindOf(cid), result: qt.run?.result ?? null },
              });
            },
          });
        }
      }
      if (ctxConnId) {
        for (const { extension, command } of extensionCommandsFor("connection")) {
          out.push({
            id: `cmd:ext:conn:${extension.id}:${command.id}`,
            label: `${command.label}（${ctxConn?.name ?? "当前连接"}）`,
            icon: "folder",
            keywords: ["ext", "extension", extension.id, extension.name, command.label],
            run: () => openExtension({ extension, command, connectionId: ctxConnId }),
          });
        }
        if (ctxSchema) {
          for (const { extension, command } of extensionCommandsFor("schema")) {
            out.push({
              id: `cmd:ext:schema:${extension.id}:${command.id}`,
              label: `${command.label}（${ctxSchema}）`,
              icon: "folder",
              keywords: ["ext", "extension", extension.id, extension.name, command.label, ctxSchema],
              run: () => openExtension({ extension, command, connectionId: ctxConnId, schema: ctxSchema }),
            });
          }
        }
        if (ctxTable && !ctxTable.view) {
          for (const { extension, command } of extensionCommandsFor("table")) {
            out.push({
              id: `cmd:ext:table:${extension.id}:${command.id}`,
              label: `${command.label}（${ctxTable.name}）`,
              icon: "folder",
              keywords: ["ext", "extension", extension.id, extension.name, command.label, ctxTable.name],
              run: () => openExtension({ extension, command, connectionId: ctxConnId, schema: ctxTable.schema, table: ctxTable.name }),
            });
          }
        }
      }
      return out;
    })(),
  ]);
  const commandById = computed(() => new Map(commands().map((c) => [c.id, c])));
  const tabById = computed(() => new Map(openTabs().map((t) => [`tab:${t.id}`, t])));
  const kinds = computed(() => new Map(openableObjects().map((o) => [o.id, o.routineKind ? "routine" : o.view ? "view" : "table"])));
  const pinnedItems = computed(() => {
    const connMap = new Map(connections().map((c) => [c.id, c]));
    return pinnedTables()
      .filter((p) => connMap.has(p.connectionId))
      .map((p) => ({
        id: `pin:${p.connectionId}/${p.schema}.${p.view ? "view" : "table"}.${p.name}`,
        label: p.name,
        group: "常用收藏",
        keywords: ["pin", "favorite", "收藏", p.schema, connMap.get(p.connectionId)!.name],
        item: p,
      }));
  });
  const pinnedById = computed(() => new Map(pinnedItems().map((x) => [x.id, x.item])));
  const items = computed(() => [
    ...pinnedItems().map(({ id, label, group, keywords }) => ({ id, label, group, keywords })),
    ...openableObjects().map((o) => ({
      id: o.id,
      label: o.routineKind ? `${o.label}（${PROGRAMMABLE_KIND_LABELS[o.routineKind]}）` : o.label,
      group: o.group,
      keywords: o.routineKind ? [o.group, o.label, o.routineKind, PROGRAMMABLE_KIND_LABELS[o.routineKind]] : [o.group],
    })),
    ...openTabs().map((t) => ({ id: `tab:${t.id}`, label: t.title, group: "已打开标签", keywords: ["tab", t.title] })),
    ...offline().map((c) => ({ id: `connect:${c.id}`, label: `连接「${c.name}」`, group: "未连接", keywords: ["connect", c.name] })),
    ...commands().map((c) => ({ id: c.id, label: c.label, group: "快捷命令", keywords: c.keywords })),
  ]);

  const close = () => quickOpen.set(false);
  function choose(id: string) {
    close();
    if (id.startsWith("pin:")) {
      const p = pinnedById().get(id);
      if (!p) return;
      if (sessions()[p.connectionId]?.state !== "open") {
        void connect(p.connectionId).then((ok) => ok && openTableOf(p.connectionId, { schema: p.schema, name: p.name, view: p.view }, "data"));
      } else {
        openTableOf(p.connectionId, { schema: p.schema, name: p.name, view: p.view }, "data");
      }
      return;
    }
    if (id.startsWith("cmd:")) {
      commandById().get(id)?.run();
      return;
    }
    if (id.startsWith("tab:")) {
      activeTabId.set(id.slice("tab:".length));
      return;
    }
    if (id.startsWith("connect:")) {
      void connect(id.slice("connect:".length)).then((ok) => ok && quickOpen.set(true));
      return;
    }
    selectNode(id);
    if (routineOfNode(id)) openRoutine(id);
    else openTable(id);
  }

  function iconFor(id: string): IconName {
    if (id.startsWith("pin:")) return pinnedById().get(id)?.view ? "view" : "table";
    if (id.startsWith("cmd:")) return commandById().get(id)?.icon ?? "play";
    if (id.startsWith("tab:")) {
      const t = tabById().get(id);
      return t?.kind === "table" ? (t.object?.view ? "view" : "table") : t?.kind === "object" ? "file-code" : "query";
    }
    if (id.startsWith("connect:")) return "database";
    const k = kinds().get(id);
    return k === "routine" ? "file-code" : k === "view" ? "view" : "table";
  }

  return (
    <Dialog
      open
      animation="fade"
      accessibilityLabel="快速打开"
      class="absolute inset-0 items-center pt-20"
      backdropClass="bg-scrim"
      onClose={close}
      onCancel={close}
    >
      <View class="w-[540px] max-w-[96%] max-h-[85%] rounded-(--radius-panel) bg-popover border border-border shadow-xl overflow-hidden">
        <Command
          autoFocus
          items={items()}
          placeholder="搜索表、视图、标签或命令…"
          accessibilityLabel="表和视图"
          searchAccessibilityLabel="快速打开"
          searchBarClass="flex-row items-center gap-2 px-3.5 h-11 border-b border-border"
          searchClass="flex-1 text-title text-foreground"
          searchPrefix={<Icon name="search" size={15} tone="muted-foreground" />}
          listClass="max-h-[380px] py-1"
          groupClass="px-3 pt-2 pb-1 text-ui-xs font-medium text-muted-foreground"
          itemClass="mx-1.5 px-2.5 h-8 rounded-(--radius) flex-row items-center focus:bg-accent"
          renderItem={(item) => {
            const cmd = item.id.startsWith("cmd:") ? commandById().get(item.id) : undefined;
            return (
              <View class="flex-1 min-w-0 flex-row items-center gap-2">
                <Icon name={iconFor(item.id)} size={13} tone={item.id.startsWith("cmd:") ? "signal" : "muted-foreground"} />
                <Text class="flex-1 min-w-0 text-ui text-foreground line-clamp-1">{item.label}</Text>
                {cmd?.keys ? <Kbd keys={cmd.keys} /> : null}
              </View>
            );
          }}
          empty={
            <View class="px-4 py-6 items-center gap-1">
              <Text class="text-ui text-muted-foreground">没有匹配的表、视图或命令</Text>
              <Text class="text-ui-xs text-muted-foreground">只列出已连接、已显示的模式里的对象</Text>
            </View>
          }
          footer={
            <View class="flex-row gap-4 px-3.5 h-8 items-center border-t border-border bg-muted/40">
              <Text class="text-ui-xs text-muted-foreground">↑↓ 选择</Text>
              <Text class="text-ui-xs text-muted-foreground">↵ 执行 / 打开</Text>
              <Text class="text-ui-xs text-muted-foreground">esc 关闭</Text>
              <Text class="flex-1 text-right text-ui-xs text-muted-foreground">{`${openableObjects().length} 个对象`}</Text>
            </View>
          }
          onSelect={({ id }) => choose(id)}
          onCancel={close}
        />
      </View>
    </Dialog>
  );
}
