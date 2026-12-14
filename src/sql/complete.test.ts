import { expect, test } from "nsh/test";
import type { ColumnInfo } from "../types/database";
import { type Catalog, completions, joinConditionAt, qualifierAt, referencedTables, resolveDefinitionTarget } from "./complete";

const column = (name: string, dataType: string, primaryKey = false): ColumnInfo => ({
  name,
  dataType,
  nullable: !primaryKey,
  defaultValue: null,
  primaryKey,
});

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
      ? [column("EMPLOYEE_ID", "NUMBER(6)", true), column("LAST_NAME", "VARCHAR2(25)"), column("DEPARTMENT_ID", "NUMBER(4)")]
      : schema === "HR" && table === "DEPARTMENTS"
        ? [column("DEPARTMENT_ID", "NUMBER(4)", true), column("DEPARTMENT_NAME", "VARCHAR2(30)")]
        : [column("ORDER_ID", "NUMBER(12)", true), column("EMPLOYEE_ID", "NUMBER(6)"), column("TOTAL", "NUMBER(10,2)")],
};

const pgCatalog: Catalog = {
  defaultSchema: "public",
  schemas: ["public", "billing"],
  tables: [
    { schema: "public", name: "users", view: false },
    { schema: "public", name: "orders", view: false },
    { schema: "billing", name: "invoices", view: false },
  ],
  columns: (schema, table) =>
    schema === "public" && table === "users"
      ? [column("id", "BIGINT", true), column("email", "TEXT"), column("full_name", "TEXT")]
      : schema === "public" && table === "orders"
        ? [column("id", "BIGINT", true), column("user_id", "BIGINT"), column("amount", "NUMERIC(10,2)")]
        : [column("id", "BIGINT", true), column("order_id", "BIGINT"), column("paid_at", "TIMESTAMP")],
};

const labels = (sql: string, offset = sql.length, cat = catalog) => completions(sql, offset, cat).map((c) => c.label);

test("tables come after FROM and JOIN, schema-qualified outside the default schema", () => {
  const items = completions("SELECT * FROM ", 14, catalog);
  expect(items.map((i) => i.label)).toEqual(["EMPLOYEES", "DEPARTMENTS", "ORDERS", "HR", "SALES"]);
  expect(items.find((i) => i.label === "ORDERS")!.insertText).toBe("SALES.ORDERS");
  expect(labels("SELECT * FROM hr.employees e JOIN dep")).toContain("DEPARTMENTS");
});

test("after a dot: an alias's columns, or a schema's tables", () => {
  expect(labels("SELECT e. FROM hr.employees e", 9)).toEqual(["EMPLOYEE_ID", "LAST_NAME", "DEPARTMENT_ID"]);
  expect(labels("SELECT * FROM sales.")).toEqual(["ORDERS"]);
  expect(labels("SELECT employees.la FROM employees", 19)).toEqual(["EMPLOYEE_ID", "LAST_NAME", "DEPARTMENT_ID"]);
});

test("elsewhere: the named tables' columns first, then keywords", () => {
  const items = labels("SELECT  FROM employees e JOIN departments d ON 1 = 1", 7);
  expect(items.slice(0, 4)).toEqual(["EMPLOYEE_ID", "LAST_NAME", "DEPARTMENT_ID", "DEPARTMENT_NAME"]);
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
  expect(items).not.toContain("DEPARTMENT_NAME");
  expect(labels("SELECT * FROM employees; ")).not.toContain("LAST_NAME");
});

test("every table of a FROM list, with its alias", () => {
  const refs = referencedTables("SELECT * FROM employees e, hr.departments d WHERE e.x = d.y", catalog);
  expect(refs.map((r) => `${r.table.name}:${r.alias}`)).toEqual(["EMPLOYEES:e", "DEPARTMENTS:d"]);
  expect(labels("SELECT d. FROM employees e, departments d", 9)).toEqual(["DEPARTMENT_ID", "DEPARTMENT_NAME"]);
});

test("INSERT INTO t ( offers t's columns and excludes already-written columns", () => {
  expect(labels("INSERT INTO employees (")).toEqual(["EMPLOYEE_ID", "LAST_NAME", "DEPARTMENT_ID"]);
  expect(labels("INSERT INTO employees (EMPLOYEE_ID, ")).toEqual(["LAST_NAME", "DEPARTMENT_ID"]);
  expect(labels('INSERT INTO "public"."users" ("id", ', undefined, pgCatalog)).toEqual(["email", "full_name"]);
  expect(labels("INSERT INTO `orders` (`id`, `user_id`, ", undefined, pgCatalog)).toEqual(["amount"]);
});

test("JOIN ON recommends explicit foreign keys and falls back to PK / matching *_id heuristics", () => {
  const items = completions("SELECT * FROM employees e JOIN departments d ON ", 48, withKeys);
  expect(items[0].label).toBe("d.DEPARTMENT_ID = e.DEPARTMENT_ID");
  expect(items[0].detail).toBe("外键 EMP_DEPT_FK");
  const reverse = completions("SELECT * FROM departments d JOIN employees e ON ", 48, withKeys);
  expect(reverse[0].label).toBe("e.DEPARTMENT_ID = d.DEPARTMENT_ID");

  // No FK metadata in pgCatalog: infers `o.user_id = u.id` and `i.order_id = o.id`!
  const pgJoin = completions("SELECT * FROM users u JOIN orders o ON ", 39, pgCatalog);
  expect(pgJoin[0].label).toBe("o.user_id = u.id");
  const pgRev = completions("SELECT * FROM orders o JOIN users u ON ", 39, pgCatalog);
  expect(pgRev[0].label).toBe("u.id = o.user_id");
  expect(joinConditionAt("SELECT * FROM users u JOIN orders o ON ", 39)).toBe(true);
});

test("WITH CTE names and inferred/explicit CTE columns complete cleanly", () => {
  const sql = `
    WITH active_emps AS (
      SELECT e.employee_id, e.last_name AS emp_name, COUNT(*) total_cnt
      FROM employees e
    ),
    dept_rollup (dept_id, headcount) AS (
      SELECT department_id, COUNT(*) FROM employees GROUP BY department_id
    )
    SELECT ae. FROM active_emps ae JOIN dept_rollup dr ON ae.employee_id = dr.dept_id
  `;
  expect(labels(sql, sql.indexOf("ae.") + 3)).toEqual(["employee_id", "emp_name", "total_cnt"]);
  expect(labels(sql, sql.indexOf("dr.") + 3)).toEqual(["dept_id", "headcount"]);

  // CTE names appear first after FROM
  const fromSql = "WITH top_orders AS (SELECT id, amount FROM orders) SELECT * FROM ";
  const fromItems = completions(fromSql, fromSql.length, pgCatalog);
  expect(fromItems[0].label).toBe("top_orders");
  expect(fromItems[0].detail).toBe("CTE 临时结果集");

  // CTE with SELECT * expands columns from its source table
  const starCte = "WITH all_users AS (SELECT * FROM users) SELECT u. FROM all_users u";
  expect(labels(starCte, starCte.indexOf("u.") + 2, pgCatalog)).toEqual(["id", "email", "full_name"]);
});

test("derived subquery aliases in FROM / JOIN resolve their projected columns", () => {
  const sql = "SELECT sub. FROM (SELECT o.user_id, SUM(o.amount) AS total_spent FROM orders o GROUP BY o.user_id) sub";
  expect(labels(sql, sql.indexOf("sub.") + 4, pgCatalog)).toEqual(["user_id", "total_spent"]);

  const joinedSub = "SELECT * FROM users u JOIN (SELECT user_id, amount FROM orders) latest ON latest.";
  expect(labels(joinedSub, joinedSub.length, pgCatalog)).toEqual(["user_id", "amount"]);
});

test("quoted identifiers across PostgreSQL, MySQL, Oracle, and SQLite work after dot and in FROM", () => {
  expect(labels('SELECT "u". FROM "public"."users" "u"', 11, pgCatalog)).toEqual(["id", "email", "full_name"]);
  expect(labels("SELECT `o`. FROM `orders` `o`", 11, pgCatalog)).toEqual(["id", "user_id", "amount"]);
  expect(qualifierAt('SELECT "u".em FROM users "u"', 13)).toBe("U");
});

test("WHERE / GROUP BY / ORDER BY prioritize in-scope columns above keywords", () => {
  const sql = "SELECT * FROM orders o WHERE ";
  const items = completions(sql, sql.length, pgCatalog);
  expect(items.slice(0, 3).map((i) => i.label)).toEqual(["id", "user_id", "amount"]);
  expect(items[0].sortText!.startsWith("00")).toBe(true);

  const obSql = "SELECT * FROM users u ORDER BY ";
  const obItems = completions(obSql, obSql.length, pgCatalog);
  expect(obItems.slice(0, 3).map((i) => i.label)).toEqual(["id", "email", "full_name"]);
});

test("sequences, functions and stored code are offered", () => {
  const items = completions("SELECT  FROM dual", 7, withKeys);
  expect(items.find((i) => i.label === "BONUS")!.insertText).toBe("BONUS(");
  expect(items.find((i) => i.label === "CLOSE_ORDER")!.insertText).toBe("SALES.CLOSE_ORDER");
  expect(completions("SELECT employees_seq. FROM dual", 21, withKeys).map((i) => i.label)).toEqual(["NEXTVAL", "CURRVAL"]);
  expect(completions("BEGIN sales.", 12, withKeys).map((i) => i.label)).toEqual(["ORDERS", "CLOSE_ORDER"]);
});

test("fuzz/property: completions never throws on arbitrary partial SQL, comments, strings, or out-of-range offsets and stays < 5ms", () => {
  const samples = [
    "",
    "WITH broken AS (SELECT",
    "SELECT (((( FROM ((SELECT * FROM users",
    "/* unclosed comment SELECT * FROM ",
    "SELECT 'unclosed string FROM users u WHERE u.",
    "WITH a AS (SELECT id FROM users), b AS (SELECT a.id, o.amount FROM a JOIN orders o ON a.id = o.user_id) SELECT b. FROM b WHERE ",
    "INSERT INTO users (id, email, full_name, ",
    "SELECT * FROM (SELECT * FROM (SELECT id AS deep_id FROM users) t1) t2 WHERE t2.",
  ];
  const t0 = Date.now();
  let calls = 0;
  for (const sql of samples) {
    for (let off = -2; off <= sql.length + 2; off += Math.max(1, Math.floor(sql.length / 8))) {
      const list = completions(sql, off, pgCatalog);
      expect(Array.isArray(list)).toBe(true);
      calls++;
    }
  }
  const avgMs = (Date.now() - t0) / Math.max(1, calls);
  expect(avgMs).toBeLessThan(5);
});

test("resolveDefinitionTarget locates tables, views, schema-qualified names, and routines for Cmd+Click/F12", () => {
  const cat: Catalog = {
    defaultSchema: "HR",
    schemas: ["HR", "SALES"],
    tables: [
      { schema: "HR", name: "EMPLOYEES", view: false },
      { schema: "SALES", name: "ORDERS", view: false },
      { schema: "HR", name: "EMP_VIEW", view: true },
    ],
    columns: () => [],
    routines: [{ schema: "HR", kind: "PROCEDURE", name: "SYNC_PAYROLL" }],
  };
  const sql = "SELECT * FROM HR.EMPLOYEES e JOIN [SALES].[ORDERS] o ON e.id = o.emp_id; CALL SYNC_PAYROLL();";
  expect(resolveDefinitionTarget(sql, sql.indexOf("EMPLOYEES") + 2, cat)).toEqual({
    kind: "table",
    schema: "HR",
    name: "EMPLOYEES",
    view: false,
  });
  expect(resolveDefinitionTarget(sql, sql.indexOf("ORDERS") + 1, cat)).toEqual({
    kind: "table",
    schema: "SALES",
    name: "ORDERS",
    view: false,
  });
  expect(resolveDefinitionTarget(sql, sql.indexOf("SYNC_PAYROLL") + 3, cat)).toEqual({
    kind: "routine",
    schema: "HR",
    routineKind: "PROCEDURE",
    name: "SYNC_PAYROLL",
  });
  // Inside comments or strings returns null.
  expect(resolveDefinitionTarget("-- EMPLOYEES\nSELECT 'ORDERS'", 5, cat)).toBeNull();
  expect(resolveDefinitionTarget("-- EMPLOYEES\nSELECT 'ORDERS'", 22, cat)).toBeNull();
});

test("resolveDefinitionTarget and completions handle quoted spaces, CJK, CTE shadowing, and MSSQL brackets", () => {
  const cat: Catalog = {
    defaultSchema: "dbo",
    schemas: ["dbo", "public"],
    tables: [
      { schema: "dbo", name: "Order Details", view: false },
      { schema: "dbo", name: "订单表", view: false },
      { schema: "dbo", name: "users", view: false },
      { schema: "dbo", name: "orders", view: false },
    ],
    columns: (_s, t) =>
      t === "users"
        ? [
            { name: "id", dataType: "INT", nullable: false, primaryKey: true, defaultValue: null, comment: null },
            { name: "orders", dataType: "INT", nullable: true, primaryKey: false, defaultValue: null, comment: null },
          ]
        : [{ name: "order_id", dataType: "INT", nullable: false, primaryKey: true, defaultValue: null, comment: null }],
  };

  // Bracket-quoted name with spaces
  const q1 = "SELECT * FROM [dbo].[Order Details]";
  expect(resolveDefinitionTarget(q1, q1.indexOf("Order") + 2, cat)).toEqual({
    kind: "table",
    schema: "dbo",
    name: "Order Details",
    view: false,
  });

  // CJK identifier
  const q2 = "SELECT * FROM 订单表";
  expect(resolveDefinitionTarget(q2, q2.indexOf("订单表") + 1, cat)).toEqual({
    kind: "table",
    schema: "dbo",
    name: "订单表",
    view: false,
  });

  // CTE shadowing a physical table does not jump to physical table
  const q3 = "WITH orders AS (SELECT 1 id) SELECT * FROM orders";
  expect(resolveDefinitionTarget(q3, q3.lastIndexOf("orders") + 1, cat)).toBeNull();

  // Column named `orders` on table `users` does not jump to table `orders`
  const q4 = "SELECT orders FROM users";
  expect(resolveDefinitionTarget(q4, q4.indexOf("orders") + 1, cat)).toBeNull();

  // MSSQL bracket typing `[dbo].[` and quoted subquery alias completions
  const q5 = "SELECT * FROM [dbo].[";
  expect(completions(q5, q5.length, cat).some((c) => c.label === "Order Details")).toBe(true);
  const q6 = 'SELECT "sub". FROM (SELECT id FROM users) "sub"';
  expect(completions(q6, q6.indexOf('"sub".') + 6, cat).some((c) => c.label === "id")).toBe(true);
});
