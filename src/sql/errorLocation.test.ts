import { expect, test } from "nsh/test";
import { parseSqlErrorLocation } from "./errorLocation";

test("parseSqlErrorLocation extracts line/column across PostgreSQL, Oracle, MySQL, SQL Server, and SQLite", () => {
  // PostgreSQL LINE + Position
  expect(
    parseSqlErrorLocation('ERROR: syntax error at or near "FROM"\nLINE 3:   FROM users', "SELECT id,\n  name,\n  FROM users"),
  ).toEqual({ line: 3 });
  expect(
    parseSqlErrorLocation('syntax error at character 15', "SELECT id,\n  FORM users"),
  ).toEqual({ line: 2, column: 4 });

  // Oracle line & column
  expect(parseSqlErrorLocation("ORA-00942: table or view does not exist at line 4, column 12", "a\nb\nc\nd")).toEqual({
    line: 4,
    column: 12,
  });

  // MySQL at line N
  expect(parseSqlErrorLocation("You have an error in your SQL syntax near 'FROM' at line 2", "SELECT *\nFROM")).toEqual({
    line: 2,
  });

  // SQL Server Line N
  expect(parseSqlErrorLocation("mssql: Incorrect syntax near 'WHERE'. (Line 5)", "1\n2\n3\n4\n5\n6")).toEqual({
    line: 5,
  });

  // SQLite near "token"
  expect(parseSqlErrorLocation('near "FORM": syntax error', "SELECT id\nFORM users")).toEqual({
    line: 2,
    column: 1,
  });

  // Maps statement-relative line number back to full editor buffer offset.
  const fullSql = "SELECT 1;\n\nSELECT id\nFROM missing_tbl";
  const stmtSql = "SELECT id\nFROM missing_tbl";
  expect(parseSqlErrorLocation("ERROR at line 2", stmtSql, fullSql)).toEqual({ line: 4 });

  // SQL Server go-mssqldb Msg 156 (`near the keyword '...'`) & Invalid column/object name
  expect(
    parseSqlErrorLocation("mssql: Incorrect syntax near the keyword 'FROM'. (156)", "SELECT id,\nFROM users"),
  ).toEqual({ line: 2, column: 1 });
  expect(
    parseSqlErrorLocation("mssql: Invalid column name 'bad_col'. (207)", "SELECT id,\n  bad_col\nFROM users"),
  ).toEqual({ line: 2, column: 3 });

  // Non-positional errors return null cleanly.
  expect(parseSqlErrorLocation("ORA-01017: invalid username/password", "SELECT 1")).toBeNull();
});
