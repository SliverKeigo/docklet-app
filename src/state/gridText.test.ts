import { expect, test } from "nsh/test";
import type { Value } from "../types/database";
import { cellFilter, cellText, rangeText, wholeRows } from "./gridText";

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
