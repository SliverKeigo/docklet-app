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
