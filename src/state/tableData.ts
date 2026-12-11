// Table page fetcher with generation-guarded LRU cache (prevents stale prefetch
// writes after edit/rollback invalidation) and exact total-row calculation.
import { buildCountSql, buildSelectSql, type TableQuery } from "../sql/select";
import { execute } from "./live";
import { connectionKindOf } from "./store";
import type { ColumnInfo, QueryColumn, Value } from "../types/database";

export interface TablePage {
  columns: QueryColumn[];
  rows: Value[][];
  total: number | null;
  hasMore: boolean;
  offset: number;
}

const PAGE_CACHE_MAX = 32;
const pageCache = new Map<string, TablePage>();
const inflightPrefetch = new Set<string>();
let cacheGeneration = 0;

export function getCachedPage(key: string): TablePage | null {
  const hit = pageCache.get(key);
  if (!hit) return null;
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
  cacheGeneration++;
  if (!connectionId) {
    pageCache.clear();
    inflightPrefetch.clear();
    return;
  }
  const prefix = `[${JSON.stringify(connectionId)},`;
  for (const key of [...pageCache.keys()]) {
    if (key.startsWith(prefix)) pageCache.delete(key);
  }
  for (const key of [...inflightPrefetch]) {
    if (key.startsWith(prefix)) inflightPrefetch.delete(key);
  }
}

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
  const gen = cacheGeneration;
  inflightPrefetch.add(cacheKey);
  fetchLivePage(connectionId, schema, table, columns, query, knownTotal)
    .then((page) => {
      // Discard stale prefetch if a commit, edit, rollback, or disconnect invalidated the cache.
      if (gen === cacheGeneration) setCachedPage(cacheKey, page);
    })
    .catch(() => {})
    .finally(() => inflightPrefetch.delete(cacheKey));
}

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
  const offset = Math.max(0, Math.trunc(query.page)) * Math.max(1, Math.trunc(query.pageSize));
  const hasMore = probe ? result.rows.length > query.pageSize : offset + result.rows.length < knownTotal!;
  const rows = result.rows.length > query.pageSize ? result.rows.slice(0, query.pageSize) : result.rows;
  // Only infer exact total when rows fit on this page (never fabricate total=offset for empty past-end page).
  const total = probe && !hasMore && (rows.length > 0 || offset === 0) ? offset + rows.length : knownTotal;
  return { columns: result.columns, rows, total, hasMore, offset };
}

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
