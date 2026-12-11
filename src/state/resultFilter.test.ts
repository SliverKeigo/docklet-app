import { expect, test } from "nsh/test";
import type { QueryColumn, Value } from "../types/database";
import { compareValues, filterResultIndices, parseResultFilter, sortResultIndices } from "./resultFilter";

const cols: QueryColumn[] = [
  { name: "ID", dataType: "NUMBER" },
  { name: "NAME", dataType: "VARCHAR2" },
  { name: "STATUS", dataType: "VARCHAR2" },
];

const rows: Value[][] = [
  [{ type: "int", value: 10 }, { type: "text", value: "Steven King" }, { type: "text", value: "ACTIVE" }],
  [{ type: "int", value: 2 }, { type: "text", value: "Neena Kochhar" }, { type: "null" }],
  [{ type: "int", value: 100 }, { type: "text", value: "Lex De Haan" }, { type: "text", value: "INACTIVE" }],
  [{ type: "null" }, { type: "text", value: "Alex:Admin" }, { type: "text", value: "ACTIVE" }],
];

test("filters across all columns, supports multi-term AND, column:value targeting, and NULL", () => {
  expect(filterResultIndices(cols, rows, "")).toEqual([0, 1, 2, 3]);
  expect(filterResultIndices(cols, rows, "active")).toEqual([0, 2, 3]);
  expect(filterResultIndices(cols, rows, "status:inactive")).toEqual([2]);
  expect(filterResultIndices(cols, rows, "status:null")).toEqual([1]);
  expect(filterResultIndices(cols, rows, 'name:"De Haan"')).toEqual([2]);
  // Unknown prefix before colon falls back to full-row substring match.
  expect(filterResultIndices(cols, rows, "Alex:Admin")).toEqual([3]);
  expect(parseResultFilter(cols, "ID:10 name:steven")).toEqual([
    { columnIndex: 0, needle: "10" },
    { columnIndex: 1, needle: "steven" },
  ]);
});

test("sorts numerically and always places NULLs last regardless of direction", () => {
  const all = [0, 1, 2, 3];
  // Numeric ascending: 2, 10, 100, NULL
  expect(sortResultIndices(all, rows, 0, false)).toEqual([1, 0, 2, 3]);
  // Numeric descending: 100, 10, 2, NULL (NULL still last!)
  expect(sortResultIndices(all, rows, 0, true)).toEqual([2, 0, 1, 3]);

  // Text sorting with NULL last
  expect(sortResultIndices(all, rows, 2, false)).toEqual([0, 3, 2, 1]);
  expect(sortResultIndices(all, rows, 2, true)).toEqual([2, 0, 3, 1]);

  // Direct comparator invariant: NULL > non-NULL in both directions
  expect(compareValues({ type: "null" }, { type: "int", value: 1 }, false)).toBeGreaterThan(0);
  expect(compareValues({ type: "null" }, { type: "int", value: 1 }, true)).toBeGreaterThan(0);
});
