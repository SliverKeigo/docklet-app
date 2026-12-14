import { expect, test } from "nsh/test";
import type { QueryResult, Value } from "../types/database";
import { diffQueryResults, formatDiffMarkdown, guessDiffKeyColumn } from "./resultDiff";

function makeRes(cols: string[], rows: Value[][]): QueryResult {
  return {
    queryId: "q",
    columns: cols.map((name) => ({ name, dataType: "TEXT" })),
    rows,
    rowsAffected: null,
    elapsedMs: 1,
    truncated: false,
  };
}

const i = (v: number): Value => ({ type: "int", value: v });
const s = (v: string): Value => ({ type: "text", value: v });
const n: Value = { type: "null" };

test("guessDiffKeyColumn prefers unique non-null id columns and falls back to null", () => {
  const a = makeRes(["name", "employee_id"], [[s("Alice"), i(1)], [s("Bob"), i(2)]]);
  const b = makeRes(["name", "employee_id"], [[s("Alice"), i(1)], [s("Bobby"), i(2)]]);
  expect(guessDiffKeyColumn(a, b)).toBe("employee_id");

  const dup = makeRes(["tag"], [[s("x")], [s("x")]]);
  expect(guessDiffKeyColumn(dup, dup)).toBeNull();
});

test("diffQueryResults matches by key column, detects added/removed/changed/NULL diffs, and formats Markdown", () => {
  const before = makeRes(
    ["id", "name", "salary"],
    [
      [i(1), s("Alice"), i(100)],
      [i(2), s("Bob"), n],
      [i(3), s("Carol"), i(300)],
    ],
  );
  const after = makeRes(
    ["id", "name", "salary"],
    [
      [i(1), s("Alice"), i(100)], // same
      [i(2), s("Bob"), s("")], // changed: NULL -> ""
      [i(4), s("Dave"), i(400)], // added (id=3 removed)
    ],
  );

  const diff = diffQueryResults(before, after, "id", "NULL");
  expect(diff.counts).toEqual({ same: 1, changed: 1, removed: 1, added: 1 });
  expect(diff.rows[0].kind).toBe("same");
  expect(diff.rows[1].kind).toBe("changed");
  expect(diff.rows[1].cells[2]).toEqual({ kind: "changed", text: "NULL → ", before: "NULL", after: "" });
  expect(diff.rows[2].kind).toBe("removed");
  expect(diff.rows[3].kind).toBe("added");

  const md = formatDiffMarkdown(diff, "固定 1");
  expect(md).toContain("新增：**1** 行");
  expect(md).toContain("| 修改 | 2 | Bob | NULL →  |");
  expect(md).toContain("| 删除 | 3 | Carol | 300 |");
  expect(md).toContain("| 新增 | 4 | Dave | 400 |");
});

test("diffQueryResults compares by row position when keyColumn is null", () => {
  const a = makeRes(["k", "v"], [[s("a"), i(1)], [s("b"), i(2)]]);
  const b = makeRes(["k", "v"], [[s("a"), i(1)], [s("b"), i(9)], [s("c"), i(3)]]);
  const diff = diffQueryResults(a, b, null);
  expect(diff.counts).toEqual({ same: 1, changed: 1, added: 1, removed: 0 });
  expect(diff.rows[1].cells[1].text).toBe("2 → 9");
});

test("diffQueryResults compares full byte arrays beyond 16 bytes and preserves duplicate JOIN column names", () => {
  const prefix = Array.from({ length: 16 }, (_, idx) => idx);
  const b1: Value = { type: "bytes", value: [...prefix, 0xaa] };
  const b2: Value = { type: "bytes", value: [...prefix, 0xbb] };
  const binA = makeRes(["id", "payload"], [[i(1), b1]]);
  const binB = makeRes(["id", "payload"], [[i(1), b2]]);
  const binDiff = diffQueryResults(binA, binB, "id");
  expect(binDiff.counts.changed).toBe(1);

  const joinA = makeRes(["id", "status", "id", "status"], [[i(1), s("open"), i(10), s("paid")]]);
  const joinB = makeRes(["id", "status", "id", "status"], [[i(1), s("open"), i(10), s("refunded")]]);
  expect(guessDiffKeyColumn(joinA, joinB)).toBe("id");
  const joinDiff = diffQueryResults(joinA, joinB, "id");
  expect(joinDiff.columns).toEqual(["id", "status", "id #2", "status #2"]);
  expect(joinDiff.counts.changed).toBe(1);
  expect(joinDiff.rows[0].cells[3].text).toBe("paid → refunded");
});
