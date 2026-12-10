import { expect, test } from "nsh/test";
import type { ColumnInfo } from "../types/database";
import { buildCountSql, buildSelectSql, defaultTableQuery, validateFilter } from "./select";

const columns: ColumnInfo[] = [
  { name: "EMPLOYEE_ID", dataType: "NUMBER(6)", nullable: false, primaryKey: true, defaultValue: null },
  { name: "LAST_NAME", dataType: "VARCHAR2(25)", nullable: false, primaryKey: false, defaultValue: null },
  { name: "HIRE_DATE", dataType: "DATE", nullable: false, primaryKey: false, defaultValue: null },
  { name: "DEPARTMENT_ID", dataType: "NUMBER(4)", nullable: true, primaryKey: false, defaultValue: null },
];

test("a plain page", () => {
  expect(buildSelectSql("HR", "EMPLOYEES", columns, defaultTableQuery())).toBe(
    "SELECT *\nFROM HR.EMPLOYEES\nOFFSET 0 ROWS FETCH NEXT 50 ROWS ONLY",
  );
});

test("filters, sort and page become WHERE, ORDER BY and OFFSET", () => {
  const sql = buildSelectSql("HR", "EMPLOYEES", columns, {
    filters: [
      { column: "EMPLOYEE_ID", op: ">=", value: "100" },
      { column: "LAST_NAME", op: "LIKE", value: "O'%" },
      { column: "HIRE_DATE", op: "<", value: "2005-01-01" },
      { column: "DEPARTMENT_ID", op: "IS NULL", value: "" },
      { column: "LAST_NAME", op: "=", value: "" },
    ],
    sort: { column: "LAST_NAME", descending: true },
    page: 2,
    pageSize: 100,
  });
  expect(sql).toBe(
    "SELECT *\nFROM HR.EMPLOYEES\n" +
      "WHERE EMPLOYEE_ID >= 100\n  AND LAST_NAME LIKE 'O''%'\n  AND HIRE_DATE < DATE '2005-01-01'\n  AND DEPARTMENT_ID IS NULL\n" +
      "ORDER BY LAST_NAME DESC\nOFFSET 200 ROWS FETCH NEXT 100 ROWS ONLY",
  );
});

test("values are checked against the column type", () => {
  expect(validateFilter({ column: "EMPLOYEE_ID", op: "=", value: "abc" }, "NUMBER(6)")).toBe("EMPLOYEE_ID 是数值列，请输入数字");
  expect(validateFilter({ column: "HIRE_DATE", op: "=", value: "2005/1/1" }, "DATE")).not.toBe(null);
  expect(validateFilter({ column: "EMPLOYEE_ID", op: "LIKE", value: "1%" }, "NUMBER(6)")).toBe(null);
  expect(validateFilter({ column: "EMPLOYEE_ID", op: "=", value: "" }, "NUMBER(6)")).toBe(null);
});

test("the count keeps the conditions and drops order and page", () => {
  const columns: ColumnInfo[] = [{ name: "ID", dataType: "NUMBER", nullable: false, primaryKey: true, defaultValue: null }];
  const query = { filters: [{ column: "ID", op: ">" as const, value: "5" }], sort: { column: "ID", descending: true }, page: 3, pageSize: 50 };
  expect(buildCountSql("HR", "T", columns, query)).toBe("SELECT COUNT(*)\nFROM HR.T\nWHERE ID > 5");
});

test("a typed WHERE joins the conditions in parentheses", () => {
  const columns: ColumnInfo[] = [{ name: "ID", dataType: "NUMBER", nullable: false, primaryKey: true, defaultValue: null }];
  const base = { ...defaultTableQuery(), where: "a = 1 or b = 2" };
  expect(buildCountSql("HR", "T", columns, base)).toBe("SELECT COUNT(*)\nFROM HR.T\nWHERE a = 1 or b = 2");
  const both = { ...base, filters: [{ column: "ID", op: ">" as const, value: "5" }] };
  expect(buildCountSql("HR", "T", columns, both)).toBe("SELECT COUNT(*)\nFROM HR.T\nWHERE ID > 5\n  AND (a = 1 or b = 2)");
});

test("postgres, mysql and sqlite use dialect quoting and LIMIT/OFFSET", () => {
  const cols: ColumnInfo[] = [
    { name: "id", dataType: "INTEGER", nullable: false, primaryKey: true, defaultValue: null },
    { name: "created_at", dataType: "DATETIME", nullable: true, primaryKey: false, defaultValue: null },
  ];
  const q = { filters: [{ column: "created_at", op: ">=" as const, value: "2026-01-01" }], sort: { column: "id", descending: false }, page: 1, pageSize: 25 };
  expect(buildSelectSql("public", "users", cols, q, true, 0, "postgres")).toBe(
    'SELECT *\nFROM "public"."users"\nWHERE "created_at" >= \'2026-01-01\'\nORDER BY "id" ASC\nLIMIT 25 OFFSET 25',
  );
  expect(buildSelectSql("app", "users", cols, q, true, 1, "mysql")).toBe(
    "SELECT *\nFROM `app`.`users`\nWHERE `created_at` >= '2026-01-01'\nORDER BY `id` ASC\nLIMIT 26 OFFSET 25",
  );
  expect(buildSelectSql("main", "users", cols, defaultTableQuery(), true, 0, "sqlite")).toBe(
    'SELECT *\nFROM "main"."users"\nLIMIT 50 OFFSET 0',
  );
});
