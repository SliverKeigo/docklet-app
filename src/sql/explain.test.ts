import { expect, test } from "nsh/test";
import { explainSteps, supportsExplainAnalyze } from "./explain";

test("explainSteps generates dialect-accurate execution plan queries", () => {
  expect(explainSteps("SELECT * FROM users;", "postgres", false)).toEqual([
    { sql: "EXPLAIN (FORMAT TEXT)\nSELECT * FROM users", allowMutation: false },
  ]);
  expect(explainSteps("SELECT * FROM users;", "postgres", true)).toEqual([
    { sql: "EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)\nSELECT * FROM users", allowMutation: true },
  ]);
  expect(explainSteps("SELECT * FROM users;", "mysql", false)).toEqual([
    { sql: "EXPLAIN\nSELECT * FROM users", allowMutation: false },
  ]);
  expect(explainSteps("SELECT * FROM users;", "mysql", true)).toEqual([
    { sql: "EXPLAIN ANALYZE\nSELECT * FROM users", allowMutation: true },
  ]);
  expect(explainSteps("SELECT * FROM dbo.users;", "mssql", false)).toEqual([
    { sql: "EXPLAIN\nSELECT * FROM dbo.users", allowMutation: false },
  ]);
  expect(explainSteps("SELECT * FROM dbo.users;", "mssql", true)).toEqual([
    { sql: "EXPLAIN ANALYZE\nSELECT * FROM dbo.users", allowMutation: true },
  ]);
  expect(explainSteps("SELECT * FROM users;", "sqlite", false)).toEqual([
    { sql: "EXPLAIN QUERY PLAN\nSELECT * FROM users", allowMutation: false },
  ]);
  expect(explainSteps("SELECT * FROM users;", "oracle", false)).toEqual([
    { sql: "EXPLAIN PLAN FOR\nSELECT * FROM users", allowMutation: true },
    { sql: "SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY())", allowMutation: false },
  ]);
  expect(supportsExplainAnalyze("postgres")).toBe(true);
  expect(supportsExplainAnalyze("mysql")).toBe(true);
  expect(supportsExplainAnalyze("mssql")).toBe(true);
  expect(supportsExplainAnalyze("sqlite")).toBe(false);
  expect(supportsExplainAnalyze("oracle")).toBe(false);
});
