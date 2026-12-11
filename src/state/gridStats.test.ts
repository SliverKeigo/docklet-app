import { expect, test } from "nsh/test";
import type { Value } from "../types/database";
import { buildStatChips, computeSelectionStats, formatStatNumber, MAX_STAT_CELLS } from "./gridStats";

const v = {
  n: (): Value => ({ type: "null" }),
  i: (value: number): Value => ({ type: "int", value }),
  f: (value: number): Value => ({ type: "float", value }),
  t: (value: string): Value => ({ type: "text", value }),
};

test("single cell and empty selections produce no multi-cell stats", () => {
  const rows = [[v.i(10), v.i(20)]];
  expect(computeSelectionStats(rows, null)).toBeNull();
  expect(computeSelectionStats(rows, { top: 0, bottom: 0, left: 0, right: 0 })).toBeNull();
});

test("computes non-null, null, distinct, and numeric aggregates including text-encoded NUMBERs", () => {
  const rows: Value[][] = [
    [v.i(10), v.t("100.5")],
    [v.f(0.1), v.t("0.2")],
    [v.n(), v.t("100.5")],
    [v.t("Alice"), v.t("Alice")],
  ];
  const stats = computeSelectionStats(rows, { top: 0, bottom: 3, left: 0, right: 1 })!;
  expect(stats).not.toBeNull();
  expect(stats.totalCells).toBe(8);
  expect(stats.scannedCells).toBe(8);
  expect(stats.partial).toBe(false);
  expect(stats.nonNullCount).toBe(7);
  expect(stats.nullCount).toBe(1);
  // Distinct non-null values: int:10, text:100.5, float:0.1, text:0.2, text:Alice
  expect(stats.distinctCount).toBe(5);
  expect(stats.numericCount).toBe(5);
  expect(stats.sum).toBe(211.3);
  expect(stats.min).toBe(0.1);
  expect(stats.max).toBe(100.5);
  expect(formatStatNumber(0.1 + 0.2)).toBe("0.3");

  const chips = buildStatChips(stats);
  expect(chips.map((c) => c.label)).toEqual(["非空", "去重", "求和", "均值", "最小", "最大"]);
  expect(chips.find((c) => c.label === "求和")?.copyValue).toBe("211.3");
});

test("text-only selection emits count & distinct chips without numeric aggregates", () => {
  const rows: Value[][] = [[v.t("DEV")], [v.t("PROD")], [v.t("DEV")], [v.n()]];
  const stats = computeSelectionStats(rows, { top: 0, bottom: 3, left: 0, right: 0 })!;
  expect(stats.numericCount).toBe(0);
  expect(stats.sum).toBeNull();
  expect(buildStatChips(stats).map((c) => `${c.label}:${c.display}`)).toEqual(["非空:3", "去重:2"]);
});

test("sparse virtualized arrays report partial stats without throwing", () => {
  const sparse: Value[][] = [];
  sparse[100] = [v.i(5)];
  sparse[101] = [v.i(15)];
  const stats = computeSelectionStats(sparse, { top: 0, bottom: 500, left: 0, right: 0 })!;
  expect(stats.partial).toBe(true);
  expect(stats.scannedCells).toBe(2);
  expect(stats.sum).toBe(20);
  expect(stats.avg).toBe(10);
});

test("caps huge selections at MAX_STAT_CELLS so UI never stalls", () => {
  const rows: Value[][] = Array.from({ length: 600 }, () => Array.from({ length: 100 }, () => v.i(1)));
  const stats = computeSelectionStats(rows, { top: 0, bottom: 599, left: 0, right: 99 })!;
  expect(stats.scannedCells).toBe(MAX_STAT_CELLS);
  expect(stats.partial).toBe(true);
  expect(stats.sum).toBe(MAX_STAT_CELLS);
});
