import { expect, test } from "nsh/test";
import type { ColumnInfo } from "../types/database";
import { autoMapping, cellText, fileColumns, insertRows, rowValues, unmappedRequired } from "./load";

const col = (name: string, dataType: string, nullable = true, defaultValue: string | null = null): ColumnInfo => ({
  name,
  dataType,
  nullable,
  primaryKey: false,
  defaultValue,
});
const COLUMNS = [col("JOB_ID", "VARCHAR2(10)", false), col("MIN_SALARY", "NUMBER(6)"), col("START_DATE", "DATE"), col("NOTE", "VARCHAR2(20)", false, "'-'")];

test("file columns map to table columns by name, or by position without a header", () => {
  const titles = fileColumns(["start date", "job_id", "Extra"], 3, true);
  expect(autoMapping(COLUMNS, titles, true)).toEqual({ JOB_ID: 1, MIN_SALARY: null, START_DATE: 0, NOTE: null });
  expect(fileColumns(["a", "b"], 2, false)).toEqual(["第 1 列", "第 2 列"]);
  expect(autoMapping(COLUMNS, ["第 1 列", "第 2 列"], false)).toEqual({ JOB_ID: 0, MIN_SALARY: 1, START_DATE: null, NOTE: null });
  expect(unmappedRequired(COLUMNS, { JOB_ID: null, NOTE: null })).toEqual(["JOB_ID"]);
});

test("cells are read loosely: slashed dates, thousands, blanks in number columns", () => {
  expect(cellText("2005/1/3 9:05", COLUMNS[2])).toBe("2005-01-03 09:05:00");
  expect(cellText("1,234.5", COLUMNS[1])).toBe("1234.5");
  expect(cellText("  ", COLUMNS[1])).toBe(null);
  expect(cellText("  ", COLUMNS[0])).toBe("  ");
});

test("a row is checked against its columns before it is inserted", () => {
  const mapping = { JOB_ID: 0, MIN_SALARY: 1, START_DATE: 2, NOTE: null };
  expect(rowValues(["IT", "4000", "2005-01-31"], COLUMNS, mapping)).toEqual({ values: ["IT", "4000", "2005-01-31"] });
  expect(rowValues([null, "1"], COLUMNS, mapping)).toEqual({ problem: "JOB_ID 不能为空" });
  expect(rowValues(["IT", "abc"], COLUMNS, mapping)).toEqual({ problem: "MIN_SALARY 是数值列，请输入数字" });
});

test("a batch of rows becomes one INSERT ALL", () => {
  const cols = COLUMNS.slice(0, 3);
  expect(insertRows("HR", "JOBS", cols, [["O'K", "1", null]])).toBe("INSERT INTO HR.JOBS (JOB_ID, MIN_SALARY, START_DATE) VALUES ('O''K', 1, NULL)");
  expect(insertRows("HR", "JOBS", cols, [["A", null, "2005-01-31"], ["B", "2", "2005-01-31 13:45:00"]])).toBe(
    "INSERT ALL\n" +
      "  INTO HR.JOBS (JOB_ID, MIN_SALARY, START_DATE) VALUES ('A', NULL, DATE '2005-01-31')\n" +
      "  INTO HR.JOBS (JOB_ID, MIN_SALARY, START_DATE) VALUES ('B', 2, TIMESTAMP '2005-01-31 13:45:00')\n" +
      "SELECT 1 FROM DUAL",
  );
});

test("postgres, mysql and sqlite batch rows with multi-row VALUES", () => {
  const cols = [col("id", "INTEGER", false), col("name", "TEXT"), col("created_at", "DATETIME")];
  expect(insertRows("public", "items", cols, [["1", "A", "2026-01-01"], ["2", "B", null]], "postgres")).toBe(
    'INSERT INTO "public"."items" ("id", "name", "created_at") VALUES\n  (1, \'A\', \'2026-01-01\'),\n  (2, \'B\', NULL)',
  );
  expect(insertRows("app", "items", cols, [["1", "A", "2026-01-01"], ["2", "B", null]], "mysql")).toBe(
    "INSERT INTO `app`.`items` (`id`, `name`, `created_at`) VALUES\n  (1, 'A', '2026-01-01'),\n  (2, 'B', NULL)",
  );
  expect(insertRows("main", "items", cols, [["1", "A", "2026-01-01"], ["2", "B", null]], "sqlite")).toBe(
    'INSERT INTO "main"."items" ("id", "name", "created_at") VALUES\n  (1, \'A\', \'2026-01-01\'),\n  (2, \'B\', NULL)',
  );
});
