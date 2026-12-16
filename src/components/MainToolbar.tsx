import { colorScheme, Text, View } from "nsh";
import { Button as BaseButton, TitleBar } from "nsh/base";
import { Menu } from "nsh/desktop";
import { supportsExplainAnalyze } from "../sql/explain";
import { updateAppearance } from "../state/appearance";
import { endActiveTransaction, explainActiveQuery, newQuery, openNewConnection, runActiveQuery, runActiveScript, stopActiveQuery, toggleAutoCommit } from "../state/commands";
import { openSqlFile, saveSqlFile } from "../state/sqlFiles";
import { transactionOf } from "../state/live";
import { activeTab, connectionKindOf, editorSelection, fileChanged, globalSearchDialog, hasActiveQuerySql, historyOpen, quickOpen, settingsOpen, sidebarCollapsed, snippetsOpen } from "../state/store";
import { formatActiveSql } from "./SqlEditor";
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
  return <View class="flex-row items-center">{state()?.transactions ? (
    <View class="flex-row items-center gap-0.5">
      <ToolbarSeparator />
      <BaseButton
        class={`flex-row items-center gap-1.5 h-6 px-2 rounded-(--radius) focus-visible:ring-2 focus-visible:ring-ring/50 ${
          state()!.pending
            ? "bg-warning/15 border border-warning/35 hover:bg-warning/20"
            : "hover:bg-accent"
        }`}
        accessibilityLabel={state()!.autoCommit ? "自动提交" : "手动提交"}
        tooltip={<Hint text={state()!.autoCommit ? "每条修改语句执行后立即生效。点击改为手动提交" : "修改要点「提交」才生效，点「回滚」可全部撤销。点击改为自动提交"} />}
        onPress={() => void toggleAutoCommit()}
      >
        <View class={`w-1.5 h-1.5 rounded-full ${state()!.pending ? "bg-warning" : state()!.autoCommit ? "bg-muted-foreground" : "bg-success"}`} />
        <Text class={state()!.pending ? "text-ui-sm font-medium text-warning" : "text-ui-sm text-muted-foreground"}>
          {state()!.autoCommit ? "自动提交" : state()!.pending ? "手动提交 · 未提交" : "手动提交"}
        </Text>
      </BaseButton>
      {state()!.autoCommit ? null : (
        <>
          <Button icon="check" label="提交" variant="ghost" size="sm" iconTone="success" keys={SHORTCUTS.commit} hint="让未提交的修改永久生效" disabled={!state()!.pending} onPress={() => void endActiveTransaction(true)} />
          <Button icon="undo" label="回滚" variant="ghost" size="sm" iconTone="destructive" keys={SHORTCUTS.rollback} hint="撤销所有未提交的修改" disabled={!state()!.pending} onPress={() => void endActiveTransaction(false)} />
        </>
      )}
    </View>
  ) : null}</View>;
}

export function MainToolbar() {
  const tab = activeTab;
  const isQuery = () => tab()?.kind === "query";
  return (
    <TitleBar class="h-11 border-b border-border bg-sidebar">
      <View class="flex-1 min-w-0 flex-row items-center gap-0.5 px-2 overflow-hidden">
        <IconButton
          icon="panel-left"
          label={sidebarCollapsed() ? "展开侧边栏" : "收起侧边栏"}
          keys={SHORTCUTS.toggleSidebar}
          selected={!sidebarCollapsed()}
          onPress={() => sidebarCollapsed.set(!sidebarCollapsed())}
        />
        <ToolbarSeparator />
        <Button icon="plus" label="新建连接" variant="ghost" size="sm" keys={SHORTCUTS.newConnection} onPress={openNewConnection} />
        <Button icon="query" label="新建查询" variant="ghost" size="sm" keys={SHORTCUTS.newQuery} onPress={newQuery} />
        <IconButton icon="file-code" label="打开 SQL 文件" keys={SHORTCUTS.openFile} onPress={() => void openSqlFile()} />
        <IconButton
          icon="save"
          label={tab()?.file ? `保存到「${tab()!.file!.name}」` : "保存为 SQL 文件"}
          keys={SHORTCUTS.saveFile}
          disabled={!isQuery() || (tab()?.file != null && !fileChanged(tab()!))}
          onPress={() => void saveSqlFile(tab()!.id)}
        />
        <ToolbarSeparator />
        {tab()?.running ? (
          // While a query runs, its button stops it: one place for the main action.
          <Button icon="stop" label="停止" variant="danger" size="sm" hint="停止正在运行的查询" keys={SHORTCUTS.stop} onPress={() => void stopActiveQuery()} />
        ) : (
          <View class="flex-row items-center gap-1">
            <Button
              icon="play"
              label={editorSelection() ? "运行选中" : "运行"}
              variant="primary"
              size="sm"
              hint={editorSelection() ? "运行选中的 SQL" : "运行光标所在的语句"}
              keys={SHORTCUTS.run}
              disabled={!isQuery() || !hasActiveQuerySql()}
              onPress={() => void runActiveQuery()}
            />
            <Button
              label="运行全部"
              variant="ghost"
              size="sm"
              hint="按顺序运行编辑器中的全部语句，遇到错误就停止"
              keys={SHORTCUTS.runScript}
              disabled={!isQuery() || !hasActiveQuerySql()}
              onPress={() => void runActiveScript()}
            />
            <Button
              label="执行计划"
              accessibilityLabel="查看执行计划"
              variant="ghost"
              size="sm"
              hint="查看当前 SQL 的执行计划（EXPLAIN）；PostgreSQL/MySQL 可选 EXPLAIN ANALYZE"
              disabled={!isQuery() || !hasActiveQuerySql()}
              onPress={() => {
                const dialect = connectionKindOf(tab()?.connectionId);
                if (supportsExplainAnalyze(dialect)) {
                  void Menu.popup([
                    { label: "仅查看执行计划（EXPLAIN）", onSelect: () => void explainActiveQuery(false) },
                    { label: "实际运行并分析耗时（EXPLAIN ANALYZE）", onSelect: () => void explainActiveQuery(true) },
                  ]);
                } else {
                  void explainActiveQuery(false);
                }
              }}
            />
          </View>
        )}
        <IconButton icon="format" label="格式化 SQL" keys={SHORTCUTS.format} disabled={!isQuery() || !hasActiveQuerySql()} onPress={formatActiveSql} />
        <IconButton icon="history" label="查询历史" keys={SHORTCUTS.history} onPress={() => historyOpen.set(true)} />
        <Button icon="file-code" label="常用片段" accessibilityLabel="SQL 常用片段" variant="ghost" size="sm" keys={SHORTCUTS.snippets} hint="管理并复用收藏的 SQL 片段" onPress={() => snippetsOpen.set(true)} />
        <Transaction />
        <View class="flex-1 min-w-0" />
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
        {/* Looks like the search it opens: quick switcher for tables, tabs and commands. */}
        <BaseButton
          accessibilityLabel="快速打开"
          tooltip={<Hint text="快速切换表、视图、标签或执行命令" keys={SHORTCUTS.quickOpen} />}
          class="flex-row items-center gap-1.5 flex-1 max-w-56 min-w-12 h-7 px-2 mr-1 rounded-(--radius) bg-background border border-border/90 hover:border-input transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/50"
          onPress={() => quickOpen.set(true)}
        >
          <Icon name="search" size={13} tone="muted-foreground" />
          <Text class="flex-1 text-ui-sm text-muted-foreground line-clamp-1">搜索表、视图或命令</Text>
          <Kbd keys={SHORTCUTS.quickOpen} />
        </BaseButton>
        <IconButton
          icon={colorScheme() === "dark" ? "sun" : "moon"}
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
    </TitleBar>
  );
}
