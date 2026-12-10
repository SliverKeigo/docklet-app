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
});
