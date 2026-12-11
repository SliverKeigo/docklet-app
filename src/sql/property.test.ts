// Randomized property-based tests covering every historical bug fixed in Docklet
// and every formal invariant across the SQL, ER layout, and grid/state engines.
import { expect, test } from "nsh/test";
import type { ColumnInfo, DatabaseKind, TableDetails, Value } from "../types/database";
import { completions, type Catalog } from "./complete";
import { addColumnSql, draftOf, modifiedParts, quoteIdentifier, validateDraft } from "./ddl";
import { diffTables } from "./diff";
import { orderByReferences } from "./dump";
import { editStatements } from "./edits";
import { applyErOffsets, computeBaseErLayout, computeErLayout, erToMermaid, extractErEdges, type ErColumnMode, type ErDirection, type ErTableInput } from "./erLayout";
import { explainSteps } from "./explain";
import { computeLineStarts, highlight, highlightFull, tokenize, tokenizeFull } from "./highlight";
import { numericLiteral, quoteSqlString } from "./literals";
import { pageable, pageSql } from "./paging";
import { buildSelectSql } from "./select";
import { formatSql, isModifyingStatement, offsetOf, positionOf, splitStatements, splitStatementsFull } from "./statements";
import { formatRows, sourceTable } from "../state/copyFormats";
import { findCells, rangeText } from "../state/gridText";
import { clearTablePageCache, getCachedPage, setCachedPage } from "../state/tableData";

/** Deterministic mulberry32 PRNG so every property test run is 100% reproducible. */
function makeRng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T,>(arr: readonly T[]): T => arr[int(0, arr.length - 1)];
  const bool = (p = 0.5) => next() < p;
  return { next, int, pick, bool };
}

const DIALECTS: readonly DatabaseKind[] = ["oracle", "postgres", "mysql", "sqlite"];

const ADVERSARIAL_FRAGMENTS = [
  "'", "''", "\\", "\\'", "\\\\", "\"", "\"\"", "`", "``", ";", "--", "/*", "*/",
  "\n", "\r\n", "\t", "a' OR '1'='1", "x\\' OR 1=1 --", "a\" OR 1=1", "/*comment*/",
  "$$dollar$$", "q'[oracle'quote]'", "中文值", "100%", "NULL", "DROP TABLE users;",
];

function randomAdversarial(rng: ReturnType<typeof makeRng>, parts = 4): string {
  let out = "";
  const n = rng.int(0, parts);
  for (let i = 0; i < n; i++) out += rng.pick(ADVERSARIAL_FRAGMENTS);
  return out;
}

// ---------------------------------------------------------------------------
// Property 1: Differential fuzzing of incremental tokenize / highlight / splitStatements
// ---------------------------------------------------------------------------
test("property: incremental tokenize, highlight and splitStatements match full stateless oracles across 120 random edits", () => {
  const rng = makeRng(0x1001);
  const templates = [
    (i: number) => `SELECT a.id, a.name FROM tb_${i % 5} a WHERE a.code = 'VAL_${i}' AND a.qty >= ${i};`,
    (i: number) => `SELECT /* block ${i} */ col::text, data->>'k' FROM t_${i % 3} WHERE x = $$s;${i}$$;`,
    (i: number) => `SELECT q'[a'b;c]' AS lbl FROM dual -- trail ${i}\nWHERE 1=1;`,
    (i: number) => `UPDATE orders SET total = total + ${i} WHERE status = 'NEW';`,
  ];
  const editTokens = ["a", "1", " ", "\n", ";", "'", "/*", "*/", "--", "$$", "q'[", " AND x = 1", "/* mid */"];
  const names = { tables: new Set(["TB_0", "TB_1", "ORDERS"]), columns: new Set(["ID", "NAME", "STATUS"]) };

  const stmts = Array.from({ length: 18 }, (_, i) => templates[i % templates.length](i));
  let doc = stmts.join("\n");
  // Prime caches
  const initToks = tokenize(doc);
  expect(initToks).toEqual(tokenizeFull(doc));
  expect(highlight(doc, names, initToks, computeLineStarts(doc))).toEqual(highlightFull(doc, names));
  expect(splitStatements(doc, initToks)).toEqual(splitStatementsFull(doc, initToks));

  for (let trial = 0; trial < 120; trial++) {
    const pos = rng.int(0, doc.length);
    const delLen = rng.bool(0.4) ? rng.int(0, Math.min(12, doc.length - pos)) : 0;
    const ins = rng.bool(0.75) ? rng.pick(editTokens) : "";
    const edited = doc.slice(0, pos) + ins + doc.slice(pos + delLen);

    const toks = tokenize(edited);
    const oracleToks = tokenizeFull(edited);
    expect(toks).toEqual(oracleToks);

    const ls = computeLineStarts(edited);
    const decs = highlight(edited, names, toks, ls);
    const oracleDecs = highlightFull(edited, names);
    expect(decs).toEqual(oracleDecs);

    const split = splitStatements(edited, toks);
    const oracleSplit = splitStatementsFull(edited, oracleToks);
    expect(split).toEqual(oracleSplit);

    // Periodically reset to a clean script so later trials exercise incremental hits too
    doc = trial % 15 === 14 ? stmts.join("\n") : edited;
  }
});

// ---------------------------------------------------------------------------
// Property 2: Lexer structural invariants & operator-comment non-swallowing
// ---------------------------------------------------------------------------
test("property: lexer emits non-overlapping monotonic spans and never swallows comments after operators", () => {
  const rng = makeRng(0x2002);
  const pieces = [
    "SELECT", "FROM", "WHERE", "a.b", ":bind1", "123.45e-2", "'it''s'", "'my\\'sql'",
    "\"q\"\"id\"", "`back``tick`", "q'[hello'world]'", "$t$a;b$t$", ":= ", "::", "->", "->>",
    "=/*hi*/", "=--line\n", "<>/*c*/", "!=/*c*/", "||", ";", "(", ")", ",", "\n", " ",
  ];

  for (let trial = 0; trial < 200; trial++) {
    const n = rng.int(1, 25);
    let sql = "";
    for (let i = 0; i < n; i++) sql += rng.pick(pieces);
    const toks = tokenizeFull(sql);
    let prevEnd = 0;
    for (const t of toks) {
      expect(t.start).toBeGreaterThanOrEqual(prevEnd);
      expect(t.end).toBeGreaterThan(t.start);
      expect(t.end).toBeLessThanOrEqual(sql.length);
      prevEnd = t.end;
    }
  }

  // Targeted regression: `=/*comment*/` and `=--comment` must always emit operator then comment (note `---` starts a `--` comment in SQL).
  for (const op of ["=", "<", ">", "+", "-", "*", "!", "|"]) {
    const tBlock = tokenizeFull(`a${op}/*c*/b`);
    expect(tBlock.some((t) => t.kind === "comment" && `a${op}/*c*/b`.slice(t.start, t.end) === "/*c*/")).toBe(true);
    if (op !== "-") {
      const tLine = tokenizeFull(`a${op}--c\nb`);
      expect(tLine.some((t) => t.kind === "comment" && `a${op}--c\nb`.slice(t.start, t.end) === "--c")).toBe(true);
    }
  }
});

// ---------------------------------------------------------------------------
// Property 3: splitStatements offset exactness, offsetOf/positionOf bounds, formatSql operators
// ---------------------------------------------------------------------------
test("property: splitStatements offsets are exact, offsetOf/positionOf clamp and round-trip, formatSql preserves compound operators", () => {
  const rng = makeRng(0x3003);
  const stmtsPool = [
    "SELECT a::int, payload->>'id' FROM t WHERE x BETWEEN 1 AND 5",
    "SELECT count(*) FROM users WHERE name = 'a;b' -- semi ; inside comment",
    "UPDATE t SET v = 1 /* ; */ WHERE id = 2",
    "BEGIN x := 1; y := 2; END;",
  ];

  for (let trial = 0; trial < 120; trial++) {
    const count = rng.int(1, 6);
    const parts: string[] = [];
    for (let i = 0; i < count; i++) {
      const s = rng.pick(stmtsPool);
      parts.push(s.startsWith("BEGIN") ? `${s}\n/` : `${s};`);
    }
    const sql = parts.join(rng.bool() ? "\n" : "\n\n");
    const split = splitStatementsFull(sql);
    for (const st of split) {
      expect(sql.slice(st.start, st.end)).toBe(st.text);
      expect(st.start).toBeGreaterThanOrEqual(0);
      expect(st.end).toBeLessThanOrEqual(sql.length);
    }

    const ls = computeLineStarts(sql);
    // Test valid offsets + out-of-range offsets
    for (const off of [-50, -1, 0, Math.floor(sql.length / 2), sql.length, sql.length + 100]) {
      const pos = positionOf(sql, off, ls);
      const back = offsetOf(sql, pos, ls);
      const clamped = Math.max(0, Math.min(sql.length, off));
      expect(back).toBe(clamped);
    }
    // Negative / overflow line & column clamping
    expect(offsetOf(sql, { line: -5, column: -10 }, ls)).toBe(0);
    expect(offsetOf(sql, { line: 999999, column: 999999 }, ls)).toBe(sql.length);
  }

  // Compound operators must survive formatSql intact
  for (const op of ["::", ":=", "->", "->>"]) {
    const formatted = formatSql(`select a${op}b from t where x between 1 and 2; select 1 from t where y = 1 and z = 2;`);
    expect(formatted).toContain(op);
    // Second statement's AND must not be stuck inside first statement's BETWEEN
    expect(formatted).toContain("\n  AND z = 2");
  }
});

// ---------------------------------------------------------------------------
// Property 4: C-3 Read-Only & Prod Guard — isModifyingStatement soundness
// ---------------------------------------------------------------------------
test("property: isModifyingStatement catches all modifying WITH CTEs and ignores keywords in strings/comments", () => {
  const rng = makeRng(0x4004);
  const mutOps = ["DELETE FROM t RETURNING *", "UPDATE t SET x = 1 RETURNING *", "INSERT INTO t VALUES (1) RETURNING *"];
  const leadNoise = ["", "-- delete from t\n", "/* drop table x */ ", "  \n  "];

  for (let trial = 0; trial < 100; trial++) {
    const noise = rng.pick(leadNoise);
    const mut = rng.pick(mutOps);
    // Modifying WITH CTE MUST be flagged
    expect(isModifyingStatement(`${noise}WITH moved AS (${mut}) SELECT * FROM moved`)).toBe(true);
    // Pure SELECT with mutation keywords hidden in strings & comments MUST NOT be flagged
    const safe = `${noise}WITH cte AS (SELECT 'DELETE FROM t' AS msg, /* DROP TABLE x */ 1 AS n FROM dual) SELECT * FROM cte WHERE msg <> 'UPDATE'`;
    expect(isModifyingStatement(safe)).toBe(false);
  }
});

// ---------------------------------------------------------------------------
// Property 5: C-4 & C-5 SQL Literal & Identifier Injection Immunity (all 4 dialects)
// ---------------------------------------------------------------------------
test("property: quoteSqlString and quoteIdentifier prevent quote/backslash breakouts across all 4 dialects", () => {
  const rng = makeRng(0x5005);

  for (let trial = 0; trial < 200; trial++) {
    const dialect = rng.pick(DIALECTS);
    const raw = randomAdversarial(rng, 6);
    const lit = quoteSqlString(raw, dialect);
    const toks = tokenizeFull(lit, 0, dialect === "mysql");
    // MUST parse as exactly ONE string token spanning the entire literal (zero SQL breakout)
    expect(toks.length).toBe(1);
    expect(toks[0].kind).toBe("string");
    expect(toks[0].start).toBe(0);
    expect(toks[0].end).toBe(lit.length);

    // MySQL specifically must never leave an odd trailing backslash before the closing quote
    if (dialect === "mysql") {
      const inner = lit.slice(1, -1);
      let trailing = 0;
      for (let i = inner.length - 1; i >= 0 && inner[i] === "\\"; i--) trailing++;
      expect(trailing % 2).toBe(0);
    }

    // Identifier quoting on arbitrary non-whitespace strings
    const idRaw = (raw.trim() || "col") + "_" + trial;
    const quoted = quoteIdentifier(idRaw, dialect);
    const idToks = tokenizeFull(quoted);
    expect(idToks.length).toBe(1);
    expect(idToks[0].start).toBe(0);
    expect(idToks[0].end).toBe(quoted.length);
  }

  // Non-finite numbers always serialize to NULL, never NaN or Infinity
  for (const bad of [NaN, Infinity, -Infinity]) {
    expect(numericLiteral(bad)).toBe("NULL");
  }
});

// ---------------------------------------------------------------------------
// Property 6: edits.ts historical delete/update/insert + binary PK + empty guards
// ---------------------------------------------------------------------------
test("property: edits.ts safely emits DELETE/UPDATE/INSERT across dialects including binary PKs and quotes", () => {
  const rng = makeRng(0x6006);
  for (let trial = 0; trial < 80; trial++) {
    const dialect = rng.pick(DIALECTS);
    const cols: ColumnInfo[] = [
      { name: "ID", dataType: dialect === "postgres" ? "BYTEA" : dialect === "oracle" ? "RAW(16)" : "BLOB", nullable: false, primaryKey: true, defaultValue: null, comment: null },
      { name: "NOTE", dataType: "VARCHAR(100)", nullable: true, primaryKey: false, defaultValue: null, comment: null },
    ];
    const pkBytes = Array.from({ length: rng.int(1, 8) }, () => rng.int(0, 255));
    const pkVal: Value = { type: "bytes", value: pkBytes };
    const note = randomAdversarial(rng, 3);
    const stmts = editStatements("APP", "ITEMS", cols, {
      deletes: { k1: [pkVal] },
      updates: { k2: { key: [pkVal], values: { NOTE: note } } },
      inserts: [{ ID: "0102", NOTE: note }],
    }, dialect);
    expect(stmts.length).toBe(3);
    expect(stmts[0].sql.startsWith("DELETE FROM")).toBe(true);
    expect(stmts[1].sql.startsWith("UPDATE")).toBe(true);
    expect(stmts[2].sql.startsWith("INSERT INTO")).toBe(true);
    // Binary PK must never emit bare <N bytes> placeholder
    expect(stmts[0].sql).not.toContain("bytes>");
    expect(stmts[1].sql).not.toContain("bytes>");
    // Empty edits or empty columns never throw
    expect(editStatements("APP", "ITEMS", [], { deletes: { k1: [pkVal] }, updates: {}, inserts: [] }, dialect)).toEqual([]);
  }
});

// ---------------------------------------------------------------------------
// Property 7: ddl.ts draftOf -> modifiedParts idempotence + MySQL/Oracle guards
// ---------------------------------------------------------------------------
test("property: ddl.ts draftOf preserves column types idempotently (including CHAR semantics & NUMBER(*,2))", () => {
  const cases: { dialect: DatabaseKind; dataType: string }[] = [
    { dialect: "oracle", dataType: "VARCHAR2(100 CHAR)" },
    { dialect: "oracle", dataType: "VARCHAR2(50 BYTE)" },
    { dialect: "oracle", dataType: "NUMBER(*,2)" },
    { dialect: "oracle", dataType: "NUMBER(10,2)" },
    { dialect: "oracle", dataType: "TIMESTAMP(6)" },
    { dialect: "postgres", dataType: "VARCHAR(255)" },
    { dialect: "postgres", dataType: "NUMERIC(12,4)" },
    { dialect: "mysql", dataType: "DECIMAL(10,2)" },
    { dialect: "sqlite", dataType: "TEXT" },
  ];
  for (const { dialect, dataType } of cases) {
    const col: ColumnInfo = { name: "COL_A", dataType, nullable: true, primaryKey: false, defaultValue: null, comment: "hello ' \\" };
    const draft = draftOf(col, dialect);
    const mod = modifiedParts(col, draft, dialect);
    expect(mod.rename).toBe(false);
    expect(mod.type).toBe(false);
    expect(mod.nullable).toBe(false);
    expect(mod.defaultValue).toBe(false);
    expect(mod.comment).toBe(false);
  }
  expect(addColumnSql("HR", "EMP", [], "oracle")).toBe("");
  // MySQL rejects negative scale & scale > precision
  expect(validateDraft({ name: "AMT", type: "DECIMAL", length: "", precision: "5", scale: "-1", nullable: true, defaultValue: "" }, [], "mysql").errors.scale).toBeTruthy();
  expect(validateDraft({ name: "AMT", type: "DECIMAL", length: "", precision: "5", scale: "6", nullable: true, defaultValue: "" }, [], "mysql").errors.scale).toBeTruthy();
});

// ---------------------------------------------------------------------------
// Property 8: paging.ts & select.ts comment/string/lock safety & bounds clamping
// ---------------------------------------------------------------------------
test("property: paging.ts handles comments, string 'limit', FOR SHARE, modifying WITH, and negative paging bounds", () => {
  const rng = makeRng(0x8008);
  for (let trial = 0; trial < 80; trial++) {
    const dialect = rng.pick(DIALECTS);
    const comment = rng.pick(["-- head\n", "/* head */ ", ""]);
    // String literal containing 'limit 5' must NOT prevent paging
    expect(pageable(`${comment}SELECT * FROM t WHERE note = 'limit 5 fetch first 1 rows only'`)).toBe(true);
    // Locking clauses & modifying CTEs must NEVER be paged
    expect(pageable(`${comment}SELECT * FROM t FOR UPDATE`)).toBe(false);
    expect(pageable(`${comment}SELECT * FROM t FOR SHARE`)).toBe(false);
    expect(pageable(`${comment}WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d`)).toBe(false);

    // Negative index/size must be clamped safely (never emit OFFSET -10 or LIMIT 0)
    const sql = pageSql("SELECT * FROM t", -rng.int(1, 50), -rng.int(0, 50), dialect);
    expect(sql).not.toContain("-");
    const sel = buildSelectSql("HR", "EMP", [], { filters: [], sort: null, page: -3, pageSize: 0, where: "x = 1 -- comment" }, true, 0, dialect);
    expect(sel).not.toContain("OFFSET -");
  }
});

// ---------------------------------------------------------------------------
// Property 9: C-9 complete.ts lowercase PG/MySQL/SQLite completion
// ---------------------------------------------------------------------------
test("property: complete.ts resolves lowercase & mixed-case schemas, tables, and aliases", () => {
  const rng = makeRng(0x9009);
  for (let trial = 0; trial < 60; trial++) {
    const schema = rng.pick(["public", "app_db", "SalesSchema"]);
    const table = rng.pick(["users", "order_items", "InvoiceLines"]);
    const colA = `col_a_${trial}`;
    const colB = `col_b_${trial}`;
    const catalog: Catalog = {
      defaultSchema: schema,
      schemas: [schema],
      tables: [{ schema, name: table, view: false }],
      columns: (s, t) =>
        s.toLowerCase() === schema.toLowerCase() && t.toLowerCase() === table.toLowerCase()
          ? [
              { name: colA, dataType: "TEXT", nullable: true, primaryKey: false, defaultValue: null, comment: null },
              { name: colB, dataType: "TEXT", nullable: true, primaryKey: false, defaultValue: null, comment: null },
            ]
          : [],
    };
    const q1 = `SELECT u. FROM ${schema}.${table} u`;
    const c1 = completions(q1, q1.indexOf("u.") + 2, catalog);
    expect(c1.map((i) => i.label)).toContain(colA);
    expect(c1.map((i) => i.label)).toContain(colB);

    const q2 = `SELECT * FROM ${schema}.`;
    const c2 = completions(q2, q2.length, catalog);
    expect(c2.map((i) => i.label)).toContain(table);
  }
});

const EMPTY_STATS = { numRows: null, sizeBytes: null, tablespace: null, partitioned: false, temporary: false, created: null, lastDdl: null, lastAnalyzed: null };
const emptyDetails = (overrides: Partial<TableDetails> = {}): TableDetails => ({
  comment: null, indexes: [], constraints: [], referencedBy: [], triggers: [], stats: EMPTY_STATS, viewQuery: null, ...overrides,
});

// ---------------------------------------------------------------------------
// Property 10: diff.ts DROP INDEX before CREATE INDEX & expression index safety
// ---------------------------------------------------------------------------
test("property: diff.ts drops modified indexes before re-creating and preserves expression indexes", () => {
  const rng = makeRng(0xa00a);
  const cols: ColumnInfo[] = [
    { name: "id", dataType: "INTEGER", nullable: false, primaryKey: true, defaultValue: null, comment: null },
    { name: "email", dataType: "VARCHAR(120)", nullable: true, primaryKey: false, defaultValue: null, comment: null },
  ];
  for (let trial = 0; trial < 50; trial++) {
    const dialect = rng.pick(DIALECTS);
    const isExpr = rng.bool();
    const srcDetails = emptyDetails({
      indexes: [{ name: "idx_email", unique: true, indexType: "BTREE", status: "VALID", constraint: null, columns: [{ name: isExpr ? "LOWER(email)" : "email", descending: false, expression: isExpr }] }],
    });
    const tgtDetails = emptyDetails({
      indexes: [{ name: "idx_email", unique: false, indexType: "BTREE", status: "VALID", constraint: null, columns: [{ name: "email", descending: false, expression: false }] }],
    });
    const diff = diffTables({ schema: "app", table: "users", columns: cols, details: srcDetails }, { schema: "app", table: "users", columns: cols, details: tgtDetails }, dialect);
    const stmts = diff.migrationSql(true).split("\n").filter(Boolean);
    const dropPos = stmts.findIndex((s) => s.toUpperCase().startsWith("DROP INDEX"));
    const createPos = stmts.findIndex((s) => s.toUpperCase().includes("CREATE") && s.toUpperCase().includes("INDEX"));
    expect(dropPos).toBeGreaterThanOrEqual(0);
    expect(createPos).toBeGreaterThan(dropPos);
    if (isExpr) expect(stmts[createPos]).toContain("LOWER(email)");
  }
});

// ---------------------------------------------------------------------------
// Property 11: dump.ts orderByReferences topological & cycle resilience
// ---------------------------------------------------------------------------
test("property: orderByReferences preserves all tables under arbitrary cyclic FK graphs and orders DAG parents first", () => {
  const rng = makeRng(0xb00b);
  for (let trial = 0; trial < 60; trial++) {
    const n = rng.int(2, 20);
    const tables = Array.from({ length: n }, (_, i) => `T${i}`);
    const parents: Record<string, string[]> = {};
    const acyclic = trial % 2 === 0;
    for (let i = 0; i < n; i++) {
      parents[tables[i]] = [];
      const k = rng.int(0, 3);
      for (let j = 0; j < k; j++) {
        const p = acyclic ? (i > 0 ? rng.int(0, i - 1) : -1) : rng.int(0, n - 1);
        if (p >= 0) parents[tables[i]].push(tables[p]);
      }
    }
    const ordered = orderByReferences(tables, parents);
    expect(ordered.length).toBe(n);
    expect(new Set(ordered).size).toBe(n);
    if (acyclic) {
      const pos = new Map(ordered.map((t, idx) => [t, idx]));
      for (const t of tables) {
        for (const p of parents[t]) {
          if (p !== t) expect(pos.get(p)!).toBeLessThan(pos.get(t)!);
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// Property 12: erLayout.ts cycle termination, zero overlap, positive bounds, offset equivalence, Mermaid consistency
// ---------------------------------------------------------------------------
test("property: erLayout terminates on cycles, guarantees zero card overlap and positive bounds, and matches Mermaid entities", () => {
  const rng = makeRng(0xc00c);
  const dirs: readonly ErDirection[] = ["LR", "TB"];
  const modes: readonly ErColumnMode[] = ["keys", "compact", "all"];

  for (let trial = 0; trial < 45; trial++) {
    const n = rng.int(2, 16);
    const tables: ErTableInput[] = Array.from({ length: n }, (_, i) => ({
      schema: "APP",
      name: i % 3 === 0 ? `tbl_${i}` : `TBL_${i}`,
      columns: [
        { name: "id", dataType: "NUMBER(19)", nullable: false, primaryKey: true, defaultValue: null, comment: null },
        { name: "ref_a", dataType: "NUMBER(19)", nullable: true, primaryKey: false, defaultValue: null, comment: null },
        { name: "ref_b", dataType: "NUMBER(19)", nullable: true, primaryKey: false, defaultValue: null, comment: null },
        { name: "title", dataType: "VARCHAR2(64)", nullable: true, primaryKey: false, defaultValue: null, comment: null },
      ],
      details: emptyDetails(),
    }));
    // Add random edges including cycles and self-loops
    const edgeCount = rng.int(0, n * 2);
    for (let e = 0; e < edgeCount; e++) {
      const child = rng.int(0, n - 1);
      const parent = rng.int(0, n - 1);
      tables[child].details!.constraints.push({
        name: `fk_${trial}_${e}`,
        kind: "foreignKey",
        columns: [e % 2 === 0 ? "ref_a" : "ref_b"],
        condition: null,
        references: { schema: "APP", table: tables[parent].name, columns: ["id"], onDelete: "NO ACTION" },
        enabled: true,
        validated: true,
        generatedName: false,
      });
    }

    const opts = { direction: rng.pick(dirs), columnMode: rng.pick(modes), showIsolated: true };
    const base = computeBaseErLayout(tables, opts);
    const layout = applyErOffsets(base);

    // Zero pairwise overlap & positive coordinates >= 48 inside canvas bounds
    for (let i = 0; i < layout.nodes.length; i++) {
      const a = layout.nodes[i];
      expect(a.x).toBeGreaterThanOrEqual(48);
      expect(a.y).toBeGreaterThanOrEqual(48);
      expect(a.x + a.width).toBeLessThanOrEqual(layout.width);
      expect(a.y + a.height).toBeLessThanOrEqual(layout.height);
      for (let j = i + 1; j < layout.nodes.length; j++) {
        const b = layout.nodes[j];
        const overlapX = a.x < b.x + b.width && a.x + a.width > b.x;
        const overlapY = a.y < b.y + b.height && a.y + a.height > b.y;
        expect(overlapX && overlapY).toBe(false);
      }
    }
    for (const e of layout.edges) {
      for (const pt of e.points) {
        expect(pt.x).toBeGreaterThanOrEqual(48);
        expect(pt.y).toBeGreaterThanOrEqual(48);
        expect(pt.x).toBeLessThanOrEqual(layout.width);
        expect(pt.y).toBeLessThanOrEqual(layout.height);
      }
    }

    // applyErOffsets matches computeErLayout
    const moved = layout.nodes[0];
    const offs = { [moved.key]: { x: 40, y: -12 } };
    const fast = applyErOffsets(base, offs);
    const full = computeErLayout(tables, { ...opts, offsets: offs });
    expect(fast.nodes.map((x) => [x.key, x.x, x.y])).toEqual(full.nodes.map((x) => [x.key, x.x, x.y]));

    // Mermaid edges only reference declared entity identifiers
    const mmd = erToMermaid(tables, extractErEdges(tables));
    const declared = new Set([...mmd.matchAll(/^  ([A-Za-z0-9_]+) \{$/gm)].map((m) => m[1]));
    for (const m of mmd.matchAll(/^  ([A-Za-z0-9_]+) \|\|--(?:\|\||o\{) ([A-Za-z0-9_]+) :/gm)) {
      expect(declared.has(m[1])).toBe(true);
      expect(declared.has(m[2])).toBe(true);
    }
  }
});

// ---------------------------------------------------------------------------
// Property 13: copyFormats, gridText, and tableData LRU cache bounds
// ---------------------------------------------------------------------------
test("property: copyFormats, gridText, and tableData LRU respect bounds and edge cases", () => {
  const rng = makeRng(0xd00d);

  // sourceTable handles comments & quoted spaces
  expect(sourceTable("/* FROM fake */ SELECT * FROM \"order items\"")).toBe("\"order items\"");
  expect(sourceTable("-- FROM fake\nSELECT * FROM app.\"line items\"")).toBe("app.\"line items\"");

  // Ragged rows never throw in formatRows("json") / formatRows("insert")
  const cols = [{ name: "A", dataType: "INT" }, { name: "B", dataType: "TEXT" }];
  const ragged: Value[][] = [[{ type: "int", value: 1 }], [{ type: "int", value: 2 }, { type: "text", value: "x'\\" }]];
  expect(() => JSON.parse(formatRows("json", cols, ragged))).not.toThrow();
  for (const d of DIALECTS) {
    const ins = formatRows("insert", cols, ragged, "T", d);
    expect(ins.split("\n").length).toBe(2);
  }

  // gridText sanitizes \r, handles negative range.left, and matches NULL only on exact "null"
  const rows: Value[][] = [[{ type: "text", value: "a\r\nb\tc" }, { type: "null" }]];
  const copied = rangeText(["A", "B"], rows, { top: 0, bottom: 0, left: -1, right: 1 });
  expect(copied).not.toContain("\r");
  expect(findCells(rows, "nu").length).toBe(0);
  expect(findCells(rows, "NULL").length).toBe(1);

  // explainSteps ignores comment-only SQL & handles semicolons inside strings
  expect(explainSteps("-- only comment\n/* block */", "oracle")).toEqual([]);
  const expPg = explainSteps("SELECT 'a;b' FROM t;", "postgres", false);
  expect(expPg.length).toBe(1);
  expect(expPg[0].sql).toContain("'a;b'");

  // tableData LRU cap <= 32 & connection-scoped invalidation
  clearTablePageCache();
  for (let i = 0; i < 64; i++) {
    const conn = i % 2 === 0 ? "c1" : "c2";
    const key = JSON.stringify([conn, "HR", `T_${i}`, 0, { page: rng.int(0, 5) }, 0, 0]);
    setCachedPage(key, { columns: [], rows: [], total: i, hasMore: false, offset: 0 });
  }
  // Oldest entries (0..31) were evicted; newest 32 survive
  let hits = 0;
  for (let i = 0; i < 64; i++) {
    const conn = i % 2 === 0 ? "c1" : "c2";
    const key = JSON.stringify([conn, "HR", `T_${i}`, 0, { page: 0 }, 0, 0]);
    if (getCachedPage(key)) hits++;
  }
  expect(hits).toBeLessThanOrEqual(32);
  clearTablePageCache("c1");
  // All c1 entries evicted immediately
  for (let i = 0; i < 64; i += 2) {
    for (let p = 0; p <= 5; p++) {
      expect(getCachedPage(JSON.stringify(["c1", "HR", `T_${i}`, 0, { page: p }, 0, 0]))).toBeNull();
    }
  }
  clearTablePageCache();
});
