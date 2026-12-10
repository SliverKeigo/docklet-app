import { withDrivers } from "./testDrivers";
// Test stubs: `Database.executePaged` / `fetchRows` over a stub's `executeQuery`,
// as the native side keeps a paged result's rows.
type Stubs = Record<string, (...args: never[]) => unknown>;

export function withPaging(modules: object): object {
  const stubs = withDrivers(modules) as Stubs;
  const kept = new Map<string, unknown[]>();
  const executeQuery = stubs["Database.executeQuery"] as unknown as (connection: string, json: string) => string;
  return {
    "Database.executePaged": (connection: string, json: string, firstRows: number) => {
      const result = JSON.parse(executeQuery(connection, json)) as { queryId: string; rows: unknown[] };
      kept.set(result.queryId, result.rows);
      return JSON.stringify({ ...result, rows: result.rows.slice(0, firstRows), totalRows: result.rows.length });
    },
    "Database.fetchRows": (queryId: string, start: number, end: number) => JSON.stringify((kept.get(queryId) ?? []).slice(start, end)),
    "Database.releaseResult": (queryId: string) => void kept.delete(queryId),
    ...stubs,
  };
}
