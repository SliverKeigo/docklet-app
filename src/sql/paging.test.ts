import { expect, test } from "nsh/test";
import { countSql, pageable, pageSql } from "./paging";

test("SELECT and WITH page; statements that page themselves or change data do not", () => {
  expect(pageable("select * from tb_assets;")).toBe(true);
  expect(pageable("  WITH a AS (select 1 x from dual) select * from a")).toBe(true);
  expect(pageable("select * from t fetch first 10 rows only")).toBe(false);
  expect(pageable("select * from t offset 5 rows")).toBe(false);
  expect(pageable("select * from t for update")).toBe(false);
  expect(pageable("update t set a = 1")).toBe(false);
});

test("a page asks for one row more than it shows", () => {
  expect(pageSql("select * from t -- all\n;", 2, 100)).toBe("select * from t -- all\nOFFSET 200 ROWS FETCH NEXT 101 ROWS ONLY");
  expect(countSql("select * from t;")).toBe("SELECT COUNT(*) FROM (\nselect * from t\n)");
  expect(pageable("select * from t limit 10")).toBe(false);
  expect(pageSql("select * from t;", 2, 100, "postgres")).toBe("select * from t\nLIMIT 101 OFFSET 200");
  expect(pageSql("select * from t;", 1, 50, "mysql")).toBe("select * from t\nLIMIT 51 OFFSET 50");
  expect(pageSql("select * from t;", 0, 20, "sqlite")).toBe("select * from t\nLIMIT 21 OFFSET 0");
  expect(countSql("select * from t;", "postgres")).toBe("SELECT COUNT(*) FROM (\nselect * from t\n) AS _docklet_count");

  // SQL Server requires ORDER BY before OFFSET/FETCH and forbids ORDER BY inside COUNT subquery.
  expect(pageable("SELECT TOP 10 * FROM dbo.users")).toBe(false);
  expect(pageSql("SELECT * FROM dbo.users;", 1, 50, "mssql")).toBe(
    "SELECT * FROM dbo.users\nORDER BY (SELECT NULL)\nOFFSET 50 ROWS FETCH NEXT 51 ROWS ONLY",
  );
  expect(pageSql("SELECT * FROM dbo.users ORDER BY id DESC;", 1, 50, "mssql")).toBe(
    "SELECT * FROM dbo.users ORDER BY id DESC\nOFFSET 50 ROWS FETCH NEXT 51 ROWS ONLY",
  );
  expect(countSql("SELECT * FROM dbo.users ORDER BY id DESC;", "mssql")).toBe(
    "SELECT COUNT(*) FROM (\nSELECT * FROM dbo.users\n) AS _docklet_count",
  );
});
