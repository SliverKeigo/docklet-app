import { expect, test } from "nsh/test";
import { highlight, tokenize } from "./highlight";

const kinds = (sql: string) =>
  tokenize(sql)
    .filter((t) => t.kind !== "punctuation")
    .map((t) => `${t.kind}:${sql.slice(t.start, t.end)}`);

test("classifies keywords, functions, types, literals and names", () => {
  expect(kinds("SELECT count(*), nvl(name, 'n/a') FROM hr.employees WHERE id = :id AND salary > 1.5e3")).toEqual([
    "keyword:SELECT",
    "function:count",
    "operator:*",
    "function:nvl",
    "identifier:name",
    "string:'n/a'",
    "keyword:FROM",
    "identifier:hr",
    "identifier:employees",
    "keyword:WHERE",
    "identifier:id",
    "operator:=",
    "bind::id",
    "keyword:AND",
    "identifier:salary",
    "operator:>",
    "number:1.5e3",
  ]);
});

test("a keyword after a dot is a name, and a function needs its parenthesis", () => {
  expect(kinds("select t.date, count from t")).toEqual([
    "keyword:select",
    "identifier:t",
    "identifier:date",
    "identifier:count",
    "keyword:from",
    "identifier:t",
  ]);
});

test("comments, escaped quotes and quoted identifiers", () => {
  expect(kinds(`-- note\nselect 'it''s', "Mixed Case" /* x */ from dual`)).toEqual([
    "comment:-- note",
    "keyword:select",
    "string:'it''s'",
    `quoted:"Mixed Case"`,
    "comment:/* x */",
    "keyword:from",
    "identifier:dual",
  ]);
});

test("decorations are split per line for multi-line comments", () => {
  const decorations = highlight("/* a\nb */ select 1");
  expect(decorations[0].range).toEqual({ start: { line: 0, column: 0 }, end: { line: 0, column: 4 } });
  expect(decorations[1].range).toEqual({ start: { line: 1, column: 0 }, end: { line: 1, column: 4 } });
  expect(decorations[2].range).toEqual({ start: { line: 1, column: 5 }, end: { line: 1, column: 11 } });
});

test("tables and columns the connection knows are coloured as such", () => {
  const sql = 'select e.salary, "Mixed" from hr.employees e where nope = 1';
  const names = { tables: new Set(["EMPLOYEES", "HR"]), columns: new Set(["SALARY", "Mixed"]) };
  const classOf = (word: string) => {
    const start = sql.indexOf(word);
    return highlight(sql, names).find((d) => d.range.start.column === start)?.class;
  };
  expect(classOf("employees")).toBe("text-code-table font-medium");
  expect(classOf("hr.")).toBe("text-code-table font-medium");
  expect(classOf("salary")).toBe("text-code-column");
  expect(classOf('"Mixed"')).toBe("text-code-column");
  expect(classOf("nope")).toBeUndefined();
});
