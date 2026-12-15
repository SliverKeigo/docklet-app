// Single TSX bridge to `docklet-native`: parses JSON DTOs and wraps rejections in `NativeError`.
import { Database, Drivers, Extensions, Files, Updater, Vault } from "docklet-native";
import type { HistoryEntry, SavedConnection, SqlSnippet, SshTunnelConfig } from "../types/app";
import type {
  CatalogEntry,
  ConnectionConfig,
  ConnectionSummary,
  DatabaseError,
  DriverCheck,
  DriverInfo,
  ExportedDdl,
  ExtCatalogEntry,
  ExtensionInfo,
  ExtensionResponse,
  NativeHealth,
  QueryRequest,
  QueryResult,
  SchemaInfo,
  SchemaObject,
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
    case "unsupported": return `${error.kind} 驱动暂不支持：${error.operation}`;
    case "authenticationFailed": return "认证失败：请检查用户名、密码（注意首尾空格）或数据库访问权限";
    case "mutationNotConfirmed": return "该语句会修改数据或结构，需要确认后执行";
    case "unknownConnection": return `连接不存在：${error.connection}`;
    case "unknownQuery": return `查询不存在：${error.query}`;
    case "cancelled": return "查询已取消";
    case "query": return error.sqlState ? `${error.message} (${error.sqlState})` : error.message;
    default: return error.message;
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

function connectCall(
  fn: typeof Database.connect,
  config: ConnectionConfig,
  password: string | null,
  tunnel?: SshTunnelConfig | null,
  sshPassword?: string | null,
) {
  return call<ConnectionSummary>(
    tunnel?.enabled
      ? fn(JSON.stringify(config), password ?? undefined, JSON.stringify(tunnel), sshPassword ?? undefined)
      : fn(JSON.stringify(config), password ?? undefined),
  );
}

export const native = {
  health: () => JSON.parse(Database.health()) as NativeHealth,
  connect: (config: ConnectionConfig, password: string | null, tunnel?: SshTunnelConfig | null, sshPassword?: string | null) =>
    connectCall(Database.connect, config, password, tunnel, sshPassword),
  connectSaved: (config: ConnectionConfig, savedId: string) => call<ConnectionSummary>(Database.connectSaved(JSON.stringify(config), savedId)),
  testConnection: (
    config: ConnectionConfig,
    password: string | null,
    tunnel?: SshTunnelConfig | null,
    sshPassword?: string | null,
    savedId?: string | null,
  ) =>
    call<ConnectionSummary>(
      Database.testConnection(
        JSON.stringify(config),
        password ?? undefined,
        tunnel?.enabled ? JSON.stringify(tunnel) : undefined,
        tunnel?.enabled ? (sshPassword ?? undefined) : undefined,
        savedId ?? undefined,
      ),
    ),
  disconnect: (connection: string) => call<null>(Database.disconnect(connection)),
  listSchemas: (connection: string) => call<SchemaInfo[]>(Database.listSchemas(connection)),
  listTables: (connection: string, schema: string) => call<TableInfo[]>(Database.listTables(connection, schema)),
  listViews: (connection: string, schema: string) => call<TableInfo[]>(Database.listViews(connection, schema)),
  describeTable: (connection: string, schema: string, table: string) => call<TableDescription>(Database.describeTable(connection, schema, table)),
  describeDetails: (connection: string, schema: string, table: string) => call<TableDetails>(Database.describeDetails(connection, schema, table)),
  objectDdl: (connection: string, schema: string, name: string) => call<string>(Database.objectDdl(connection, schema, name)),
  listObjects: (connection: string, schema: string) => call<SchemaObject[]>(Database.listObjects(connection, schema)),
  exportDdl: (connection: string, schema: string, kind: string, name: string) => call<ExportedDdl>(Database.exportDdl(connection, schema, kind, name)),
  executeQuery: (connection: string, request: QueryRequest) => call<QueryResult>(Database.executeQuery(connection, JSON.stringify(request))),
  executePaged: (connection: string, request: QueryRequest, firstRows: number) =>
    call<QueryResult>(Database.executePaged(connection, JSON.stringify(request), firstRows)),
  fetchRows: (queryId: string, start: number, end: number) => call<Value[][]>(Database.fetchRows(queryId, start, end)),
  releaseResult: (queryId: string) => Database.releaseResult(queryId),
  cancelQuery: (connection: string, queryId: string) => call<null>(Database.cancelQuery(connection, queryId)),
  setAutoCommit: (connection: string, on: boolean) => call<null>(Database.setAutoCommit(connection, on)),
  commit: (connection: string) => call<null>(Database.commit(connection)),
  rollback: (connection: string) => call<null>(Database.rollback(connection)),
};

export const drivers = {
  directory: () => Drivers.directory(),
  list: () => call<DriverInfo[]>(Drivers.list()),
  setEnabled: (id: string, enabled: boolean) => call<DriverInfo[]>(Drivers.setEnabled(id, enabled)),
  saveSettings: (id: string, settings: Record<string, string>) => call<DriverInfo[]>(Drivers.saveSettings(id, JSON.stringify(settings))),
  check: (id: string) => call<DriverCheck>(Drivers.check(id)),
  install: (source: string) => call<DriverInfo[]>(Drivers.install(source)),
  uninstall: (id: string) => call<DriverInfo[]>(Drivers.uninstall(id)),
  catalog: (refresh = false) => call<CatalogEntry[]>(Drivers.catalog(refresh)),
  installFromCatalog: (id: string) => call<DriverInfo[]>(Drivers.installFromCatalog(id)),
};

export const extensions = {
  directory: () => (typeof Extensions?.directory === "function" ? Extensions.directory() : ""),
  list: () => (typeof Extensions?.list === "function" ? call<ExtensionInfo[]>(Extensions.list()) : Promise.resolve([])),
  setEnabled: (id: string, enabled: boolean) => call<ExtensionInfo[]>(Extensions.setEnabled(id, enabled)),
  saveSettings: (id: string, settings: Record<string, string>) => call<ExtensionInfo[]>(Extensions.saveSettings(id, JSON.stringify(settings))),
  install: (source = "") => call<ExtensionInfo[] | null>(Extensions.install(source)),
  uninstall: (id: string) => call<ExtensionInfo[]>(Extensions.uninstall(id)),
  catalog: (refresh = false) =>
    typeof Extensions?.catalog === "function" ? call<ExtCatalogEntry[]>(Extensions.catalog(refresh)) : Promise.resolve([]),
  installFromCatalog: (id: string) => call<ExtensionInfo[]>(Extensions.installFromCatalog(id)),
  invoke: (id: string, request: unknown) => call<ExtensionResponse>(Extensions.invoke(id, JSON.stringify(request))),
};

export interface BackupExportResult {
  path: string;
  name: string;
  count: number;
  encrypted: boolean;
}

export interface BackupPreview {
  path: string;
  name: string;
  encrypted: boolean;
  count: number | null;
}

export interface BackupImportResult {
  imported: number;
  updated: number;
  total: number;
  passwordsRestored: number;
  connections: SavedConnection[];
}

export const vault = {
  listConnections: () => call<SavedConnection[]>(Vault.listConnections()),
  saveConnections: (connections: SavedConnection[]) => call<null>(Vault.saveConnections(JSON.stringify(connections))),
  setPassword: (id: string, password: string) => call<null>(Vault.setPassword(id, password)),
  hasPassword: (id: string) => call<boolean>(Vault.hasPassword(id)),
  deletePassword: (id: string) => call<null>(Vault.deletePassword(id)),
  addHistory: (entry: Omit<HistoryEntry, "id">) => call<null>(Vault.addHistory(JSON.stringify(entry))),
  listHistory: (search: string, limit: number) => call<HistoryEntry[]>(Vault.listHistory(search, limit)),
  clearHistory: () => call<null>(Vault.clearHistory()),
  listSnippets: (search: string) => call<SqlSnippet[]>(Vault.listSnippets(search)),
  saveSnippet: (snippet: Omit<SqlSnippet, "id"> & { id?: number }) => call<SqlSnippet>(Vault.saveSnippet(JSON.stringify({ id: snippet.id ?? 0, ...snippet }))),
  deleteSnippet: (id: number) => call<null>(Vault.deleteSnippet(id)),
  getPreference: (key: string) => (typeof Vault.getPreference === "function" ? call<string | null>(Vault.getPreference(key)) : Promise.resolve(null)),
  setPreference: (key: string, value: string) => (typeof Vault.setPreference === "function" ? call<null>(Vault.setPreference(key, value)) : Promise.resolve(null)),
  exportBackup: (includePasswords: boolean, passphrase: string) =>
    call<BackupExportResult | null>(Vault.exportBackup(includePasswords, passphrase)),
  pickBackup: () => call<BackupPreview | null>(Vault.pickBackup()),
  importBackup: (path: string, passphrase: string, mode: "merge" | "replace") =>
    call<BackupImportResult>(Vault.importBackup(path, passphrase, mode)),
};

interface SavedFile {
  path: string;
  name: string;
}

export type ExportCell = string | number | null;

export const files = {
  openSql: () => call<(SavedFile & { text: string }) | null>(Files.openSql()),
  saveSql: (path: string, name: string, text: string) => call<SavedFile | null>(Files.saveSql(path, name, text)),
  exportRows: (format: "csv" | "xlsx", name: string, data: { columns: string[]; rows: ExportCell[][] }) =>
    call<SavedFile | null>(Files.exportRows(format, name, JSON.stringify(data))),
  beginExport: (format: "sql" | "csv" | "xlsx", name: string, folder: boolean) => call<(SavedFile & { id: string }) | null>(Files.beginExport(format, name, folder)),
  writePart: (id: string, name: string, columns: string[]) => call<null>(Files.writePart(id, name, JSON.stringify(columns))),
  writeRows: (id: string, rows: ExportCell[][]) => call<null>(Files.writeRows(id, JSON.stringify(rows))),
  writeText: (id: string, text: string) => call<null>(Files.writeText(id, text)),
  finishExport: (id: string) => call<SavedFile & { files: number }>(Files.finishExport(id)),
  abortExport: (id: string) => call<null>(Files.abortExport(id)),
  openImport: () => call<ImportFile | null>(Files.openImport()),
  readImport: (path: string, sheet: string) => call<ImportFile>(Files.readImport(path, sheet)),
  importRows: (id: string, from: number, count: number) => call<(string | null)[][]>(Files.importRows(id, from, count)),
  closeImport: (id: string) => call<null>(Files.closeImport(id)),
  pickSqlite: () => call<SavedFile | null>(Files.pickSqlite()),
  createSqlite: () => call<SavedFile | null>(Files.createSqlite()),
  pickSshKey: () => call<SavedFile | null>(Files.pickSshKey()),
  saveText: (name: string, filterLabel: string, ext: string, text: string) => call<SavedFile | null>(Files.saveText(name, filterLabel, ext, text)),
  saveBinaryBase64: (name: string, filterLabel: string, ext: string, base64Data: string) =>
    call<SavedFile | null>(Files.saveBinaryBase64(name, filterLabel, ext, base64Data)),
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

export type UpdateInstallMode = "replace_and_relaunch" | "quit_and_install" | "open_manual";

export interface DownloadedAppUpdate {
  path: string;
  fileName: string;
  verified: boolean;
  installMode?: UpdateInstallMode;
}

export interface AppUpdateInstallOutcome {
  mode: "restarting" | "opened";
  message: string;
}

export const updater = {
  check: (currentVersion: string) => call<AppUpdateCheck>(Updater.check(currentVersion)),
  download: (url: string, fileName: string, sha256 = "") => call<DownloadedAppUpdate>(Updater.download(url, fileName, sha256)),
  progress: (): AppUpdateProgress => (typeof Updater?.progress === "function" ? (JSON.parse(Updater.progress()) as AppUpdateProgress) : { active: false, received: 0, total: 0 }),
  install: (path: string) => call<AppUpdateInstallOutcome | null>(Updater.install(path)),
};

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
