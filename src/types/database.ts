// The JSON shapes `docklet-native` returns, mirroring `docklet-driver-api`.
// TSX never sees Rust types; only these DTOs cross the boundary.

export type DatabaseKind = "sqlite" | "postgres" | "mysql" | "oracle" | "mssql" | "redis" | "mongodb";

export type SslMode = "disable" | "prefer" | "require";

export type ConnectionConfig =
  | { kind: "sqlite"; path: string; readOnly?: boolean }
  | { kind: "postgres"; host: string; port: number; database: string; user: string; sslMode?: SslMode }
  | { kind: "mysql"; host: string; port: number; database: string | null; user: string; sslMode?: SslMode }
  | { kind: "oracle"; host: string; port: number; serviceName: string; connectBy?: OracleConnectBy; user: string; sslMode?: SslMode }
  | { kind: "mssql"; host: string; port: number; database: string; user: string; sslMode?: SslMode }
  | { kind: "redis"; host: string; port: number; database: number; user?: string | null; sslMode?: SslMode }
  | {
      kind: "mongodb";
      host: string;
      port: number;
      database?: string | null;
      authSource?: string | null;
      user?: string | null;
      sslMode?: SslMode;
      srv?: boolean;
      directConnection?: boolean;
    };

/** How an Oracle config names its database; `serviceName` holds the SID with `"sid"`. */
export type OracleConnectBy = "serviceName" | "sid";

export interface ConnectionSummary {
  id: string;
  kind: DatabaseKind;
  serverVersion: string | null;
}

export interface SchemaInfo {
  name: string;
}

export type ObjectKind = "table" | "view";

export interface TableInfo {
  schema: string;
  name: string;
  kind: ObjectKind;
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
  defaultValue: string | null;
  comment?: string | null;
}

export interface IndexColumn {
  name: string;
  descending: boolean;
  /** `name` is an expression (a function-based index), not a column. */
  expression: boolean;
}

export interface IndexInfo {
  name: string;
  columns: IndexColumn[];
  unique: boolean;
  indexType: string;
  status: string;
  /** The primary key or unique constraint it enforces. */
  constraint: string | null;
}

export type ConstraintKind = "primaryKey" | "unique" | "check" | "foreignKey";

export interface ForeignKeyTarget {
  schema: string;
  table: string;
  columns: string[];
  onDelete: string;
}

export interface ConstraintInfo {
  name: string;
  kind: ConstraintKind;
  columns: string[];
  enabled: boolean;
  validated: boolean;
  generatedName: boolean;
  condition: string | null;
  references: ForeignKeyTarget | null;
}

/** Another table's foreign key pointing at this one. */
export interface ReferencingKey {
  name: string;
  schema: string;
  table: string;
  columns: string[];
  referencedColumns: string[];
  onDelete: string;
  enabled: boolean;
}

export interface TriggerInfo {
  name: string;
  timing: string;
  event: string;
  enabled: boolean;
  source: string;
}

export interface TableStats {
  numRows: number | null;
  sizeBytes: number | null;
  tablespace: string | null;
  partitioned: boolean;
  temporary: boolean;
  created: string | null;
  lastDdl: string | null;
  lastAnalyzed: string | null;
}

export interface TableDetails {
  comment: string | null;
  indexes: IndexInfo[];
  constraints: ConstraintInfo[];
  referencedBy: ReferencingKey[];
  triggers: TriggerInfo[];
  stats: TableStats;
  viewQuery: string | null;
}

export interface TableDescription {
  table: TableInfo;
  columns: ColumnInfo[];
}

export interface QueryRequest {
  queryId: string;
  sql: string;
  maxRows: number;
  allowMutation?: boolean;
}

export interface QueryColumn {
  name: string;
  dataType: string;
}

export type Value =
  | { type: "null" }
  | { type: "bool"; value: boolean }
  | { type: "int"; value: number }
  | { type: "float"; value: number }
  | { type: "text"; value: string }
  | { type: "bytes"; value: number[] };

/** A setting a driver's manifest declares; it reaches the driver process as `env`. */
export interface DriverSetting {
  key: string;
  label: string;
  env: string;
  type: "text" | "directory";
  hint: string;
}

export type DriverStatus = "ready" | "disabled" | "incompatible" | "missing" | "duplicate";

/** An installed driver: its manifest, where it is, and how the user set it. */
export interface DriverInfo {
  id: string;
  kind: DatabaseKind;
  name: string;
  description: string;
  version: string;
  apiVersion: string;
  executable: string;
  settings: DriverSetting[];
  dir: string;
  enabled: boolean;
  status: DriverStatus;
  values: Record<string, string>;
}

/** A driver Docklet can download: from the built-in registry, as new as its latest release. */
export interface CatalogEntry {
  id: string;
  kind: DatabaseKind;
  name: string;
  description: string;
  version: string;
  apiVersion: string;
  repository: string;
  /** It has a package this machine and this Docklet can run. */
  available: boolean;
}

export interface DriverCheck {
  ok: boolean;
  message: string;
}

export interface QueryResult {
  queryId: string;
  columns: QueryColumn[];
  rows: Value[][];
  rowsAffected: number | null;
  truncated: boolean;
  elapsedMs: number;
  /** Paged results (`executePaged`): all the rows, of which `rows` are the first; the rest come from `fetchRows`. */
  totalRows?: number;
  /** A transaction is open after it: its changes wait for commit or rollback. */
  inTransaction?: boolean;
}

export type DatabaseError =
  | { code: "unsupported"; kind: DatabaseKind; operation: string }
  | { code: "invalidConfig"; message: string }
  | { code: "connectionFailed"; message: string }
  | { code: "authenticationFailed" }
  | { code: "unknownConnection"; connection: string }
  | { code: "unknownQuery"; query: string }
  | { code: "query"; message: string; sqlState: string | null }
  | { code: "mutationNotConfirmed" }
  | { code: "cancelled"; query: string }
  | { code: "internal"; message: string };

export interface NativeHealth {
  status: "ok";
  nativeVersion: string;
  driverApiVersion: string;
  drivers: DatabaseKind[];
}

/** An object of a schema an export can write; `kind` as the database names it (`TABLE`, `PACKAGE`). */
export interface SchemaObject {
  kind: string;
  name: string;
  /** Tables: the tables of the same schema its foreign keys point to. */
  references: string[];
}

/** An object's DDL for an export script, a table's foreign keys apart. */
export interface ExportedDdl {
  ddl: string;
  foreignKeys: string;
}

// --- Optional Tool Extensions (`<data_dir>/extensions/<id>/manifest.json`) ---

export type ExtensionSlot = "connection" | "schema" | "table" | "query" | "global";
export type ExtensionDisplay = "dialog" | "tab";

export interface ExtensionOptionChoice {
  value: string;
  label: string;
}

export interface ExtensionCommandOption {
  key: string;
  label: string;
  type: "boolean" | "select" | "text";
  default?: unknown;
  choices?: ExtensionOptionChoice[];
}

export interface ExtensionCommandSpec {
  id: string;
  label: string;
  description: string;
  slot: ExtensionSlot;
  display: ExtensionDisplay;
  inputs: string[];
  options: ExtensionCommandOption[];
}

export interface ExtensionInfo {
  id: string;
  name: string;
  description: string;
  version: string;
  apiVersion: string;
  executable: string;
  commands: ExtensionCommandSpec[];
  settings: DriverSetting[];
  dir: string;
  enabled: boolean;
  status: DriverStatus;
  values: Record<string, string>;
}

export interface ExtCatalogEntry {
  id: string;
  name: string;
  description: string;
  version: string;
  apiVersion: string;
  repository: string;
  available: boolean;
}

export interface GraphColumnRow {
  name: string;
  dataType: string;
  primaryKey: boolean;
  foreignKey: boolean;
  nullable: boolean;
}

export interface GraphPoint {
  x: number;
  y: number;
}

export interface GraphNode {
  key: string;
  schema?: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isolated?: boolean;
  rows: GraphColumnRow[];
  hiddenCount?: number;
}

export interface GraphEdge {
  id: string;
  parentKey: string;
  parentColumn?: string;
  childKey: string;
  childColumn?: string;
  oneToOne?: boolean;
  selfLoop?: boolean;
  points: GraphPoint[];
  parentDir?: GraphPoint;
  childDir?: GraphPoint;
  labelPos?: GraphPoint;
  label?: string;
}

export interface GraphPayload {
  width: number;
  height: number;
  direction?: "LR" | "TB";
  nodes: GraphNode[];
  edges: GraphEdge[];
  isolatedTotal?: number;
  relatedTotal?: number;
}

export interface ReportItem {
  title: string;
  badge?: string;
  tone?: "neutral" | "signal" | "success" | "warning" | "danger";
  detail?: string;
  meta?: string;
  share?: number;
}

export interface ReportSection {
  title: string;
  items: ReportItem[];
}

export interface ChartSeries {
  name: string;
  values: (number | null)[];
  color?: string;
}

export interface ChartPayload {
  chartType: "bar" | "hbar" | "line" | "pie";
  title: string;
  subtitle?: string;
  xLabel?: string;
  yLabel?: string;
  categories: string[];
  series: ChartSeries[];
}

export type ExtensionView =
  | { kind: "report"; label: string; summary?: string; sections: ReportSection[] }
  | { kind: "sql"; label: string; sql: string; hint?: string }
  | { kind: "markdown"; label: string; text: string }
  | { kind: "code"; label: string; text: string }
  | { kind: "graph"; label: string; graph: GraphPayload }
  | { kind: "chart"; label: string; chart: ChartPayload };

export interface ExtensionExport {
  label: string;
  fileName: string;
  ext: string;
  content: string;
}

export interface ExtensionResponse {
  ok: boolean;
  error?: string;
  title: string;
  subtitle?: string;
  views: ExtensionView[];
  exports?: ExtensionExport[];
}
