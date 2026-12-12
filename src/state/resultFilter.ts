// Client-side instant filtering and sorting for loaded query result sets.
// Supports plain full-row keywords, `COLUMN:value` column-targeted predicates,
// NULL matching, and numeric-aware sorting with NULLs always placed last.
import { NUMBER_LITERAL } from "../sql/literals";
import type { QueryColumn, Value } from "../types/database";
import { cellText } from "./gridText";

export interface ResultFilterTerm {
  /** Target column index, or `null` to search across every column of the row. */
  columnIndex: number | null;
  needle: string;
}

/** Splits `raw` into whitespace-separated terms (honoring `"quoted phrases"`). */
function splitTerms(raw: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (i >= raw.length) break;
    let token = "";
    let quote: string | null = null;
    while (i < raw.length) {
      const ch = raw[i];
      if (quote) {
        if (ch === quote) {
          quote = null;
        } else {
          token += ch;
        }
        i++;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
      } else if (/\s/.test(ch)) {
        break;
      } else {
        token += ch;
        i++;
      }
    }
    if (token) out.push(token);
  }
  return out;
}

/** Parses a local result filter string against `columns`. */
export function parseResultFilter(columns: QueryColumn[], raw: string): ResultFilterTerm[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const colIndexByLower = new Map<string, number>();
  columns.forEach((c, idx) => {
    const key = c.name.toLowerCase();
    if (!colIndexByLower.has(key)) colIndexByLower.set(key, idx);
  });

  const out: ResultFilterTerm[] = [];
  for (const token of splitTerms(trimmed)) {
    const sep = token.indexOf(":");
    if (sep > 0 && sep < token.length - 1) {
      const colName = token.slice(0, sep).toLowerCase();
      const idx = colIndexByLower.get(colName);
      if (idx != null) {
        out.push({ columnIndex: idx, needle: token.slice(sep + 1).toLowerCase() });
        continue;
      }
    }
    out.push({ columnIndex: null, needle: token.toLowerCase() });
  }
  return out;
}

function cellMatches(v: Value | undefined, needle: string): boolean {
  if (!v || v.type === "null") return needle === "null";
  if (v.type === "text") return v.value.toLowerCase().includes(needle);
  if (v.type === "int" || v.type === "float") return String(v.value).includes(needle);
  if (v.type === "bool") return (v.value ? "true" : "false").includes(needle);
  return cellText(v).toLowerCase().includes(needle);
}

/** Returns indices of rows in `rows` matching every term in `raw` (AND semantics). */
export function filterResultIndices(columns: QueryColumn[], rows: Value[][], raw: string): number[] {
  const terms = parseResultFilter(columns, raw);
  if (!terms.length) return rows.map((_, i) => i);
  const out: number[] = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (!row) continue;
    let ok = true;
    for (let t = 0; t < terms.length; t++) {
      const { columnIndex, needle } = terms[t];
      if (columnIndex != null) {
        if (!cellMatches(row[columnIndex], needle)) {
          ok = false;
          break;
        }
      } else {
        let hit = false;
        for (let c = 0; c < row.length; c++) {
          if (cellMatches(row[c], needle)) {
            hit = true;
            break;
          }
        }
        if (!hit) {
          ok = false;
          break;
        }
      }
    }
    if (ok) out.push(r);
  }
  return out;
}

function numericOf(v: Value): number | null {
  if (v.type === "int" || v.type === "float") return Number.isFinite(v.value) ? v.value : null;
  if (v.type === "text") {
    const t = v.value.trim();
    if (t && NUMBER_LITERAL.test(t)) {
      const n = Number(t);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/** Compares two Values: NULL always sorts last (even in descending order). */
export function compareValues(a: Value | undefined, b: Value | undefined, descending: boolean): number {
  const aNull = !a || a.type === "null";
  const bNull = !b || b.type === "null";
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;

  let cmp = 0;
  const na = numericOf(a);
  const nb = numericOf(b);
  if (na != null && nb != null) {
    cmp = na - nb;
  } else if (a.type === "bool" && b.type === "bool") {
    cmp = Number(a.value) - Number(b.value);
  } else if (a.type === "bytes" && b.type === "bytes") {
    cmp = a.value.length - b.value.length;
  } else {
    const sa = cellText(a).toLowerCase();
    const sb = cellText(b).toLowerCase();
    cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  return descending ? -cmp : cmp;
}

/**
 * Sorts a copy of `indices` by `rows[idx][columnIndex]` without mutating `rows`.
 * Uses Schwartzian-transform $O(N)$ key extraction so sorting 50,000 rows avoids
 * $O(N \log N)$ regex parsing, string lowercasing, and collator allocations.
 */
export function sortResultIndices(indices: number[], rows: Value[][], columnIndex: number, descending: boolean): number[] {
  const len = indices.length;
  if (len <= 1) return [...indices];

  const nonNullOrder: number[] = [];
  const posToRow: number[] = [];
  const nullIndices: number[] = [];
  const numKeys: (number | null)[] = [];
  const strKeys: string[] = [];
  let allNumeric = true;
  let allTextOnly = true;

  for (let i = 0; i < len; i++) {
    const rowIdx = indices[i];
    const v = rows[rowIdx]?.[columnIndex];
    if (!v || v.type === "null") {
      nullIndices.push(rowIdx);
      continue;
    }
    const pos = nonNullOrder.length;
    nonNullOrder.push(pos);
    posToRow.push(rowIdx);
    const n = numericOf(v);
    if (n != null) {
      numKeys.push(n);
      strKeys.push("");
      allTextOnly = false;
    } else {
      allNumeric = false;
      numKeys.push(null);
      if (v.type === "text") strKeys.push(v.value.toLowerCase());
      else if (v.type === "bool") strKeys.push(v.value ? "1" : "0");
      else if (v.type === "bytes") strKeys.push(String(v.value.length).padStart(12, "0"));
      else strKeys.push(cellText(v).toLowerCase());
    }
  }

  const sign = descending ? -1 : 1;
  if (allNumeric) {
    const f64 = new Float64Array(numKeys.length);
    for (let i = 0; i < numKeys.length; i++) f64[i] = numKeys[i]!;
    nonNullOrder.sort((a, b) => (f64[a] - f64[b]) * sign);
  } else if (allTextOnly) {
    nonNullOrder.sort((a, b) => {
      const sa = strKeys[a];
      const sb = strKeys[b];
      return sa < sb ? -sign : sa > sb ? sign : 0;
    });
  } else {
    nonNullOrder.sort((a, b) => {
      const na = numKeys[a];
      const nb = numKeys[b];
      if (na != null && nb != null) return (na - nb) * sign;
      const sa = na != null ? String(na) : strKeys[a];
      const sb = nb != null ? String(nb) : strKeys[b];
      return sa < sb ? -sign : sa > sb ? sign : 0;
    });
  }

  const out = new Array<number>(len);
  const nn = nonNullOrder.length;
  for (let i = 0; i < nn; i++) out[i] = posToRow[nonNullOrder[i]];
  for (let i = 0; i < nullIndices.length; i++) out[nn + i] = nullIndices[i];
  return out;
}
