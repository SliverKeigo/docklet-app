// Instant descriptive statistics for a selected range of grid cells
// (count, non-null, distinct, and numeric sum / average / min / max).
import { NUMBER_LITERAL } from "../sql/literals";
import type { Value } from "../types/database";
import { type CellRange, cellText } from "./gridText";

/** Hard scan ceiling so selecting 60,000 × 20 cells never stalls the UI thread. */
export const MAX_STAT_CELLS = 50_000;

export interface SelectionStats {
  totalCells: number;
  scannedCells: number;
  /** True when the range had unloaded sparse rows or exceeded `MAX_STAT_CELLS`. */
  partial: boolean;
  nonNullCount: number;
  nullCount: number;
  distinctCount: number;
  numericCount: number;
  sum: number | null;
  avg: number | null;
  min: number | null;
  max: number | null;
}

export interface StatChip {
  label: string;
  display: string;
  copyValue: string;
}

function numericValueOf(v: Value): number | null {
  if (v.type === "int" || v.type === "float") {
    return Number.isFinite(v.value) ? v.value : null;
  }
  if (v.type === "text") {
    const trimmed = v.value.trim();
    if (!trimmed || !NUMBER_LITERAL.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Computes live statistics for a multi-cell grid selection; returns `null` for single cells or empty ranges. */
export function computeSelectionStats(rows: Value[][], range: CellRange | null): SelectionStats | null {
  if (!range) return null;
  const top = Math.max(0, range.top);
  const left = Math.max(0, range.left);
  const bottom = range.bottom;
  const right = range.right;
  if (bottom < top || right < left) return null;
  const totalCells = (bottom - top + 1) * (right - left + 1);
  if (totalCells <= 1) return null;

  let scannedCells = 0;
  let partial = false;
  let nonNullCount = 0;
  let nullCount = 0;
  let numericCount = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  const distinct = new Set<string>();

  outer: for (let r = top; r <= bottom; r++) {
    const row = rows[r];
    if (!row) {
      partial = true;
      continue;
    }
    for (let c = left; c <= right; c++) {
      if (scannedCells >= MAX_STAT_CELLS) {
        partial = true;
        break outer;
      }
      const v = row[c];
      if (!v) {
        partial = true;
        continue;
      }
      scannedCells++;
      if (v.type === "null") {
        nullCount++;
        continue;
      }
      nonNullCount++;
      distinct.add(`${v.type}:${cellText(v)}`);
      const num = numericValueOf(v);
      if (num != null) {
        numericCount++;
        sum += num;
        if (num < min) min = num;
        if (num > max) max = num;
      }
    }
  }

  if (scannedCells === 0) return null;

  const clean = (n: number) => (Number.isFinite(n) ? Number(n.toPrecision(12)) : null);
  return {
    totalCells,
    scannedCells,
    partial,
    nonNullCount,
    nullCount,
    distinctCount: distinct.size,
    numericCount,
    sum: numericCount > 0 ? clean(sum) : null,
    avg: numericCount > 0 ? clean(sum / numericCount) : null,
    min: numericCount > 0 ? clean(min) : null,
    max: numericCount > 0 ? clean(max) : null,
  };
}

/** Formats a numeric metric cleanly without IEEE-754 trailing dust. */
export function formatStatNumber(n: number): string {
  const rounded = Number(n.toFixed(6));
  if (Math.abs(rounded) >= 1e12 || (rounded !== 0 && Math.abs(rounded) < 1e-4)) {
    return rounded.toExponential(3);
  }
  return rounded.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

/** Compact metric chips shown in grid footers; clicking any chip copies its raw value. */
export function buildStatChips(stats: SelectionStats | null): StatChip[] {
  if (!stats) return [];
  const chips: StatChip[] = [
    { label: "非空", display: String(stats.nonNullCount), copyValue: String(stats.nonNullCount) },
    { label: "去重", display: String(stats.distinctCount), copyValue: String(stats.distinctCount) },
  ];
  if (stats.numericCount > 0 && stats.sum != null && stats.avg != null && stats.min != null && stats.max != null) {
    chips.push(
      { label: "求和", display: formatStatNumber(stats.sum), copyValue: String(stats.sum) },
      { label: "均值", display: formatStatNumber(stats.avg), copyValue: String(stats.avg) },
      { label: "最小", display: formatStatNumber(stats.min), copyValue: String(stats.min) },
      { label: "最大", display: formatStatNumber(stats.max), copyValue: String(stats.max) },
    );
  }
  return chips;
}
