import { expect, test } from "nsh/test";
import {
  buildBatchDeleteCommand,
  buildPrefixTree,
  chunkKeys,
  formatBytes,
  formatDurationUs,
  formatHitRate,
  formatTtl,
  isRedisMutation,
  parseInspectRows,
  parseKeyspaceRows,
  parseRedisInfoRows,
  parseRedisIntReply,
  parseRedisSlowlogRows,
  parseScanRows,
  quoteRedisArg,
  redisCommandAt,
  scopeRedisCommand,
  splitRedisCommands,
} from "./commands";

test("quoteRedisArg escapes quotes, backslashes, and control characters", () => {
  expect(quoteRedisArg("simple")).toBe('"simple"');
  expect(quoteRedisArg('a "b" \\ c\nd\te')).toBe('"a \\"b\\" \\\\ c\\nd\\te"');
});

test("splitRedisCommands skips comments and blank lines and locates command at caret", () => {
  const src = `# inspect\nGET "user:1"\n\n-- list\nHGETALL order:9\n`;
  const cmds = splitRedisCommands(src);
  expect(cmds.map((c) => c.text)).toEqual(['GET "user:1"', "HGETALL order:9"]);
  expect(redisCommandAt(src, cmds[0].start + 2)?.text).toBe('GET "user:1"');
  expect(redisCommandAt(src, cmds[1].start + 1)?.text).toBe("HGETALL order:9");
});

test("isRedisMutation allows safe reads and blocks writes and unknown commands", () => {
  for (const r of ["GET k", "HGETALL h", "SCAN 0 MATCH * COUNT 50", "INFO memory", "CONFIG GET databases", "MEMORY USAGE k", "@KEYSPACE", "@DB 1 GET k"]) {
    expect(isRedisMutation(r)).toBe(false);
  }
  for (const m of ["SET k v", "DEL k", "FLUSHDB", "HSET h f v", "CONFIG SET save \"\"", "MEMORY PURGE", "EVAL \"return 1\" 0", "SORT list STORE out", "@DB 0 DEL k"]) {
    expect(isRedisMutation(m)).toBe(true);
  }
});

test("scopeRedisCommand adds @DB prefix except for SELECT and @ helpers", () => {
  expect(scopeRedisCommand("GET foo", 2)).toBe("@DB 2 GET foo");
  expect(scopeRedisCommand("SELECT 3", 2)).toBe("SELECT 3");
  expect(scopeRedisCommand("@KEYSPACE", 2)).toBe("@KEYSPACE");
  expect(scopeRedisCommand("GET foo", null)).toBe("GET foo");
});

test("keyspace, scan, inspect parsers and prefix tree work cleanly", () => {
  const ks = parseKeyspaceRows({
    queryId: "q1",
    columns: [],
    rows: [
      [{ type: "int", value: 0 }, { type: "text", value: "db0" }, { type: "int", value: 12 }, { type: "int", value: 3 }, { type: "int", value: 5000 }],
    ],
    rowsAffected: null,
    truncated: false,
    elapsedMs: 1,
  });
  expect(ks).toEqual([{ db: 0, name: "db0", keys: 12, expires: 3, avgTtl: 5000 }]);

  const scan = parseScanRows({
    queryId: "q2",
    columns: [],
    rows: [
      [{ type: "text", value: "42" }, { type: "text", value: "user:1" }, { type: "text", value: "string" }, { type: "int", value: 65000 }],
      [{ type: "text", value: "42" }, { type: "text", value: "user:2" }, { type: "text", value: "hash" }, { type: "int", value: -1 }],
      [{ type: "text", value: "42" }, { type: "text", value: "standalone" }, { type: "text", value: "list" }, { type: "int", value: -1 }],
    ],
    rowsAffected: null,
    truncated: false,
    elapsedMs: 2,
  });
  expect(scan.cursor).toBe("42");
  expect(scan.keys.length).toBe(3);

  const tree = buildPrefixTree(scan.keys);
  expect(tree.length).toBe(2);
  expect(tree[0]).toMatchObject({ kind: "folder", label: "user:*", count: 2 });
  expect(tree[1]).toMatchObject({ kind: "key", label: "standalone" });

  const detail = parseInspectRows({
    queryId: "q3",
    columns: [],
    rows: [
      [{ type: "text", value: "zset" }, { type: "int", value: -1 }, { type: "int", value: 256 }, { type: "int", value: 1 }, { type: "null" }, { type: "text", value: "alice" }, { type: "text", value: "99.5" }],
    ],
    rowsAffected: null,
    truncated: false,
    elapsedMs: 1,
  });
  expect(detail?.type).toBe("zset");
  expect(detail?.memoryBytes).toBe(256);
  expect(detail?.items).toEqual([{ field: "", value: "alice", score: "99.5", binary: false }]);

  expect(formatTtl(-1)).toBe("永不过期");
  expect(formatTtl(65_000)).toBe("1m 5s");
  expect(formatBytes(2048)).toBe("2.0 KB");
});

test("chunkKeys, buildBatchDeleteCommand, and parseRedisIntReply handle batch UNLINK/DEL safely", () => {
  expect(chunkKeys([], 2)).toEqual([]);
  expect(chunkKeys(["a", "b", "c", "d", "e"], 2)).toEqual([["a", "b"], ["c", "d"], ["e"]]);
  expect(buildBatchDeleteCommand([])).toBe("");
  expect(buildBatchDeleteCommand(['k:1', 'a "b" c', 'x\\y'], "UNLINK")).toBe('UNLINK "k:1" "a \\"b\\" c" "x\\\\y"');
  expect(buildBatchDeleteCommand(["k:1"], "DEL")).toBe('DEL "k:1"');
  expect(
    parseRedisIntReply({
      queryId: "q4",
      columns: [{ name: "result", dataType: "TEXT" }],
      rows: [[{ type: "int", value: 42 }]],
      rowsAffected: null,
      truncated: false,
      elapsedMs: 1,
    }),
  ).toBe(42);
  expect(
    parseRedisIntReply(
      { queryId: "q5", columns: [], rows: [], rowsAffected: null, truncated: false, elapsedMs: 1 },
      7,
    ),
  ).toBe(7);

  const info = parseRedisInfoRows({
    queryId: "q6",
    columns: [],
    rows: [
      [{ type: "text", value: "Server" }, { type: "text", value: "redis_version" }, { type: "text", value: "8.0.1" }],
      [{ type: "text", value: "Memory" }, { type: "text", value: "used_memory_human" }, { type: "text", value: "13.5M" }],
      [{ type: "text", value: "Stats" }, { type: "text", value: "keyspace_hits" }, { type: "text", value: "900" }],
      [{ type: "text", value: "Stats" }, { type: "text", value: "keyspace_misses" }, { type: "text", value: "100" }],
    ],
    rowsAffected: null,
    truncated: false,
    elapsedMs: 1,
  });
  expect(info.flat.redis_version).toBe("8.0.1");
  expect(info.flat.used_memory_human).toBe("13.5M");
  expect(formatHitRate(info.flat.keyspace_hits, info.flat.keyspace_misses)).toBe("90.0%");

  const slow = parseRedisSlowlogRows({
    queryId: "q7",
    columns: [],
    rows: [
      [{ type: "int", value: 0 }, { type: "text", value: JSON.stringify([7, 1734400000, 15250, ["KEYS", "*"], "127.0.0.1:5001", "cli"]) }],
    ],
    rowsAffected: null,
    truncated: false,
    elapsedMs: 1,
  });
  expect(slow).toEqual([
    { id: 7, timestampSec: 1734400000, durationUs: 15250, command: "KEYS *", client: "127.0.0.1:5001 (cli)" },
  ]);
  expect(formatDurationUs(15250)).toBe("15.25 ms");
});
