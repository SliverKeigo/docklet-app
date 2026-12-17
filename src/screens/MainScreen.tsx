import { cleanup, computed, effect, keymap, signal, Text, untracked, View } from "nsh";
import { Application } from "nsh/desktop";
import { Button as BaseButton, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { ConnectionDialog } from "../components/ConnectionDialog";
import { CreateTableDialog } from "../components/CreateTableDialog";
import { ExtensionDialog, ExtensionTabView } from "../components/ExtensionView";
import { GlobalSearchDialog } from "../components/GlobalSearchDialog";
import { ObjectSourceView } from "../components/ObjectSourceView";
import { RedisBrowser } from "../components/RedisBrowser";
import { MongoBrowser } from "../components/MongoBrowser";
import { SnippetsDialog } from "../components/SnippetsDialog";
import { SqlParamsDialog } from "../components/SqlParamsDialog";
import { MainToolbar, SHORTCUTS } from "../components/MainToolbar";
import { QueryTabs } from "../components/QueryTabs";
import { ResultGrid, ResultHeader } from "../components/ResultGrid";
import { Sidebar } from "../components/Sidebar";
import { StatusBar } from "../components/StatusBar";
import { formatActiveSql, SqlEditor, toggleActiveSqlComment } from "../components/SqlEditor";
import { QueryBar } from "../components/QueryBar";
import { TableDesigner } from "../components/TableDesigner";
import { closeActiveTab, confirmSafeQuit, endActiveTransaction, cycleTab, stopActiveQuery, goToTab, newQuery, openNewConnection, openSelectedStructure, runActiveQuery, runActiveScript, toggleResults } from "../state/commands";
import { openSqlFile, saveSqlFile } from "../state/sqlFiles";
import { handleDroppedFiles } from "../state/fileDrop";
import { HistoryDialog } from "../components/HistoryDialog";
import { ExportDialog } from "../components/ExportDialog";
import { ImportDialog } from "../components/ImportDialog";
import { errorText } from "../state/live";
import { native } from "../state/native";
import { extensionDialog, loadInstalledExtensions } from "../state/extensions";
import { loadAppearance } from "../state/appearance";
import { loadTableColumnLayouts } from "../state/columnLayout";
import { activeTab, activeTabId, connectionDialog, createTableDialog, driverRevision, globalSearchDialog, hasOpenModal, historyOpen, exportDialog, importDialog, loadSavedConnections, passwordPrompt, quickOpen, resultCollapsed, schemaPicker, settingsOpen, sidebarCollapsed, snippetsOpen, sqlParamsPrompt, tabs } from "../state/store";
import { Icon, type IconName } from "../ui/Icon";
import { Toast } from "../ui/Toast";
import { checkRemoteUpdatesSilent, loadLocalUpdateState, SettingsDialog } from "../components/SettingsDialog";
import { QuickOpen } from "../components/QuickOpen";
import { PasswordDialog } from "../components/PasswordDialog";
import { SchemaPickerDialog } from "../components/SchemaPickerDialog";

// Open table tab ids: equality checks the id list so switching between already
// open tabs never unmounts or rebuilds any table tab's DataTable.
const openTableTabIds = computed(
  () => tabs().filter((t) => t.kind === "table").map((t) => t.id),
  { equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
);

const openExtensionTabIds = computed(
  () => tabs().filter((t) => t.kind === "extension").map((t) => t.id),
  { equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
);

const openObjectTabIds = computed(
  () => tabs().filter((t) => t.kind === "object").map((t) => t.id),
  { equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
);

const openRedisTabIds = computed(
  () => tabs().filter((t) => t.kind === "redis").map((t) => t.id),
  { equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
);

const openMongoTabIds = computed(
  () => tabs().filter((t) => t.kind === "mongo").map((t) => t.id),
  { equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
);

/** Every tab closed: what to open next, as a short list of commands. */
function NoTabs() {
  const command = (icon: IconName, label: string, keys: string, onPress: () => void) => (
    <BaseButton
      class="flex-row items-center gap-3 h-9 px-3 rounded-(--radius) hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40"
      accessibilityLabel={label}
      onPress={onPress}
    >
      <Icon name={icon} size={15} tone="muted-foreground" />
      <Text class="flex-1 min-w-0 text-ui text-foreground line-clamp-1">{label}</Text>
      <View class="px-1.5 h-5 shrink-0 justify-center rounded border border-border bg-muted">
        <Text class="text-ui-xs font-mono text-muted-foreground">{keymap.label(keys)}</Text>
      </View>
    </BaseButton>
  );
  return (
    <View class="flex-1 items-center justify-center bg-background">
      <View class="w-80 gap-1">
        <Text class="px-3 pb-2 text-ui-sm text-muted-foreground">没有打开的标签</Text>
        {command("query", "新建查询", SHORTCUTS.newQuery, newQuery)}
        {command("search", "打开表或视图", SHORTCUTS.quickOpen, () => quickOpen.set(true))}
        {command("search", "全局搜索（字段 / 注释 / 数据）", SHORTCUTS.globalSearch, () => globalSearchDialog.set({}))}
        {command("file-code", "打开 SQL 文件", SHORTCUTS.openFile, () => void openSqlFile())}
        {command("file-code", "SQL 常用片段", SHORTCUTS.snippets, () => snippetsOpen.set(true))}
        {command("history", "查询历史", SHORTCUTS.history, () => historyOpen.set(true))}
        {command("plus", "新建连接", SHORTCUTS.newConnection, openNewConnection)}
      </View>
    </View>
  );
}

const queryShown = computed(() => activeTab()?.kind === "query");
const noTabs = computed(() => !activeTab());

function healthError(): string | null {
  try {
    const health = native.health();
    if (health.status === "ok") return null;
    return `本地数据库引擎异常：${health.status}`;
  } catch (error) {
    return `本地数据库引擎不可用：${errorText(error)}`;
  }
}

export function MainScreen() {
  const health = computed(() => (driverRevision(), healthError()));
  const draggingFile = signal(false);
  void loadSavedConnections();
  void loadAppearance();
  void loadTableColumnLayouts();
  void loadInstalledExtensions().then(() => loadLocalUpdateState());
  const updateTimer = setTimeout(() => void checkRemoteUpdatesSilent(), 2000);
  cleanup(() => clearTimeout(updateTimer));
  // Quitting with unsaved table edits, running queries, dirty SQL files, or open transactions asks first.
  Application.on("quitRequest", async () => {
    if (await confirmSafeQuit("退出")) Application.quit();
  });

  // Bound while no modal dialog is open. `always`: ⌘↵ must work while the SQL
  // editor has the focus, which is where it is pressed.
  effect(() => {
    if (hasOpenModal()) return;
    return keymap.bind(
      {
        [SHORTCUTS.run]: () => void runActiveQuery(),
        [SHORTCUTS.runScript]: () => void runActiveScript(),
        [SHORTCUTS.openFile]: () => void openSqlFile(),
        [SHORTCUTS.saveFile]: () => activeTab()?.kind === "query" && void saveSqlFile(activeTab()!.id),
        [SHORTCUTS.saveFileAs]: () => activeTab()?.kind === "query" && void saveSqlFile(activeTab()!.id, true),
        [SHORTCUTS.history]: () => historyOpen.set(true),
        [SHORTCUTS.snippets]: () => snippetsOpen.set(true),
        [SHORTCUTS.stop]: () => void stopActiveQuery(),
        [SHORTCUTS.newQuery]: newQuery,
        [SHORTCUTS.closeTab]: closeActiveTab,
        [SHORTCUTS.newConnection]: openNewConnection,
        [SHORTCUTS.structure]: openSelectedStructure,
        [SHORTCUTS.comment]: () => activeTab()?.kind === "query" && toggleActiveSqlComment(),
        [SHORTCUTS.format]: () => activeTab()?.kind === "query" && formatActiveSql(),
        [SHORTCUTS.quickOpen]: () => quickOpen.set(true),
        [SHORTCUTS.globalSearch]: () => globalSearchDialog.set({}),
        [SHORTCUTS.settings]: () => settingsOpen.set(true),
        [SHORTCUTS.nextTab]: () => cycleTab(1),
        [SHORTCUTS.previousTab]: () => cycleTab(-1),
        [SHORTCUTS.commit]: () => void endActiveTransaction(true),
        [SHORTCUTS.rollback]: () => void endActiveTransaction(false),
        [SHORTCUTS.toggleSidebar]: () => sidebarCollapsed.set(!sidebarCollapsed()),
        [SHORTCUTS.toggleResults]: () => activeTab()?.kind === "query" && toggleResults(),
        ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`mod+${n}`, () => goToTab(n)])),
      },
      { when: "always" },
    );
  });

  return (
    <View
      class="flex-1 bg-background"
      onFileDragEnter={() => draggingFile.set(true)}
      onFileDragLeave={() => draggingFile.set(false)}
      onFileDrop={(e) => {
        draggingFile.set(false);
        void handleDroppedFiles(e);
      }}
    >
      <MainToolbar />
      <ResizablePanelGroup class="flex-1" axis="horizontal" handleClass="w-px bg-border hover:bg-signal/60 active:bg-signal transition-colors duration-100">
        <ResizablePanel size={260} minSize={200} maxSize={420} visible={!sidebarCollapsed()}>
          <Sidebar />
        </ResizablePanel>
        <ResizablePanel minSize={360}>
          <View class="flex-1">
            <QueryTabs />
            {/* Hidden, not unmounted, under a table tab: rebuilding the editor
                and a 500-row grid on every switch is what made it lag. */}
            <View class={queryShown() ? "flex-1" : "hidden"}>
              <ResizablePanelGroup class="flex-1" axis="vertical" handleClass="h-px bg-border hover:bg-signal/60 active:bg-signal transition-colors duration-100">
                <ResizablePanel size={260} minSize={120}>
                  <View class="flex-1">
                    <QueryBar />
                    <SqlEditor />
                  </View>
                </ResizablePanel>
                {/* Folded, the panel gives its space to the editor and only its tab bar stays. */}
                <ResizablePanel minSize={140} visible={!resultCollapsed()}>
                  <ResultGrid />
                </ResizablePanel>
              </ResizablePanelGroup>
              {resultCollapsed() ? (
                <View class="border-t border-border">
                  <ResultHeader />
                </View>
              ) : null}
            </View>
            {openTableTabIds().map((id) => (
              <View class={activeTabId() === id ? "flex-1" : "hidden"}>
                <TableDesigner tabId={id} />
              </View>
            ))}
            {openExtensionTabIds().map((id) => {
              const t = untracked(tabs).find((x) => x.id === id);
              return t?.extension ? (
                <View class={activeTabId() === id ? "flex-1" : "hidden"}>
                  <ExtensionTabView invocation={t.extension} />
                </View>
              ) : null;
            })}
            {openObjectTabIds().map((id) => {
              const t = untracked(tabs).find((x) => x.id === id);
              return t?.routine ? (
                <View class={activeTabId() === id ? "flex-1" : "hidden"}>
                  <ObjectSourceView connectionId={tabs().find((x) => x.id === id)?.connectionId ?? null} routine={t.routine} />
                </View>
              ) : null;
            })}
            {openRedisTabIds().map((id) => (
              <View class={activeTabId() === id ? "flex-1" : "hidden"}>
                <RedisBrowser tabId={id} />
              </View>
            ))}
            {openMongoTabIds().map((id) => (
              <View class={activeTabId() === id ? "flex-1" : "hidden"}>
                <MongoBrowser tabId={id} />
              </View>
            ))}
            {noTabs() ? <NoTabs /> : null}
          </View>
        </ResizablePanel>
      </ResizablePanelGroup>
      <StatusBar health={health()} />
      <Toast />
      {connectionDialog() ? (
        <ConnectionDialog editing={connectionDialog()!.editing} onClose={() => connectionDialog.set(null)} />
      ) : null}
      {quickOpen() ? <QuickOpen /> : null}
      {globalSearchDialog() ? (
        <GlobalSearchDialog
          initialConnectionId={globalSearchDialog()!.connectionId}
          initialSchema={globalSearchDialog()!.schema}
          initialMode={globalSearchDialog()!.mode}
          onClose={() => globalSearchDialog.set(null)}
        />
      ) : null}
      {historyOpen() ? <HistoryDialog /> : null}
      {snippetsOpen() ? <SnippetsDialog /> : null}
      {createTableDialog() ? (
        <CreateTableDialog
          connectionId={createTableDialog()!.connectionId}
          schema={createTableDialog()!.schema}
          onClose={() => createTableDialog.set(null)}
        />
      ) : null}
      {extensionDialog() ? (
        <ExtensionDialog invocation={extensionDialog()!} onClose={() => extensionDialog.set(null)} />
      ) : null}
      {exportDialog() ? <ExportDialog /> : null}
      {importDialog() ? <ImportDialog /> : null}
      {settingsOpen() ? <SettingsDialog /> : null}
      {schemaPicker() ? <SchemaPickerDialog connectionId={schemaPicker()!} /> : null}
      {passwordPrompt() ? (
        <PasswordDialog connection={passwordPrompt()!.connection} message={passwordPrompt()!.message} done={passwordPrompt()!.done} />
      ) : null}
      {sqlParamsPrompt() ? <SqlParamsDialog {...sqlParamsPrompt()!} /> : null}
      {draggingFile() ? (
        <View class="absolute inset-0 items-center justify-center bg-scrim">
          <View class="px-6 py-4 rounded-(--radius-panel) bg-popover border-2 border-signal shadow-xl gap-1 items-center">
            <Text class="text-title font-semibold text-foreground">松开以打开文件</Text>
            <Text class="text-ui-sm text-muted-foreground">支持 .sql 查询脚本、.sqlite / .db 数据库与 .csv / .xlsx 导入</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}
