import type { ConnectionConfig, DatabaseKind, QueryResult } from "./database";

export type ConnectionEnvironment = "dev" | "test" | "staging" | "prod";

export const ENVIRONMENT_META: Record<
  ConnectionEnvironment,
  { label: string; tone: "success" | "signal" | "warning" | "danger" }
> = {
  dev: { label: "开发", tone: "success" },
  test: { label: "测试", tone: "signal" },
  staging: { label: "预发", tone: "warning" },
  prod: { label: "生产", tone: "danger" },
};

export type TunnelKind = "ssh" | "cloudflared";

export interface SshTunnelConfig {
  enabled: boolean;
  /** `"ssh"` (default for existing saved connections) or `"cloudflared"` (Cloudflare Access TCP). */
  kind?: TunnelKind;
  host: string;
  port: number;
  user: string;
  auth: "key" | "password";
  keyPath?: string;
  /** Cloudflare Access TCP hostname (e.g. `redis.sliverkeigo.fun`). */
  cfHostname?: string;
  /** Optional Cloudflare Access Service Token Client ID (`CF-Access-Client-Id`). */
  cfServiceTokenId?: string;
  /** Optional custom path to the `cloudflared` binary. */
  cfBinPath?: string;
}

/** A saved connection as the UI lists it. Holds no password. */
export interface SavedConnection {
  id: string;
  name: string;
  config: ConnectionConfig;
  /** The schemas the tree shows; absent: only the user's own. */
  schemas?: string[];
  /** Visual environment label (e.g. prod shows red warning + forces mutation confirmation). */
  environment?: ConnectionEnvironment;
  /** Optional business/project folder group for organizing connections in the sidebar. */
  group?: string;
  /** Blocks all writes, deletes, imports, and DDL on this connection. */
  readOnly?: boolean;
  /** Optional SSH bastion tunnel forwarding local port to the database host/port. */
  tunnel?: SshTunnelConfig;
}

/** A user-pinned favorite table or view shown at the top of the sidebar & Quick Open. */
export interface PinnedTable {
  connectionId: string;
  schema: string;
  name: string;
  view: boolean;
}

/** A reusable SQL snippet saved in local docklet.db. */
export interface SqlSnippet {
  id: number;
  title: string;
  /** Database kind tag (`all`, `oracle`, `postgres`, `mysql`, `sqlite`). */
  dialect: string;
  sql: string;
  /** Milliseconds since 1970. */
  updatedAt: number;
}

/** A node of the object tree: schema, folder, table or view. */
export interface ObjectNode {
  id: string;
  label: string;
  children?: ObjectNode[];
}

/** A statement run from the editor, as the history keeps it. */
export interface HistoryEntry {
  id: number;
  connectionId: string;
  sql: string;
  /** Milliseconds since 1970. */
  ranAt: number;
  ms: number;
  /** Rows returned or affected. */
  rows?: number | null;
  error?: string | null;
}

/** One statement of a script run, in the order run. */
export interface ScriptStep {
  sql: string;
  status: "done" | "failed" | "skipped";
  /** What it did (返回 3 行, 影响 2 行), its error, or why it did not run. */
  message: string;
  /** How long it ran, in milliseconds; absent when it did not run. */
  ms?: number;
  /** Index into `QueryRun.results` when this statement produced a tabular result set. */
  resultIndex?: number;
}

export interface PinnedQueryResult {
  id: string;
  label: string;
  sql: string;
  result: QueryResult;
  pinnedAt: number;
}

export interface QueryRun {
  sql: string;
  /** A script run: every statement and what became of it. */
  steps?: ScriptStep[];
  /** Multiple tabular result sets produced by a multi-statement script run. */
  results?: { sql: string; result: QueryResult }[];
  result: QueryResult | null;
  error: string | null;
  /** A paged SELECT: the page shown, its size, and whether a next page exists. */
  page?: { index: number; size: number; hasMore: boolean };
  /** The rows the whole statement returns, once counted (`null` while counting or when it failed). */
  total?: number | null;
}

export const KIND_LABELS: Record<DatabaseKind, string> = {
  sqlite: "SQLite",
  postgres: "PostgreSQL",
  mysql: "MySQL",
  oracle: "Oracle",
  mssql: "SQL Server",
  redis: "Redis",
  mongodb: "MongoDB",
};
