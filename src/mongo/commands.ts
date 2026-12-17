// Pure helpers for MongoDB driver commands (`@FIND`, `@COUNT`, `@INSERT`, `@REPLACE`,
// `@DELETE`, `@AGGREGATE`, `@INDEXES`, `@CREATE_INDEX`, `@DROP_INDEX`, `@SERVER_INFO`),
// Extended JSON formatting/validation, and document preview extraction.
import type { QueryResult, Value } from "../types/database";

export interface MongoDocumentRow {
  /** Human-readable `_id` text (e.g. 24-char ObjectId hex or string/number). */
  idPreview: string;
  /** Canonical Extended JSON `{"_id": ...}` filter for lossless `@REPLACE` / `@DELETE`. */
  idFilter: string;
  /** Relaxed Extended JSON document string. */
  rawJson: string;
  /** Pretty-printed JSON string for inspector/editor. */
  prettyJson: string;
  /** Number of top-level keys in the document. */
  fields: number;
  /** Compact summary of top-level non-`_id` fields for scannable list rows. */
  summary: string;
}

export interface MongoIndexRow {
  name: string;
  keys: string;
  unique: boolean;
  sparse: boolean;
  ttlSeconds: number | null;
}

export interface MongoServerInfoRow {
  section: string;
  key: string;
  value: string;
}

function cellText(v: Value | undefined): string {
  if (!v || v.type === "null") return "";
  if (v.type === "text") return v.value;
  if (v.type === "int" || v.type === "float" || v.type === "bool") return String(v.value);
  return "";
}

function cellInt(v: Value | undefined): number | null {
  if (!v || v.type === "null") return null;
  if (v.type === "int" || v.type === "float") return Number(v.value);
  if (v.type === "text") {
    const n = Number(v.value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function cellBool(v: Value | undefined): boolean {
  if (!v) return false;
  if (v.type === "bool") return v.value;
  if (v.type === "int") return v.value !== 0;
  if (v.type === "text") return v.value === "true" || v.value === "1";
  return false;
}

/** Validates JSON object text (`{ ... }`), allowing blank text to mean `{}`. */
export function parseJsonObjectInput(raw: string, label: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: {} };
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `${label}必须是 JSON 对象（以 { ... } 包裹）` };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `${label} JSON 格式有误：${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Validates an aggregation pipeline JSON array (`[ ... ]`). */
export function parseJsonArrayInput(raw: string, label: string): { ok: true; value: unknown[] } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: [] };
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      return { ok: false, error: `${label}必须是 JSON 数组（以 [ ... ] 包裹）` };
    }
    for (let i = 0; i < parsed.length; i++) {
      const stage = parsed[i];
      if (!stage || typeof stage !== "object" || Array.isArray(stage)) {
        return { ok: false, error: `第 ${i + 1} 个阶段必须是 JSON 对象` };
      }
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: `${label} JSON 格式有误：${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Pretty-prints valid JSON with 2-space indentation; returns original text if unparseable. */
export function formatJsonText(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** Builds a compact single-line summary of top-level fields (skipping `_id`). */
export function summarizeDocument(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return rawJson.slice(0, 140);
    const parts: string[] = [];
    for (const [k, v] of Object.entries(parsed)) {
      if (k === "_id") continue;
      parts.push(`${k}: ${compactPreviewValue(v)}`);
      if (parts.length >= 6) break;
    }
    if (!parts.length) return "{}";
    const joined = parts.join(" · ");
    return joined.length > 180 ? `${joined.slice(0, 177)}…` : joined;
  } catch {
    return rawJson.slice(0, 140);
  }
}

function compactPreviewValue(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "string") return v.length > 32 ? `"${v.slice(0, 29)}…"` : `"${v}"`;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.length} 项]`;
  if (typeof v === "object") {
    const obj = v as Record<string, unknown>;
    if (typeof obj.$oid === "string") return `ObjectId(${obj.$oid.slice(0, 8)}…)`;
    if (typeof obj.$date === "string") return obj.$date;
    if (typeof obj.$numberDecimal === "string") return obj.$numberDecimal;
    if (typeof obj.$numberLong === "string") return obj.$numberLong;
    return `{${Object.keys(obj).length} 字段}`;
  }
  return String(v);
}

/** Detects whether a MongoDB console command or aggregation pipeline mutates data. */
export function isMutatingMongoCommand(raw: string): boolean {
  let trimmed = raw.trim();
  while (trimmed.startsWith("//")) {
    const nl = trimmed.indexOf("\n");
    if (nl === -1) return false;
    trimmed = trimmed.slice(nl + 1).trim();
  }
  trimmed = trimmed.replace(/;+\s*$/, "").trim();
  if (!trimmed) return false;

  if (trimmed.startsWith("@")) {
    const verb = trimmed.split(/\s+/, 1)[0].toUpperCase();
    if (verb === "@FIND" || verb === "@COUNT" || verb === "@INDEXES" || verb === "@SERVER_INFO") return false;
    if (verb === "@AGGREGATE") {
      return /"\$(?:out|merge)"\s*:/.test(trimmed);
    }
    return true;
  }

  const lower = trimmed.toLowerCase();
  if (lower === "show dbs" || lower === "show databases" || lower === "show collections" || lower === "show tables" || lower.startsWith("use ")) {
    return false;
  }
  if (trimmed.startsWith("db.")) {
    const m = trimmed.match(/\.([a-zA-Z0-9_]+)\s*\(/);
    const method = m?.[1] ?? "";
    if (method === "find" || method === "findOne" || method === "countDocuments" || method === "count" || method === "getIndexes") {
      return false;
    }
    if (method === "aggregate") {
      return /"\$(?:out|merge)"\s*:/.test(trimmed);
    }
    return true;
  }
  if (trimmed.startsWith("{")) {
    const firstKey = trimmed.match(/^\{\s*"([^"]+)"\s*:/)?.[1]?.toLowerCase() ?? "";
    const readCmds = new Set([
      "ping", "hello", "ismaster", "buildinfo", "serverstatus", "listdatabases",
      "listcollections", "listindexes", "collstats", "dbstats", "count", "find",
      "distinct", "explain", "connectionstatus", "currentop", "hostinfo", "whatsmyuri",
    ]);
    return !readCmds.has(firstKey);
  }
  return true;
}

export function buildFindCmd(opts: {
  db: string;
  collection: string;
  filter: Record<string, unknown>;
  sort: Record<string, unknown>;
  skip: number;
  limit: number;
}): string {
  return `@FIND ${JSON.stringify(opts)}`;
}

export function buildCountCmd(db: string, collection: string, filter: Record<string, unknown>): string {
  return `@COUNT ${JSON.stringify({ db, collection, filter })}`;
}

export function buildInsertCmd(db: string, collection: string, document: Record<string, unknown>): string {
  return `@INSERT ${JSON.stringify({ db, collection, document })}`;
}

export function buildReplaceCmd(
  db: string,
  collection: string,
  idFilterJson: string,
  document: Record<string, unknown>,
): string {
  const idFilter = JSON.parse(idFilterJson) as Record<string, unknown>;
  return `@REPLACE ${JSON.stringify({ db, collection, idFilter, document })}`;
}

export function buildDeleteOneCmd(db: string, collection: string, idFilterJson: string): string {
  const idFilter = JSON.parse(idFilterJson) as Record<string, unknown>;
  return `@DELETE ${JSON.stringify({ db, collection, idFilter, many: false })}`;
}

export function buildDeleteManyCmd(db: string, collection: string, filter: Record<string, unknown>): string {
  return `@DELETE ${JSON.stringify({ db, collection, filter, many: true })}`;
}

export function buildAggregateCmd(db: string, collection: string, pipeline: unknown[], limit = 200): string {
  return `@AGGREGATE ${JSON.stringify({ db, collection, pipeline, limit })}`;
}

export function buildIndexesCmd(db: string, collection: string): string {
  return `@INDEXES ${JSON.stringify({ db, collection })}`;
}

export function buildCreateIndexCmd(
  db: string,
  collection: string,
  keys: Record<string, unknown>,
  name: string,
  unique: boolean,
): string {
  return `@CREATE_INDEX ${JSON.stringify({ db, collection, keys, name, unique })}`;
}

export function buildDropIndexCmd(db: string, collection: string, name: string): string {
  return `@DROP_INDEX ${JSON.stringify({ db, collection, name })}`;
}

export function parseMongoDocumentRows(result: QueryResult): MongoDocumentRow[] {
  return result.rows.map((row) => {
    const idPreview = cellText(row[0]);
    const idFilter = cellText(row[1]);
    const rawJson = cellText(row[2]);
    const fields = cellInt(row[3]) ?? 0;
    return {
      idPreview: idPreview || "(无 _id)",
      idFilter,
      rawJson,
      prettyJson: formatJsonText(rawJson),
      fields,
      summary: summarizeDocument(rawJson),
    };
  });
}

export function parseMongoCount(result: QueryResult): number {
  return cellInt(result.rows[0]?.[0]) ?? 0;
}

export function parseMongoIndexes(result: QueryResult): MongoIndexRow[] {
  return result.rows.map((row) => ({
    name: cellText(row[0]),
    keys: cellText(row[1]),
    unique: cellBool(row[2]),
    sparse: cellBool(row[3]),
    ttlSeconds: cellInt(row[4]),
  }));
}

export function parseMongoServerInfo(result: QueryResult): MongoServerInfoRow[] {
  return result.rows.map((row) => ({
    section: cellText(row[0]),
    key: cellText(row[1]),
    value: cellText(row[2]),
  }));
}
