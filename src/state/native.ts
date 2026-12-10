// The only place TSX touches `docklet-native`. Parses its JSON into the DTOs of
// `src/types` and turns rejections into `NativeError` carrying a `DatabaseError`.
import { Database, Drivers, Files, Updater, Vault } from "docklet-native";
import type { HistoryEntry, SavedConnection, SqlSnippet, SshTunnelConfig } from "../types/app";
import type {
  ConnectionConfig,
  ConnectionSummary,
  DatabaseError,
  CatalogEntry,
  DatabaseKind,
  DriverCheck,
  DriverInfo,
  DriverManifest,
  DriverUpdateReport,
  ExportedDdl,
  SchemaObject,
  NativeHealth,
  QueryRequest,
  QueryResult,
  SchemaInfo,
  TableDescription,
  TableDetails,
  TableInfo,
  Value,
} from "../types/database";

export class NativeError extends Error {
  constructor(readonly error: DatabaseError) {
    super(describeError(error));
  }
}

export function describeError(error: DatabaseError): string {
  switch (error.code) {
    case "unsupported":
      return `${error.kind} 驱动暂不支持：${error.operation}`;
    case "authenticationFailed":
      return "认证失败";
    case "mutationNotConfirmed":
      return "该语句会修改数据或结构，需要确认后执行";
    case "unknownConnection":
      return `连接不存在：${error.connection}`;
    case "unknownQuery":
      return `查询不存在：${error.query}`;
    case "cancelled":
      return "查询已取消";
    case "query":
      return error.sqlState ? `${error.message} (${error.sqlState})` : error.message;
    default:
      return error.message;
  }
}

function toNativeError(reason: unknown): NativeError {
  const message = reason instanceof Error ? reason.message : String(reason);
  try {
    return new NativeError(JSON.parse(message) as DatabaseError);
  } catch {
    return new NativeError({ code: "internal", message });
  }
}

async function call<T>(promise: Promise<string>): Promise<T> {
  try {
    return JSON.parse(await promise) as T;
  } catch (reason) {
    throw toNativeError(reason);
  }
}

export const native = {
  health(): NativeHealth {
    return JSON.parse(Database.health()) as NativeHealth;
  },
  connect(config: ConnectionConfig, password: string | null, tunnel?: SshTunnelConfig | null, sshPassword?: string | null) {
    if (tunnel?.enabled) {
      return call<ConnectionSummary>(
        Database.connect(JSON.stringify(config), password ?? undefined, JSON.stringify(tunnel), sshPassword ?? undefined),
      );
    }
    return call<ConnectionSummary>(Database.connect(JSON.stringify(config), password ?? undefined));
  },
  /** Connects with the password saved for the saved connection `savedId`. */
  connectSaved(config: ConnectionConfig, savedId: string) {
    return call<ConnectionSummary>(Database.connectSaved(JSON.stringify(config), savedId));
  },
  testConnection(config: ConnectionConfig, password: string | null, tunnel?: SshTunnelConfig | null, sshPassword?: string | null) {
    if (tunnel?.enabled) {
      return call<ConnectionSummary>(
        Database.testConnection(JSON.stringify(config), password ?? undefined, JSON.stringify(tunnel), sshPassword ?? undefined),
      );
    }
    return call<ConnectionSummary>(Database.testConnection(JSON.stringify(config), password ?? undefined));
  },
  disconnect(connection: string) {
    return call<null>(Database.disconnect(connection));
  },
  listSchemas(connection: string) {
    return call<SchemaInfo[]>(Database.listSchemas(connection));
  },
  listTables(connection: string, schema: string) {
    return call<TableInfo[]>(Database.listTables(connection, schema));
  },
  listViews(connection: string, schema: string) {
    return call<TableInfo[]>(Database.listViews(connection, schema));
  },
  describeTable(connection: string, schema: string, table: string) {
    return call<TableDescription>(Database.describeTable(connection, schema, table));
  },
  describeDetails(connection: string, schema: string, table: string) {
    return call<TableDetails>(Database.describeDetails(connection, schema, table));
  },
  objectDdl(connection: string, schema: string, name: string) {
    return call<string>(Database.objectDdl(connection, schema, name));
  },
  listObjects(connection: string, schema: string) {
    return call<SchemaObject[]>(Database.listObjects(connection, schema));
  },
  exportDdl(connection: string, schema: string, kind: string, name: string) {
    return call<ExportedDdl>(Database.exportDdl(connection, schema, kind, name));
  },
  executeQuery(connection: string, request: QueryRequest) {
    return call<QueryResult>(Database.executeQuery(connection, JSON.stringify(request)));
  },
  /** As `executeQuery`, with only the first `firstRows` rows: the rest stay native (the JS heap is capped). */
  executePaged(connection: string, request: QueryRequest, firstRows: number) {
    return call<QueryResult>(Database.executePaged(connection, JSON.stringify(request), firstRows));
  },
  /** Rows `start..end` of a paged result. */
  async fetchRows(queryId: string, start: number, end: number): Promise<Value[][]> {
    try {
      return JSON.parse(await Database.fetchRows(queryId, start, end)) as Value[][];
    } catch (reason) {
      throw toNativeError(reason);
    }
  },
  releaseResult(queryId: string) {
    Database.releaseResult(queryId);
  },
  cancelQuery(connection: string, queryId: string) {
    return call<null>(Database.cancelQuery(connection, queryId));
  },
  /** Off: changes wait for `commit` or `rollback`; rejects `unsupported` from a driver without transactions. */
  setAutoCommit(connection: string, on: boolean) {
    return call<null>(Database.setAutoCommit(connection, on));
  },
  commit(connection: string) {
    return call<null>(Database.commit(connection));
  },
  rollback(connection: string) {
    return call<null>(Database.rollback(connection));
  },
};

/** The installed drivers (a process each): every change applies at once and answers with the list after it. */
export const drivers = {
  directory(): string {
    return Drivers.directory();
  },
  list() {
    return call<DriverInfo[]>(Drivers.list());
  },
  setEnabled(id: string, enabled: boolean) {
    return call<DriverInfo[]>(Drivers.setEnabled(id, enabled));
  },
  saveSettings(id: string, settings: Record<string, string>) {
    return call<DriverInfo[]>(Drivers.saveSettings(id, JSON.stringify(settings)));
  },
  check(id: string) {
    return call<DriverCheck>(Drivers.check(id));
  },
  install(source: string) {
    return call<DriverInfo[]>(Drivers.install(source));
  },
  uninstall(id: string) {
    return call<DriverInfo[]>(Drivers.uninstall(id));
  },
  /** Downloadable drivers from GitHub releases (cached per launch; `refresh` re-fetches). */
  catalog(refresh = false) {
    return call<CatalogEntry[]>(Drivers.catalog(refresh));
  },
  /** Installs every later release of an installed driver that has no open connection. */
  updateAll() {
    return call<DriverUpdateReport>(Drivers.updateAll());
  },
  installFromCatalog(id: string) {
    return call<DriverInfo[]>(Drivers.installFromCatalog(id));
  },
  /** Downloads and installs a driver for `kind` when none usable is installed; what it installed, or null. */
  ensure(kind: DatabaseKind) {
    return call<DriverManifest | null>(Drivers.ensure(kind));
  },
};

/** The saved connections and their saved passwords. A password goes in, never comes out. */
export const vault = {
  listConnections() {
    return call<SavedConnection[]>(Vault.listConnections());
  },
  saveConnections(connections: SavedConnection[]) {
    return call<null>(Vault.saveConnections(JSON.stringify(connections)));
  },
  setPassword(id: string, password: string) {
    return call<null>(Vault.setPassword(id, password));
  },
  hasPassword(id: string) {
    return call<boolean>(Vault.hasPassword(id));
  },
  deletePassword(id: string) {
    return call<null>(Vault.deletePassword(id));
  },
  addHistory(entry: Omit<HistoryEntry, "id">) {
    return call<null>(Vault.addHistory(JSON.stringify(entry)));
  },
  listHistory(search: string, limit: number) {
    return call<HistoryEntry[]>(Vault.listHistory(search, limit));
  },
  clearHistory() {
    return call<null>(Vault.clearHistory());
  },
  listSnippets(search: string) {
    return call<SqlSnippet[]>(Vault.listSnippets(search));
  },
  saveSnippet(snippet: Omit<SqlSnippet, "id"> & { id?: number }) {
    return call<SqlSnippet>(Vault.saveSnippet(JSON.stringify({ id: snippet.id ?? 0, ...snippet })));
  },
  deleteSnippet(id: number) {
    return call<null>(Vault.deleteSnippet(id));
  },
  getPreference(key: string) {
    return typeof Vault.getPreference === "function" ? call<string | null>(Vault.getPreference(key)) : Promise.resolve(null);
  },
  setPreference(key: string, value: string) {
    return typeof Vault.setPreference === "function" ? call<null>(Vault.setPreference(key, value)) : Promise.resolve(null);
  },
};

/** A file written or read: where it is and its name. */
export interface SavedFile {
  path: string;
  name: string;
}

/** A cell as exported: text, a number, or empty. */
export type ExportCell = string | number | null;

/** The system's open and save dialogs; `null` when the user cancels. */
export const files = {
  openSql() {
    return call<(SavedFile & { text: string }) | null>(Files.openSql());
  },
  readSql(path: string) {
    return call<SavedFile & { text: string }>(Files.readSql(path));
  },
  /** To `path`, or with `path` empty where the user chooses. */
  saveSql(path: string, name: string, text: string) {
    return call<SavedFile | null>(Files.saveSql(path, name, text));
  },
  exportRows(format: "csv" | "xlsx", name: string, data: { columns: string[]; rows: ExportCell[][] }) {
    return call<SavedFile | null>(Files.exportRows(format, name, JSON.stringify(data)));
  },
  /** Asks where an export goes (with `folder`, a folder for one CSV per table) and opens it. */
  beginExport(format: "sql" | "csv" | "xlsx", name: string, folder: boolean) {
    return call<(SavedFile & { id: string }) | null>(Files.beginExport(format, name, folder));
  },
  /** The next table: a CSV file or sheet of its own. */
  writePart(id: string, name: string, columns: string[]) {
    return call<null>(Files.writePart(id, name, JSON.stringify(columns)));
  },
  writeRows(id: string, rows: ExportCell[][]) {
    return call<null>(Files.writeRows(id, JSON.stringify(rows)));
  },
  writeText(id: string, text: string) {
    return call<null>(Files.writeText(id, text));
  },
  finishExport(id: string) {
    return call<SavedFile & { files: number }>(Files.finishExport(id));
  },
  abortExport(id: string) {
    return call<null>(Files.abortExport(id));
  },
  /** Asks for a CSV or Excel file and reads it (a workbook's first sheet); null when cancelled. */
  openImport() {
    return call<ImportFile | null>(Files.openImport());
  },
  /** Another sheet of a workbook already picked. */
  readImport(path: string, sheet: string) {
    return call<ImportFile>(Files.readImport(path, sheet));
  },
  importRows(id: string, from: number, count: number) {
    return call<(string | null)[][]>(Files.importRows(id, from, count));
  },
  closeImport(id: string) {
    return call<null>(Files.closeImport(id));
  },
  pickSqlite() {
    return call<SavedFile | null>(Files.pickSqlite());
  },
  createSqlite() {
    return call<SavedFile | null>(Files.createSqlite());
  },
  pickSshKey() {
    return call<SavedFile | null>(Files.pickSshKey());
  },
  saveText(name: string, filterLabel: string, ext: string, text: string) {
    return call<SavedFile | null>(Files.saveText(name, filterLabel, ext, text));
  },
  saveBinaryBase64(name: string, filterLabel: string, ext: string, base64Data: string) {
    return call<SavedFile | null>(Files.saveBinaryBase64(name, filterLabel, ext, base64Data));
  },
};

export interface AppUpdateCheck {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  notes: string;
  publishedAt: string;
  assetName: string | null;
  downloadUrl: string | null;
  assetSize: number | null;
  sha256: string | null;
}

export interface AppUpdateProgress {
  active: boolean;
  received: number;
  total: number;
}

export interface DownloadedAppUpdate {
  path: string;
  fileName: string;
  verified: boolean;
}

/** Manual in-app updater backed by GitHub Releases. */
export const updater = {
  check(currentVersion: string) {
    return call<AppUpdateCheck>(Updater.check(currentVersion));
  },
  download(url: string, fileName: string, sha256 = "") {
    return call<DownloadedAppUpdate>(Updater.download(url, fileName, sha256));
  },
  progress(): AppUpdateProgress {
    if (typeof Updater?.progress !== "function") return { active: false, received: 0, total: 0 };
    return JSON.parse(Updater.progress()) as AppUpdateProgress;
  },
  install(path: string) {
    return call<null>(Updater.install(path));
  },
};

/** A CSV or Excel file read for importing: its sheets (Excel only), the one read, and its first rows. */
export interface ImportFile {
  id: string;
  path: string;
  name: string;
  sheets: string[];
  sheet: string;
  rowCount: number;
  columnCount: number;
  preview: (string | null)[][];
}
