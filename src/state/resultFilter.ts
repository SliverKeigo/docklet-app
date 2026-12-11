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
    cmp = cellText(a).localeCompare(cellText(b), undefined, { sensitivity: "base", numeric: true });
  }
  return descending ? -cmp : cmp;
}

/** Sorts a copy of `indices` by `rows[idx][columnIndex]` without mutating `rows`. */
export function sortResultIndices(indices: number[], rows: Value[][], columnIndex: number, descending: boolean): number[] {
  return [...indices].sort((ia, ib) => compareValues(rows[ia]?.[columnIndex], rows[ib]?.[columnIndex], descending));
}
