// Reusable SQL snippets stored in local docklet.db: search, save current
// editor SQL, edit, insert into active tab, or open in a new query tab.
import { computed, effect, keymap, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Editor } from "nsh/base";
import { highlight } from "../sql/highlight";
import { copyText } from "../state/commands";
import { errorText } from "../state/live";
import { vault } from "../state/native";
import { activeQuerySql, activeTab, connectionKindOf, newQueryTab, snippetsOpen, status, updateTab } from "../state/store";
import type { SqlSnippet } from "../types/app";
import { KIND_LABELS } from "../types/app";
import { Button, IconButton } from "../ui/Button";
import { Row, SearchField, SelectField, TextField } from "../ui/form";
import { Badge, Empty, Notice, Panel } from "../ui/surface";

const DIALECT_OPTIONS = [
  { value: "all", title: "通用 SQL" },
  { value: "oracle", title: KIND_LABELS.oracle },
  { value: "postgres", title: KIND_LABELS.postgres },
  { value: "mysql", title: KIND_LABELS.mysql },
  { value: "sqlite", title: KIND_LABELS.sqlite },
];

const dialectLabel = (dialect: string) => DIALECT_OPTIONS.find((d) => d.value === dialect)?.title ?? dialect;

export function SnippetsDialog() {
  const search = signal("");
  const entries = signal<SqlSnippet[] | null>(null);
  const selectedId = signal<number | null>(null);
  const error = signal<string | null>(null);
  const editing = signal(false);
  const draftId = signal<number | undefined>(undefined);
  const draftTitle = signal("");
  const draftDialect = signal("all");
  const draftSql = signal("");
  const saving = signal(false);

  let ticket = 0;
  async function load(q = search()) {
    const my = ++ticket;
    try {
      const list = await vault.listSnippets(q);
      if (my !== ticket) return;
      entries.set(list);
      if (!list.some((s) => s.id === selectedId())) selectedId.set(list[0]?.id ?? null);
    } catch (e) {
      if (my === ticket) error.set(errorText(e));
    }
  }

  effect(() => {
    void load(search());
  });

  const selected = computed(() => entries()?.find((s) => s.id === selectedId()) ?? null);
  const close = () => snippetsOpen.set(false);

  function startNew(prefillCurrent = false) {
    const tab = activeTab();
    const sql = prefillCurrent && tab?.kind === "query" ? activeQuerySql().trim() : "";
    const dialect = tab?.connectionId ? connectionKindOf(tab.connectionId) : "all";
    draftId.set(undefined);
    draftTitle.set("");
    draftDialect.set(dialect);
    draftSql.set(sql);
    editing.set(true);
    error.set(null);
  }

  function startEdit(s: SqlSnippet) {
    draftId.set(s.id);
    draftTitle.set(s.title);
    draftDialect.set(s.dialect);
    draftSql.set(s.sql);
    editing.set(true);
    error.set(null);
  }

  async function saveDraft() {
    if (!editing() || saving()) return;
    if (!draftTitle().trim()) {
      error.set("请输入片段名称");
      return;
    }
    if (!draftSql().trim()) {
      error.set("请输入 SQL 内容");
      return;
    }
    saving.set(true);
    error.set(null);
    try {
      const saved = await vault.saveSnippet({
        id: draftId(),
        title: draftTitle().trim(),
        dialect: draftDialect(),
        sql: draftSql(),
        updatedAt: Date.now(),
      });
      editing.set(false);
      selectedId.set(saved.id);
      await load();
      status.set(`已保存片段「${saved.title}」`);
    } catch (e) {
      error.set(`保存失败：${errorText(e)}`);
    } finally {
      saving.set(false);
    }
  }

  async function remove(s: SqlSnippet) {
    try {
      await vault.deleteSnippet(s.id);
      await load();
      status.set(`已删除片段「${s.title}」`);
    } catch (e) {
      error.set(`删除失败：${errorText(e)}`);
    }
  }

  function insertIntoActive(s: SqlSnippet) {
    const tab = activeTab();
    if (tab?.kind === "query") {
      const prev = activeQuerySql().trimEnd();
      updateTab(tab.id, { sql: prev ? `${prev}\n\n${s.sql}` : s.sql });
      status.set(`已插入片段「${s.title}」`);
    } else {
      newQueryTab(s.sql, s.title);
    }
    close();
  }

  function openInNewTab(s: SqlSnippet) {
    newQueryTab(s.sql, s.title, activeTab()?.connectionId ?? undefined);
    close();
  }

  keymap.bind({ escape: () => (editing() ? editing.set(false) : close()) }, { when: "always" });

  return (
    <Panel
      label="SQL 常用片段"
      icon="file-code"
      title="SQL 常用片段"
      subtitle="收藏高频查询与排查脚本，随时插入编辑器或在新标签打开"
      width="xl"
      height="h-[520px]"
      closeButton
      onClose={close}
    >
      <View class="flex-1 border-t border-border">
        {editing() ? (
          <View class="flex-1 p-5 gap-3">
            <Row label="名称">
              <TextField
                label="片段名称"
                value={draftTitle()}
                placeholder="例如：查看慢查询 / 统计表空间"
                autoFocus
                onChange={(title) => draftTitle.set(title)}
              />
            </Row>
            <Row label="适用库">
              <View class="w-44">
                <SelectField
                  label="适用数据库"
                  items={DIALECT_OPTIONS}
                  value={draftDialect()}
                  onChange={(dialect) => draftDialect.set(dialect)}
                />
              </View>
            </Row>
            <View class="flex-1 gap-1.5">
              <Text class="text-ui-sm text-muted-foreground">SQL 内容</Text>
              <Editor
                class="flex-1 rounded-(--radius) border border-input bg-card"
                accessibilityLabel="片段 SQL 内容"
                language="sql"
                highlighting={false}
                decorations={highlight(draftSql())}
                fontSize={13}
                lineHeight={20}
                lineNumbers
                classes={{ gutter: "pl-2 pr-2 bg-muted/40", lineNumber: "text-muted-foreground", content: "pl-1 pt-1 font-mono" }}
                value={draftSql()}
                onChange={({ value }) => draftSql.set(value)}
              />
            </View>
            {error() ? <Notice tone="danger" text={error()!} /> : null}
            <View class="flex-row justify-end gap-2">
              <Button label="返回列表" onPress={() => editing.set(false)} />
              <Button label={saving() ? "保存中…" : "保存片段"} variant="primary" loading={saving()} onPress={() => void saveDraft()} />
            </View>
          </View>
        ) : (
          <View class="flex-1">
            <View class="flex-row items-center gap-2 px-4 py-2.5 border-b border-border bg-muted/40">
              <SearchField
                class="flex-1"
                label="搜索片段"
                placeholder="按名称或 SQL 关键字筛选…"
                clearLabel="清除搜索"
                autoFocus
                value={search()}
                onChange={(v) => search.set(v)}
              />
              {activeTab()?.kind === "query" && activeQuerySql().trim() ? (
                <Button label="收藏当前 SQL" icon="save" variant="secondary" size="sm" onPress={() => startNew(true)} />
              ) : null}
              <Button label="新建片段" icon="plus" variant="primary" size="sm" onPress={() => startNew(false)} />
            </View>
            {error() ? (
              <View class="px-4 pt-3">
                <Notice tone="danger" text={error()!} />
              </View>
            ) : null}
            <View class="flex-1 flex-row">
              <View class="w-64 border-r border-border">
                {entries() === null ? (
                  <Empty title="正在读取片段…" />
                ) : entries()!.length === 0 ? (
                  <Empty
                    icon="file-code"
                    title={search().trim() ? "没有匹配的片段" : "还没有收藏的 SQL 片段"}
                    detail={search().trim() ? "换个关键词试试" : "把常用查询存起来，不用每次翻历史"}
                  />
                ) : (
                  <Scroll class="flex-1">
                    <View class="p-1.5 gap-0.5">
                      {entries()!.map((s) => (
                        <BaseButton
                          class={`px-2.5 py-2 rounded-(--radius) gap-1 ${
                            selectedId() === s.id ? "bg-accent" : "hover:bg-accent/60"
                          }`}
                          accessibilityLabel={s.title}
                          onPress={() => selectedId.set(s.id)}
                        >
                          <View class="flex-row items-center gap-1.5">
                            <Text class="flex-1 text-ui-sm font-medium text-foreground line-clamp-1">{s.title}</Text>
                            <Badge label={dialectLabel(s.dialect)} />
                          </View>
                          <Text class="text-ui-xs font-mono text-muted-foreground line-clamp-1">{s.sql.replace(/\s+/g, " ").trim()}</Text>
                        </BaseButton>
                      ))}
                    </View>
                  </Scroll>
                )}
              </View>
              <View class="flex-1">
                {selected() ? (
                  <View class="flex-1">
                    <View class="flex-row items-center gap-1.5 px-3 h-10 border-b border-border bg-muted/20">
                      <Text class="flex-1 text-ui font-medium text-foreground line-clamp-1">{selected()!.title}</Text>
                      <Button label="插入编辑器" icon="play" variant="primary" size="sm" onPress={() => insertIntoActive(selected()!)} />
                      <Button label="新标签打开" icon="query" variant="secondary" size="sm" onPress={() => openInNewTab(selected()!)} />
                      <IconButton label="复制 SQL" icon="copy" size="sm" onPress={() => void copyText(selected()!.sql, " SQL")} />
                      <IconButton label="编辑片段" icon="pencil" size="sm" onPress={() => startEdit(selected()!)} />
                      <IconButton label="删除片段" icon="trash" tone="destructive" size="sm" onPress={() => void remove(selected()!)} />
                    </View>
                    <Editor
                      class="flex-1 bg-background"
                      accessibilityLabel="片段预览"
                      language="sql"
                      readOnly
                      highlighting={false}
                      decorations={highlight(selected()!.sql)}
                      fontSize={13}
                      lineHeight={20}
                      lineNumbers
                      classes={{ gutter: "pl-3 pr-3 bg-background", lineNumber: "text-muted-foreground", content: "pl-1 pt-2 font-mono" }}
                      value={selected()!.sql}
                    />
                  </View>
                ) : (
                  <Empty icon="file-code" title="选择一个片段预览" />
                )}
              </View>
            </View>
          </View>
        )}
      </View>
    </Panel>
  );
}
