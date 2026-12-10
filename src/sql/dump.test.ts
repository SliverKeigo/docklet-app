import { expect, test } from "nsh/test";
import { splitStatements } from "./statements";
import { batchSql, exportLiteral, insertStatements, orderByReferences, tooLong } from "./dump";

test("values become Oracle literals by their column's type", () => {
  expect(exportLiteral({ type: "null" }, "NUMBER")).toBe("NULL");
  expect(exportLiteral({ type: "text", value: "24000.5" }, "NUMBER(8,2)")).toBe("24000.5");
  expect(exportLiteral({ type: "text", value: "2005-06-25 00:00:00" }, "DATE")).toBe("TIMESTAMP '2005-06-25 00:00:00'");
  expect(exportLiteral({ type: "text", value: "2024-01-02 03:04:05.123 +08:00" }, "TIMESTAMP(6) WITH TIME ZONE")).toBe(
    "TIMESTAMP '2024-01-02 03:04:05.123 +08:00'",
  );
  expect(exportLiteral({ type: "text", value: "O'Brien; -- x" }, "VARCHAR2(30)")).toBe("'O''Brien; -- x'");
  expect(exportLiteral({ type: "bytes", value: [1, 171] }, "RAW(2)")).toBe("HEXTORAW('01AB')");
  expect(tooLong({ type: "bytes", value: new Array(2001).fill(0) })).toBe(true);
  const long = exportLiteral({ type: "text", value: "中".repeat(2500) }, "CLOB");
  expect(long.split(" || ").length).toBe(3);
  expect(long.startsWith("TO_CLOB('中")).toBe(true);
});

test("rows become INSERTs that split back into one statement each", () => {
  const sql = insertStatements("HR", "JOBS", [{ name: "JOB_ID", dataType: "VARCHAR2(10)" }, { name: "MIN_SALARY", dataType: "NUMBER(6)" }], [
    [{ type: "text", value: "A;B" }, { type: "int", value: 1 }],
    [{ type: "text", value: "C" }, { type: "null" }],
  ]);
  expect(sql).toBe("INSERT INTO HR.JOBS (JOB_ID, MIN_SALARY) VALUES ('A;B', 1);\nINSERT INTO HR.JOBS (JOB_ID, MIN_SALARY) VALUES ('C', NULL);\n");
  expect(splitStatements(sql).length).toBe(2);
});

test("tables come after those their foreign keys point to", () => {
  const refs = { EMPLOYEES: ["DEPARTMENTS", "JOBS", "EMPLOYEES"], DEPARTMENTS: ["LOCATIONS", "EMPLOYEES"], LOCATIONS: ["COUNTRIES"], COUNTRIES: ["REGIONS"] };
  const order = orderByReferences(["COUNTRIES", "DEPARTMENTS", "EMPLOYEES", "JOBS", "LOCATIONS", "REGIONS"], refs);
  expect(order.slice(0, 4)).toEqual(["JOBS", "REGIONS", "COUNTRIES", "LOCATIONS"]);
  // DEPARTMENTS and EMPLOYEES point at each other: kept, last.
  expect(order.slice(4)).toEqual(["DEPARTMENTS", "EMPLOYEES"]);
});

test("rows are read in batches in a stable order", () => {
  expect(batchSql("HR", "Mixed Case", 2000, 1000)).toBe('SELECT * FROM HR."Mixed Case" ORDER BY ROWID OFFSET 2000 ROWS FETCH NEXT 1000 ROWS ONLY');
  expect(batchSql("public", "users", 100, 50, "postgres")).toBe('SELECT * FROM "public"."users" LIMIT 50 OFFSET 100');
  expect(batchSql("app", "users", 100, 50, "mysql")).toBe("SELECT * FROM `app`.`users` LIMIT 50 OFFSET 100");
  expect(batchSql("main", "users", 0, 50, "sqlite")).toBe('SELECT * FROM "main"."users" LIMIT 50 OFFSET 0');
});
