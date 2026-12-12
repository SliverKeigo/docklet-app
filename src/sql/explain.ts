// Execution plan statements per database dialect.
import type { DatabaseKind } from "../types/database";
import { tokenize } from "./highlight";

export interface ExplainStep {
  sql: string;
  /** Oracle's EXPLAIN PLAN writes to PLAN_TABLE; PG/MySQL ANALYZE actually executes the query. */
  allowMutation: boolean;
}

function stripTrailingSemicolon(sql: string): string {
  const tokens = tokenize(sql).filter((t) => t.kind !== "comment");
  if (!tokens.length) return "";
  const last = tokens[tokens.length - 1];
  const end = last.kind === "punctuation" && sql.slice(last.start, last.end) === ";" ? last.start : sql.length;
  return sql.slice(0, end).trim();
}

export function supportsExplainAnalyze(dialect: DatabaseKind): boolean {
  return dialect === "postgres" || dialect === "mysql" || dialect === "mssql";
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
    case "mssql":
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
