import { computed, effect } from "nsh";
import { Editor, type EditorDecoration, type EditorRef } from "nsh/base";
import { completions, joinConditionAt, qualifierAt, referencedTables, statementAround } from "../sql/complete";
import { appearance, editorLineHeightPx } from "../state/appearance";
import { ensureColumns, ensureDetails, ensureRoutines, loadSchemaObjects } from "../state/live";
import { highlight, type KnownNames } from "../sql/highlight";
import { formatSql, offsetOf, positionOf } from "../sql/statements";
import { activeCatalog, activeQuerySql, catalogOf, cursor, editorSelection, queryStatements, queryTab, setActiveSql, status } from "../state/store";

let editor: EditorRef | undefined;

/** Lays out the active query's SQL (⌘⇧F), as one edit undo takes back. */
export function formatActiveSql() {
  const sql = activeQuerySql();
  if (!editor || !sql.trim()) return;
  const formatted = formatSql(sql);
  if (formatted !== sql) editor.setValue(formatted);
  status.set("已格式化 SQL");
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
  // Read once per table named: an edit that names no new table reads nothing.
  const referencedKey = computed(() => referenced().map((t) => `${t.schema}.${t.name}`).join(","));
  effect(() => {
    if (!referencedKey()) return;
    const connectionId = queryTab()?.connectionId;
    if (connectionId) for (const table of referenced()) void ensureColumns(connectionId, table.schema, table.name);
  });
  const names = computed<KnownNames>(() => {
    const catalog = activeCatalog();
    const columns = new Set<string>();
    for (const table of referenced()) for (const column of catalog.columns(table.schema, table.name)) columns.add(column.name);
    return { tables: new Set([...catalog.tables.map((t) => t.name), ...catalog.schemas]), columns };
  });

  // Memoized separately from cursor/selection: moving the caret never re-lexes
  // the whole SQL buffer or re-splits its statements.
  const colours = computed(() => highlight(activeQuerySql(), names()));

  const activeStatementRange = computed(() => {
    const list = queryStatements();
    if (editorSelection() || list.length < 2) return null;
    const sql = activeQuerySql();
    const offset = offsetOf(sql, cursor());
    let current = list[0];
    for (let i = 0; i < list.length; i++) {
      if (list[i].start <= offset) current = list[i];
      else break;
    }
    return { start: positionOf(sql, current.start), end: positionOf(sql, current.end) };
  });

  const decorations = computed<EditorDecoration[]>(() => {
    const base = colours();
    const range = activeStatementRange();
    if (!range) return base;
    return [{ range, lineClass: "bg-signal/5" }, ...base];
  });

  return (
    <Editor
      ref={(ref) => (editor = ref)}
      class="flex-1 bg-background"
      accessibilityLabel="SQL 编辑器"
      language="sql"
      highlighting={false}
      decorations={decorations()}
      placeholder="输入 SQL：⌘↵ 运行光标所在的语句（或选中的部分），⌘⇧F 格式化"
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
