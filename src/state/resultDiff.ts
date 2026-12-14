// Pure query result diff engine: compares a pinned baseline snapshot against the
// current live query result by row position or by a chosen key column, marking
// added rows, removed rows, and modified cells (`before → after`).
import { bytesToHex } from "../sql/literals";
import type { QueryColumn, QueryResult, Value } from "../types/database";

export type DiffRowKind = "same" | "added" | "removed" | "changed";

export interface DiffCell {
  kind: DiffRowKind;
  text: string;
  before?: string;
  after?: string;
}

export interface DiffRow {
  kind: DiffRowKind;
  keyLabel: string;
  cells: DiffCell[];
}

export interface ResultDiff {
  columns: string[];
  sharedColumns: string[];
  rows: DiffRow[];
  counts: { same: number; added: number; removed: number; changed: number };
}

function valueKey(v: Value | undefined): string {
  if (!v || v.type === "null") return "\0NULL";
  if (v.type === "bytes") return `\0B:${v.value.length}:${bytesToHex(v.value)}`;
  return `${v.type}:${String(v.value)}`;
}

function displayVal(v: Value | undefined, nullLabel: string): string {
  if (!v || v.type === "null") return nullLabel;
  if (v.type === "bytes") return `<${v.value.length} bytes>`;
  return String(v.value);
}

/** Disambiguates duplicate column names (e.g. from JOINs) deterministically: `id`, `id #2`, ... */
function uniqueColumnNames(cols: QueryColumn[]): string[] {
  const seen = new Map<string, number>();
  return cols.map((c) => {
    const n = (seen.get(c.name) ?? 0) + 1;
    seen.set(c.name, n);
    return n === 1 ? c.name : `${c.name} #${n}`;
  });
}

/** Shared column names (preserving baseline order and disambiguating duplicates consistently). */
export function sharedColumnNames(baseline: QueryResult, current: QueryResult): string[] {
  const curSet = new Set(uniqueColumnNames(current.columns));
  return uniqueColumnNames(baseline.columns).filter((name) => curSet.has(name));
}

/**
 * Picks a sensible default match column: prefers the first shared column whose
 * values in `baseline` are non-null and unique (checking `*_id`/`id` names first).
 * Returns `null` to fall back to row-position matching.
 */
export function guessDiffKeyColumn(baseline: QueryResult, current: QueryResult): string | null {
  const baseNames = uniqueColumnNames(baseline.columns);
  const curNames = uniqueColumnNames(current.columns);
  const curIdx = new Map(curNames.map((n, i) => [n, i]));
  const shared = baseNames.filter((n) => curIdx.has(n));
  if (!shared.length || !baseline.rows.length || !current.rows.length) return null;
  const prioritized = [
    ...shared.filter((n) => /^(?:id|.*_id)(?: #\d+)?$/i.test(n)),
    ...shared.filter((n) => !/^(?:id|.*_id)(?: #\d+)?$/i.test(n)),
  ];
  const baseIdx = new Map(baseNames.map((n, i) => [n, i]));
  const sampleBase = baseline.rows.slice(0, 500);
  const sampleCur = current.rows.slice(0, 500);

  for (const name of prioritized) {
    const bi = baseIdx.get(name)!;
    const ci = curIdx.get(name)!;
    const seenB = new Set<string>();
    let ok = true;
    for (const row of sampleBase) {
      const v = row?.[bi];
      if (!v || v.type === "null") { ok = false; break; }
      const k = valueKey(v);
      if (seenB.has(k)) { ok = false; break; }
      seenB.add(k);
    }
    if (!ok) continue;
    const seenC = new Set<string>();
    for (const row of sampleCur) {
      const v = row?.[ci];
      if (!v || v.type === "null") { ok = false; break; }
      const k = valueKey(v);
      if (seenC.has(k)) { ok = false; break; }
      seenC.add(k);
    }
    if (ok) return name;
  }
  return null;
}

/** Computes a row- and cell-level diff between `baseline` and `current`. */
export function diffQueryResults(
  baseline: QueryResult,
  current: QueryResult,
  keyColumn: string | null,
  nullLabel = "NULL",
): ResultDiff {
  const baseNames = uniqueColumnNames(baseline.columns);
  const curNames = uniqueColumnNames(current.columns);
  const baseMap = new Map<string, number>(baseNames.map((n, i) => [n, i]));
  const curMap = new Map<string, number>(curNames.map((n, i) => [n, i]));

  const columns: string[] = [];
  const seenCols = new Set<string>();
  for (const name of baseNames) {
    if (!seenCols.has(name)) { seenCols.add(name); columns.push(name); }
  }
  for (const name of curNames) {
    if (!seenCols.has(name)) { seenCols.add(name); columns.push(name); }
  }
  const sharedColumns = baseNames.filter((name) => curMap.has(name));
  const colCount = columns.length;
  const baseColIdx = new Int32Array(colCount);
  const curColIdx = new Int32Array(colCount);
  for (let i = 0; i < colCount; i++) {
    baseColIdx[i] = baseMap.get(columns[i]) ?? -1;
    curColIdx[i] = curMap.get(columns[i]) ?? -1;
  }

  const buildPairRow = (keyLabel: string, bRow: Value[] | null, cRow: Value[] | null): DiffRow => {
    const cells = new Array<DiffCell>(colCount);
    if (!bRow && cRow) {
      for (let i = 0; i < colCount; i++) {
        const ci = curColIdx[i];
        const text = ci >= 0 ? displayVal(cRow[ci], nullLabel) : "";
        cells[i] = { kind: "added", text, after: text };
      }
      return { kind: "added", keyLabel, cells };
    }
    if (bRow && !cRow) {
      for (let i = 0; i < colCount; i++) {
        const bi = baseColIdx[i];
        const text = bi >= 0 ? displayVal(bRow[bi], nullLabel) : "";
        cells[i] = { kind: "removed", text, before: text };
      }
      return { kind: "removed", keyLabel, cells };
    }
    let anyChanged = false;
    for (let i = 0; i < colCount; i++) {
      const bi = baseColIdx[i];
      const ci = curColIdx[i];
      if (bi < 0 && ci >= 0) {
        anyChanged = true;
        const cDisp = displayVal(cRow![ci], nullLabel);
        cells[i] = { kind: "added", text: cDisp, after: cDisp };
        continue;
      }
      if (bi >= 0 && ci < 0) {
        anyChanged = true;
        const bDisp = displayVal(bRow![bi], nullLabel);
        cells[i] = { kind: "removed", text: bDisp, before: bDisp };
        continue;
      }
      const bv = bRow![bi];
      const cv = cRow![ci];
      if (valueKey(bv) !== valueKey(cv)) {
        anyChanged = true;
        const bDisp = displayVal(bv, nullLabel);
        const cDisp = displayVal(cv, nullLabel);
        cells[i] = { kind: "changed", text: `${bDisp} → ${cDisp}`, before: bDisp, after: cDisp };
      } else {
        cells[i] = { kind: "same", text: displayVal(cv, nullLabel) };
      }
    }
    return { kind: anyChanged ? "changed" : "same", keyLabel, cells };
  };

  const rows: DiffRow[] = [];
  const counts = { same: 0, added: 0, removed: 0, changed: 0 };
  const pushRow = (row: DiffRow) => {
    rows.push(row);
    counts[row.kind]++;
  };

  const bKeyIdx = keyColumn ? baseMap.get(keyColumn) : undefined;
  const cKeyIdx = keyColumn ? curMap.get(keyColumn) : undefined;

  if (keyColumn && bKeyIdx != null && cKeyIdx != null) {
    // Disambiguate duplicate key occurrences deterministically with `#occ`.
    const makeKeyed = (src: Value[][], colIdx: number) => {
      const occ = new Map<string, number>();
      const list: { key: string; label: string; row: Value[] }[] = [];
      for (let i = 0; i < src.length; i++) {
        const row = src[i];
        if (!row) continue;
        const raw = valueKey(row[colIdx]);
        const n = (occ.get(raw) ?? 0) + 1;
        occ.set(raw, n);
        const disp = displayVal(row[colIdx], nullLabel);
        list.push({ key: `${raw}#${n}`, label: n > 1 ? `${disp} (#${n})` : disp, row });
      }
      return list;
    };

    const baseList = makeKeyed(baseline.rows, bKeyIdx);
    const curList = makeKeyed(current.rows, cKeyIdx);
    const curByKey = new Map(curList.map((e) => [e.key, e]));
    const matched = new Set<string>();

    for (const b of baseList) {
      const c = curByKey.get(b.key);
      if (c) {
        matched.add(b.key);
        pushRow(buildPairRow(b.label, b.row, c.row));
      } else {
        pushRow(buildPairRow(b.label, b.row, null));
      }
    }
    for (const c of curList) {
      if (!matched.has(c.key)) pushRow(buildPairRow(c.label, null, c.row));
    }
  } else {
    const maxLen = Math.max(baseline.rows.length, current.rows.length);
    for (let i = 0; i < maxLen; i++) {
      pushRow(buildPairRow(`#${i + 1}`, baseline.rows[i] ?? null, current.rows[i] ?? null));
    }
  }

  return { columns, sharedColumns, rows, counts };
}

/** Formats the diff summary and differing rows as a Markdown table for quick sharing. */
export function formatDiffMarkdown(diff: ResultDiff, baselineLabel: string): string {
  const { added, removed, changed, same } = diff.counts;
  const lines = [
    `### 查询结果对比（${baselineLabel} → 当前结果）`,
    "",
    `- 新增：**${added}** 行 · 删除：**${removed}** 行 · 修改：**${changed}** 行 · 未变：**${same}** 行`,
    "",
  ];
  const diffs = diff.rows.filter((r) => r.kind !== "same");
  if (!diffs.length) {
    lines.push("两次查询结果完全一致。");
    return lines.join("\n");
  }
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const kindLabel: Record<DiffRowKind, string> = { added: "新增", removed: "删除", changed: "修改", same: "未变" };
  lines.push(`| 状态 | ${diff.columns.map(esc).join(" | ")} |`);
  lines.push(`| --- | ${diff.columns.map(() => "---").join(" | ")} |`);
  for (const row of diffs.slice(0, 500)) {
    lines.push(`| ${kindLabel[row.kind]} | ${row.cells.map((c) => esc(c.text)).join(" | ")} |`);
  }
  if (diffs.length > 500) lines.push("", `> 共 ${diffs.length} 行差异，以上展示前 500 行。`);
  return lines.join("\n");
}
