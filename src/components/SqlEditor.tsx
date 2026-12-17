import { computed, effect, keymap, signal, Text, untracked, View, type InputRef } from "nsh";
import { Button as BaseButton, Editor, Input, type EditorDecoration, type EditorRef, type EditorSearch, type EditorSearchResult } from "nsh/base";
import { REDIS_COMPLETIONS } from "../redis/commands";
import { completions, joinConditionAt, qualifierAt, referencedTables, resolveDefinitionTarget, statementAround } from "../sql/complete";
import { appearance, editorLineHeightPx } from "../state/appearance";
import { ensureColumns, ensureDetails, ensureRoutines, loadSchemaObjects } from "../state/live";
import { parseSqlErrorLocation } from "../sql/errorLocation";
import { highlight, type KnownNames } from "../sql/highlight";
import { computeCommentEdits, formatSql, positionOf } from "../sql/statements";
import { activeCatalog, activeQuerySql, activeSqlLineStarts, activeSqlTokens, activeStatementIndex, activeTab, catalogOf, connectionKindOf, cursor, editorSelection, hasOpenModal, openRoutineOf, openTableOf, queryStatements, queryTab, resultCollapsed, resultPane, setActiveSql, status, type ProgrammableKind } from "../state/store";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";

let editor: EditorRef | undefined;
let findInput: InputRef | undefined;

/** Tracks whether the SQL editor (or its find bar) currently owns focus on a query tab. */
export const sqlEditorFocused = signal(false);

const findOpen = signal(false);
const replaceOpen = signal(false);
const findQuery = signal("");
const replaceText = signal("");
const caseSensitive = signal(false);
const wholeWord = signal(false);
const useRegex = signal(false);
const inSelection = signal(false);
const searchResult = signal<EditorSearchResult>({ count: 0, current: null, error: null });

/** Opens the SQL editor's find (or find & replace) bar, seeding from any single-line selection. */
export function openSqlFind(withReplace = false, presetQuery?: string) {
  if (presetQuery !== undefined) {
    findQuery.set(presetQuery);
  } else {
    const sel = editorSelection();
    if (sel && sel.start.line === sel.end.line && sel.start.column !== sel.end.column) {
      const lines = activeQuerySql().split("\n");
      const line = lines[sel.start.line] ?? "";
      const a = Math.min(sel.start.column, sel.end.column);
      const b = Math.max(sel.start.column, sel.end.column);
      const picked = line.slice(a, b);
      if (picked && picked.length <= 200) findQuery.set(picked);
    }
  }
  findOpen.set(true);
  if (withReplace) replaceOpen.set(true);
  findInput?.focus();
}

/** Closes the SQL editor find & replace bar and returns focus to the editor. */
export function closeSqlFind() {
  findOpen.set(false);
  inSelection.set(false);
  editor?.focus();
}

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

function ToggleChip(props: { label: string; accessibilityLabel: string; hint: string; active: boolean; onPress: () => void }) {
  return (
    <BaseButton
      accessibilityLabel={props.accessibilityLabel}
      tooltip={props.hint}
      class={`px-1.5 h-6 shrink-0 justify-center rounded border transition-colors duration-100 ${
        props.active
          ? "bg-signal text-signal-foreground border-signal"
          : "bg-card border-input hover:bg-accent"
      }`}
      onPress={props.onPress}
    >
      <Text class={`line-clamp-1 ${props.active ? "text-ui-xs font-mono font-medium text-signal-foreground" : "text-ui-xs font-mono text-muted-foreground"}`}>
        {props.label}
      </Text>
    </BaseButton>
  );
}

function SqlFindBar(props: { active: () => boolean }) {
  effect(() => {
    if (!props.active() || hasOpenModal()) return;
    return keymap.bind(
      {
        escape: closeSqlFind,
        "shift+enter": () => editor?.run("findPrevious"),
      },
      { when: "always" },
    );
  });

  const countText = () => {
    const res = searchResult();
    if (res.error) return "正则有误";
    if (!findQuery()) return "";
    if (res.count === 0) return "无匹配";
    return `${(res.current ?? 0) + 1} / ${res.count}`;
  };

  async function replaceAllMatches() {
    if (!editor || !findQuery() || searchResult().error) return;
    const res = await editor.replaceAll(replaceText());
    status.set(res.count > 0 ? `已在当前 SQL 中替换 ${res.count} 处` : "没有可替换的匹配项");
  }

  return (
    <View class="border-b border-border bg-muted/60 px-3 py-1.5 gap-1.5">
      <View class="flex-row items-center gap-1.5">
        <IconButton
          label={replaceOpen() ? "收起替换栏" : "展开替换栏"}
          icon={replaceOpen() ? "chevron-down" : "chevron-right"}
          size="sm"
          onPress={() => replaceOpen.set(!replaceOpen())}
        />
        <Icon name="search" size={12} />
        <Input
          ref={(ref) => (findInput = ref)}
          class="w-48 min-w-28 shrink px-2 h-6 rounded-(--radius) border border-input bg-card text-ui-sm font-mono text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/20"
          accessibilityLabel="查找 SQL"
          placeholder="在 SQL 中查找…"
          autoFocus
          autoCorrect={false}
          value={findQuery()}
          onFocus={() => sqlEditorFocused.set(true)}
          onBlur={() => sqlEditorFocused.set(false)}
          onChange={({ value }) => findQuery.set(value)}
          onSubmit={() => editor?.run("findNext")}
        />
        <ToggleChip label="Aa" accessibilityLabel="区分大小写" hint="区分大小写" active={caseSensitive()} onPress={() => caseSensitive.set(!caseSensitive())} />
        <ToggleChip label="W" accessibilityLabel="全词匹配" hint="仅匹配完整单词" active={wholeWord()} onPress={() => wholeWord.set(!wholeWord())} />
        <ToggleChip label=".*" accessibilityLabel="正则表达式" hint="使用正则表达式查找（替换支持 $1 分组）" active={useRegex()} onPress={() => useRegex.set(!useRegex())} />
        <ToggleChip label="选区" accessibilityLabel="仅在选区内查找" hint="仅在当前选中的 SQL 范围内查找替换" active={inSelection()} onPress={() => inSelection.set(!inSelection())} />
        <Text
          class={
            searchResult().error || (findQuery() && searchResult().count === 0)
              ? "shrink-0 text-ui-xs text-destructive min-w-14 line-clamp-1"
              : "shrink-0 text-ui-xs font-mono text-muted-foreground min-w-14 line-clamp-1"
          }
        >
          {countText()}
        </Text>
        <IconButton label="上一个匹配" icon="chevron-up" size="sm" disabled={searchResult().count === 0} onPress={() => editor?.run("findPrevious")} />
        <IconButton label="下一个匹配" icon="chevron-down" size="sm" disabled={searchResult().count === 0} onPress={() => editor?.run("findNext")} />
        <View class="flex-1" />
        <IconButton label="关闭 SQL 查找" icon="close" size="sm" onPress={closeSqlFind} />
      </View>

      {replaceOpen() ? (
        <View class="flex-row items-center gap-1.5 pl-12">
          <Input
            class="w-48 min-w-28 shrink px-2 h-6 rounded-(--radius) border border-input bg-card text-ui-sm font-mono text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/20"
            accessibilityLabel="替换为"
            placeholder="替换为…"
            autoCorrect={false}
            value={replaceText()}
            onFocus={() => sqlEditorFocused.set(true)}
            onBlur={() => sqlEditorFocused.set(false)}
            onChange={({ value }) => replaceText.set(value)}
            onSubmit={() => {
              if (findQuery() && searchResult().count > 0) editor?.replace(replaceText());
            }}
          />
          <Button
            label="替换当前"
            variant="secondary"
            size="sm"
            disabled={!findQuery() || searchResult().count === 0 || !!searchResult().error}
            onPress={() => editor?.replace(replaceText())}
          />
          <Button
            label="全部替换"
            variant="secondary"
            size="sm"
            disabled={!findQuery() || searchResult().count === 0 || !!searchResult().error}
            onPress={() => void replaceAllMatches()}
          />
        </View>
      ) : null}
    </View>
  );
}

export function SqlEditor() {
  // Our own lexer colours the SQL (keywords, functions, types, literals,
  // binds, comments) the same in light and dark mode. With several
  // statements, the one ⌘↵ runs is shaded.
  // Tables, views and schemas the connection has read, and the columns of the
  // tables the SQL names, are coloured too; no language server is needed.
  const referenced = computed(
    () => {
      const tab = queryTab();
      if (!tab?.connectionId) return [];
      return referencedTables(activeQuerySql(), activeCatalog()).map((r) => r.table);
    },
    {
      equals: (a, b) => a.length === b.length && a.every((t, i) => t.schema === b[i].schema && t.name === b[i].name),
    },
  );
  const referencedKey = computed(() => referenced().map((t) => `${t.schema}.${t.name}`).join(","));
  effect(() => {
    if (!referencedKey()) return;
    const connectionId = queryTab()?.connectionId;
    if (connectionId) for (const table of untracked(referenced)) void ensureColumns(connectionId, table.schema, table.name);
  });
  // Memoize table/schema Set independently of keystrokes (store both raw & UPPERCASE for all 5 dialects).
  const catalogTableNames = computed(() => {
    const catalog = activeCatalog();
    const out = new Set<string>();
    for (const t of catalog.tables) {
      out.add(t.name);
      out.add(t.name.toUpperCase());
    }
    for (const s of catalog.schemas) {
      out.add(s);
      out.add(s.toUpperCase());
    }
    return out;
  });
  const names = computed<KnownNames>(() => {
    referencedKey();
    const catalog = activeCatalog();
    const columns = new Set<string>();
    for (const table of untracked(referenced)) {
      for (const column of catalog.columns(table.schema, table.name)) {
        columns.add(column.name);
        columns.add(column.name.toUpperCase());
      }
    }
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

  const editorSearch = computed<EditorSearch | null>(() =>
    findOpen() && findQuery()
      ? {
          query: findQuery(),
          caseSensitive: caseSensitive(),
          wholeWord: wholeWord(),
          regex: useRegex(),
          inSelection: inSelection(),
        }
      : null,
  );

  // Bind ⌘⌥F / Ctrl+H for SQL Find & Replace on any active query tab, and ⌘F / Ctrl+F
  // whenever the SQL editor has focus or no result grid is visible.
  const isActiveQuery = computed(() => activeTab()?.kind === "query");
  const hasResultGrid = computed(() => {
    const qt = queryTab();
    if (!qt || resultCollapsed() || resultPane() === "message") return false;
    return (qt.run?.result?.rows.length ?? 0) > 0 || (qt.pinnedResults.length > 0 && resultPane().startsWith("pin:"));
  });
  effect(() => {
    if (!isActiveQuery() || hasOpenModal()) return;
    return keymap.bind(
      {
        "mod+alt+f": () => openSqlFind(true),
        "ctrl+h": () => openSqlFind(true),
      },
      { when: "always" },
    );
  });
  effect(() => {
    if (!isActiveQuery() || hasOpenModal()) return;
    if (!sqlEditorFocused() && hasResultGrid()) return;
    return keymap.bind(
      {
        "mod+f": () => openSqlFind(false),
        "ctrl+f": () => openSqlFind(false),
      },
      { when: "always" },
    );
  });

  // Keep <Editor> uncontrolled while typing so fast keystrokes never race with
  // NSH 0.9's controlled-value echo queue (`UNECHOED_LIMIT = 64`), and push
  // external SQL updates (tab switch, snippets, history, open file) via `setValue`.
  const initialSql = untracked(activeQuerySql);
  let lastEditorSql = initialSql;
  let mountedEditor: EditorRef | undefined;
  effect(() => {
    const next = activeQuerySql();
    if (next === lastEditorSql || !mountedEditor) return;
    lastEditorSql = next;
    mountedEditor.setValue(next);
  });

  return (
    <View class="flex-1 bg-background">
      {findOpen() ? <SqlFindBar active={isActiveQuery} /> : null}
      <Editor
        ref={(ref) => {
          editor = ref;
          mountedEditor = ref;
          if (!ref) return;
          const current = untracked(activeQuerySql);
          if (current !== lastEditorSql) {
            lastEditorSql = current;
            ref.setValue(current);
          }
        }}
        class="flex-1 bg-background"
        accessibilityLabel="SQL 编辑器"
        language="sql"
        highlighting={false}
        search={editorSearch()}
        decorations={decorations()}
        placeholder={
          connectionKindOf(queryTab()?.connectionId) === "redis"
            ? "输入 Redis 命令（如 GET key、HGETALL user:1、SCAN 0 MATCH * COUNT 50、INFO）：⌘↵ 运行当前行，⇧⌘↵ 顺序运行全部"
            : connectionKindOf(queryTab()?.connectionId) === "mongodb"
              ? '输入 MongoDB 命令（如 show dbs、show collections、db.users.find({"status":"active"})、{"ping":1}）：⌘↵ 运行当前语句'
              : "输入 SQL：⌘↵ 运行光标所在的语句（或选中的部分），⌘/ 注释，⌘F 查找，⌘⇧F 格式化"
        }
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
          searchMatch: "bg-warning/35 rounded-xs",
          currentSearchMatch: "bg-signal/35 rounded-xs border border-signal",
          caret: "bg-signal",
          matchingBracket: "border border-input rounded-sm",
          placeholder: "text-muted-foreground",
        }}
        defaultValue={initialSql}
        onFocus={() => sqlEditorFocused.set(true)}
        onBlur={() => sqlEditorFocused.set(false)}
        onSearchChange={({ result }) => searchResult.set(result)}
        onFindWithSelection={({ query }) => openSqlFind(false, query)}
        onChange={({ value }) => {
          lastEditorSql = value;
          setActiveSql(value);
        }}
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
        if (connectionKindOf(tab.connectionId) === "redis") {
          const prefix = tab.sql.slice(0, request.offset).match(/[A-Za-z._-]*$/)?.[0] ?? "";
          const upper = prefix.toUpperCase();
          const start = request.offset - prefix.length;
          const items = REDIS_COMPLETIONS.filter((c) => !upper || c.label.startsWith(upper)).map((c) => ({
            label: c.label,
            kind: "keyword" as const,
            detail: c.detail,
            insertText: `${c.label} `,
            replaceStart: start,
            replaceEnd: request.offset,
          }));
          editor.presentCompletions(request.id, items);
          return;
        }
        // Lazily load table columns the first time a statement references that table.
        if (tab.connectionId) {
          const connectionId = tab.connectionId;
          const { text, offset } = statementAround(tab.sql, request.offset);
          const catalog = catalogOf(connectionId);
          // `SCHEMA.` of a schema not read yet: its tables first (case-insensitive for PG/MySQL/MSSQL).
          const qualifier = qualifierAt(text, offset);
          const matchedSchema = qualifier ? catalog.schemas.find((s) => s.toUpperCase() === qualifier) : undefined;
          if (matchedSchema) {
            await Promise.all([loadSchemaObjects(connectionId, matchedSchema), ensureRoutines(connectionId, matchedSchema)]);
          }
          if (catalog.defaultSchema) void ensureRoutines(connectionId, catalog.defaultSchema);
          const named = referencedTables(text, catalogOf(connectionId));
          await Promise.all([
            ...named.map((r) => ensureColumns(connectionId, r.table.schema, r.table.name)),
            // A join's condition comes from the tables' foreign keys.
            ...(joinConditionAt(text, offset) ? named.map((r) => ensureDetails(connectionId, r.table.schema, r.table.name)) : []),
          ]);
        }
        if (queryTab()?.id !== tab.id) return;
        editor?.presentCompletions(request.id, completions(tab.sql, request.offset, catalogOf(tab.connectionId)));
      }}
      onDefinitionRequest={(request) => {
        const tab = queryTab();
        if (!editor || !tab?.connectionId) return;
        const target = resolveDefinitionTarget(tab.sql, request.offset, catalogOf(tab.connectionId));
        if (!target) {
          if (request.trigger === "hover") editor.hideDefinitionLink();
          return;
        }
        if (request.trigger === "hover") {
          editor.presentDefinitionLink(request.id, request.range);
          return;
        }
        if (target.kind === "table") {
          openTableOf(tab.connectionId, { schema: target.schema, name: target.name, view: target.view }, "columns");
          status.set(`已跳转到「${target.schema}.${target.name}」结构定义`);
        } else {
          openRoutineOf(tab.connectionId, {
            schema: target.schema,
            kind: target.routineKind as ProgrammableKind,
            name: target.name,
          });
          status.set(`已跳转到「${target.schema}.${target.name}」源码定义`);
        }
      }}
      />
    </View>
  );
}
