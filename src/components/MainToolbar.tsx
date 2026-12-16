import { colorScheme, Text, View } from "nsh";
import { Button as BaseButton, TitleBar } from "nsh/base";
import { updateAppearance } from "../state/appearance";
import { endActiveTransaction, newQuery, openNewConnection, toggleAutoCommit } from "../state/commands";
import { transactionOf } from "../state/live";
import { activeTab, globalSearchDialog, historyOpen, quickOpen, settingsOpen, sidebarCollapsed, snippetsOpen } from "../state/store";
import { availableUpdates, formatUpdatesTooltip } from "./SettingsDialog";
import { Button, Hint, IconButton, Kbd } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { ToolbarSeparator } from "../ui/surface";

/** The app's keyboard shortcuts, shown in tooltips and bound in `MainScreen`. */
export const SHORTCUTS = {
  run: "mod+enter",
  runScript: "mod+shift+enter",
  openFile: "mod+o",
  saveFile: "mod+s",
  saveFileAs: "mod+shift+s",
  history: "mod+y",
  snippets: "mod+shift+k",
  stop: "mod+.",
  newQuery: "mod+t",
  closeTab: "mod+w",
  newConnection: "mod+n",
  structure: "mod+d",
  comment: "mod+/",
  format: "mod+shift+f",
  quickOpen: "mod+p",
  globalSearch: "mod+k",
  settings: "mod+,",
  nextTab: "mod+shift+]",
  previousTab: "mod+shift+[",
  toggleSidebar: "mod+b",
  toggleResults: "mod+j",
  commit: "mod+alt+enter",
  rollback: "mod+alt+backspace",
} as const;

/**
 * The active connection's commit mode and, in manual commit, 提交 / 回滚 of
 * what it holds. Shown while the connection is open.
 */
function Transaction() {
  const state = () => transactionOf(activeTab()?.connectionId);
  // Read inside JSX: the component runs once, the controls follow the session.
  return (
    <View class="flex-row items-center shrink-0">
      {state()?.transactions ? (
        <View class="flex-row items-center gap-0.5">
          <BaseButton
            class={`flex-row items-center gap-1.5 h-6 px-2 rounded-(--radius) focus-visible:ring-2 focus-visible:ring-ring/50 ${
              state()!.pending
                ? "bg-warning/15 border border-warning/35 hover:bg-warning/20"
                : "hover:bg-accent"
            }`}
            accessibilityLabel={state()!.autoCommit ? "自动提交" : "手动提交"}
            tooltip={
              <Hint
                text={
                  state()!.autoCommit
                    ? "每条修改语句执行后立即生效。点击改为手动提交"
                    : "修改要点「提交」才生效，点「回滚」可全部撤销。点击改为自动提交"
                }
              />
            }
            onPress={() => void toggleAutoCommit()}
          >
            <View
              class={`w-1.5 h-1.5 rounded-full ${
                state()!.pending ? "bg-warning" : state()!.autoCommit ? "bg-muted-foreground" : "bg-success"
              }`}
            />
            <Text class={`line-clamp-1 ${state()!.pending ? "text-ui-sm font-medium text-warning" : "text-ui-sm text-muted-foreground"}`}>
              {state()!.autoCommit ? "自动提交" : state()!.pending ? "手动提交 · 未提交" : "手动提交"}
            </Text>
          </BaseButton>
          {state()!.autoCommit ? null : (
            <>
              <Button
                icon="check"
                label="提交"
                variant="ghost"
                size="sm"
                iconTone="success"
                keys={SHORTCUTS.commit}
                hint="让未提交的修改永久生效"
                disabled={!state()!.pending}
                onPress={() => void endActiveTransaction(true)}
              />
              <Button
                icon="undo"
                label="回滚"
                variant="ghost"
                size="sm"
                iconTone="destructive"
                keys={SHORTCUTS.rollback}
                hint="撤销所有未提交的修改"
                disabled={!state()!.pending}
                onPress={() => void endActiveTransaction(false)}
              />
            </>
          )}
          <ToolbarSeparator />
        </View>
      ) : null}
    </View>
  );
}

/**
 * Window-level TitleBar (44pt, matching App.tsx `titleBar.height: 44` so macOS
 * traffic lights sit vertically centered). Keeps only workspace-wide navigation,
 * global search, transaction state, history/snippets, and app preferences — SQL
 * execution and file actions live directly above the SQL editor in `QueryBar`.
 */
export function MainToolbar() {
  return (
    <TitleBar class="h-11 border-b border-border bg-sidebar">
      <View class="flex-1 min-w-0 flex-row items-center gap-1 pl-3 pr-2.5 overflow-hidden">
        {/* Left: sidebar toggle & primary workspace creation */}
        <View class="flex-row items-center gap-0.5 shrink-0">
          <IconButton
            icon="panel-left"
            tone="muted-foreground"
            label={sidebarCollapsed() ? "展开侧边栏" : "收起侧边栏"}
            keys={SHORTCUTS.toggleSidebar}
            onPress={() => sidebarCollapsed.set(!sidebarCollapsed())}
          />
          <ToolbarSeparator />
          <Button icon="plus" label="新建连接" variant="ghost" size="sm" keys={SHORTCUTS.newConnection} onPress={openNewConnection} />
          <Button icon="query" label="新建查询" variant="ghost" size="sm" keys={SHORTCUTS.newQuery} onPress={newQuery} />
        </View>

        <View class="flex-1 min-w-2" />

        {/* Center: quick switcher command pill & global search */}
        <View class="flex-row items-center gap-1 flex-1 max-w-88 min-w-36 justify-center">
          <BaseButton
            accessibilityLabel="快速打开"
            tooltip={<Hint text="快速切换表、视图、标签或执行命令" keys={SHORTCUTS.quickOpen} />}
            class="flex-row items-center gap-1.5 flex-1 min-w-28 max-w-64 h-7 px-2.5 rounded-(--radius) bg-background/90 border border-border/85 hover:border-input transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/50"
            onPress={() => quickOpen.set(true)}
          >
            <Icon name="search" size={13} tone="muted-foreground" />
            <Text class="flex-1 min-w-0 text-ui-sm text-muted-foreground line-clamp-1">搜索表、视图或命令</Text>
            <Kbd keys={SHORTCUTS.quickOpen} />
          </BaseButton>
          <Button
            icon="search"
            label="全局搜索"
            accessibilityLabel="全局搜索（字段 / 注释 / 数据）"
            variant="ghost"
            size="sm"
            class="shrink-0"
            keys={SHORTCUTS.globalSearch}
            hint="跨表搜索字段名、注释、索引、约束或表数据"
            onPress={() => globalSearchDialog.set({})}
          />
        </View>

        <View class="flex-1 min-w-2" />

        {/* Right: transaction controls, history/snippets, theme, settings */}
        <View class="flex-row items-center gap-0.5 shrink-0">
          <Transaction />
          <Button
            icon="history"
            label="历史"
            accessibilityLabel="查询历史"
            variant="ghost"
            size="sm"
            keys={SHORTCUTS.history}
            hint="查看并复用执行过的 SQL 记录"
            onPress={() => historyOpen.set(true)}
          />
          <Button
            icon="file-code"
            label="片段"
            accessibilityLabel="SQL 常用片段"
            variant="ghost"
            size="sm"
            keys={SHORTCUTS.snippets}
            hint="管理并复用收藏的 SQL 片段"
            onPress={() => snippetsOpen.set(true)}
          />
          <ToolbarSeparator />
          <IconButton
            icon={colorScheme() === "dark" ? "sun" : "moon"}
            tone="muted-foreground"
            label={colorScheme() === "dark" ? "切换到浅色" : "切换到深色"}
            class="shrink-0"
            onPress={() => updateAppearance({ colorMode: colorScheme() === "dark" ? "light" : "dark" })}
          />
          <BaseButton
            accessibilityLabel="设置"
            tooltip={<Hint text={formatUpdatesTooltip(availableUpdates())} keys={SHORTCUTS.settings} />}
            class="relative w-7 h-7 shrink-0 items-center justify-center rounded-(--radius) hover:bg-accent transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/50"
            onPress={() => settingsOpen.set(true)}
          >
            <Icon name="settings" size={14} tone="muted-foreground" />
            {availableUpdates().total > 0 ? (
              <View class="absolute top-1 right-1 w-2 h-2 rounded-full bg-destructive" />
            ) : null}
          </BaseButton>
        </View>
      </View>
    </TitleBar>
  );
}
