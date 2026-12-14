import { expect, test } from "nsh/test";
import type { Value } from "../types/database";
import {
  applyHeaderColumnMove,
  columnLayoutBadge,
  EMPTY_COLUMN_LAYOUT,
  emptyColumnKeys,
  hideColumnKeys,
  moveColumnKey,
  resolveColumnOrder,
  resolveVisibleIndices,
  showColumnKeys,
  showOnlyColumnKeys,
  tableLayoutKey,
  toggleHideColumnKey,
  togglePinColumnKey,
} from "./columnLayout";

const COLS = ["ID", "CATEGORY", "TYPE", "SERIAL_NO", "DSF_CODE", "DSF_DESC"];

test("resolveColumnOrder tolerates schema drops, additions, and duplicates", () => {
  expect(resolveColumnOrder(COLS, ["DSF_CODE", "DROPPED", "ID", "ID"])).toEqual([
    "DSF_CODE",
    "ID",
    "CATEGORY",
    "TYPE",
    "SERIAL_NO",
    "DSF_DESC",
  ]);
  expect(resolveColumnOrder(COLS, [])).toEqual(COLS);
});

test("resolveVisibleIndices puts pinned visible columns first and never returns empty", () => {
  const layout = {
    hidden: ["TYPE", "SERIAL_NO"],
    pinned: ["DSF_CODE"],
    order: ["DSF_DESC", "ID", "CATEGORY", "TYPE", "SERIAL_NO", "DSF_CODE"],
  };
  // Pinned DSF_CODE (idx 4) leads, followed by DSF_DESC (5), ID (0), CATEGORY (1).
  expect(resolveVisibleIndices(COLS, layout)).toEqual([4, 5, 0, 1]);

  // Hiding every column still falls back to the first ordered column.
  expect(resolveVisibleIndices(COLS, { hidden: [...COLS], pinned: [], order: [] })).toEqual([0]);
});

test("toggleHideColumnKey blocks hiding the last column and unpins hidden columns", () => {
  let layout = togglePinColumnKey(EMPTY_COLUMN_LAYOUT, "CATEGORY").next;
  expect(layout.pinned).toEqual(["CATEGORY"]);

  const hidden = toggleHideColumnKey(COLS, layout, "CATEGORY");
  expect(hidden.blocked).toBe(false);
  expect(hidden.hiddenNow).toBe(true);
  expect(hidden.next.hidden).toEqual(["CATEGORY"]);
  expect(hidden.next.pinned).toEqual([]);

  // Pinning a hidden column automatically makes it visible again.
  const repinned = togglePinColumnKey(hidden.next, "CATEGORY");
  expect(repinned.pinnedNow).toBe(true);
  expect(repinned.next.hidden).toEqual([]);
  expect(repinned.next.pinned).toEqual(["CATEGORY"]);

  // Cannot hide the last visible column.
  const onlyOne = showOnlyColumnKeys(COLS, EMPTY_COLUMN_LAYOUT, ["ID"]);
  const blocked = toggleHideColumnKey(COLS, onlyOne, "ID");
  expect(blocked.blocked).toBe(true);
  expect(resolveVisibleIndices(COLS, blocked.next)).toEqual([0]);
});

test("moveColumnKey and applyHeaderColumnMove preserve hidden column positions and canonicalize default order", () => {
  // Move DSF_CODE (idx 4) to front (idx 0).
  const moved = moveColumnKey(COLS, EMPTY_COLUMN_LAYOUT, "DSF_CODE", 0);
  expect(moved.order[0]).toBe("DSF_CODE");
  expect(resolveVisibleIndices(COLS, moved)[0]).toBe(4);

  // Moving it back to idx 4 restores canonical empty `order`.
  const restored = moveColumnKey(COLS, moved, "DSF_CODE", 4);
  expect(restored.order).toEqual([]);

  // Header drag with TYPE (2) hidden: dragging visible columns keeps TYPE anchored.
  const withHidden = { hidden: ["TYPE"], pinned: [], order: [] };
  const afterDrag = applyHeaderColumnMove(COLS, withHidden, ["row", "4", "0", "1", "3", "5", "__fill"]);
  expect(afterDrag.order).toEqual(["DSF_CODE", "ID", "TYPE", "CATEGORY", "SERIAL_NO", "DSF_DESC"]);
});

test("batch show/hide helpers and emptyColumnKeys work accurately", () => {
  const rows: Value[][] = [
    [
      { type: "int", value: 1 },
      { type: "text", value: "C" },
      { type: "null" },
      { type: "null" },
      { type: "text", value: "2024" },
      { type: "text", value: "Oracle" },
    ],
    [
      { type: "int", value: 2 },
      { type: "text", value: "C" },
      { type: "null" },
      { type: "null" },
      { type: "text", value: "2025" },
      { type: "null" },
    ],
  ];
  expect(emptyColumnKeys(COLS, rows)).toEqual(["TYPE", "SERIAL_NO"]);
  expect(emptyColumnKeys(COLS, [])).toEqual([]);

  const hidEmpty = hideColumnKeys(COLS, EMPTY_COLUMN_LAYOUT, emptyColumnKeys(COLS, rows));
  expect(hidEmpty.hiddenAdded).toBe(2);
  expect(hidEmpty.keptFallback).toBe(false);
  expect(hidEmpty.next.hidden).toEqual(["TYPE", "SERIAL_NO"]);

  // Hiding ALL columns keeps the first column visible.
  const hidAll = hideColumnKeys(COLS, EMPTY_COLUMN_LAYOUT, COLS);
  expect(hidAll.keptFallback).toBe(true);
  expect(resolveVisibleIndices(COLS, hidAll.next)).toEqual([0]);

  // Show specific hidden columns back.
  const shown = showColumnKeys(hidEmpty.next, ["TYPE"]);
  expect(shown.hidden).toEqual(["SERIAL_NO"]);

  // Badge formatting.
  expect(columnLayoutBadge(6, 6, EMPTY_COLUMN_LAYOUT)).toBe("列");
  expect(columnLayoutBadge(6, 4, hidEmpty.next)).toBe("列 (4/6)");
  expect(columnLayoutBadge(6, 6, { hidden: [], pinned: ["ID"], order: [] })).toBe("列 (固定 1)");
  expect(columnLayoutBadge(6, 6, { hidden: [], pinned: [], order: ["DSF_CODE", "ID"] })).toBe("列 (已调序)");
  expect(tableLayoutKey("c1", "HR", "EMPLOYEES")).toBe("c1::HR::EMPLOYEES");
});
