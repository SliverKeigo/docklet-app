import { expect, test } from "nsh/test";
import {
  addConstraintSql,
  columnCommentSql,
  constraintErrors,
  createIndexSql,
  dropConstraintSql,
  dropIndexSql,
  dropTriggerSql,
  gatherStatsSql,
  rebuildIndexSql,
  renameTableSql,
  sizeText,
  tableCommentSql,
  truncateTableSql,
} from "./objects";

test("an index names its keys, descending ones marked", () => {
  expect(createIndexSql("hr", "employees", { name: "idx_emp_name", unique: false, bitmap: false, columns: [{ name: "last_name", descending: false }, { name: "hire_date", descending: true }] })).toBe(
    "CREATE INDEX HR.IDX_EMP_NAME ON HR.EMPLOYEES (LAST_NAME, HIRE_DATE DESC);",
  );
  expect(createIndexSql("HR", "T", { name: "u", unique: true, bitmap: false, columns: [{ name: "Mixed Case", descending: false }] })).toBe(
    'CREATE UNIQUE INDEX HR.U ON HR.T ("Mixed Case");',
  );
});

test("constraints: named or not, and a foreign key with its delete rule", () => {
  expect(addConstraintSql("HR", "T", { kind: "primaryKey", name: "", columns: ["ID"], condition: "", references: null })).toBe("ALTER TABLE HR.T ADD PRIMARY KEY (ID);");
  expect(addConstraintSql("HR", "T", { kind: "check", name: "ck_status", columns: [], condition: "status IN ('A','B') ", references: null })).toBe(
    "ALTER TABLE HR.T ADD CONSTRAINT CK_STATUS CHECK (status IN ('A','B'));",
  );
  const fk = { kind: "foreignKey" as const, name: "fk_dept", columns: ["DEPT_ID"], condition: "", references: { schema: "HR", table: "DEPARTMENTS", columns: ["ID"], onDelete: "SET NULL" as const } };
  expect(addConstraintSql("HR", "EMP", fk)).toBe("ALTER TABLE HR.EMP ADD CONSTRAINT FK_DEPT FOREIGN KEY (DEPT_ID) REFERENCES HR.DEPARTMENTS (ID) ON DELETE SET NULL;");
  expect(constraintErrors({ ...fk, references: { ...fk.references, columns: [] } })).toEqual(["被引用的列要和本表的列一样多（现在是 0 对 1）"]);
});

test("comments, rename and statistics", () => {
  expect(tableCommentSql("HR", "T", "员工's 表")).toBe("COMMENT ON TABLE HR.T IS '员工''s 表';");
  expect(columnCommentSql("HR", "T", "ID", "")).toBe("COMMENT ON COLUMN HR.T.ID IS '';");
  expect(renameTableSql("HR", "T", "t2")).toBe("ALTER TABLE HR.T RENAME TO T2;");
  expect(gatherStatsSql("hr", "t")).toBe("BEGIN DBMS_STATS.GATHER_TABLE_STATS(ownname => 'HR', tabname => 'T'); END;");
  expect(sizeText(3 * 1024 * 1024)).toBe("3.00 MB");
  expect(sizeText(512)).toBe("512 B");
});

test("postgres, mysql and sqlite emit dialect-specific object DDL", () => {
  const idx = { name: "idx_email", unique: true, bitmap: false, columns: [{ name: "email", descending: false }] };
  expect(createIndexSql("public", "users", idx, "postgres")).toBe('CREATE UNIQUE INDEX "idx_email" ON "public"."users" ("email");');
  expect(createIndexSql("app", "users", idx, "mysql")).toBe("CREATE UNIQUE INDEX `idx_email` ON `app`.`users` (`email`);");
  expect(createIndexSql("main", "users", idx, "sqlite")).toBe('CREATE UNIQUE INDEX "main"."idx_email" ON "users" ("email");');
  expect(dropIndexSql("app", "idx_email", "mysql", "users")).toBe("DROP INDEX `idx_email` ON `app`.`users`;");
  expect(rebuildIndexSql("public", "idx_email", "postgres")).toBe('REINDEX INDEX "public"."idx_email";');
  expect(dropConstraintSql("app", "orders", "fk_user", "mysql", "foreignKey")).toBe("ALTER TABLE `app`.`orders` DROP FOREIGN KEY `fk_user`;");
  expect(dropTriggerSql("public", "trg_audit", "postgres", "orders")).toBe('DROP TRIGGER "trg_audit" ON "public"."orders";');
  expect(tableCommentSql("app", "users", "用户表", "mysql")).toBe("ALTER TABLE `app`.`users` COMMENT = '用户表';");
  expect(renameTableSql("app", "users", "members", "mysql")).toBe("RENAME TABLE `app`.`users` TO `app`.`members`;");
  expect(truncateTableSql("main", "notes", "sqlite")).toBe('DELETE FROM "main"."notes";');
  expect(gatherStatsSql("public", "users", "postgres")).toBe('ANALYZE "public"."users";');
  expect(gatherStatsSql("app", "users", "mysql")).toBe("ANALYZE TABLE `app`.`users`;");
});
