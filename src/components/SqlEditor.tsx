import { computed, effect } from "nsh";
import { Editor, type EditorDecoration, type EditorRef } from "nsh/base";
import { completions, joinConditionAt, qualifierAt, referencedTables, statementAround } from "../sql/complete";
import { appearance, editorLineHeightPx } from "../state/appearance";
import { ensureColumns, ensureDetails, ensureRoutines, loadSchemaObjects } from "../state/live";
import { parseSqlErrorLocation } from "../sql/errorLocation";
import { highlight, type KnownNames } from "../sql/highlight";
import { computeCommentEdits, formatSql, positionOf } from "../sql/statements";
import { activeCatalog, activeQuerySql, activeSqlLineStarts, activeSqlTokens, activeStatementIndex, catalogOf, cursor, editorSelection, queryStatements, queryTab, setActiveSql, status } from "../state/store";

let editor: EditorRef | undefined;

/** Lays out the active query's SQL (⌘⇧F), as one edit undo takes back. */
export function formatActiveSql() {
  const sql = activeQuerySql();
  if (!editor || !sql.trim()) return;
  const formatted = formatSql(sql);
  if (formatted !== sql) editor.setValue(formatted);
  status.set("已格式化 SQL");
}

/** Toggles `-- ` line comments on the caret line or selected lines (⌘/) as one undoable edit. */
export function toggleActiveSqlComment() {
  if (!editor) return;
  const sql = activeQuerySql();
  const sel = editorSelection();
  let startLine: number;
  let endLine: number;
  if (sel) {
    const forward = sel.start.line < sel.end.line || (sel.start.line === sel.end.line && sel.start.column <= sel.end.column);
    const first = forward ? sel.start : sel.end;
    const last = forward ? sel.end : sel.start;
    startLine = first.line;
    endLine = last.line > first.line && last.column === 0 ? last.line - 1 : last.line;
  } else {
    startLine = cursor().line;
    endLine = startLine;
  }
  const edits = computeCommentEdits(sql, startLine, endLine);
  if (edits.length === 0) return;
  editor.edit(
    edits.map((e) => ({
      range: { start: { line: e.line, column: e.startCol }, end: { line: e.line, column: e.endCol } },
      text: e.text,
    })),
  );
}

/** Moves caret to 1-based `line` in the active SQL editor and focuses it. */
export function revealSqlLine(line1Based: number) {
  if (!editor) return;
  editor.goToLine(Math.max(0, Math.trunc(line1Based) - 1));
  editor.focus();
}

export function SqlEditor() {
  // Our own lexer colours the SQL (keywords, functions, types, literals,
  // binds, comments) the same in light and dark mode. With several
  // statements, the one ⌘↵ runs is shaded.
  // Tables, views and schemas the connection has read, and the columns of the
  // tables the SQL names, are coloured too; no language server is needed.
  const referenced = computed(() => {
    const tab = queryTab();
    if (!tab?.connectionId) return [];
    return referencedTables(activeQuerySql(), activeCatalog()).map((r) => r.table);
  });
  const referencedKey = computed(() => referenced().map((t) => `${t.schema}.${t.name}`).join(","));
  effect(() => {
    if (!referencedKey()) return;
    const connectionId = queryTab()?.connectionId;
    if (connectionId) for (const table of referenced()) void ensureColumns(connectionId, table.schema, table.name);
  });
  // Memoize table/schema Set independently of keystrokes; only columns track referenced tables.
  const catalogTableNames = computed(() => {
    const catalog = activeCatalog();
    return new Set([...catalog.tables.map((t) => t.name), ...catalog.schemas]);
  });
  const names = computed<KnownNames>(() => {
    referencedKey();
    const catalog = activeCatalog();
    const columns = new Set<string>();
    for (const table of referenced()) for (const column of catalog.columns(table.schema, table.name)) columns.add(column.name);
    return { tables: catalogTableNames(), columns };
  });

  // Reuses shared single-pass `activeSqlTokens` and `activeSqlLineStarts` — zero extra lexing!
  const colours = computed(() => highlight(activeQuerySql(), names(), activeSqlTokens(), activeSqlLineStarts()));

  const activeStatementRange = computed(
    () => {
      const list = queryStatements();
      if (editorSelection() || list.length < 2) return null;
      const current = list[activeStatementIndex()] ?? list[0];
      const sql = activeQuerySql();
      const starts = activeSqlLineStarts();
      return { start: positionOf(sql, current.start, starts), end: positionOf(sql, current.end, starts) };
    },
    {
      equals: (a, b) =>
        a === b ||
        (!!a && !!b && a.start.line === b.start.line && a.start.column === b.start.column && a.end.line === b.end.line && a.end.column === b.end.column),
    },
  );

  const errorLine = computed(() => {
    const run = queryTab()?.run;
    if (!run?.error) return null;
    const sql = activeQuerySql();
    if (!sql || (run.sql && !sql.includes(run.sql))) return null;
    return parseSqlErrorLocation(run.error, run.sql, sql)?.line ?? null;
  });

  const decorations = computed<EditorDecoration[]>(() => {
    const base = colours();
    const extra: EditorDecoration[] = [];
    const range = activeStatementRange();
    if (range) extra.push({ range, lineClass: "bg-signal/5" });
    const errLn = errorLine();
    if (errLn != null) {
      const zero = Math.max(0, errLn - 1);
      extra.push({ range: { start: { line: zero, column: 0 }, end: { line: zero, column: 0 } }, lineClass: "bg-destructive/12" });
    }
    return extra.length ? [...extra, ...base] : base;
  });

  return (
    <Editor
      ref={(ref) => (editor = ref)}
      class="flex-1 bg-background"
      accessibilityLabel="SQL 编辑器"
      language="sql"
      highlighting={false}
      decorations={decorations()}
      placeholder="输入 SQL：⌘↵ 运行光标所在的语句（或选中的部分），⌘/ 注释，⌘⇧F 格式化"
      fontFamily={appearance().editorFont}
      fontSize={appearance().editorFontSize}
      lineHeight={editorLineHeightPx()}
      lineNumbers={appearance().editorLineNumbers}
      activeLine={appearance().editorActiveLine}
      softWrap={appearance().editorSoftWrap}
      autoClose
      autoIndent
      tabSize={appearance().editorTabSize}
      scrollBeyondLastLine={4}
      completion
      completionTriggerCharacters={["."]}
      classes={{
        gutter: "pl-3 pr-3 bg-background",
        lineNumber: "text-muted-foreground",
        activeLineNumber: "text-foreground",
        content: "pl-1 pt-1",
        activeLine: "bg-muted/70",
        selection: "bg-signal/25",
        caret: "bg-signal",
        matchingBracket: "border border-input rounded-sm",
        placeholder: "text-muted-foreground",
      }}
      value={activeQuerySql()}
      onChange={({ value }) => setActiveSql(value)}
      onSelectionChange={({ selections }) => {
        const primary = selections[selections.length - 1];
        if (!primary) return;
        cursor.set({ line: primary.head.line, column: primary.head.column });
        const empty = primary.anchor.line === primary.head.line && primary.anchor.column === primary.head.column;
        editorSelection.set(empty ? null : { start: primary.anchor, end: primary.head });
      }}
      onCompletionRequest={async (request) => {
        const tab = queryTab();
        if (!editor || !tab) return;
        // Lazily load table columns the first time a statement references that table.
        if (tab.connectionId) {
          const connectionId = tab.connectionId;
          const { text, offset } = statementAround(tab.sql, request.offset);
          const catalog = catalogOf(connectionId);
          // `SCHEMA.` of a schema not read yet: its tables first.
          const qualifier = qualifierAt(text, offset);
          if (qualifier && catalog.schemas.includes(qualifier)) {
            await Promise.all([loadSchemaObjects(connectionId, qualifier), ensureRoutines(connectionId, qualifier)]);
          }
          if (catalog.defaultSchema) void ensureRoutines(connectionId, catalog.defaultSchema);
          const named = referencedTables(text, catalogOf(connectionId));
          await Promise.all([
            ...named.map((r) => ensureColumns(connectionId, r.table.schema, r.table.name)),
            // A join's condition comes from the tables' foreign keys.
            ...(joinConditionAt(text, offset) ? named.map((r) => ensureDetails(connectionId, r.table.schema, r.table.name)) : []),
          ]);
        }
        editor?.presentCompletions(request.id, completions(tab.sql, request.offset, catalogOf(tab.connectionId)));
      }}
    />
  );
}
