import { expect, test } from "nsh/test";
import type { ColumnInfo } from "../types/database";
import { editCount, editStatements, keyId, missingValues, noEdits, typedLiteral, validateTyped } from "./edits";

const col = (name: string, dataType: string, more: Partial<ColumnInfo> = {}): ColumnInfo => ({
  name,
  dataType,
  nullable: true,
  primaryKey: false,
  defaultValue: null,
  ...more,
});
const COLUMNS = [
  col("ID", "NUMBER(6)", { primaryKey: true, nullable: false }),
  col("NAME", "VARCHAR2(20)", { nullable: false }),
  col("HIRED", "DATE"),
  col("NOTE", "VARCHAR2(100)"),
];

test("typed text becomes the column's literal", () => {
  expect(typedLiteral("12.5", "NUMBER(8,2)")).toBe("12.5");
  expect(typedLiteral("O'Brien", "VARCHAR2(20)")).toBe("'O''Brien'");
  expect(typedLiteral("2005-01-31", "DATE")).toBe("DATE '2005-01-31'");
  expect(typedLiteral("2005-01-31 13:45:00", "DATE")).toBe("TIMESTAMP '2005-01-31 13:45:00'");
  expect(typedLiteral(null, "DATE")).toBe("NULL");
  expect(validateTyped("abc", COLUMNS[0])).toBe("ID 是数值列，请输入数字");
  expect(validateTyped(null, COLUMNS[1])).toBe("NAME 不能为空");
  expect(validateTyped("31/01/2005", COLUMNS[2])).toContain("日期列");
  expect(validateTyped(null, COLUMNS[3])).toBeNull();
});

test("edits become DELETE, UPDATE and INSERT by primary key", () => {
  const edits = noEdits();
  const k100 = [{ type: "int" as const, value: 100 }];
  const k101 = [{ type: "text" as const, value: "101" }];
  edits.updates[keyId(k100)] = { key: k100, values: { NAME: "Steve", NOTE: null } };
  edits.updates[keyId(k101)] = { key: k101, values: { NAME: "gone anyway" } };
  edits.deletes[keyId(k101)] = k101;
  edits.inserts.push({ ID: "300", NAME: "New", HIRED: "2024-05-01", NOTE: null });
  expect(editStatements("HR", "EMPLOYEES", COLUMNS, edits).map((s) => s.sql)).toEqual([
    "DELETE FROM HR.EMPLOYEES WHERE ID = 101",
    "UPDATE HR.EMPLOYEES SET NAME = 'Steve', NOTE = NULL WHERE ID = 100",
    "INSERT INTO HR.EMPLOYEES (ID, NAME, HIRED) VALUES (300, 'New', DATE '2024-05-01')",
  ]);
  expect(editCount(edits)).toEqual({ updated: 1, inserted: 1, deleted: 1, total: 3 });
});

test("a new row lists the values it still needs", () => {
  expect(missingValues({ ID: "1" }, COLUMNS)).toEqual(["NAME"]);
  expect(missingValues({ ID: "1", NAME: "x" }, COLUMNS)).toEqual([]);
});

test("non-oracle dialects quote identifiers and format dates/booleans properly", () => {
  const cols = [
    col("id", "INTEGER", { primaryKey: true, nullable: false }),
    col("active", "boolean", { nullable: false }),
    col("created_at", "timestamp", { nullable: true }),
  ];
  const edits = noEdits();
  const k1 = [{ type: "int" as const, value: 1 }];
  edits.deletes[keyId(k1)] = k1;
  edits.inserts.push({ id: "2", active: "1", created_at: "2026-05-01 10:00:00" });
  expect(editStatements("public", "items", cols, edits, "postgres").map((s) => s.sql)).toEqual([
    'DELETE FROM "public"."items" WHERE "id" = 1',
    'INSERT INTO "public"."items" ("id", "active", "created_at") VALUES (2, TRUE, \'2026-05-01 10:00:00\')',
  ]);
  expect(editStatements("shop", "items", cols, edits, "mysql").map((s) => s.sql)).toEqual([
    "DELETE FROM `shop`.`items` WHERE `id` = 1",
    "INSERT INTO `shop`.`items` (`id`, `active`, `created_at`) VALUES (2, '1', '2026-05-01 10:00:00')",
  ]);
  expect(editStatements("main", "items", cols, edits, "sqlite").map((s) => s.sql)).toEqual([
    'DELETE FROM "main"."items" WHERE "id" = 1',
    'INSERT INTO "main"."items" ("id", "active", "created_at") VALUES (2, \'1\', \'2026-05-01 10:00:00\')',
  ]);
});

test("validateTyped and typedLiteral accept MSSQL TIME and RFC3339 DATETIMEOFFSET values", () => {
  const timeCol = col("open_at", "TIME");
  const dtoCol = col("recorded_at", "DATETIMEOFFSET");
  expect(validateTyped("15:04:05", timeCol)).toBeNull();
  expect(validateTyped("15:04:05.123", timeCol)).toBeNull();
  expect(validateTyped("2026-12-12T09:30:45+08:00", dtoCol)).toBeNull();
  expect(validateTyped("2026-12-12T09:30:45Z", dtoCol)).toBeNull();
  expect(typedLiteral("15:04:05", "TIME", "mssql")).toBe("'15:04:05'");
  expect(typedLiteral("2026-12-12T09:30:45+08:00", "DATETIMEOFFSET", "mssql")).toBe("'2026-12-12T09:30:45+08:00'");
});
