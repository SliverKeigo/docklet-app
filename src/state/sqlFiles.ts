// .sql files: opened into a query tab (⌘O) and saved from one (⌘S, ⌘⇧S).
import { AlertDialog } from "nsh/base";
import { errorText } from "./live";
import { files } from "./native";
import { activeTab, activeTabId, fileChanged, newQueryTab, status, tabs, updateTab } from "./store";

/** ⌘O: a script picked in the open dialog, in its own query tab (or the one it is already in). */
export async function openSqlFile() {
  try {
    const opened = await files.openSql();
    if (!opened) return;
    const already = tabs().find((t) => t.file?.path === opened.path);
    if (already) {
      activeTabId.set(already.id);
      if (!fileChanged(already)) updateTab(already.id, { sql: opened.text, savedSql: opened.text });
      status.set(`「${opened.name}」已经打开`);
      return;
    }
    // An empty, never saved query tab is taken over rather than left behind.
    const current = activeTab();
    if (current?.kind === "query" && !current.file && !current.sql.trim()) {
      updateTab(current.id, { sql: opened.text, title: opened.name, file: { path: opened.path, name: opened.name }, savedSql: opened.text });
    } else {
      newQueryTab(opened.text, opened.name);
      updateTab(activeTabId()!, { file: { path: opened.path, name: opened.name }, savedSql: opened.text });
    }
    status.set(`已打开「${opened.name}」`);
  } catch (error) {
    status.set(`打开文件失败：${errorText(error)}`);
  }
}

/**
 * ⌘S: the tab's SQL to its file, or (the first time, or `choose`) to where
 * the user picks. True when written.
 */
export async function saveSqlFile(tabId: string, choose = false): Promise<boolean> {
  const tab = tabs().find((t) => t.id === tabId);
  if (!tab || tab.kind !== "query") return false;
  const sql = tab.sql;
  try {
    const saved = await files.saveSql(choose ? "" : (tab.file?.path ?? ""), tab.file?.name ?? `${tab.title}.sql`, sql);
    if (!saved) {
      status.set("已取消保存");
      return false;
    }
    updateTab(tabId, { file: saved, savedSql: sql, title: saved.name });
    status.set(`已保存到「${saved.name}」`);
    return true;
  } catch (error) {
    status.set(`保存失败：${errorText(error)}`);
    return false;
  }
}

/** Before closing a tab whose file changed: save, drop the changes, or stay. True to go on closing. */
export async function saveFileAsking(tabId: string): Promise<boolean> {
  const tab = tabs().find((t) => t.id === tabId);
  if (!tab || !fileChanged(tab)) return true;
  const { action } = await AlertDialog.show({
    title: `「${tab.file!.name}」有未保存的修改`,
    description: "不保存的话，上次保存之后的修改会丢失。",
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "discard", label: "不保存", role: "destructive" },
      { id: "save", label: "保存" },
    ],
    closeOnEscape: true,
  });
  if (action === "save") return saveSqlFile(tabId);
  return action === "discard";
}

/** Before quitting or upgrading with changed files: save them all, drop the changes, or stay. True to continue. */
export async function saveFilesAsking(discardActionLabel = "直接退出"): Promise<boolean> {
  const changed = tabs().filter(fileChanged);
  if (!changed.length) return true;
  const { action } = await AlertDialog.show({
    title: `有 ${changed.length} 个 SQL 文件未保存`,
    description: `${changed.map((t) => `「${t.file!.name}」`).join("、")}\n\n不保存的话，上次保存之后的修改会丢失。`,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "discard", label: `不保存，${discardActionLabel}`, role: "destructive" },
      { id: "save", label: "全部保存" },
    ],
    closeOnEscape: true,
  });
  if (action === "discard") {
    for (const tab of changed) {
      if (tab.savedSql != null) updateTab(tab.id, { sql: tab.savedSql });
    }
    return true;
  }
  if (action !== "save") return false;
  for (const tab of changed) if (!(await saveSqlFile(tab.id))) return false;
  return true;
}
