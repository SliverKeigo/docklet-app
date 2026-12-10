// Execution plan statements per database dialect.
import type { DatabaseKind } from "../types/database";

export interface ExplainStep {
  sql: string;
  /** Oracle's EXPLAIN PLAN writes to PLAN_TABLE; PG/MySQL ANALYZE actually executes the query. */
  allowMutation: boolean;
}

function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;\s*$/, "").trimEnd();
}

export function supportsExplainAnalyze(dialect: DatabaseKind): boolean {
  return dialect === "postgres" || dialect === "mysql";
}

/** Builds the statement(s) that return the execution plan for `sql`. */
export function explainSteps(sql: string, dialect: DatabaseKind = "oracle", analyze = false): ExplainStep[] {
  const body = stripTrailingSemicolon(sql);
  if (!body) return [];
  switch (dialect) {
    case "postgres":
      return [
        {
          sql: analyze ? `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)\n${body}` : `EXPLAIN (FORMAT TEXT)\n${body}`,
          allowMutation: analyze,
        },
      ];
    case "mysql":
      return [
        {
          sql: analyze ? `EXPLAIN ANALYZE\n${body}` : `EXPLAIN\n${body}`,
          allowMutation: analyze,
        },
      ];
    case "sqlite":
      return [{ sql: `EXPLAIN QUERY PLAN\n${body}`, allowMutation: false }];
    case "oracle":
    default:
      return [
        { sql: `EXPLAIN PLAN FOR\n${body}`, allowMutation: true },
        { sql: "SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY())", allowMutation: false },
      ];
  }
}
