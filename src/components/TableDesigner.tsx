// The tab of one table or view: its rows, structure, indexes/constraints, and DDL.
// Column edits (add, alter, drop) are staged first and applied together after confirmation.
import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import { DataTable, type DataTableContextMenu } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { columnType, draftOf, emptyDraft, quoteIdentifier, storedName, structureSql, type ColumnDraft, type StructureChange } from "../sql/ddl";
import {
  activeTabId,
  clearChanges,
  connectionKindOf,
  connectionOf,
  isReadOnlyConnection,
  newQueryTab,
  setTablePane,
  type TablePane,
  stageChange,
  tableColumns,
  tableColumnsState,
  tabs,
  unstageChange,
} from "../state/store";
import { gridFontFamily, gridFontSize, gridRowHeight, gridStripe } from "../state/appearance";
import { applyStructureChanges, copyText } from "../state/commands";
import { sessions } from "../state/live";
import { ENVIRONMENT_META } from "../types/app";
import type { ColumnInfo } from "../types/database";
import { ColumnDialog } from "./ColumnDialog";
import { Icon } from "../ui/Icon";
import { Button, IconButton } from "../ui/Button";
import { TabBar } from "../ui/TabBar";
import { Badge, type BadgeTone, Empty, GRID_CLASSES } from "../ui/surface";
import { TableDataView } from "./TableDataView";
import { ConstraintsPane, DdlPane, ForeignKeysPane, IndexesPane, InfoPane, refreshDetails, TriggersPane } from "./TableObjects";

/** The panes that read the table's details (indexes, constraints, ...). */
const DETAIL_PANES: TablePane[] = ["indexes", "constraints", "foreignKeys", "triggers", "info"];

/** One row of the structure grid: a column as it will be once the staged changes apply. */
interface StructureRow {
  /** The column as the database has it; none for an added one. */
  original: ColumnInfo | null;
  change: StructureChange | null;
  name: string;
  type: string;
  nullable: boolean;
  defaultValue: string;
  primaryKey: boolean;
  comment: string;
}

const KIND: Record<StructureChange["kind"], { label: string; tone: BadgeTone; row: string; text: string }> = {
  add: { label: "新增", tone: "success", row: "bg-success/8", text: "font-medium text-success" },
  modify: { label: "修改", tone: "warning", row: "bg-warning/8", text: "font-medium text-warning" },
  drop: { label: "删除", tone: "danger", row: "bg-destructive/8", text: "font-medium text-destructive" },
};

type Editing = { draft: ColumnDraft; original: ColumnInfo | null; replacing: StructureChange | null };

export function TableDesigner(props: { tabId: string }) {
  const editing = signal<Editing | null>(null);
  const selectedRow = signal<number | null>(null);

  const liveTab = computed(() => tabs().find((t) => t.id === props.tabId) ?? null, { equals: Object.is });
  const initialTab = untracked(liveTab)!;
  const tab = () => liveTab() ?? initialTab;
  const isActive = computed(() => activeTabId() === props.tabId);
  const pane = computed(() => tab().pane);
  const object = computed(() => tab().object!, { equals: Object.is });
  const dialect = computed(() => connectionKindOf(tab().connectionId));
  const columns = computed(() => tableColumns(tab()), { equals: Object.is });
  const changes = computed(() => tab().changes, { equals: Object.is });
  const statements = computed(() => (changes().length ? structureSql(object().schema, object().name, changes(), dialect()) : []));

  // Keep TableDataView mounted once visited so switching 数据 ↔ 列 ↔ 索引 ↔ DDL
  // is instantaneous and preserves scroll position, selection and WHERE input.
  const dataMounted = signal(untracked(pane) === "data");
  effect(() => {
    if (pane() === "data") dataMounted.set(true);
    if (isActive() && DETAIL_PANES.includes(pane())) refreshDetails(false);
  });

  const structure = computed<StructureRow[]>(() => {
    const byName = new Map<string, StructureChange>();
    for (const c of changes()) if (c.kind !== "add") byName.set(c.original.name, c);
    const existing = columns().map((original): StructureRow => {
      const change = byName.get(original.name) ?? null;
      const column = change?.kind === "modify" ? change.column : null;
      return {
        original,
        change,
        name: column ? (dialect() === "oracle" ? storedName(column.name) : column.name.trim()) : original.name,
        type: column ? columnType(column, dialect()) : original.dataType,
        nullable: column ? column.nullable : original.nullable,
        defaultValue: column ? column.defaultValue.trim() : original.defaultValue?.trim() ?? "",
        primaryKey: original.primaryKey,
        comment: column ? column.comment?.trim() ?? "" : original.comment ?? "",
      };
    });
    const added = changes()
      .filter((c): c is Extract<StructureChange, { kind: "add" }> => c.kind === "add")
      .map((change): StructureRow => ({
        original: null,
        change,
        name: dialect() === "oracle" ? storedName(change.column.name) : change.column.name.trim(),
        type: columnType(change.column, dialect()),
        nullable: change.column.nullable,
        defaultValue: change.column.defaultValue.trim(),
        primaryKey: false,
        comment: change.column.comment?.trim() ?? "",
      }));
    return [...existing, ...added];
  });

  const gridData = computed(() =>
    structure().map((r) => [r.name, r.type, r.nullable ? "是" : "否", r.defaultValue, r.primaryKey ? "PK" : "", r.comment, r.change ? KIND[r.change.kind].label : ""]),
  );
  const current = () => (selectedRow() != null ? structure()[selectedRow()!] ?? null : null);

  function addColumn() {
    editing.set({ draft: emptyDraft(dialect()), original: null, replacing: null });
  }
  function editRow(row: StructureRow | null) {
    if (!row || object().view || row.change?.kind === "drop") return;
    if (row.change?.kind === "add") editing.set({ draft: row.change.column, original: null, replacing: row.change });
    else editing.set({ draft: row.change?.kind === "modify" ? row.change.column : draftOf(row.original!, dialect()), original: row.original, replacing: row.change });
  }
  function dropRow(row: StructureRow | null) {
    if (!row || object().view) return;
    if (row.change?.kind === "add") unstageChange(tab().id, row.change);
    else if (row.original && row.change?.kind !== "drop") stageChange(tab().id, { kind: "drop", original: row.original });
  }
  function restoreRow(row: StructureRow | null) {
    if (row?.change && row.original) unstageChange(tab().id, row.change);
  }
  function save(draft: ColumnDraft) {
    const state = editing()!;
    stageChange(
      tab().id,
      state.original ? { kind: "modify", original: state.original, column: draft } : { kind: "add", column: draft },
      state.replacing ?? undefined,
    );
  }
  /** The names the edited column may not take: every other column's that stays. */
  const takenNames = (state: Editing) =>
    structure()
      .filter((r) => r.change?.kind !== "drop" && !(state.original ? r.original === state.original : state.replacing && r.change === state.replacing))
      .map((r) => r.name);

  function rowMenu(event: DataTableContextMenu) {
    if (event.row == null) return;
    selectedRow.set(event.row);
    const row = structure()[event.row];
    if (!row) return;
    const items: MenuItem[] = [];
    if (row.change?.kind === "drop") items.push({ label: "撤销删除", onSelect: () => restoreRow(row) });
    else {
      items.push({ label: "编辑列…", disabled: object().view, onSelect: () => editRow(row) });
      if (row.change?.kind === "modify") items.push({ label: "撤销修改", onSelect: () => restoreRow(row) });
      items.push({ label: row.change?.kind === "add" ? "移除新增的列" : "删除列", disabled: object().view, onSelect: () => dropRow(row) });
    }
    items.push({ type: "separator" }, { label: "复制列名", onSelect: () => void copyText(row.name, "列名") });
    void Menu.popup(items, { x: event.x, y: event.y });
  }

  const connected = () => sessions()[tab().connectionId ?? ""]?.state === "open";
  const connection = () => connectionOf(tab().connectionId);
  const readOnly = () => isReadOnlyConnection(tab().connectionId);

  return (
    <View class="flex-1 bg-background">
      <View
        class={`flex-row items-center gap-2 pl-2 pr-3 h-9 border-b min-w-0 overflow-hidden ${
          connection()?.environment === "prod" ? "border-destructive/40 bg-destructive/8" : "border-border/80 bg-background"
        }`}
      >
        <TabBar
          label="表的视图"
          value={pane()}
          tabs={
            object().view
              ? [
                  { value: "data", label: "数据" },
                  { value: "columns", label: "列" },
                  { value: "info", label: "信息" },
                  { value: "ddl", label: "DDL" },
                ]
              : [
                  { value: "data", label: "数据" },
                  { value: "columns", label: "列" },
                  { value: "indexes", label: "索引" },
                  { value: "constraints", label: "约束" },
                  { value: "foreignKeys", label: "外键" },
                  { value: "triggers", label: "触发器" },
                  { value: "info", label: "信息" },
                  { value: "ddl", label: "DDL" },
                ]
          }
          onChange={(value) => setTablePane(tab().id, value)}
        />
        <View class="flex-1" />
        {connection()?.environment ? (
          <Badge tone={ENVIRONMENT_META[connection()!.environment!].tone} label={ENVIRONMENT_META[connection()!.environment!].label} />
        ) : null}
        {readOnly() ? <Badge tone="warning" label="只读保护" /> : null}
        {object().view ? <Badge label="视图" /> : null}
        {connected() ? null : <Badge tone="danger" label="未连接" />}
        <View class="flex-row items-center gap-1.5 px-2 h-6 max-w-[220px] min-w-0 shrink overflow-hidden rounded-(--radius) bg-muted/60">
          <Icon name={object().view ? "view" : "table"} size={12} tone="muted-foreground" />
          <View class="flex-row items-center min-w-0 shrink overflow-hidden">
            <Text class="shrink text-ui-xs font-mono text-muted-foreground line-clamp-1">{`${object().schema}.`}</Text>
            <Text class="min-w-0 shrink text-ui-xs font-mono font-medium text-foreground line-clamp-1">{object().name}</Text>
          </View>
        </View>
      </View>

      {dataMounted() ? (
        <View class={pane() === "data" ? "flex-1" : "hidden"}>
          <TableDataView tabId={props.tabId} />
        </View>
      ) : null}
      {pane() === "data" ? null : pane() === "ddl" ? (
        isActive() ? <DdlPane pending={statements()} /> : null
      ) : pane() === "indexes" ? (
        isActive() ? <IndexesPane /> : null
      ) : pane() === "constraints" ? (
        isActive() ? <ConstraintsPane /> : null
      ) : pane() === "foreignKeys" ? (
        isActive() ? <ForeignKeysPane /> : null
      ) : pane() === "triggers" ? (
        isActive() ? <TriggersPane /> : null
      ) : pane() === "info" ? (
        isActive() ? <InfoPane /> : null
      ) : (
        <View class="flex-1">
          <View class="flex-row items-center gap-1 px-2 h-9 border-b border-border bg-muted/60 min-w-0">
            <Button label="添加列" icon="plus" variant="ghost" size="sm" disabled={object().view || readOnly()} onPress={addColumn} />
            <Button
              label="编辑"
              accessibilityLabel="编辑列"
              icon="pencil"
              variant="ghost"
              size="sm"
              disabled={object().view || readOnly() || !current() || current()!.change?.kind === "drop"}
              onPress={() => editRow(current())}
            />
            {current()?.change && current()!.original ? (
              <Button
                label={current()!.change!.kind === "drop" ? "撤销删除" : "撤销修改"}
                icon="close"
                variant="ghost"
                size="sm"
                onPress={() => restoreRow(current())}
              />
            ) : (
              <Button
                label="删除"
                accessibilityLabel="删除列"
                icon="trash"
                variant="ghost"
                size="sm"
                disabled={object().view || readOnly() || !current()}
                onPress={() => dropRow(current())}
              />
            )}
            <View class="flex-1" />
            <Text class="pr-1 min-w-0 text-ui-xs text-muted-foreground line-clamp-1">
              {readOnly() ? "当前连接已开启「只读保护」，不能修改表结构" : object().view ? "视图的列不能在这里修改" : "双击行编辑 · 右键查看更多操作"}
            </Text>
          </View>

          {structure().length === 0 ? (
            "error" in (tableColumnsState(tab()) ?? {}) ? (
              <Empty icon="close" tone="destructive" title="读取列信息失败" detail={(tableColumnsState(tab()) as { error: string }).error} />
            ) : tableColumnsState(tab()) ? (
              <Empty title="正在读取列信息…" />
            ) : (
              <Empty icon="table" title="这张表没有列" />
            )
          ) : (
            <DataTable
              class="flex-1"
              accessibilityLabel="表的列"
              fontFamily={gridFontFamily()}
              fontSize={gridFontSize()}
              rowHeight={gridRowHeight()}
              headerHeight={gridRowHeight()}
              stripe={gridStripe()}
              rowHeader
              cellSelectable
              resizableColumns
              classes={GRID_CLASSES}
              onSelectionChange={({ selection }) => selectedRow.set(selection?.row ?? null)}
              onDoublePress={({ target }) => target.row != null && editRow(structure()[target.row] ?? null)}
              onContextMenu={rowMenu}
              rowClasses={structure().map((r) => (r.change ? KIND[r.change.kind].row : ""))}
              cellClasses={structure().flatMap((r, i) => [
                ...(r.primaryKey ? [{ row: i, column: 4, class: "font-medium text-signal" }] : []),
                ...(r.change?.kind === "drop" ? [0, 1, 2, 3].map((column) => ({ row: i, column, class: "line-through text-muted-foreground" })) : []),
                ...(r.change ? [{ row: i, column: 6, class: KIND[r.change.kind].text }] : []),
              ])}
              columns={[
                { key: "0", title: "名称", minWidth: 180, autoFit: true, cellClass: "font-mono" },
                { key: "1", title: "类型", minWidth: 140, autoFit: true, cellClass: "font-mono text-muted-foreground" },
                { key: "2", title: "可空", width: 64, align: "center" },
                { key: "3", title: "默认值", minWidth: 140, autoFit: true, cellClass: "font-mono" },
                { key: "4", title: "主键", width: 64, align: "center" },
                { key: "5", title: "注释", minWidth: 160, autoFit: true, cellClass: "text-muted-foreground" },
                { key: "6", title: "状态", width: 72, align: "center" },
              ]}
              data={gridData()}
            />
          )}

          {changes().length ? (
            <View class="border-t border-border bg-muted/60">
              <View class="flex-row items-center gap-2 pl-3 pr-2 h-10 min-w-0">
                <Text class="shrink-0 text-ui-sm font-semibold text-foreground line-clamp-1">{`${changes().length} 处结构修改尚未执行`}</Text>
                <Text class="flex-1 min-w-0 text-ui-xs text-muted-foreground line-clamp-1">
                  执行前会先确认；结构修改执行后立即生效，不能回滚
                </Text>
                <Button label="撤销全部修改" variant="ghost" size="sm" onPress={() => clearChanges(tab().id)} />
                <Button label="在查询中打开" accessibilityLabel="在查询编辑器中打开 SQL" size="sm" onPress={() => newQueryTab(statements().join("\n"), `${object().name} 修改`, tab().connectionId)} />
                <Button label="执行修改" icon="play" variant="primary" size="sm" onPress={() => void applyStructureChanges(tab().id)} />
              </View>
              <Scroll class="max-h-36">
                <View class="pb-1">
                  {changes().map((change) => (
                    <View class="flex-row items-center gap-2 pl-3 pr-2 h-7 min-w-0">
                      <Badge tone={KIND[change.kind].tone} label={KIND[change.kind].label} />
                      <Text class="flex-1 min-w-0 text-ui-sm font-mono text-foreground line-clamp-1">
                        {structureSql(object().schema, object().name, [change], dialect()).join("  ")}
                      </Text>
                      <IconButton
                        label={`撤销 ${change.kind === "add" ? quoteIdentifier(change.column.name, dialect()) : change.original.name} 的修改`}
                        icon="close"
                        tone="muted-foreground"
                        size="sm"
                        onPress={() => unstageChange(tab().id, change)}
                      />
                    </View>
                  ))}
                </View>
              </Scroll>
            </View>
          ) : null}
        </View>
      )}

      {editing() ? (
        <ColumnDialog
          schema={object().schema}
          table={object().name}
          dialect={dialect()}
          initial={editing()!.original || editing()!.replacing ? editing()!.draft : undefined}
          original={editing()!.original ?? undefined}
          existingNames={takenNames(editing()!)}
          onSave={save}
          onClose={() => editing.set(null)}
        />
      ) : null}
    </View>
  );
}
