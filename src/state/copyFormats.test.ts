import { expect, test } from "nsh/test";
import { formatRows, sourceTable } from "./copyFormats";
import type { QueryColumn, Value } from "../types/database";

const columns: QueryColumn[] = [
  { name: "ID", dataType: "NUMBER(10)" },
  { name: "NAME", dataType: "VARCHAR2(50)" },
  { name: "CREATED", dataType: "DATE" },
] as QueryColumn[];
const rows: Value[][] = [
  [{ type: "int", value: 1 }, { type: "text", value: 'O\'Neil, "Jr"' }, { type: "text", value: "2024-01-02 03:04:05" }],
  [{ type: "int", value: 2 }, { type: "null" }, { type: "null" }],
];

test("CSV quotes what needs quoting and leaves NULL empty", () => {
  expect(formatRows("csv", columns, rows)).toBe('ID,NAME,CREATED\r\n1,"O\'Neil, ""Jr""",2024-01-02 03:04:05\r\n2,,');
});

test("JSON keeps numbers and nulls", () => {
  expect(JSON.parse(formatRows("json", columns, rows))).toEqual([
    { ID: 1, NAME: 'O\'Neil, "Jr"', CREATED: "2024-01-02 03:04:05" },
    { ID: 2, NAME: null, CREATED: null },
  ]);
});

test("INSERT writes Oracle literals for the table the query read", () => {
  expect(formatRows("insert", columns, rows, sourceTable("select * from app.tb_assets where 1=1")!)).toBe(
    [
      "INSERT INTO app.tb_assets (ID, NAME, CREATED) VALUES (1, 'O''Neil, \"Jr\"', TO_DATE('2024-01-02 03:04:05', 'YYYY-MM-DD HH24:MI:SS'));",
      "INSERT INTO app.tb_assets (ID, NAME, CREATED) VALUES (2, NULL, NULL);",
    ].join("\n"),
  );
});

test("Markdown escapes pipes", () => {
  const text = formatRows("markdown", [columns[1]], [[{ type: "text", value: "a|b" }]]);
  expect(text).toBe("| NAME |\n| --- |\n| a\\|b |");
});

test("INSERT adapts quoting, booleans, dates and bytes to postgres, mysql and sqlite", () => {
  const cols: QueryColumn[] = [
    { name: "id", dataType: "integer" },
    { name: "active", dataType: "boolean" },
    { name: "created_at", dataType: "timestamp" },
    { name: "raw_data", dataType: "bytea" },
  ];
  const r: Value[][] = [
    [{ type: "int", value: 7 }, { type: "bool", value: true }, { type: "text", value: "2026-01-01 00:00:00" }, { type: "bytes", value: [0xde, 0xad] }],
  ];
  expect(formatRows("insert", cols, r, "public.users", "postgres")).toBe(
    `INSERT INTO public.users ("id", "active", "created_at", "raw_data") VALUES (7, TRUE, '2026-01-01 00:00:00', E'\\\\xDEAD');`,
  );
  expect(formatRows("insert", cols, r, "`shop`.`users`", "mysql")).toBe(
    "INSERT INTO `shop`.`users` (`id`, `active`, `created_at`, `raw_data`) VALUES (7, TRUE, '2026-01-01 00:00:00', X'DEAD');",
  );
  expect(formatRows("insert", cols, r, "users", "sqlite")).toBe(
    `INSERT INTO users ("id", "active", "created_at", "raw_data") VALUES (7, 1, '2026-01-01 00:00:00', X'DEAD');`,
  );
  expect(formatRows("insert", cols, r, "[dbo].[users]", "mssql")).toBe(
    "INSERT INTO [dbo].[users] ([id], [active], [created_at], [raw_data]) VALUES (7, 1, '2026-01-01 00:00:00', 0xDEAD);",
  );
});

test("where-in formats single column with deduplication, NULL omission, escaping, and multi-column tuples", () => {
  const idCol: QueryColumn[] = [{ name: "ID", dataType: "NUMBER(10)" }];
  const idRows: Value[][] = [
    [{ type: "int", value: 101 }],
    [{ type: "int", value: 102 }],
    [{ type: "int", value: 101 }],
    [{ type: "null" }],
    [{ type: "int", value: 105 }],
  ];
  expect(formatRows("where-in", idCol, idRows)).toBe("IN (101, 102, 105)");

  const nameCol: QueryColumn[] = [{ name: "NAME", dataType: "VARCHAR2(50)" }];
  const nameRows: Value[][] = [
    [{ type: "text", value: "Alice" }],
    [{ type: "text", value: "O'Neil" }],
    [{ type: "text", value: "Alice" }],
  ];
  expect(formatRows("where-in", nameCol, nameRows, "T", "postgres")).toBe("IN ('Alice', 'O''Neil')");

  // All NULL values emit IS NULL rather than invalid IN ().
  expect(formatRows("where-in", idCol, [[{ type: "null" }], [{ type: "null" }]])).toBe("IS NULL");

  // Multi-column selection emits deduplicated SQL row-value tuples.
  const pairCols: QueryColumn[] = [
    { name: "DEPT_ID", dataType: "INT" },
    { name: "CODE", dataType: "VARCHAR(20)" },
  ];
  const pairRows: Value[][] = [
    [{ type: "int", value: 10 }, { type: "text", value: "A" }],
    [{ type: "int", value: 20 }, { type: "text", value: "B" }],
    [{ type: "int", value: 10 }, { type: "text", value: "A" }],
  ];
  expect(formatRows("where-in", pairCols, pairRows)).toBe("IN ((10, 'A'), (20, 'B'))");
});

test("update formats dialect-accurate UPDATE statements using PK or first column as WHERE guard", () => {
  const cols: (QueryColumn & { primaryKey?: boolean })[] = [
    { name: "id", dataType: "INTEGER", primaryKey: true },
    { name: "name", dataType: "VARCHAR(50)", primaryKey: false },
    { name: "active", dataType: "BOOLEAN", primaryKey: false },
  ];
  const rows: Value[][] = [
    [{ type: "int", value: 10 }, { type: "text", value: "Alice" }, { type: "bool", value: true }],
    [{ type: "null" }, { type: "text", value: "Bob" }, { type: "bool", value: false }],
  ];
  expect(formatRows("update", cols, rows, '"public"."users"', "postgres")).toBe(
    [
      'UPDATE "public"."users" SET "name" = \'Alice\', "active" = TRUE WHERE "id" = 10;',
      'UPDATE "public"."users" SET "name" = \'Bob\', "active" = FALSE WHERE "id" IS NULL;',
    ].join("\n"),
  );
  expect(formatRows("update", cols, [rows[0]], "[dbo].[users]", "mssql")).toBe(
    "UPDATE [dbo].[users] SET [name] = 'Alice', [active] = 1 WHERE [id] = 10;",
  );
  // Single column selection guards against bare table-wide UPDATE.
  expect(formatRows("update", [{ name: "status", dataType: "TEXT" }], [[{ type: "text", value: "OK" }]], "orders", "mysql")).toBe(
    "UPDATE orders SET `status` = 'OK' WHERE /* 请补充条件 */ 1 = 0;",
  );
});

test("MSSQL multi-column where-in avoids tuple IN syntax and sourceTable handles EXTRACT and 3-part names", () => {
  const pairCols: QueryColumn[] = [
    { name: "dept_id", dataType: "INT" },
    { name: "code", dataType: "VARCHAR(20)" },
  ];
  const pairRows: Value[][] = [
    [{ type: "int", value: 10 }, { type: "text", value: "A" }],
    [{ type: "int", value: 20 }, { type: "null" }],
  ];
  expect(formatRows("where-in", pairCols, pairRows, "[dbo].[t]", "mssql")).toBe(
    "([dept_id] = 10 AND [code] = 'A') OR ([dept_id] = 20 AND [code] IS NULL)",
  );

  expect(sourceTable("SELECT EXTRACT(YEAR FROM created_at), amount FROM dbo.orders")).toBe("dbo.orders");
  expect(sourceTable("SELECT * FROM [master].[dbo].[users]")).toBe("[master].[dbo].[users]");
  expect(sourceTable("SELECT * FROM #temp_orders")).toBe("#temp_orders");
});
