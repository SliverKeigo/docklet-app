// The data view's source: a page of a table's rows and, when needed, the
// matching row count (fetched asynchronously so rows appear without waiting
// for a full-table COUNT(*)).
import { buildCountSql, buildSelectSql, type TableQuery } from "../sql/select";
import { execute } from "./live";
import { connectionKindOf } from "./store";
import type { ColumnInfo, QueryColumn, Value } from "../types/database";

export interface TablePage {
  columns: QueryColumn[];
  rows: Value[][];
  /** Rows matching the filters, before paging; null while being counted. */
  total: number | null;
  /** Whether at least one more row exists past this page. */
  hasMore: boolean;
  offset: number;
}

/** Small LRU cache so switching tabs or flipping to prefetched pages renders in 0 ms. */
const PAGE_CACHE_MAX = 32;
const pageCache = new Map<string, TablePage>();
const inflightPrefetch = new Set<string>();

export function getCachedPage(key: string): TablePage | null {
  const hit = pageCache.get(key);
  if (!hit) return null;
  // Refresh LRU order.
  pageCache.delete(key);
  pageCache.set(key, hit);
  return hit;
}

export function setCachedPage(key: string, page: TablePage) {
  if (pageCache.has(key)) pageCache.delete(key);
  pageCache.set(key, page);
  if (pageCache.size > PAGE_CACHE_MAX) {
    const oldest = pageCache.keys().next().value;
    if (oldest !== undefined) pageCache.delete(oldest);
  }
}

export function clearTablePageCache(connectionId?: string) {
  if (!connectionId) {
    pageCache.clear();
    inflightPrefetch.clear();
    return;
  }
  const needle = JSON.stringify(connectionId);
  for (const key of [...pageCache.keys()]) {
    if (key.includes(needle)) pageCache.delete(key);
  }
  for (const key of [...inflightPrefetch]) {
    if (key.includes(needle)) inflightPrefetch.delete(key);
  }
}

/** Silently prefetches the next page into `pageCache` so clicking Next renders in 0 ms. */
export function prefetchLivePage(
  cacheKey: string,
  connectionId: string,
  schema: string,
  table: string,
  columns: ColumnInfo[],
  query: TableQuery,
  knownTotal: number | null,
) {
  if (pageCache.has(cacheKey) || inflightPrefetch.has(cacheKey)) return;
  inflightPrefetch.add(cacheKey);
  fetchLivePage(connectionId, schema, table, columns, query, knownTotal)
    .then((page) => setCachedPage(cacheKey, page))
    .catch(() => {})
    .finally(() => inflightPrefetch.delete(cacheKey));
}

/**
 * Fetches one page of `schema.table` (requesting `pageSize + 1` rows to know
 * immediately whether another page exists). When all matching rows fit on or
 * end on this page, `total` is exact with no separate COUNT(*).
 */
export async function fetchLivePage(
  connectionId: string,
  schema: string,
  table: string,
  columns: ColumnInfo[],
  query: TableQuery,
  knownTotal: number | null = null,
): Promise<TablePage> {
  const probe = knownTotal == null ? 1 : 0;
  const dialect = connectionKindOf(connectionId);
  const result = await execute(connectionId, buildSelectSql(schema, table, columns, query, true, probe, dialect), {
    maxRows: query.pageSize + probe,
  });
  const offset = query.page * query.pageSize;
  const hasMore = probe ? result.rows.length > query.pageSize : offset + result.rows.length < knownTotal!;
  const rows = result.rows.length > query.pageSize ? result.rows.slice(0, query.pageSize) : result.rows;
  const total = probe && !hasMore ? offset + rows.length : knownTotal;
  return { columns: result.columns, rows, total, hasMore, offset };
}

/** Counts every row matching `query`'s filters (runs in the background). */
export async function fetchLiveCount(
  connectionId: string,
  schema: string,
  table: string,
  columns: ColumnInfo[],
  query: TableQuery,
): Promise<number> {
  const counted = await execute(connectionId, buildCountSql(schema, table, columns, query, connectionKindOf(connectionId)), { maxRows: 1 });
  const cell = counted.rows[0]?.[0];
  return cell && (cell.type === "int" || cell.type === "float") ? cell.value : Number(cell && cell.type === "text" ? cell.value : 0);
}
