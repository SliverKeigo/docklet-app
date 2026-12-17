// Pure TypeScript helpers for Redis connections: command splitting/quoting,
// mutation classification, keyspace/scan/inspect parsing, TTL formatting, and prefix trees.
import type { QueryResult, Value } from "../types/database";

export interface RedisDbStat {
  db: number;
  name: string;
  keys: number;
  expires: number;
  avgTtl: number;
}

export interface RedisKeyMeta {
  key: string;
  type: string;
  pttl: number;
}

export interface RedisKeyDetail {
  type: string;
  pttl: number;
  memoryBytes: number | null;
  length: number;
  truncated: boolean;
  /** String value (or JSON module payload). */
  stringValue: string;
  /** True when the string value contained non-UTF-8 raw bytes. */
  binaryBytes: number[] | null;
  /** Hash fields / Stream entries / List items / Set members / ZSet scored members. */
  items: { field: string; value: string; score: string; binary: boolean }[];
}

export interface RedisCommandSlice {
  text: string;
  start: number;
  end: number;
}

export interface RedisPrefixNode {
  id: string;
  label: string;
  kind: "folder" | "key";
  count: number;
  keyMeta?: RedisKeyMeta;
  children?: RedisPrefixNode[];
}

/** Double-quotes a Redis command argument so spaces, quotes, newlines, and escapes stay intact. */
export function quoteRedisArg(raw: string): string {
  let out = '"';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else out += ch;
  }
  return `${out}"`;
}

/** Splits keys into fixed-size batches for non-blocking multi-key UNLINK / DEL calls. */
export function chunkKeys(keys: readonly string[], batchSize = 200): string[][] {
  const size = Math.max(1, Math.trunc(batchSize));
  const chunks: string[][] = [];
  for (let i = 0; i < keys.length; i += size) {
    chunks.push(keys.slice(i, i + size));
  }
  return chunks;
}

/** Builds a safely quoted `UNLINK` (or `DEL`) command for a non-empty batch of keys. */
export function buildBatchDeleteCommand(keys: readonly string[], op: "UNLINK" | "DEL" = "UNLINK"): string {
  if (!keys.length) return "";
  return `${op} ${keys.map(quoteRedisArg).join(" ")}`;
}

/** Parses the integer count returned by Redis `DEL` / `UNLINK`, falling back when unavailable. */
export function parseRedisIntReply(res: QueryResult, fallback = 0): number {
  const cell = res.rows[0]?.[0];
  if (!cell || cell.type === "null" || cell.type === "bytes") return fallback;
  const n = Number(cell.value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export interface RedisInfoEntry {
  section: string;
  key: string;
  value: string;
}

export interface RedisServerInfo {
  entries: RedisInfoEntry[];
  flat: Record<string, string>;
}

/** Parses `INFO` rows (`[section, key, value]` from `docklet-ext-redis`, or raw `# Section\nk:v` text). */
export function parseRedisInfoRows(res: QueryResult): RedisServerInfo {
  const entries: RedisInfoEntry[] = [];
  const flat: Record<string, string> = {};
  if (res.rows.length === 1 && res.rows[0].length === 1) {
    const raw = asText(res.rows[0][0]);
    let section = "general";
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("#")) {
        section = trimmed.slice(1).trim() || "general";
        continue;
      }
      const idx = trimmed.indexOf(":");
      if (idx > 0) {
        const key = trimmed.slice(0, idx).trim();
        const value = trimmed.slice(idx + 1).trim();
        entries.push({ section, key, value });
        flat[key] = value;
      }
    }
    return { entries, flat };
  }
  for (const row of res.rows) {
    if (row.length < 3) continue;
    const section = asText(row[0]) || "general";
    const key = asText(row[1]);
    const value = asText(row[2]);
    if (!key) continue;
    entries.push({ section, key, value });
    flat[key] = value;
  }
  return { entries, flat };
}

export interface RedisSlowlogEntry {
  id: number;
  timestampSec: number;
  durationUs: number;
  command: string;
  client: string;
}

/** Parses `SLOWLOG GET N` rows (each row holds `[index, jsonArray]` from `docklet-ext-redis`). */
export function parseRedisSlowlogRows(res: QueryResult): RedisSlowlogEntry[] {
  const out: RedisSlowlogEntry[] = [];
  for (const row of res.rows) {
    const raw = asText(row.length >= 2 ? row[1] : row[0]).trim();
    if (!raw) continue;
    try {
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr) || arr.length < 4) continue;
      const id = Number(arr[0]) || 0;
      const timestampSec = Number(arr[1]) || 0;
      const durationUs = Number(arr[2]) || 0;
      const args = Array.isArray(arr[3]) ? arr[3].map((x) => String(x)).join(" ") : String(arr[3] ?? "");
      const clientAddr = typeof arr[4] === "string" ? arr[4] : "";
      const clientName = typeof arr[5] === "string" && arr[5] ? ` (${arr[5]})` : "";
      out.push({ id, timestampSec, durationUs, command: args, client: `${clientAddr}${clientName}`.trim() });
    } catch {
      // Ignore non-JSON fallback rows cleanly.
    }
  }
  return out;
}

export function formatDurationUs(us: number): string {
  if (us < 1000) return `${us} µs`;
  if (us < 1_000_000) return `${(us / 1000).toFixed(2)} ms`;
  return `${(us / 1_000_000).toFixed(2)} s`;
}

export function formatHitRate(hitsRaw?: string, missesRaw?: string): string {
  const hits = Number(hitsRaw ?? 0);
  const misses = Number(missesRaw ?? 0);
  if (!Number.isFinite(hits) || !Number.isFinite(misses) || hits + misses <= 0) return "—";
  return `${((hits / (hits + misses)) * 100).toFixed(1)}%`;
}

/** Splits a multi-line Redis command editor buffer into individual commands with offsets. */
export function splitRedisCommands(input: string): RedisCommandSlice[] {
  const out: RedisCommandSlice[] = [];
  let lineStart = 0;
  let quote: string | null = null;
  let cmdStart = -1;

  for (let i = 0; i <= input.length; i++) {
    const ch = i < input.length ? input[i] : "\n";
    if (quote) {
      if (ch === "\\" && i + 1 < input.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (cmdStart === -1) cmdStart = i;
      quote = ch;
      continue;
    }
    if (ch === "\n") {
      const slice = input.slice(lineStart, i);
      const trimmed = slice.trim();
      if (trimmed && !trimmed.startsWith("#") && !trimmed.startsWith("--")) {
        const leading = slice.length - slice.trimStart().length;
        const start = lineStart + leading;
        const end = start + trimmed.length;
        out.push({ text: trimmed, start, end });
      }
      lineStart = i + 1;
      cmdStart = -1;
    }
  }
  return out;
}

/** Returns the command slice under `offset` (or the nearest preceding/following command). */
export function redisCommandAt(input: string, offset: number): RedisCommandSlice | null {
  const list = splitRedisCommands(input);
  if (!list.length) return null;
  return list.find((c) => offset >= c.start && offset <= c.end) ?? list.findLast((c) => c.start <= offset) ?? list[0];
}

function firstWords(cmd: string): string[] {
  const words: string[] = [];
  let i = 0;
  while (i < cmd.length && words.length < 4) {
    while (i < cmd.length && /\s/.test(cmd[i])) i++;
    if (i >= cmd.length) break;
    const ch = cmd[i];
    if (ch === '"' || ch === "'") {
      i++;
      let buf = "";
      while (i < cmd.length && cmd[i] !== ch) {
        if (cmd[i] === "\\" && i + 1 < cmd.length) i++;
        buf += cmd[i++];
      }
      if (i < cmd.length) i++;
      words.push(buf);
    } else {
      const start = i;
      while (i < cmd.length && !/\s/.test(cmd[i])) i++;
      words.push(cmd.slice(start, i));
    }
  }
  return words;
}

const READ_COMMANDS = new Set([
  "PING", "ECHO", "INFO", "DBSIZE", "TIME", "ROLE", "LASTSAVE", "SELECT",
  "TYPE", "TTL", "PTTL", "EXPIRETIME", "PEXPIRETIME", "EXISTS", "KEYS", "SCAN", "RANDOMKEY", "DUMP", "TOUCH",
  "GET", "MGET", "STRLEN", "GETRANGE", "SUBSTR", "GETBIT", "BITCOUNT", "BITPOS", "LCS", "BITFIELD_RO",
  "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HLEN", "HEXISTS", "HSTRLEN", "HSCAN", "HRANDFIELD",
  "LLEN", "LRANGE", "LINDEX", "LPOS",
  "SCARD", "SMEMBERS", "SISMEMBER", "SMISMEMBER", "SRANDMEMBER", "SDIFF", "SINTER", "SINTERCARD", "SUNION", "SSCAN",
  "ZCARD", "ZCOUNT", "ZLEXCOUNT", "ZRANGE", "ZRANGEBYLEX", "ZRANGEBYSCORE", "ZREVRANGE", "ZREVRANGEBYLEX",
  "ZREVRANGEBYSCORE", "ZRANK", "ZREVRANK", "ZSCORE", "ZMSCORE", "ZSCAN", "ZRANDMEMBER", "ZDIFF", "ZINTER",
  "ZINTERCARD", "ZUNION",
  "XLEN", "XRANGE", "XREVRANGE", "XINFO", "XPENDING", "XREAD",
  "GEOPOS", "GEODIST", "GEOHASH", "GEOSEARCH", "GEORADIUS_RO", "GEORADIUSBYMEMBER_RO",
  "PFCOUNT", "JSON.GET", "JSON.MGET", "JSON.TYPE", "JSON.STRLEN", "JSON.ARRLEN", "JSON.OBJKEYS", "JSON.OBJLEN",
  "SORT_RO", "PUBSUB",
]);

const SUBCOMMAND_READS: Record<string, Set<string>> = {
  MEMORY: new Set(["USAGE", "STATS", "DOCTOR", "MALLOC-STATS", "HELP"]),
  OBJECT: new Set(["ENCODING", "FREQ", "IDLETIME", "REFCOUNT", "HELP"]),
  CONFIG: new Set(["GET"]),
  CLIENT: new Set(["LIST", "ID", "GETNAME", "INFO", "GETREDIR", "TRACKINGINFO", "HELP"]),
  ACL: new Set(["LIST", "USERS", "GETUSER", "CAT", "WHOAMI", "LOG", "DRYRUN", "HELP"]),
  SLOWLOG: new Set(["GET", "LEN", "HELP"]),
  LATENCY: new Set(["LATEST", "HISTORY", "GRAPH", "DOCTOR", "HISTOGRAM", "HELP"]),
  CLUSTER: new Set(["INFO", "NODES", "SLOTS", "SHARDS", "KEYSLOT", "COUNTKEYSINSLOT", "GETKEYSINSLOT", "MYID", "MYSHARDID", "REPLICAS", "SLAVES", "LINKS", "HELP"]),
  COMMAND: new Set(["", "COUNT", "DOCS", "GETKEYS", "GETKEYSANDFLAGS", "INFO", "LIST", "HELP"]),
  MODULE: new Set(["LIST"]),
  SCRIPT: new Set(["EXISTS"]),
  FUNCTION: new Set(["LIST", "STATS", "DUMP", "HELP"]),
};

/** Fail-safe classifier mirroring `docklet-ext-redis`: true when `cmd` may modify Redis state. */
export function isRedisMutation(cmd: string): boolean {
  let words = firstWords(cmd);
  if (!words.length) return false;
  if (words[0].toUpperCase() === "@DB") {
    if (words.length < 3) return true;
    words = words.slice(2);
  }
  const op = words[0].toUpperCase();
  if (op === "@KEYSPACE" || op === "@SCAN" || op === "@INSPECT") return false;
  if (READ_COMMANDS.has(op)) return false;
  if (op === "SORT") return /\bSTORE\b/i.test(cmd);
  const subs = SUBCOMMAND_READS[op];
  if (subs) return !subs.has((words[1] ?? "").toUpperCase());
  return true;
}

/** Prefixes a console Redis command with `@DB <db>` unless it already selects a DB or uses `@...`. */
export function scopeRedisCommand(cmd: string, db: number | null | undefined): string {
  if (db == null || !Number.isInteger(db) || db < 0) return cmd;
  const words = firstWords(cmd);
  if (!words.length) return cmd;
  const op = words[0].toUpperCase();
  if (op.startsWith("@") || op === "SELECT") return cmd;
  return `@DB ${db} ${cmd}`;
}

function asText(v: Value | undefined): string {
  if (!v || v.type === "null") return "";
  if (v.type === "bytes") return `[二进制 ${v.value.length} B]`;
  return String(v.value);
}

function asInt(v: Value | undefined, fallback = 0): number {
  if (!v || v.type === "null" || v.type === "bytes") return fallback;
  const n = Number(v.value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function parseKeyspaceRows(res: QueryResult): RedisDbStat[] {
  return res.rows.map((row) => ({
    db: asInt(row[0], 0),
    name: asText(row[1]) || `db${asInt(row[0], 0)}`,
    keys: asInt(row[2], 0),
    expires: asInt(row[3], 0),
    avgTtl: asInt(row[4], 0),
  }));
}

export function parseScanRows(res: QueryResult): { cursor: string; keys: RedisKeyMeta[] } {
  let cursor = "0";
  const keys: RedisKeyMeta[] = [];
  for (const row of res.rows) {
    cursor = asText(row[0]) || cursor;
    const keyVal = row[1];
    if (!keyVal || keyVal.type === "null") continue;
    keys.push({
      key: asText(keyVal),
      type: (asText(row[2]) || "unknown").toLowerCase(),
      pttl: asInt(row[3], -1),
    });
  }
  return { cursor, keys };
}

export function parseInspectRows(res: QueryResult): RedisKeyDetail | null {
  if (!res.rows.length) return null;
  const first = res.rows[0];
  const type = (asText(first[0]) || "unknown").toLowerCase();
  const pttl = asInt(first[1], -1);
  const memoryBytes = first[2] && first[2].type !== "null" ? asInt(first[2], 0) : null;
  const length = asInt(first[3], 0);
  if (type === "string" || !["hash", "list", "set", "zset", "stream"].includes(type)) {
    const valCell = first[5];
    const binaryBytes = valCell?.type === "bytes" ? valCell.value : null;
    const stringValue = binaryBytes ? formatHexPreview(binaryBytes) : asText(valCell);
    return { type, pttl, memoryBytes, length, truncated: res.truncated, stringValue, binaryBytes, items: [] };
  }
  const items: RedisKeyDetail["items"] = [];
  for (const row of res.rows) {
    const fieldCell = row[4];
    const valCell = row[5];
    if ((!fieldCell || fieldCell.type === "null") && (!valCell || valCell.type === "null")) continue;
    items.push({
      field: asText(fieldCell),
      value: valCell?.type === "bytes" ? formatHexPreview(valCell.value) : asText(valCell),
      score: asText(row[6]),
      binary: valCell?.type === "bytes",
    });
  }
  return { type, pttl, memoryBytes, length, truncated: res.truncated, stringValue: "", binaryBytes: null, items };
}

export function formatHexPreview(bytes: number[]): string {
  const shown = bytes.slice(0, 64).map((b) => b.toString(16).padStart(2, "0")).join(" ");
  return bytes.length > 64 ? `${shown} …（共 ${bytes.length} 字节）` : shown;
}

export function formatTtl(pttlMs: number): string {
  if (pttlMs === -1) return "永不过期";
  if (pttlMs <= -2) return "已过期";
  if (pttlMs < 1000) return "<1s";
  const sec = Math.round(pttlMs / 1000);
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s ? `${m}m ${s}s` : `${m}m`;
  }
  if (sec < 86400) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  return h ? `${d}d ${h}h` : `${d}d`;
}

export function formatBytes(bytes: number | null): string {
  if (bytes == null || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Groups keys by `delimiter` (default `:`) into a shallow collapsible prefix tree. */
export function buildPrefixTree(keys: RedisKeyMeta[], delimiter = ":"): RedisPrefixNode[] {
  const folders = new Map<string, RedisKeyMeta[]>();
  const roots: RedisKeyMeta[] = [];
  for (const item of keys) {
    const idx = item.key.indexOf(delimiter);
    if (idx > 0 && idx < item.key.length - 1) {
      const prefix = item.key.slice(0, idx);
      const list = folders.get(prefix) ?? [];
      list.push(item);
      folders.set(prefix, list);
    } else {
      roots.push(item);
    }
  }
  const out: RedisPrefixNode[] = [];
  const sortedPrefixes = [...folders.keys()].sort((a, b) => a.localeCompare(b));
  for (const prefix of sortedPrefixes) {
    const group = folders.get(prefix)!;
    if (group.length === 1) {
      out.push({ id: `k:${group[0].key}`, label: group[0].key, kind: "key", count: 1, keyMeta: group[0] });
    } else {
      out.push({
        id: `f:${prefix}`,
        label: `${prefix}${delimiter}*`,
        kind: "folder",
        count: group.length,
        children: group.map((k) => ({ id: `k:${k.key}`, label: k.key, kind: "key" as const, count: 1, keyMeta: k })),
      });
    }
  }
  for (const r of roots) {
    out.push({ id: `k:${r.key}`, label: r.key, kind: "key", count: 1, keyMeta: r });
  }
  return out;
}

export const REDIS_TYPE_META: Record<string, { short: string; label: string; tone: "signal" | "success" | "warning" | "danger" | "neutral" }> = {
  string: { short: "STR", label: "String", tone: "signal" },
  hash: { short: "HASH", label: "Hash", tone: "success" },
  list: { short: "LIST", label: "List", tone: "warning" },
  set: { short: "SET", label: "Set", tone: "neutral" },
  zset: { short: "ZSET", label: "ZSet", tone: "danger" },
  stream: { short: "STRM", label: "Stream", tone: "signal" },
};

export const REDIS_COMPLETIONS: { label: string; detail: string }[] = [
  { label: "GET", detail: "GET key · 读取字符串" },
  { label: "SET", detail: "SET key value [EX sec] · 设置字符串" },
  { label: "MGET", detail: "MGET k1 k2 ... · 批量读取" },
  { label: "DEL", detail: "DEL key ... · 删除键" },
  { label: "UNLINK", detail: "UNLINK key ... · 异步删除键" },
  { label: "EXISTS", detail: "EXISTS key · 检查键是否存在" },
  { label: "TYPE", detail: "TYPE key · 查看键数据类型" },
  { label: "TTL", detail: "TTL key · 查看剩余过期秒数" },
  { label: "PTTL", detail: "PTTL key · 查看剩余过期毫秒" },
  { label: "EXPIRE", detail: "EXPIRE key seconds · 设置过期时间" },
  { label: "PERSIST", detail: "PERSIST key · 移除过期时间" },
  { label: "RENAME", detail: "RENAME old new · 重命名键" },
  { label: "SCAN", detail: "SCAN 0 MATCH * COUNT 100 · 渐进扫描键" },
  { label: "KEYS", detail: "KEYS pattern · 慎用（阻塞）" },
  { label: "HGETALL", detail: "HGETALL key · 读取 Hash 全部字段" },
  { label: "HGET", detail: "HGET key field · 读取 Hash 字段" },
  { label: "HSET", detail: "HSET key field value · 设置 Hash 字段" },
  { label: "HDEL", detail: "HDEL key field · 删除 Hash 字段" },
  { label: "HLEN", detail: "HLEN key · Hash 字段数" },
  { label: "LRANGE", detail: "LRANGE key 0 99 · 读取 List 切片" },
  { label: "LLEN", detail: "LLEN key · List 长度" },
  { label: "LPUSH", detail: "LPUSH key value · 头部入队" },
  { label: "RPUSH", detail: "RPUSH key value · 尾部入队" },
  { label: "SMEMBERS", detail: "SMEMBERS key · 读取 Set 全部成员" },
  { label: "SADD", detail: "SADD key member · 添加 Set 成员" },
  { label: "SREM", detail: "SREM key member · 移除 Set 成员" },
  { label: "ZRANGE", detail: "ZRANGE key 0 99 WITHSCORES · 按序读 ZSet" },
  { label: "ZREVRANGE", detail: "ZREVRANGE key 0 99 WITHSCORES · 降序读 ZSet" },
  { label: "ZADD", detail: "ZADD key score member · 写入 ZSet 成员" },
  { label: "ZREM", detail: "ZREM key member · 移除 ZSet 成员" },
  { label: "XRANGE", detail: "XRANGE key - + COUNT 50 · 读取 Stream" },
  { label: "XADD", detail: "XADD key * field value · 追加 Stream" },
  { label: "INFO", detail: "INFO [server|memory|keyspace|clients] · 服务状态" },
  { label: "DBSIZE", detail: "DBSIZE · 当前库键总数" },
  { label: "SELECT", detail: "SELECT db · 切换逻辑库" },
  { label: "SLOWLOG", detail: "SLOWLOG GET 20 · 查看慢查询日志" },
  { label: "CLIENT", detail: "CLIENT LIST · 查看客户端连接" },
  { label: "MEMORY", detail: "MEMORY USAGE key · 查看键占用内存" },
  { label: "CONFIG", detail: "CONFIG GET pattern · 读取配置项" },
  { label: "PING", detail: "PING · 测试连通性" },
];
