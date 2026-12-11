// ⌘P: universal quick switcher for open tabs, tables/views, offline connections and app commands.
import { colorScheme, computed, Text, View } from "nsh";
import { Command, Dialog } from "nsh/base";
import { updateAppearance } from "../state/appearance";
import { connect, newQuery, openNewConnection } from "../state/commands";
import { sessions } from "../state/live";
import { activeTabId, connections, globalSearchDialog, historyOpen, openableObjects, openTable, quickOpen, selectNode, settingsOpen, snippetsOpen, tabs } from "../state/store";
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
    { id: "cmd:settings", label: "设置与驱动管理", icon: "settings", keys: SHORTCUTS.settings, keywords: ["settings", "driver", "设置", "驱动"], run: () => settingsOpen.set(true) },
  ]);
  const commandById = computed(() => new Map(commands().map((c) => [c.id, c])));
  const tabById = computed(() => new Map(openTabs().map((t) => [`tab:${t.id}`, t])));
  const kinds = computed(() => new Map(openableObjects().map((o) => [o.id, o.view])));
  const items = computed(() => [
    ...openableObjects().map((o) => ({ id: o.id, label: o.label, group: o.group, keywords: [o.group] })),
    ...openTabs().map((t) => ({ id: `tab:${t.id}`, label: t.title, group: "已打开标签", keywords: ["tab", t.title] })),
    ...offline().map((c) => ({ id: `connect:${c.id}`, label: `连接「${c.name}」`, group: "未连接", keywords: ["connect", c.name] })),
    ...commands().map((c) => ({ id: c.id, label: c.label, group: "快捷命令", keywords: c.keywords })),
  ]);

  const close = () => quickOpen.set(false);
  function choose(id: string) {
    close();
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
    openTable(id);
  }

  function iconFor(id: string): IconName {
    if (id.startsWith("cmd:")) return commandById().get(id)?.icon ?? "play";
    if (id.startsWith("tab:")) {
      const t = tabById().get(id);
      return t?.kind === "table" ? (t.object?.view ? "view" : "table") : "query";
    }
    if (id.startsWith("connect:")) return "database";
    return kinds().get(id) ? "view" : "table";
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
      <View class="w-[540px] rounded-(--radius-panel) bg-popover border border-border shadow-xl overflow-hidden">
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
              <View class="flex-1 flex-row items-center gap-2">
                <Icon name={iconFor(item.id)} size={13} tone={item.id.startsWith("cmd:") ? "signal" : "muted-foreground"} />
                <Text class="flex-1 text-ui text-foreground line-clamp-1">{item.label}</Text>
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
