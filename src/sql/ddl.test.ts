import { expect, test } from "nsh/test";
import { addColumnSql, changeSql, columnDefinition, createTableSql, createTableStatements, draftOf, emptyDraft, identifier, structureSql, validateDraft } from "./ddl";

test("identifiers are upper-cased when bare, quoted when reserved or unusual", () => {
  expect(identifier("middle_name")).toBe("MIDDLE_NAME");
  expect(identifier("date")).toBe('"DATE"');
  expect(identifier("Mixed Case")).toBe('"Mixed Case"');
  expect(identifier("备注")).toBe('"备注"');
});

test("column definitions carry type, default and NOT NULL", () => {
  expect(columnDefinition({ ...emptyDraft(), name: "nick", length: "40" })).toBe("NICK VARCHAR2(40)");
  expect(
    columnDefinition({ ...emptyDraft(), name: "price", type: "NUMBER", precision: "8", scale: "2", nullable: false, defaultValue: "0" }),
  ).toBe("PRICE NUMBER(8,2) DEFAULT 0 NOT NULL");
  expect(columnDefinition({ ...emptyDraft(), name: "at", type: "TIMESTAMP", precision: "" })).toBe("AT TIMESTAMP");
});

test("several drafts become one ALTER TABLE", () => {
  const a = { ...emptyDraft(), name: "a", type: "DATE" };
  const b = { ...emptyDraft(), name: "b", type: "INTEGER" };
  expect(addColumnSql("HR", "EMPLOYEES", [a])).toBe("ALTER TABLE HR.EMPLOYEES ADD (A DATE);");
  expect(addColumnSql("HR", "EMPLOYEES", [a, b])).toBe("ALTER TABLE HR.EMPLOYEES ADD (\n  A DATE,\n  B INTEGER\n);");
});

test("CREATE TABLE lists columns and the primary key", () => {
  expect(
    createTableSql("HR", "JOBS", [
      { name: "JOB_ID", dataType: "VARCHAR2(10)", nullable: false, primaryKey: true, defaultValue: null },
      { name: "MIN_SALARY", dataType: "NUMBER(6)", nullable: true, primaryKey: false, defaultValue: null },
    ]),
  ).toBe("CREATE TABLE HR.JOBS (\n  JOB_ID VARCHAR2(10) NOT NULL,\n  MIN_SALARY NUMBER(6),\n  PRIMARY KEY (JOB_ID)\n);");
});

test("validation catches missing, duplicate and out-of-range values", () => {
  expect(validateDraft(emptyDraft(), []).errors.name).toBe("请输入列名");
  expect(validateDraft({ ...emptyDraft(), name: "email" }, ["EMAIL"]).errors.name).toBe("已存在同名列");
  expect(validateDraft({ ...emptyDraft(), name: "x", length: "5000" }, []).errors.length).toBe("长度应为 1–4000");
  expect(validateDraft({ ...emptyDraft(), name: "x", type: "NUMBER", scale: "2" }, []).errors.scale).toBe("填写小数位前请先填写精度");
  const notNull = validateDraft({ ...emptyDraft(), name: "x", nullable: false }, []);
  expect(Object.keys(notNull.errors).length).toBe(0);
  expect(notNull.warnings.length).toBe(1);
});

const col = (name: string, dataType: string, nullable = true, defaultValue: string | null = null) =>
  ({ name, dataType, nullable, primaryKey: false, defaultValue });

test("a column's type splits into the form's parts, unknown types kept whole", () => {
  expect(draftOf(col("A", "VARCHAR2(40 BYTE)")).length).toBe("40");
  const n = draftOf(col("B", "NUMBER(8,2)"));
  expect([n.type, n.precision, n.scale]).toEqual(["NUMBER", "8", "2"]);
  expect(draftOf(col("C", "TIMESTAMP(6) WITH TIME ZONE")).type).toBe("TIMESTAMP(6) WITH TIME ZONE");
});

test("a modification writes only what changed; rename comes first", () => {
  const original = col("NICK", "VARCHAR2(40)", true, "'x'");
  expect(changeSql("HR", "T", { kind: "modify", original, column: { ...draftOf(original), length: "80" } })).toEqual([
    "ALTER TABLE HR.T MODIFY (NICK VARCHAR2(80));",
  ]);
  expect(
    changeSql("HR", "T", { kind: "modify", original, column: { ...draftOf(original), name: "alias", nullable: false, defaultValue: "" } }),
  ).toEqual(["ALTER TABLE HR.T RENAME COLUMN NICK TO ALIAS;", "ALTER TABLE HR.T MODIFY (ALIAS DEFAULT NULL NOT NULL);"]);
  expect(changeSql("HR", "T", { kind: "modify", original, column: draftOf(original) })).toEqual([]);
});

test("changes apply modifications, then additions, then drops", () => {
  const sql = structureSql("HR", "T", [
    { kind: "drop", original: col("OLD", "DATE") },
    { kind: "add", column: { ...emptyDraft(), name: "fresh", type: "DATE" } },
  ]);
  expect(sql).toEqual(["ALTER TABLE HR.T ADD (FRESH DATE);", "ALTER TABLE HR.T DROP COLUMN OLD;"]);
});

test("postgres, mysql and sqlite emit dialect-specific ALTER TABLE DDL", () => {
  const pgCol = col("email", "VARCHAR(100)", true, null);
  expect(
    changeSql("public", "users", { kind: "modify", original: pgCol, column: { ...draftOf(pgCol, "postgres"), name: "contact_email", length: "255", nullable: false, defaultValue: "''", comment: "邮箱" } }, "postgres"),
  ).toEqual([
    'ALTER TABLE "public"."users" RENAME COLUMN "email" TO "contact_email";',
    'ALTER TABLE "public"."users" ALTER COLUMN "contact_email" TYPE VARCHAR(255);',
    'ALTER TABLE "public"."users" ALTER COLUMN "contact_email" SET DEFAULT \'\';',
    'ALTER TABLE "public"."users" ALTER COLUMN "contact_email" SET NOT NULL;',
    'COMMENT ON COLUMN "public"."users"."contact_email" IS \'邮箱\';',
  ]);

  const myCol = col("title", "VARCHAR(50)", true, null);
  expect(
    changeSql("app", "posts", { kind: "modify", original: myCol, column: { ...draftOf(myCol, "mysql"), length: "200", nullable: false, comment: "标题" } }, "mysql"),
  ).toEqual(["ALTER TABLE `app`.`posts` MODIFY COLUMN `title` VARCHAR(200) NOT NULL COMMENT '标题';"]);

  expect(
    changeSql("main", "notes", { kind: "add", column: { ...emptyDraft("sqlite"), name: "body", type: "TEXT" } }, "sqlite"),
  ).toEqual(['ALTER TABLE "main"."notes" ADD COLUMN "body" TEXT;']);
});

test("createTableStatements builds dialect-accurate CREATE TABLE and comments", () => {
  const pgCols = [
    { ...emptyDraft("postgres"), name: "id", type: "BIGINT", nullable: false, primaryKey: true, comment: "主键" },
    { ...emptyDraft("postgres"), name: "title", type: "VARCHAR", length: "120", nullable: false, primaryKey: false, comment: "" },
  ];
  expect(createTableStatements("public", "articles", pgCols, "文章表", "postgres")).toEqual([
    'CREATE TABLE "public"."articles" (\n  "id" BIGINT NOT NULL,\n  "title" VARCHAR(120) NOT NULL,\n  PRIMARY KEY ("id")\n);',
    'COMMENT ON TABLE "public"."articles" IS \'文章表\';',
    'COMMENT ON COLUMN "public"."articles"."id" IS \'主键\';',
  ]);
  const myCols = [
    { ...emptyDraft("mysql"), name: "id", type: "BIGINT", nullable: false, primaryKey: true, comment: "主键" },
  ];
  expect(createTableStatements("app", "articles", myCols, "文章表", "mysql")).toEqual([
    "CREATE TABLE `app`.`articles` (\n  `id` BIGINT NOT NULL COMMENT '主键',\n  PRIMARY KEY (`id`)\n) COMMENT = '文章表';",
  ]);
  const msCols = [
    { ...emptyDraft("mssql"), name: "id", type: "BIGINT", nullable: false, primaryKey: true, comment: "主键" },
    { ...emptyDraft("mssql"), name: "title", type: "NVARCHAR", length: "120", nullable: false, primaryKey: false, comment: "" },
  ];
  expect(createTableStatements("dbo", "articles", msCols, "文章表", "mssql")).toEqual([
    "CREATE TABLE [dbo].[articles] (\n  [id] BIGINT NOT NULL,\n  [title] NVARCHAR(120) NOT NULL,\n  PRIMARY KEY ([id])\n);",
    "EXEC sp_addextendedproperty N'MS_Description', N'文章表', N'SCHEMA', N'dbo', N'TABLE', N'articles';",
    "EXEC sp_addextendedproperty N'MS_Description', N'主键', N'SCHEMA', N'dbo', N'TABLE', N'articles', N'COLUMN', N'id';",
  ]);
  expect(
    changeSql("dbo", "articles", { kind: "add", column: { ...emptyDraft("mssql"), name: "note", type: "NVARCHAR", length: "200" } }, "mssql"),
  ).toEqual(["ALTER TABLE [dbo].[articles] ADD [note] NVARCHAR(200);"]);
});
