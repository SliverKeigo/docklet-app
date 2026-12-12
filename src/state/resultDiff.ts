// Pure query result diff engine: compares a pinned baseline snapshot against the
// current live query result by row position or by a chosen key column, marking
// added rows, removed rows, and modified cells (`before → after`).
import type { QueryResult, Value } from "../types/database";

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
  if (v.type === "bytes") return `\0B:${v.value.length}:${v.value.slice(0, 16).join(",")}`;
  return `${v.type}:${String(v.value)}`;
}

function displayVal(v: Value | undefined, nullLabel: string): string {
  if (!v || v.type === "null") return nullLabel;
  if (v.type === "bytes") return `<${v.value.length} bytes>`;
  return String(v.value);
}

/** Shared column names (case-sensitive match first, preserving baseline order). */
export function sharedColumnNames(baseline: QueryResult, current: QueryResult): string[] {
  const curSet = new Set(current.columns.map((c) => c.name));
  return baseline.columns.map((c) => c.name).filter((name) => curSet.has(name));
}

/**
 * Picks a sensible default match column: prefers the first shared column whose
 * values in `baseline` are non-null and unique (checking `*_id`/`id` names first).
 * Returns `null` to fall back to row-position matching.
 */
export function guessDiffKeyColumn(baseline: QueryResult, current: QueryResult): string | null {
  const shared = sharedColumnNames(baseline, current);
  if (!shared.length || !baseline.rows.length || !current.rows.length) return null;
  const prioritized = [
    ...shared.filter((n) => /^id$|_id$/i.test(n)),
    ...shared.filter((n) => !/^id$|_id$/i.test(n)),
  ];
  const baseIdx = new Map(baseline.columns.map((c, i) => [c.name, i]));
  const curIdx = new Map(current.columns.map((c, i) => [c.name, i]));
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
  const baseMap = new Map<string, number>();
  baseline.columns.forEach((c, i) => { if (!baseMap.has(c.name)) baseMap.set(c.name, i); });
  const curMap = new Map<string, number>();
  current.columns.forEach((c, i) => { if (!curMap.has(c.name)) curMap.set(c.name, i); });

  const columns: string[] = [];
  const seenCols = new Set<string>();
  for (const c of baseline.columns) {
    if (!seenCols.has(c.name)) { seenCols.add(c.name); columns.push(c.name); }
  }
  for (const c of current.columns) {
    if (!seenCols.has(c.name)) { seenCols.add(c.name); columns.push(c.name); }
  }
  const sharedColumns = sharedColumnNames(baseline, current);

  const buildPairRow = (keyLabel: string, bRow: Value[] | null, cRow: Value[] | null): DiffRow => {
    if (!bRow && cRow) {
      return {
        kind: "added",
        keyLabel,
        cells: columns.map((name) => {
          const ci = curMap.get(name);
          const text = ci != null ? displayVal(cRow[ci], nullLabel) : "";
          return { kind: "added", text, after: text };
        }),
      };
    }
    if (bRow && !cRow) {
      return {
        kind: "removed",
        keyLabel,
        cells: columns.map((name) => {
          const bi = baseMap.get(name);
          const text = bi != null ? displayVal(bRow[bi], nullLabel) : "";
          return { kind: "removed", text, before: text };
        }),
      };
    }
    let anyChanged = false;
    const cells: DiffCell[] = columns.map((name) => {
      const bi = baseMap.get(name);
      const ci = curMap.get(name);
      const bv = bi != null ? bRow![bi] : undefined;
      const cv = ci != null ? cRow![ci] : undefined;
      const bDisp = bi != null ? displayVal(bv, nullLabel) : "—";
      const cDisp = ci != null ? displayVal(cv, nullLabel) : "—";
      if (bi == null && ci != null) {
        anyChanged = true;
        return { kind: "added", text: cDisp, after: cDisp };
      }
      if (bi != null && ci == null) {
        anyChanged = true;
        return { kind: "removed", text: bDisp, before: bDisp };
      }
      if (valueKey(bv) !== valueKey(cv)) {
        anyChanged = true;
        return { kind: "changed", text: `${bDisp} → ${cDisp}`, before: bDisp, after: cDisp };
      }
      return { kind: "same", text: cDisp };
    });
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
