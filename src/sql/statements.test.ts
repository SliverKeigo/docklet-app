import { expect, test } from "nsh/test";
import { computeCommentEdits, formatSql, isDdl, splitStatements, statementAt, toggleLineComments } from "./statements";

test("statements split at semicolons outside strings and comments", () => {
  const sql = "SELECT 'a;b' FROM dual;\n-- x; y\nSELECT 2 FROM dual;\n\n";
  expect(splitStatements(sql).map((s) => s.text)).toEqual(["SELECT 'a;b' FROM dual", "-- x; y\nSELECT 2 FROM dual"]);
});

test("the caret picks its statement; after a semicolon, the one before", () => {
  const sql = "SELECT 1 FROM dual;\nSELECT 2 FROM dual";
  expect(statementAt(sql, 3)!.text).toBe("SELECT 1 FROM dual");
  expect(statementAt(sql, 19)!.text).toBe("SELECT 1 FROM dual");
  expect(statementAt(sql, 25)!.text).toBe("SELECT 2 FROM dual");
  expect(statementAt("", 0)).toBe(null);
});

test("formatting puts each clause on its line and upper-cases keywords", () => {
  const sql =
    "select e.employee_id, nvl(e.salary,0) as salary from hr.employees e left join hr.departments d on d.department_id = e.department_id where e.salary between 1 and 2 and e.job_id like 'ad_%' order by 1";
  expect(formatSql(sql)).toBe(
    [
      "SELECT e.employee_id,",
      "       NVL(e.salary, 0) AS salary",
      "FROM hr.employees e",
      "LEFT JOIN hr.departments d ON d.department_id = e.department_id",
      "WHERE e.salary BETWEEN 1 AND 2",
      "  AND e.job_id LIKE 'ad_%'",
      "ORDER BY 1",
    ].join("\n"),
  );
});

test("formatting keeps comments, subqueries and statements apart", () => {
  const sql = "-- top\nselect * from t where id in (select id from u where a = 1 and b = 2); select 1 from dual";
  expect(formatSql(sql)).toBe(
    ["-- top", "SELECT *", "FROM t", "WHERE id IN (SELECT id FROM u WHERE a = 1 AND b = 2);", "", "SELECT 1", "FROM dual"].join("\n"),
  );
});

test("DDL is told from changes a transaction can hold", () => {
  expect(isDdl("  -- x\n/* y */ create table t (a int)")).toBe(true);
  expect(isDdl("(ALTER TABLE t ADD b INT)")).toBe(true);
  expect(isDdl("truncate table t")).toBe(true);
  expect(isDdl("insert into t values (1)")).toBe(false);
  expect(isDdl("begin null; end;")).toBe(false);
  expect(isDdl("select 1 from dual")).toBe(false);
});

test("PL/SQL keeps its semicolons and ends at a line of only /", () => {
  const sql = [
    "CREATE OR REPLACE PROCEDURE bump(p IN NUMBER) AS",
    "BEGIN",
    "  UPDATE t SET n = n + p; -- one; two",
    "  COMMIT;",
    "END;",
    "/",
    "SELECT 1 FROM dual;",
    "BEGIN",
    "  bump(1);",
    "END;",
    "  /  ",
    "select 10",
    "/ 2 from dual",
    "/",
    "DECLARE x NUMBER; BEGIN x := 1; END;",
  ].join("\n");
  expect(splitStatements(sql).map((s) => s.text)).toEqual([
    "CREATE OR REPLACE PROCEDURE bump(p IN NUMBER) AS\nBEGIN\n  UPDATE t SET n = n + p; -- one; two\n  COMMIT;\nEND;",
    "SELECT 1 FROM dual",
    "BEGIN\n  bump(1);\nEND;",
    "select 10\n/ 2 from dual",
    "DECLARE x NUMBER; BEGIN x := 1; END;",
  ]);
  // The caret anywhere in a block runs the whole block.
  expect(statementAt(sql, sql.indexOf("COMMIT"))!.text.startsWith("CREATE OR REPLACE PROCEDURE")).toBe(true);
});

test("CREATE of a table or view is not PL/SQL", () => {
  expect(splitStatements("CREATE TABLE t (a NUMBER); CREATE OR REPLACE VIEW v AS SELECT 1 a FROM dual; DROP TABLE t").length).toBe(3);
  expect(splitStatements("CREATE OR REPLACE EDITIONABLE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW BEGIN NULL; END;").length).toBe(1);
});

test("toggleLineComments comments and uncomments single and multi-line selections preserving common indentation", () => {
  const sql = "  SELECT id,\n    name\n  FROM users\n\n  WHERE active = 1";
  const commented = toggleLineComments(sql, 0, 4);
  expect(commented).toBe("  -- SELECT id,\n  --   name\n  -- FROM users\n\n  -- WHERE active = 1");
  // Involution: toggling again restores the exact original text.
  expect(toggleLineComments(commented, 0, 4)).toBe(sql);

  // Mixed commented and uncommented lines: comments all non-empty lines first.
  const mixed = "-- SELECT 1\nSELECT 2";
  const mixedCommented = toggleLineComments(mixed, 0, 1);
  expect(mixedCommented).toBe("-- -- SELECT 1\n-- SELECT 2");
  expect(toggleLineComments(mixedCommented, 0, 1)).toBe(mixed);

  // Handles `--` without trailing space cleanly when uncommenting.
  expect(toggleLineComments("  --SELECT 1", 0, 0)).toBe("  SELECT 1");

  // Single empty line inserts `-- ` at end; multi-line all blank is a no-op.
  expect(toggleLineComments("", 0, 0)).toBe("-- ");
  expect(computeCommentEdits("\n  \n", 0, 2)).toEqual([]);
});
