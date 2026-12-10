import { expect, test } from "nsh/test";
import { diffTables } from "./diff";
import type { ColumnInfo, TableDetails } from "../types/database";

const col = (name: string, dataType: string, over: Partial<ColumnInfo> = {}): ColumnInfo => ({
  name,
  dataType,
  nullable: true,
  defaultValue: null,
  primaryKey: false,
  comment: null,
  ...over,
});

test("diffTables detects added, modified, dropped columns and indexes across dialects", () => {
  const sourceCols = [
    col("ID", "NUMBER(20)", { nullable: false, primaryKey: true }),
    col("NAME", "VARCHAR2(200)", { nullable: false, comment: "名称" }),
    col("STATUS", "VARCHAR2(20)", { defaultValue: "'ACTIVE'" }),
  ];
  const targetCols = [
    col("ID", "NUMBER(20)", { nullable: false, primaryKey: true }),
    col("NAME", "VARCHAR2(100)", { nullable: true }),
    col("LEGACY", "VARCHAR2(50)"),
  ];
const EMPTY_STATS = { numRows: null, sizeBytes: null, tablespace: null, partitioned: false, temporary: false, created: null, lastDdl: null, lastAnalyzed: null };

  const srcDetails: TableDetails = {
    comment: null,
    indexes: [
      { name: "IDX_NAME", columns: [{ name: "NAME", descending: false, expression: false }], unique: false, indexType: "NORMAL", status: "VALID", constraint: null },
    ],
    constraints: [],
    referencedBy: [],
    triggers: [],
    stats: EMPTY_STATS,
    viewQuery: null,
  };
  const dstDetails: TableDetails = {
    comment: null,
    indexes: [
      { name: "IDX_OLD", columns: [{ name: "LEGACY", descending: false, expression: false }], unique: false, indexType: "NORMAL", status: "VALID", constraint: null },
    ],
    constraints: [],
    referencedBy: [],
    triggers: [],
    stats: EMPTY_STATS,
    viewQuery: null,
  };

  const oracle = diffTables(
    { schema: "APP", table: "ITEMS", columns: sourceCols, details: srcDetails },
    { schema: "APP", table: "ITEMS", columns: targetCols, details: dstDetails },
    "oracle",
  );
  expect(oracle.columnDiffs.map((d) => `${d.kind}:${d.name}`)).toEqual(["modify:NAME", "add:STATUS", "drop:LEGACY"]);
  expect(oracle.indexDiffs.map((d) => `${d.kind}:${d.name}`)).toEqual(["add:IDX_NAME", "drop:IDX_OLD"]);

  // Safe default excludes DROP statements.
  const safeSql = oracle.migrationSql(false);
  expect(safeSql).toContain("ALTER TABLE APP.ITEMS MODIFY (NAME VARCHAR2(200) NOT NULL);");
  expect(safeSql).toContain("ALTER TABLE APP.ITEMS ADD (STATUS VARCHAR2(20) DEFAULT 'ACTIVE');");
  expect(safeSql).toContain("CREATE INDEX APP.IDX_NAME ON APP.ITEMS (NAME);");
  expect(safeSql).not.toContain("DROP COLUMN");
  expect(safeSql).not.toContain("DROP INDEX");

  // Opting into drops emits DROP COLUMN and DROP INDEX.
  const fullSql = oracle.migrationSql(true);
  expect(fullSql).toContain("ALTER TABLE APP.ITEMS DROP COLUMN LEGACY;");
  expect(fullSql).toContain("DROP INDEX APP.IDX_OLD;");

  // PostgreSQL dialect uses ALTER COLUMN ... TYPE / SET NOT NULL.
  const pg = diffTables(
    { schema: "public", table: "items", columns: [col("name", "varchar(200)", { nullable: false })] },
    { schema: "public", table: "items", columns: [col("name", "varchar(100)", { nullable: true })] },
    "postgres",
  );
  expect(pg.migrationSql()).toContain('ALTER TABLE "public"."items" ALTER COLUMN "name" TYPE varchar(200);');
  expect(pg.migrationSql()).toContain('ALTER TABLE "public"."items" ALTER COLUMN "name" SET NOT NULL;');

  // MySQL dialect uses backticks and MODIFY COLUMN.
  const mysql = diffTables(
    { schema: "shop", table: "items", columns: [col("status", "varchar(20)", { nullable: false, defaultValue: "'NEW'" })] },
    { schema: "shop", table: "items", columns: [] },
    "mysql",
  );
  expect(mysql.migrationSql()).toContain("ALTER TABLE `shop`.`items` ADD COLUMN `status` varchar(20) DEFAULT 'NEW' NOT NULL;");
});
