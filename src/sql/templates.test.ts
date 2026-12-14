import { expect, test } from "nsh/test";
import type { ColumnInfo } from "../types/database";
import { buildTableSqlTemplate } from "./templates";

const sampleCols: ColumnInfo[] = [
  { name: "id", dataType: "BIGINT", nullable: false, primaryKey: true, defaultValue: null, comment: null },
  { name: "name", dataType: "NVARCHAR(64)", nullable: false, primaryKey: false, defaultValue: null, comment: null },
  { name: "created_at", dataType: "TIMESTAMP", nullable: true, primaryKey: false, defaultValue: null, comment: null },
  { name: "active", dataType: "BOOLEAN", nullable: false, primaryKey: false, defaultValue: null, comment: null },
];

test("SELECT templates adapt row caps and identifier quoting across all five dialects", () => {
  expect(buildTableSqlTemplate("select", "HR", "EMPLOYEES", sampleCols, "oracle")).toContain("FETCH FIRST 100 ROWS ONLY;");
  expect(buildTableSqlTemplate("select", "public", "users", sampleCols, "postgres")).toContain('FROM "public"."users"\nLIMIT 100;');
  expect(buildTableSqlTemplate("select", "shop", "orders", sampleCols, "mysql")).toContain("FROM `shop`.`orders`\nLIMIT 100;");
  expect(buildTableSqlTemplate("select", "dbo", "Orders", sampleCols, "mssql")).toContain("SELECT TOP (100)\n  [id],\n  [name]");
  expect(buildTableSqlTemplate("select", "main", "items", sampleCols, "sqlite")).toContain('FROM "main"."items"\nLIMIT 100;');
  expect(buildTableSqlTemplate("count", "dbo", "Orders", sampleCols, "mssql")).toBe("SELECT COUNT(*) AS total_rows\nFROM [dbo].[Orders];");
});

test("INSERT, UPDATE, and DELETE templates include type hints and primary-key WHERE guards", () => {
  const ins = buildTableSqlTemplate("insert", "HR", "USERS", sampleCols, "oracle");
  expect(ins).toContain("INSERT INTO HR.USERS");
  expect(ins).toContain("TIMESTAMP '2026-01-01 00:00:00'");
  expect(ins).toContain("-- id (BIGINT, 必填)");
  expect(ins).toContain("-- created_at (TIMESTAMP, 可空)");

  const upd = buildTableSqlTemplate("update", "public", "users", sampleCols, "postgres");
  expect(upd).toContain('UPDATE "public"."users"\nSET');
  expect(upd).toContain('"active" = TRUE');
  expect(upd).toContain('WHERE "id" = 0;');
  expect(upd).not.toContain('  "id" =');

  const del = buildTableSqlTemplate("delete", "dbo", "Orders", sampleCols, "mssql");
  expect(del).toBe("DELETE FROM [dbo].[Orders]\nWHERE [id] = 0;");

  // Tables without columns never emit bare UPDATE/DELETE without WHERE.
  expect(buildTableSqlTemplate("delete", "public", "empty", [], "postgres")).toContain("WHERE /* 请补充筛选条件 */ 1 = 0;");
});

test("placeholderFor handles INTERVAL, POINT, TIME, UNIQUEIDENTIFIER, and VARBINARY accurately", () => {
  const specialCols: ColumnInfo[] = [
    { name: "uid", dataType: "UNIQUEIDENTIFIER", nullable: false, primaryKey: true, defaultValue: null, comment: null },
    { name: "span", dataType: "INTERVAL", nullable: true, primaryKey: false, defaultValue: null, comment: null },
    { name: "loc", dataType: "POINT", nullable: true, primaryKey: false, defaultValue: null, comment: null },
    { name: "at_time", dataType: "TIME", nullable: true, primaryKey: false, defaultValue: null, comment: null },
    { name: "blob", dataType: "VARBINARY(MAX)", nullable: true, primaryKey: false, defaultValue: null, comment: null },
  ];
  const msIns = buildTableSqlTemplate("insert", "dbo", "events", specialCols, "mssql");
  expect(msIns).toContain("NEWID(),");
  expect(msIns).toContain("'', -- span (INTERVAL");
  expect(msIns).toContain("'', -- loc (POINT");
  expect(msIns).toContain("'00:00:00', -- at_time");
  expect(msIns).toContain("0x -- blob");
});
