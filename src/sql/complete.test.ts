import { expect, test } from "nsh/test";
import type { ColumnInfo } from "../types/database";
import { type Catalog, completions, referencedTables } from "./complete";

const column = (name: string, dataType: string): ColumnInfo => ({ name, dataType, nullable: true, defaultValue: null, primaryKey: false });

const catalog: Catalog = {
  defaultSchema: "HR",
  schemas: ["HR", "SALES"],
  tables: [
    { schema: "HR", name: "EMPLOYEES", view: false },
    { schema: "HR", name: "DEPARTMENTS", view: false },
    { schema: "SALES", name: "ORDERS", view: false },
  ],
  columns: (schema, table) =>
    schema === "HR" && table === "EMPLOYEES"
      ? [column("EMPLOYEE_ID", "NUMBER(6)"), column("LAST_NAME", "VARCHAR2(25)")]
      : schema === "HR" && table === "DEPARTMENTS"
        ? [column("DEPARTMENT_ID", "NUMBER(4)")]
        : [column("ORDER_ID", "NUMBER(12)")],
};

const labels = (sql: string, offset = sql.length) => completions(sql, offset, catalog).map((c) => c.label);

test("tables come after FROM and JOIN, schema-qualified outside the default schema", () => {
  const items = completions("SELECT * FROM ", 14, catalog);
  expect(items.map((i) => i.label)).toEqual(["EMPLOYEES", "DEPARTMENTS", "ORDERS", "HR", "SALES"]);
  expect(items.find((i) => i.label === "ORDERS")!.insertText).toBe("SALES.ORDERS");
  expect(labels("SELECT * FROM hr.employees e JOIN dep")).toContain("DEPARTMENTS");
});

test("after a dot: an alias's columns, or a schema's tables", () => {
  expect(labels("SELECT e. FROM hr.employees e", 9)).toEqual(["EMPLOYEE_ID", "LAST_NAME"]);
  expect(labels("SELECT * FROM sales.")).toEqual(["ORDERS"]);
  expect(labels("SELECT employees.la FROM employees", 19)).toEqual(["EMPLOYEE_ID", "LAST_NAME"]);
});

test("elsewhere: the named tables' columns first, then keywords", () => {
  const items = labels("SELECT  FROM employees e JOIN departments d ON 1 = 1", 7);
  expect(items.slice(0, 3)).toEqual(["EMPLOYEE_ID", "LAST_NAME", "DEPARTMENT_ID"]);
  expect(items).toContain("WHERE");
  expect(items).toContain("NVL");
});

test("aliases, and keywords that are not aliases", () => {
  const refs = referencedTables("SELECT * FROM employees WHERE 1 = 1 -- FROM orders o", catalog);
  expect(refs.map((r) => `${r.table.name}:${r.alias}`)).toEqual(["EMPLOYEES:EMPLOYEES"]);
});

const withKeys: Catalog = {
  ...catalog,
  foreignKeys: (schema, table) =>
    schema === "HR" && table === "EMPLOYEES"
      ? [{ name: "EMP_DEPT_FK", kind: "foreignKey", columns: ["DEPARTMENT_ID"], enabled: true, validated: true, generatedName: false, condition: null, references: { schema: "HR", table: "DEPARTMENTS", columns: ["DEPARTMENT_ID"], onDelete: "NO ACTION" } }]
      : [],
  routines: [
    { schema: "HR", kind: "SEQUENCE", name: "EMPLOYEES_SEQ" },
    { schema: "HR", kind: "FUNCTION", name: "BONUS" },
    { schema: "SALES", kind: "PROCEDURE", name: "CLOSE_ORDER" },
  ],
};

test("only the statement at the caret counts", () => {
  const sql = "SELECT * FROM departments;\nSELECT  FROM employees";
  const items = labels(sql, sql.indexOf("SELECT  ") + 7);
  expect(items).toContain("LAST_NAME");
  expect(items).not.toContain("DEPARTMENT_ID");
  // After a statement's `;`, a new one starts: nothing named yet.
  expect(labels("SELECT * FROM employees; ")).not.toContain("LAST_NAME");
});

test("every table of a FROM list, with its alias", () => {
  const refs = referencedTables("SELECT * FROM employees e, hr.departments d WHERE e.x = d.y", catalog);
  expect(refs.map((r) => `${r.table.name}:${r.alias}`)).toEqual(["EMPLOYEES:e", "DEPARTMENTS:d"]);
  expect(labels("SELECT d. FROM employees e, departments d", 9)).toEqual(["DEPARTMENT_ID"]);
});

test("INSERT INTO t ( offers t's columns", () => {
  expect(labels("INSERT INTO employees (EMPLOYEE_ID, ")).toEqual(["EMPLOYEE_ID", "LAST_NAME"]);
});

test("a join's condition comes from the foreign key between the tables", () => {
  const items = completions("SELECT * FROM employees e JOIN departments d ON ", 48, withKeys);
  expect(items[0].label).toBe("d.DEPARTMENT_ID = e.DEPARTMENT_ID");
  expect(items[0].detail).toBe("外键 EMP_DEPT_FK");
  const reverse = completions("SELECT * FROM departments d JOIN employees e ON ", 48, withKeys);
  expect(reverse[0].label).toBe("e.DEPARTMENT_ID = d.DEPARTMENT_ID");
});

test("sequences, functions and stored code are offered", () => {
  const items = completions("SELECT  FROM dual", 7, withKeys);
  expect(items.find((i) => i.label === "BONUS")!.insertText).toBe("BONUS(");
  expect(items.find((i) => i.label === "CLOSE_ORDER")!.insertText).toBe("SALES.CLOSE_ORDER");
  expect(completions("SELECT employees_seq. FROM dual", 21, withKeys).map((i) => i.label)).toEqual(["NEXTVAL", "CURRVAL"]);
  expect(completions("BEGIN sales.", 12, withKeys).map((i) => i.label)).toEqual(["ORDERS", "CLOSE_ORDER"]);
});
