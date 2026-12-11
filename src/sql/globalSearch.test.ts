import { expect, test } from "nsh/test";
import type { ColumnInfo, DatabaseKind, Value } from "../types/database";
import {
  buildStructureSearchSql,
  buildTableDataSearchSql,
  likeLiteral,
  parseStructureSearchRows,
  summarizeDataSearchHits,
} from "./globalSearch";

test("likeLiteral escapes %, _, ! and quotes safely across all 4 dialects", () => {
  expect(likeLiteral("TB_ASSET%1!x's", "oracle")).toBe("'%TB!_ASSET!%1!!x''s%'");
  expect(likeLiteral("a\\b_c", "mysql")).toBe("'%a\\\\b!_c%'");
  expect(likeLiteral("a\\b_c", "postgres")).toBe("'%a\\b!_c%'");
  expect(likeLiteral("a_b", "sqlite")).toBe("'%a!_b%'");
});

test("buildStructureSearchSql emits dialect-specific catalog queries with schema filter and cap", () => {
  expect(buildStructureSearchSql("oracle", ["HR"], "   ")).toBeNull();

  const oracleSql = buildStructureSearchSql("oracle", ["IHM_SYSDBA"], "ASSET_CODE", 200)!;
  expect(oracleSql).toContain("ALL_TAB_COMMENTS");
  expect(oracleSql).toContain("ALL_COL_COMMENTS");
  expect(oracleSql).toContain("t.OWNER IN ('IHM_SYSDBA')");
  expect(oracleSql).toContain("ESCAPE '!'");
  expect(oracleSql).toContain("ROWNUM <= 200");

  const pgSql = buildStructureSearchSql("postgres", ["public"], "盘点", 150)!;
  expect(pgSql).toContain("pg_catalog.pg_class");
  expect(pgSql).toContain("col_description");
  expect(pgSql).toContain("n.nspname IN ('public')");
  expect(pgSql).toContain("LIMIT 150");

  const mysqlSql = buildStructureSearchSql("mysql", ["shop"], "order_no", 100)!;
  expect(mysqlSql).toContain("information_schema.COLUMNS");
  expect(mysqlSql).toContain("TABLE_SCHEMA IN ('shop')");
  expect(mysqlSql).toContain("LIMIT 100");

  const sqliteSql = buildStructureSearchSql("sqlite", ["main"], "users", 50)!;
  expect(sqliteSql).toContain("sqlite_master");
  expect(sqliteSql).toContain("pragma_table_info");
  expect(sqliteSql).toContain("LIMIT 50");
});

test("parseStructureSearchRows deduplicates and normalizes constraint labels", () => {
  const raw: Value[][] = [
    [{ type: "text", value: "table" }, { type: "text", value: "HR" }, { type: "text", value: "EMPLOYEES" }, { type: "text", value: "" }, { type: "text", value: "员工表" }, { type: "text", value: "" }],
    [{ type: "text", value: "table" }, { type: "text", value: "HR" }, { type: "text", value: "EMPLOYEES" }, { type: "text", value: "" }, { type: "text", value: "员工表" }, { type: "text", value: "" }],
    [{ type: "text", value: "constraint" }, { type: "text", value: "HR" }, { type: "text", value: "EMPLOYEES" }, { type: "text", value: "EMP_DEPT_FK" }, { type: "text", value: "R" }, { type: "text", value: "" }],
    [{ type: "text", value: "column" }, { type: "text", value: "HR" }, { type: "text", value: "EMPLOYEES" }, { type: "text", value: "FIRST_NAME" }, { type: "text", value: "名" }, { type: "text", value: "VARCHAR2" }],
  ];
  const parsed = parseStructureSearchRows(raw);
  expect(parsed.length).toBe(3);
  expect(parsed[0]).toEqual({ kind: "table", schema: "HR", table: "EMPLOYEES", item: "", detail: "员工表", extra: "" });
  expect(parsed[1].detail).toBe("外键");
  expect(parsed[2].extra).toBe("VARCHAR2");
});

test("buildTableDataSearchSql chooses type-safe predicates per dialect and skips incompatible columns", () => {
  const cols: ColumnInfo[] = [
    { name: "ID", dataType: "NUMBER(10)", nullable: false, primaryKey: true, defaultValue: null },
    { name: "CODE", dataType: "VARCHAR2(50)", nullable: true, primaryKey: false, defaultValue: null },
    { name: "MEMO", dataType: "CLOB", nullable: true, primaryKey: false, defaultValue: null },
    { name: "PHOTO", dataType: "BLOB", nullable: true, primaryKey: false, defaultValue: null },
    { name: "CREATED_AT", dataType: "DATE", nullable: true, primaryKey: false, defaultValue: null },
  ];

  // Non-numeric text skips NUMBER, DATE, and BLOB; uses DBMS_LOB.INSTR for Oracle CLOB.
  const textSearch = buildTableDataSearchSql("oracle", "HR", "ASSETS", cols, "CHG_01", "contains", 20)!;
  expect(textSearch.searchedColumns.map((c) => c.name)).toEqual(["CODE", "MEMO"]);
  expect(textSearch.sql).toContain("UPPER(CODE) LIKE UPPER('%CHG!_01%') ESCAPE '!'");
  expect(textSearch.sql).toContain("DBMS_LOB.INSTR");
  expect(textSearch.sql).toContain("ROWNUM <= 20");
  expect(textSearch.sql).not.toContain("PHOTO");
  expect(textSearch.sql).not.toContain("ID ");

  // Numeric exact search hits both ID (= 10042) and text/clob columns safely.
  const numExact = buildTableDataSearchSql("oracle", "HR", "ASSETS", cols, "10042", "exact", 10)!;
  expect(numExact.searchedColumns.map((c) => c.name)).toEqual(["ID", "CODE", "MEMO"]);
  expect(numExact.whereClause).toContain("ID = 10042");
  expect(numExact.whereClause).toContain("CODE = '10042'");

  // Table with only NUMBER + BLOB columns returns null for non-numeric text search.
  expect(buildTableDataSearchSql("oracle", "HR", "ONLY_NUM", [cols[0], cols[3]], "Steven", "contains")).toBeNull();

  // PostgreSQL casts columns to TEXT so UUID / JSONB / INT columns never throw type errors.
  const pgCols: ColumnInfo[] = [
    { name: "uid", dataType: "UUID", nullable: false, primaryKey: true, defaultValue: null },
    { name: "payload", dataType: "JSONB", nullable: true, primaryKey: false, defaultValue: null },
    { name: "raw_data", dataType: "BYTEA", nullable: true, primaryKey: false, defaultValue: null },
  ];
  const pgSearch = buildTableDataSearchSql("postgres", "public", "events", pgCols, "abc", "contains", 15)!;
  expect(pgSearch.searchedColumns.map((c) => c.name)).toEqual(["uid", "payload"]);
  expect(pgSearch.sql).toContain('LOWER(CAST("uid" AS TEXT)) LIKE');
  expect(pgSearch.sql).toContain("LIMIT 15");

  // MySQL & SQLite produce valid LIMIT queries too.
  for (const dialect of ["mysql", "sqlite"] as DatabaseKind[]) {
    const res = buildTableDataSearchSql(dialect, "main", "items", [cols[0], cols[1]], "42", "contains", 5)!;
    expect(res.sql).toContain("LIMIT 5");
  }
});

test("summarizeDataSearchHits attributes matching columns and marks capped tables", () => {
  const hit = summarizeDataSearchHits(
    "HR",
    "EMPLOYEES",
    [{ name: "FIRST_NAME", dataType: "VARCHAR2" }, { name: "EMAIL", dataType: "VARCHAR2" }],
    [
      [{ type: "text", value: "Steven" }, { type: "text", value: "SKING" }],
      [{ type: "text", value: "Stephen" }, { type: "text", value: "STEVEN_ALT" }],
    ],
    "steven",
    "contains",
    'UPPER("FIRST_NAME") LIKE \'%STEVEN%\'',
    2,
  )!;
  expect(hit.matchedRows).toBe(2);
  expect(hit.capped).toBe(true);
  expect(hit.matchedColumns).toEqual(["FIRST_NAME", "EMAIL"]);
  expect(hit.sampleColumn).toBe("FIRST_NAME");
  expect(hit.sampleValue).toBe("Steven");
});
