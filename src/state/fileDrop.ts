// Drag-and-drop file opener for the main Docklet window:
// - `.sql` -> opens directly in a query tab
// - `.sqlite` / `.sqlite3` / `.db` -> creates/reuses a SQLite connection and connects
// - `.csv` / `.xlsx` / `.xls` -> opens the Import wizard for the active table tab
import { connect } from "./commands";
import { errorText } from "./live";
import { native } from "./native";
import {
  activeTab,
  activeTabId,
  connections,
  fileChanged,
  importDialog,
  newQueryTab,
  saveConnection,
  status,
  tabs,
  updateTab,
} from "./store";

export interface DroppedFileEvent {
  uris: string[];
  files: { file: File | null; name: string; type: string; size: number; status: "read" | "tooLarge" }[];
}

export function decodeFileUri(uri: string): string {
  const raw = uri.trim();
  if (!raw.startsWith("file://")) return raw;
  let path = raw.slice("file://".length);
  if (path.startsWith("localhost/")) path = path.slice("localhost".length);
  // Windows file URI: file:///C:/foo -> C:/foo
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

export async function handleDroppedFiles(event: DroppedFileEvent): Promise<void> {
  const uris = event.uris ?? [];
  const entries = event.files ?? [];
  const total = Math.max(uris.length, entries.length);
  if (total === 0) return;

  for (let i = 0; i < total; i++) {
    const uri = uris[i] ?? "";
    const path = uri ? decodeFileUri(uri) : "";
    const entry = entries[i];
    const name = entry?.name || (path ? baseName(path) : "");
    const lower = (name || path).toLowerCase();

    if (lower.endsWith(".sql")) {
      if (!entry?.file) {
        status.set(`无法读取「${name || "SQL 文件"}」：文件过大或不可读`);
        continue;
      }
      try {
        const text = await entry.file.text();
        const filePath = path || name;
        const already = tabs().find((t) => t.file?.path === filePath);
        if (already) {
          activeTabId.set(already.id);
          if (!fileChanged(already)) updateTab(already.id, { sql: text, savedSql: text });
          status.set(`「${name}」已经打开`);
          continue;
        }
        const current = activeTab();
        if (current?.kind === "query" && !current.file && !current.sql.trim()) {
          updateTab(current.id, { sql: text, title: name, file: { path: filePath, name }, savedSql: text });
        } else {
          newQueryTab(text, name);
          updateTab(activeTabId()!, { file: { path: filePath, name }, savedSql: text });
        }
        status.set(`已拖入并打开「${name}」`);
      } catch (err) {
        status.set(`读取「${name}」失败：${errorText(err)}`);
      }
      continue;
    }

    if (/\.(?:sqlite|sqlite3|db)$/.test(lower)) {
      if (!path) {
        status.set(`无法识别「${name}」的本地路径`);
        continue;
      }
      let hasSqlite = false;
      try {
        hasSqlite = native.health().drivers.includes("sqlite");
      } catch {
        hasSqlite = false;
      }
      if (!hasSqlite) {
        status.set("本机尚未安装 SQLite 驱动，请先前往「设置 → 驱动」安装后再拖入数据库文件");
        continue;
      }
      const existing = connections().find((c) => c.config.kind === "sqlite" && c.config.path === path);
      const id = existing
        ? existing.id
        : await saveConnection({
            name: baseName(path),
            config: { kind: "sqlite", path, readOnly: false },
          });
      await connect(id);
      continue;
    }

    if (/\.(?:csv|xlsx|xls)$/.test(lower)) {
      const tab = activeTab();
      if (tab?.kind === "table" && tab.object && !tab.object.view && tab.connectionId) {
        importDialog.set({ connectionId: tab.connectionId, schema: tab.object.schema, table: tab.object.name });
        status.set(`已为「${tab.object.name}」打开导入向导，请选择「${name}」确认列映射`);
      } else {
        status.set("请先打开目标表的标签页，再拖入 CSV / Excel 文件进行导入");
      }
      continue;
    }

    status.set(`不支持拖入「${name || "此文件"}」：支持 .sql、.sqlite / .db、.csv / .xlsx`);
  }
}
