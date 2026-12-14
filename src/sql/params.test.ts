import { expect, test } from "nsh/test";
import { detectSqlParams, formatParamValue, substituteSqlParams } from "./params";

test("detectSqlParams finds :named, $1, and ? placeholders while ignoring strings, comments, casts, and trigger refs", () => {
  const sql = `
    -- comment with :ignored $9 ?
    SELECT a::text, 'literal :not_a_param $2 ?', q'[oracle :fake]'
    FROM users
    WHERE id = :user_id AND status = :status AND owner_id = :user_id
  `;
  const res = detectSqlParams(sql, "postgres");
  expect(res.params.map((p) => [p.key, p.count])).toEqual([
    [":user_id", 2],
    [":status", 1],
  ]);

  const pg = detectSqlParams("SELECT * FROM orders WHERE org_id = $1 AND total >= $2 AND created_by = $1", "postgres");
  expect(pg.params.map((p) => [p.key, p.count])).toEqual([
    ["$1", 2],
    ["$2", 1],
  ]);

  const jdbc = detectSqlParams("SELECT * FROM items WHERE sku = ? AND qty > ?", "mysql");
  expect(jdbc.params.map((p) => [p.key, p.label])).toEqual([
    ["?1", "? #1"],
    ["?2", "? #2"],
  ]);

  // PL/SQL assignment `:=` and trigger `:NEW.id` / `:OLD.id` are NOT bind parameters.
  const trigger = detectSqlParams("BEGIN :NEW.updated_at := SYSDATE; x := :OLD.id; END;", "oracle");
  expect(trigger.params).toEqual([]);

  // PostgreSQL JSONB operators `?|`, `?&`, and `data ? 'key'` are NOT bind parameters.
  const jsonb = detectSqlParams("SELECT * FROM docs WHERE payload ? 'author' AND payload ?| array['a','b'] AND payload ?& array['c']", "postgres");
  expect(jsonb.params).toEqual([]);
});

test("formatParamValue handles auto, text, null, and raw modes safely across dialects", () => {
  expect(formatParamValue({ value: "42", mode: "auto" }, "oracle")).toBe("42");
  expect(formatParamValue({ value: "-3.14", mode: "auto" }, "postgres")).toBe("-3.14");
  expect(formatParamValue({ value: "00123", mode: "auto" }, "oracle")).toBe("'00123'");
  expect(formatParamValue({ value: "NULL", mode: "auto" }, "oracle")).toBe("NULL");
  expect(formatParamValue({ value: "O'Reilly", mode: "auto" }, "oracle")).toBe("'O''Reilly'");
  expect(formatParamValue({ value: "a\\'b", mode: "text" }, "mysql")).toBe("'a\\\\''b'");
  expect(formatParamValue({ value: "123", mode: "text" }, "postgres")).toBe("'123'");
  expect(formatParamValue({ value: "ignored", mode: "null" }, "sqlite")).toBe("NULL");
  expect(formatParamValue({ value: "1, 2, 3", mode: "raw" }, "oracle")).toBe("1, 2, 3");
});

test("substituteSqlParams replaces all placeholders across multi-statement scripts without shifting offsets", () => {
  const stmts = [
    "SELECT * FROM employees WHERE department_id = :dept AND first_name = :name",
    "UPDATE logs SET actor = :name WHERE id = ? AND dept = :dept",
  ];
  const detected = detectSqlParams(stmts, "mysql");
  const out = substituteSqlParams(
    stmts,
    detected,
    {
      ":dept": { value: "90", mode: "auto" },
      ":name": { value: "O'Connor\\x", mode: "auto" },
      "?1": { value: "", mode: "null" },
    },
    "mysql",
  );
  expect(out).toEqual([
    "SELECT * FROM employees WHERE department_id = 90 AND first_name = 'O''Connor\\\\x'",
    "UPDATE logs SET actor = 'O''Connor\\\\x' WHERE id = NULL AND dept = 90",
  ]);
});

test("detectSqlParams finds bind parameters inside PostgreSQL ARRAY[...] and subscript expressions", () => {
  const arr = detectSqlParams("SELECT * FROM items WHERE id = ANY(ARRAY[:id1, :id2])", "postgres");
  expect(arr.params.map((p) => p.key)).toEqual([":id1", ":id2"]);
  const sub = detectSqlParams("SELECT tags[$1] FROM posts WHERE id = $2", "postgres");
  expect(sub.params.map((p) => p.key)).toEqual(["$1", "$2"]);
});
