import { expect, test } from "nsh/test";
import type { ColumnInfo, Value } from "../types/database";
import { cellFilter, cellText, looksLikeHeaderRow, mapPastedRowsToInserts, parseTabularPaste, rangeText, wholeRows } from "./gridText";

const rows: Value[][] = [
  [{ type: "int", value: 100 }, { type: "text", value: "Steven" }, { type: "null" }],
  [{ type: "int", value: 101 }, { type: "text", value: "a\tb" }, { type: "float", value: 0.2 }],
];

test("cells copy as text, NULL as nothing", () => {
  expect(cellText(rows[0][0])).toBe("100");
  expect(cellText(rows[0][2])).toBe("");
});

test("a range copies as tab-separated lines", () => {
  const range = { top: 0, left: 0, bottom: 1, right: 2 };
  expect(rangeText(["ID", "NAME", "PCT"], rows, range)).toBe("100\tSteven\t\n101\ta b\t0.2");
  expect(rangeText(["ID", "NAME", "PCT"], rows, { top: 0, left: 1, bottom: 0, right: 1 }, true)).toBe("NAME\nSteven");
});

test("a cell becomes a condition on its value", () => {
  expect(cellFilter("ID", rows[0][0], true)).toEqual({ column: "ID", op: "=", value: "100" });
  expect(cellFilter("PCT", rows[0][2], true)).toEqual({ column: "PCT", op: "IS NULL", value: "" });
  expect(cellFilter("PCT", rows[0][2], false)).toEqual({ column: "PCT", op: "IS NOT NULL", value: "" });
});

test("find goes row by row and ignores case", async () => {
  const { findCells } = await import("./gridText");
  expect(findCells(rows, "STEV")).toEqual([{ row: 0, column: 1 }]);
  expect(findCells(rows, "10")).toEqual([
    { row: 0, column: 0 },
    { row: 1, column: 0 },
  ]);
  expect(findCells(rows, "null")).toEqual([{ row: 0, column: 2 }]);
  expect(findCells(rows, "  ")).toEqual([]);
});

test("what touches the row numbers widens to whole rows", () => {
  // Row numbers are grid column 0; the data has columns 1–3.
  const drag = { row: 2, column: 0, range: { start: { row: 0, column: 0 }, end: { row: 2, column: 0 } } };
  expect(wholeRows(drag, 1, 3)?.range).toEqual({ start: { row: 0, column: 1 }, end: { row: 2, column: 3 }, active: { row: 0, column: 1 } });
  // Dragged up from a value onto the numbers: the rows it covers.
  const up = { row: 1, column: 0, range: { start: { row: 4, column: 2 }, end: { row: 1, column: 0 } } };
  expect(wholeRows(up, 1, 3)?.range?.start).toEqual({ row: 4, column: 1 });
  expect(wholeRows(up, 1, 3)?.range?.end).toEqual({ row: 1, column: 3 });
  expect(wholeRows({ row: 5, column: 0 }, 1, 3)?.range).toEqual({ start: { row: 5, column: 1 }, end: { row: 5, column: 3 } });
  // Values alone, and grids without row numbers, stay as they are.
  const cells = { row: 1, column: 2, range: { start: { row: 0, column: 1 }, end: { row: 1, column: 2 } } };
  expect(wholeRows(cells, 1, 3)).toBe(cells);
  expect(wholeRows(drag, 0, 3)).toBe(drag);
});

test("parseTabularPaste and mapPastedRowsToInserts handle Excel TSV, quoted CSV, headers, and NULLs", () => {
  const tsv = parseTabularPaste("ID\tNAME\tNOTE\n201\tAlice\tNULL\n202\t\"Bob\nJr\"\t\n\n");
  expect(tsv.delimiter).toBe("\t");
  expect(tsv.rows).toEqual([
    ["ID", "NAME", "NOTE"],
    ["201", "Alice", "NULL"],
    ["202", "Bob\nJr", ""],
  ]);

  const csv = parseTabularPaste('201,"Smith, Alice",hello\n202,"O""Connor",world');
  expect(csv.delimiter).toBe(",");
  expect(csv.rows).toEqual([
    ["201", "Smith, Alice", "hello"],
    ["202", 'O"Connor', "world"],
  ]);

  const cols: ColumnInfo[] = [
    { name: "ID", dataType: "NUMBER", nullable: false, primaryKey: true, defaultValue: null, comment: null },
    { name: "NAME", dataType: "VARCHAR2(50)", nullable: false, primaryKey: false, defaultValue: null, comment: null },
    { name: "NOTE", dataType: "VARCHAR2(100)", nullable: true, primaryKey: false, defaultValue: null, comment: null },
  ];
  expect(looksLikeHeaderRow(tsv.rows[0], cols.map((c) => c.name))).toBe(true);
  expect(looksLikeHeaderRow(csv.rows[0], cols.map((c) => c.name))).toBe(false);

  const mapped = mapPastedRowsToInserts(tsv.rows, cols, true);
  expect(mapped.errors).toEqual([]);
  expect(mapped.matchedColumns).toEqual(["ID", "NAME", "NOTE"]);
  expect(mapped.inserts).toEqual([
    { ID: "201", NAME: "Alice", NOTE: null },
    { ID: "202", NAME: "Bob\nJr", NOTE: null },
  ]);

  const positional = mapPastedRowsToInserts(csv.rows, cols, false);
  expect(positional.errors).toEqual([]);
  expect(positional.inserts).toEqual([
    { ID: "201", NAME: "Smith, Alice", NOTE: "hello" },
    { ID: "202", NAME: 'O"Connor', NOTE: "world" },
  ]);
});
