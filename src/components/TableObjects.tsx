// The panes of a table tab past its rows and columns: indexes, constraints,
// foreign keys both ways, triggers, the table's information (comment,
// statistics, rename, truncate, drop) and its DDL as the database has it.
// Every change runs at once, after a confirmation that shows its SQL.
import { computed, effect, Scroll, signal, Text, View, type JSX } from "nsh";
import { DataTable, type DataTableContextMenu } from "nsh/base";
import { Menu, type MenuItem } from "nsh/desktop";
import { createTableSql, storedName } from "../sql/ddl";
import {
  constraintEnabledSql,
  CONSTRAINT_LABELS,
  dropConstraintSql,
  dropIndexSql,
  dropTableSql,
  dropTriggerSql,
  gatherStatsSql,
  nameError,
  ON_DELETE_LABELS,
  rebuildIndexSql,
  renameTableSql,
  sizeText,
  tableCommentSql,
  triggerEnabledSql,
  truncateTableSql,
} from "../sql/objects";
import { connect, copyText, runTableStatements } from "../state/commands";
import { ensureDdl, ensureDetails, sessions, tableDdlCache, tableDetailsCache, type Loaded } from "../state/live";
import { activeTab, connectionKindOf, newQueryTab, openTableOf, tableColumns } from "../state/store";
import type { ConstraintInfo, IndexInfo, TableDetails } from "../types/database";
import { Button, IconButton } from "../ui/Button";
import { TextField } from "../ui/form";
import { gridFontFamily, gridFontSize, gridRowHeight, gridStripe } from "../state/appearance";
import { Badge, Empty, GRID_CLASSES, Notice, SqlCodeView } from "../ui/surface";
import { ConstraintDialog, ForeignKeyDialog, IndexDialog } from "./ObjectDialogs";

const tab = () => activeTab()!;
const object = () => tab().object!;
const keyOf = () => `${tab().connectionId}/${object().schema}.${object().name}`;

/** Reads the active table's details again. */
export function refreshDetails(force = true) {
  const t = tab();
  if (t.connectionId && t.object) void ensureDetails(t.connectionId, t.object.schema, t.object.name, force);
}

function details(): Loaded<TableDetails> | null {
  return tableDetailsCache()[keyOf()] ?? null;
}

/** `render` with the details once read, else why there are none yet. */
function withDetails(render: (details: TableDetails) => JSX.Element): JSX.Element {
  const t = tab();
  const cid = t.connectionId;
  if (!cid || sessions()[cid]?.state !== "open") {
    return (
      <Empty icon="database" title="数据库连接已断开" detail="重新连接后即可查看索引、约束与统计信息">
        {cid ? <Button label="重新连接" variant="primary" size="sm" onPress={() => void connect(cid)} /> : null}
      </Empty>
    );
  }
  const loaded = details();
  if (!loaded) {
    if (t.object) void ensureDetails(cid, t.object.schema, t.object.name);
    return <Empty title="正在读取…" />;
  }
  if (loaded.state === "loading") return <Empty title="正在读取…" />;
  if (loaded.state === "error")
    return (
      <Empty icon="close" tone="destructive" title="读取失败" detail={loaded.message}>
        <Button label="重试" size="sm" onPress={() => refreshDetails()} />
      </Empty>
    );
  return render(loaded.value);
}

function Toolbar(props: { children?: JSX.Element; hint?: string }) {
  return (
    <View class="flex-row items-center gap-1 px-2 h-9 border-b border-border bg-muted/60 min-w-0">
      {props.children}
      <View class="flex-1 min-w-2" />
      {props.hint ? <Text class="pr-1 min-w-0 shrink text-ui-xs text-muted-foreground line-clamp-1">{props.hint}</Text> : null}
      <IconButton label="重新读取" icon="refresh" size="sm" onPress={() => refreshDetails()} />
    </View>
  );
}

function SectionTitle(props: { title: string; count: number }) {
  return (
    <View class="flex-row items-center gap-2 px-3 h-8 border-b border-border">
      <Text class="text-ui-sm font-semibold text-foreground">{props.title}</Text>
      <Text class="text-ui-xs text-muted-foreground">{String(props.count)}</Text>
    </View>
  );
}

/** A list of the table's objects: one row each, the selected one in `selected`. */
function ObjectGrid(props: {
  label: string;
  columns: { title: string; width?: number; mono?: boolean; muted?: boolean }[];
  rows: string[][];
  selected: { (): number | null; set(value: number | null): void };
  /** Cells to set apart: a disabled constraint, an unusable index. */
  cellClasses?: { row: number; column: number; class: string }[];
  empty: string;
  onMenu?: (row: number, event: DataTableContextMenu) => void;
  onOpen?: (row: number) => void;
}) {
  if (!props.rows.length)
    return (
      <View class="flex-1 items-center justify-center">
        <Text class="text-ui-sm text-muted-foreground">{props.empty}</Text>
      </View>
    );
  return (
    <DataTable
      class="flex-1"
      accessibilityLabel={props.label}
      fontFamily={gridFontFamily()}
      fontSize={gridFontSize()}
      rowHeight={gridRowHeight()}
      headerHeight={gridRowHeight()}
      stripe={gridStripe()}
      resizableColumns
      classes={GRID_CLASSES}
      selection={props.selected() != null ? { row: props.selected()! } : null}
      onSelectionChange={({ selection }) => props.selected.set(selection?.row ?? null)}
      onContextMenu={(event) => {
        if (event.row == null || !props.onMenu) return;
        props.selected.set(event.row);
        props.onMenu(event.row, event);
      }}
      onDoublePress={({ target }) => target.row != null && props.onOpen?.(target.row)}
      cellClasses={props.cellClasses}
      columns={[
        ...props.columns.map((c, i) => ({
          key: String(i),
          title: c.title,
          ...(c.width ? { width: c.width } : { minWidth: 120, autoFit: true }),
          cellClass: [c.mono ? "font-mono" : "", c.muted ? "text-muted-foreground" : ""].join(" ").trim() || null,
        })),
        { key: "__fill", title: "", width: 0, minWidth: 0, grow: 1, resizable: false, selectable: false },
      ]}
      data={props.rows}
    />
  );
}

const popup = (items: MenuItem[], event: DataTableContextMenu) => void Menu.popup(items, { x: event.x, y: event.y });
const run = (statements: string[], done: string) => runTableStatements(tab().id, statements, done).then(() => undefined);

// --- 索引 ---

function indexKeys(index: IndexInfo): string {
  return index.columns.map((c) => `${c.name}${c.descending ? " DESC" : ""}`).join(", ");
}

export function IndexesPane() {
  const selected = signal<number | null>(null);
  const creating = signal(false);
  // In JSX: the details arrive after the pane is built.
  return <View class="flex-1">{withDetails((d) => {
    const dialect = connectionKindOf(tab().connectionId);
    const current = () => (selected() != null ? d.indexes[selected()!] ?? null : null);
    const drop = (index: IndexInfo) => void run([dropIndexSql(object().schema, index.name, dialect, object().name)], `已删除索引 ${index.name}`);
    const rebuild = (index: IndexInfo) => void run([rebuildIndexSql(object().schema, index.name, dialect, object().name)], `已重建索引 ${index.name}`);
    const byConstraint = (index: IndexInfo) => (index.constraint ? `由约束 ${index.constraint} 维护：删除约束时一并删除` : "");
    return (
      <View class="flex-1">
        <Toolbar hint="由主键或唯一约束维护的索引要在「约束」里删除">
          <Button label="新建索引" icon="plus" variant="ghost" size="sm" onPress={() => creating.set(true)} />
          <Button
            label="删除"
            accessibilityLabel="删除索引"
            icon="trash"
            variant="ghost"
            size="sm"
            disabled={!current() || !!current()!.constraint}
            hint={current() ? byConstraint(current()!) || undefined : undefined}
            onPress={() => current() && drop(current()!)}
          />
          {dialect !== "mysql" ? (
            <Button label="重建" accessibilityLabel="重建索引" icon="refresh" variant="ghost" size="sm" disabled={!current()} onPress={() => current() && rebuild(current()!)} />
          ) : null}
        </Toolbar>
        <ObjectGrid
          label="索引"
          selected={selected}
          empty="这张表没有索引"
          columns={[{ title: "名称", mono: true }, { title: "列", mono: true }, { title: "唯一", width: 64 }, { title: "类型", muted: true }, { title: "状态", width: 90 }, { title: "约束", mono: true, muted: true }]}
          rows={d.indexes.map((i) => [i.name, indexKeys(i), i.unique ? "是" : "", i.indexType, i.status, i.constraint ?? ""])}
          cellClasses={d.indexes.flatMap((i, row) => (i.status === "UNUSABLE" ? [{ row, column: 4, class: "text-destructive font-medium" }] : []))}
          onMenu={(row, event) => {
            const index = d.indexes[row];
            popup(
              [
                ...(dialect !== "mysql" ? [{ label: "重建索引", onSelect: () => rebuild(index) }] : []),
                { label: index.constraint ? `删除索引（${byConstraint(index)}）` : "删除索引", disabled: !!index.constraint, onSelect: () => drop(index) },
                { type: "separator" },
                { label: "复制名称", onSelect: () => void copyText(index.name, "索引名") },
              ],
              event,
            );
          }}
        />
        {creating() ? <IndexDialog onClose={() => creating.set(false)} /> : null}
      </View>
    );
  })}</View>;
}

// --- 约束（主键、唯一、检查） ---

function constraintMenu(c: ConstraintInfo): MenuItem[] {
  const { schema, name: table } = object();
  const dialect = connectionKindOf(tab().connectionId);
  const canToggle = dialect === "oracle" || (dialect === "mssql" && (c.kind === "check" || c.kind === "foreignKey"));
  return [
    ...(canToggle
      ? [{ label: c.enabled ? "停用约束" : "启用约束", onSelect: () => void run([constraintEnabledSql(schema, table, c.name, !c.enabled, dialect)], `约束 ${c.name} 已${c.enabled ? "停用" : "启用"}`) }]
      : []),
    ...(dialect !== "sqlite"
      ? [{ label: "删除约束", onSelect: () => void run([dropConstraintSql(schema, table, c.name, dialect, c.kind)], `已删除约束 ${c.name}`) }]
      : []),
    { type: "separator" },
    { label: "复制名称", onSelect: () => void copyText(c.name, "约束名") },
  ];
}

const stateText = (c: { enabled: boolean }) => (c.enabled ? "启用" : "停用");
const disabledCells = (list: { enabled: boolean }[], column: number) =>
  list.flatMap((c, row) => (c.enabled ? [] : [{ row, column, class: "text-warning font-medium" }]));

export function ConstraintsPane() {
  const selected = signal<number | null>(null);
  const creating = signal(false);
  // In JSX: the details arrive after the pane is built.
  return <View class="flex-1">{withDetails((d) => {
    const dialect = connectionKindOf(tab().connectionId);
    const list = d.constraints.filter((c) => c.kind !== "foreignKey");
    const current = () => (selected() != null ? list[selected()!] ?? null : null);
    return (
      <View class="flex-1">
        <Toolbar hint={dialect === "sqlite" ? "SQLite 修改约束需通过重建表完成" : "外键在「外键」里管理 · 右键查看更多操作"}>
          {dialect !== "sqlite" ? <Button label="新建约束" icon="plus" variant="ghost" size="sm" onPress={() => creating.set(true)} /> : null}
          {dialect === "oracle" || dialect === "mssql" ? (
            <Button
              label={current() && !current()!.enabled ? "启用" : "停用"}
              accessibilityLabel={current() && !current()!.enabled ? "启用约束" : "停用约束"}
              variant="ghost"
              size="sm"
              disabled={!current() || (dialect === "mssql" && current()!.kind !== "check")}
              onPress={() => {
                const c = current()!;
                void run([constraintEnabledSql(object().schema, object().name, c.name, !c.enabled, dialect)], `约束 ${c.name} 已${c.enabled ? "停用" : "启用"}`);
              }}
            />
          ) : null}
          {dialect !== "sqlite" ? (
            <Button
              label="删除"
              accessibilityLabel="删除约束"
              icon="trash"
              variant="ghost"
              size="sm"
              disabled={!current()}
              onPress={() => void run([dropConstraintSql(object().schema, object().name, current()!.name, dialect, current()!.kind)], `已删除约束 ${current()!.name}`)}
            />
          ) : null}
        </Toolbar>
        <ObjectGrid
          label="约束"
          selected={selected}
          empty="这张表没有主键、唯一或检查约束"
          columns={[{ title: "名称", mono: true }, { title: "类型", width: 64 }, { title: "列 / 条件", mono: true }, { title: "状态", width: 64 }, { title: "已验证", width: 72 }]}
          rows={list.map((c) => [c.name, CONSTRAINT_LABELS[c.kind], c.kind === "check" ? c.condition ?? "" : c.columns.join(", "), stateText(c), c.validated ? "是" : "否"])}
          cellClasses={[
            ...disabledCells(list, 3),
            ...list.flatMap((c, row) => (c.kind === "primaryKey" ? [{ row, column: 1, class: "text-signal font-medium" }] : [])),
          ]}
          onMenu={(row, event) => popup(constraintMenu(list[row]), event)}
        />
        {creating() ? <ConstraintDialog hasPrimaryKey={list.some((c) => c.kind === "primaryKey")} onClose={() => creating.set(false)} /> : null}
      </View>
    );
  })}</View>;
}

// --- 外键 ---

export function ForeignKeysPane() {
  const outgoing = signal<number | null>(null);
  const incoming = signal<number | null>(null);
  const creating = signal(false);
  // In JSX: the details arrive after the pane is built.
  return <View class="flex-1">{withDetails((d) => {
    const dialect = connectionKindOf(tab().connectionId);
    const keys = d.constraints.filter((c) => c.kind === "foreignKey");
    const current = () => (outgoing() != null ? keys[outgoing()!] ?? null : null);
    const openTarget = (schema: string, table: string) => openTableOf(tab().connectionId, { schema, name: table, view: false }, "columns");
    return (
      <View class="flex-1">
        <Toolbar hint="双击打开对应的表">
          {dialect !== "sqlite" ? (
            <>
              <Button label="新建外键" icon="plus" variant="ghost" size="sm" onPress={() => creating.set(true)} />
              <Button
                label="删除"
                accessibilityLabel="删除外键"
                icon="trash"
                variant="ghost"
                size="sm"
                disabled={!current()}
                onPress={() => void run([dropConstraintSql(object().schema, object().name, current()!.name, dialect, "foreignKey")], `已删除外键 ${current()!.name}`)}
              />
            </>
          ) : null}
        </Toolbar>
        <View class="flex-1">
          <SectionTitle title="本表的外键" count={keys.length} />
          <ObjectGrid
            label="本表的外键"
            selected={outgoing}
            empty="这张表没有外键"
            columns={[{ title: "名称", mono: true }, { title: "列", mono: true }, { title: "引用表", mono: true }, { title: "引用列", mono: true }, { title: "删除时" }, { title: "状态", width: 64 }]}
            rows={keys.map((k) => [k.name, k.columns.join(", "), `${k.references?.schema}.${k.references?.table}`, k.references?.columns.join(", ") ?? "", ON_DELETE_LABELS[k.references?.onDelete ?? ""] ?? k.references?.onDelete ?? "", stateText(k)])}
            cellClasses={disabledCells(keys, 5)}
            onOpen={(row) => keys[row].references && openTarget(keys[row].references!.schema, keys[row].references!.table)}
            onMenu={(row, event) => {
              const key = keys[row];
              popup(
                [
                  { label: `打开 ${key.references?.table ?? ""}`, disabled: !key.references, onSelect: () => openTarget(key.references!.schema, key.references!.table) },
                  { type: "separator" },
                  ...constraintMenu(key),
                ],
                event,
              );
            }}
          />
        </View>
        <View class="flex-1 border-t border-border">
          <SectionTitle title="引用本表的外键" count={d.referencedBy.length} />
          <ObjectGrid
            label="引用本表的外键"
            selected={incoming}
            empty="没有其他表引用这张表"
            columns={[{ title: "表", mono: true }, { title: "外键名称", mono: true }, { title: "列", mono: true }, { title: "引用本表的列", mono: true }, { title: "删除时" }, { title: "状态", width: 64 }]}
            rows={d.referencedBy.map((k) => [`${k.schema}.${k.table}`, k.name, k.columns.join(", "), k.referencedColumns.join(", "), ON_DELETE_LABELS[k.onDelete] ?? k.onDelete, stateText(k)])}
            cellClasses={disabledCells(d.referencedBy, 5)}
            onOpen={(row) => openTarget(d.referencedBy[row].schema, d.referencedBy[row].table)}
            onMenu={(row, event) => {
              const key = d.referencedBy[row];
              popup(
                [
                  { label: `打开 ${key.table}`, onSelect: () => openTarget(key.schema, key.table) },
                  { label: "复制名称", onSelect: () => void copyText(key.name, "外键名") },
                ],
                event,
              );
            }}
          />
        </View>
        {creating() ? <ForeignKeyDialog onClose={() => creating.set(false)} /> : null}
      </View>
    );
  })}</View>;
}

// --- 触发器 ---

export function TriggersPane() {
  const selected = signal<number | null>(0);
  // In JSX: the details arrive after the pane is built.
  return <View class="flex-1">{withDetails((d) => {
    const dialect = connectionKindOf(tab().connectionId);
    const canToggle = dialect === "oracle" || dialect === "postgres" || dialect === "mssql";
    const current = () => d.triggers[selected() ?? -1] ?? null;
    const toggle = (name: string, enabled: boolean) =>
      void run([triggerEnabledSql(object().schema, name, enabled, dialect, object().name)], `触发器 ${name} 已${enabled ? "启用" : "停用"}`);
    const drop = (name: string) => void run([dropTriggerSql(object().schema, name, dialect, object().name)], `已删除触发器 ${name}`);
    return (
      <View class="flex-1">
        <Toolbar hint="修改触发器：「在查询中打开」，编辑后执行">
          {canToggle ? (
            <Button
              label={current() && !current()!.enabled ? "启用" : "停用"}
              accessibilityLabel={current() && !current()!.enabled ? "启用触发器" : "停用触发器"}
              variant="ghost"
              size="sm"
              disabled={!current()}
              onPress={() => toggle(current()!.name, !current()!.enabled)}
            />
          ) : null}
          <Button label="删除" accessibilityLabel="删除触发器" icon="trash" variant="ghost" size="sm" disabled={!current()} onPress={() => drop(current()!.name)} />
          <Button
            label="在查询中打开"
            icon="query"
            variant="ghost"
            size="sm"
            disabled={!current()}
            onPress={() => newQueryTab(current()!.source, `${current()!.name}`, tab().connectionId)}
          />
        </Toolbar>
        <View class={d.triggers.length ? "h-44" : "flex-1"}>
          <ObjectGrid
            label="触发器"
            selected={selected}
            empty="这张表没有触发器"
            columns={[{ title: "名称", mono: true }, { title: "时机" }, { title: "事件" }, { title: "状态", width: 64 }]}
            rows={d.triggers.map((t) => [t.name, t.timing, t.event, stateText(t)])}
            cellClasses={disabledCells(d.triggers, 3)}
            onMenu={(row, event) => {
              const t = d.triggers[row];
              popup(
                [
                  ...(canToggle ? [{ label: t.enabled ? "停用触发器" : "启用触发器", onSelect: () => toggle(t.name, !t.enabled) }] : []),
                  { label: "删除触发器", onSelect: () => drop(t.name) },
                  { type: "separator" },
                  { label: "复制源码", onSelect: () => void copyText(t.source, "触发器源码") },
                ],
                event,
              );
            }}
          />
        </View>
        {current() ? <SqlCodeView class="flex-1 bg-background border-t border-border" label="触发器源码" value={current()!.source} /> : null}
      </View>
    );
  })}</View>;
}

// --- 信息 ---

function Fact(props: { label: string; value: string; note?: string }) {
  return (
    <View class="flex-row items-start gap-3 min-h-7 py-1 min-w-0">
      <Text class="w-28 shrink-0 text-ui-sm text-muted-foreground text-right">{props.label}</Text>
      <Text class="shrink-0 text-ui-sm text-foreground font-mono">{props.value}</Text>
      {props.note ? <Text class="flex-1 min-w-0 text-ui-xs text-muted-foreground">{props.note}</Text> : null}
    </View>
  );
}

export function InfoPane() {
  const comment = signal<string | null>(null);
  const renaming = signal("");
  // In JSX: the details arrive after the pane is built.
  return <View class="flex-1">{withDetails((d) => {
    const dialect = connectionKindOf(tab().connectionId);
    const view = object().view;
    const { schema, name } = object();
    const draft = () => comment() ?? d.comment ?? "";
    const kind = view ? "视图" : d.stats.temporary ? "临时表" : d.stats.partitioned ? "分区表" : "表";
    // Lazy closure so typing into `新表名` never tracks `renaming()` inside `withDetails` and remounts InfoPane.
    const renameError = () => (renaming().trim() ? nameError(renaming()) : null);
    const renamedLabel = () => (dialect === "oracle" ? storedName(renaming()) : renaming().trim());
    return (
      <Scroll class="flex-1">
        <View class="p-5 gap-5">
          <View class="gap-0.5">
            <Fact label="类型" value={kind} />
            <Fact label="列" value={String(tableColumns(tab()).length)} />
            {view ? null : (
              <>
                <Fact label="行数" value={d.stats.numRows != null ? d.stats.numRows.toLocaleString() : "—"} note={d.stats.lastAnalyzed ? `统计于 ${d.stats.lastAnalyzed}，不是实时计数` : "还没有收集过统计信息"} />
                <Fact label="占用空间" value={sizeText(d.stats.sizeBytes)} note={d.stats.sizeBytes == null ? (dialect === "oracle" ? "没有权限读取空间统计（DBA_SEGMENTS）" : undefined) : dialect === "oracle" ? "表段，不含索引和大字段（LOB）" : undefined} />
                <Fact label="表空间" value={d.stats.tablespace ?? "—"} />
                <Fact label="索引 / 约束" value={`${d.indexes.length} / ${d.constraints.length}`} />
                <Fact label="触发器" value={String(d.triggers.length)} />
              </>
            )}
            <Fact label="创建时间" value={d.stats.created ?? "—"} />
            <Fact label="最后修改结构" value={d.stats.lastDdl ?? "—"} />
          </View>

          {dialect !== "sqlite" ? (
            <View class="gap-2">
              <Text class="text-ui-sm font-semibold text-foreground">注释</Text>
              <View class="flex-row items-center gap-2">
                <TextField label="表注释" class="flex-1" value={draft()} placeholder="没有注释" onChange={(v) => comment.set(v)} />
                <Button
                  label="保存注释"
                  variant="secondary"
                  disabled={draft().trim() === (d.comment ?? "").trim()}
                  onPress={() => void run([tableCommentSql(schema, name, draft(), dialect)], "注释已保存").then(() => comment.set(null))}
                />
              </View>
            </View>
          ) : null}

          <View class="gap-2">
            <Text class="text-ui-sm font-semibold text-foreground">操作</Text>
            {view ? null : (
              <View class="flex-row flex-wrap items-center gap-2">
                <TextField label="新表名" mono class="w-64" value={renaming()} placeholder={`${name} 的新名称`} invalid={!!renameError()} onChange={(v) => renaming.set(v)} />
                <Button
                  label="重命名"
                  variant="secondary"
                  disabled={!renaming().trim() || !!renameError()}
                  onPress={() =>
                    void runTableStatements(tab().id, [renameTableSql(schema, name, renaming(), dialect)], `已重命名为 ${renamedLabel()}`, { renamedTo: renamedLabel() }).then((ok) => ok && renaming.set(""))
                  }
                />
                <Text class="text-ui-xs text-muted-foreground">引用它的视图、存储过程可能需要同步修改</Text>
              </View>
            )}
            <View class="flex-row flex-wrap items-center gap-2">
              {view ? null : (
                <>
                  <Button
                    label="收集统计信息"
                    variant="secondary"
                    hint={
                      dialect === "oracle"
                        ? "DBMS_STATS.GATHER_TABLE_STATS，更新行数等统计"
                        : dialect === "mssql"
                          ? "UPDATE STATISTICS，更新查询优化器的表统计信息"
                          : "ANALYZE，更新查询优化器的表统计信息"
                    }
                    onPress={() => void run([gatherStatsSql(schema, name, dialect)], "统计信息已更新")}
                  />
                  <Button
                    label="清空表…"
                    variant="secondary"
                    hint={dialect === "sqlite" ? "DELETE FROM：删除表中全部行" : "TRUNCATE：删除全部行，不能回滚"}
                    onPress={() => void run([truncateTableSql(schema, name, dialect)], `已清空 ${name}`)}
                  />
                </>
              )}
              <Button
                label={view ? "删除视图…" : "删除表…"}
                variant="danger"
                hint={view ? undefined : dialect === "oracle" ? "DROP TABLE：表进入回收站，可用 FLASHBACK TABLE 恢复" : "DROP TABLE：永久删除整张表及其数据"}
                onPress={() => void runTableStatements(tab().id, [dropTableSql(schema, name, view, dialect)], `已删除 ${name}`, { dropped: true })}
              />
            </View>
          </View>
        </View>
      </Scroll>
    );
  })}</View>;
}

// --- DDL ---

export function DdlPane(props: { pending: string[] }) {
  const isConnected = computed(() => {
    const cid = tab().connectionId;
    return !!cid && sessions()[cid]?.state === "open";
  });
  effect(() => {
    const t = tab();
    if (t.connectionId && isConnected() && t.object) void ensureDdl(t.connectionId, t.object.schema, t.object.name);
  });
  const loaded = computed(() => tableDdlCache()[keyOf()] ?? null);
  const dialect = () => connectionKindOf(tab().connectionId);
  const text = computed(() => {
    const state = loaded();
    let base: string;
    if (!isConnected()) base = "-- 数据库连接已断开，请重新连接后查看最新 DDL";
    else if (!state || state.state === "loading") base = "-- 正在从数据库读取 DDL…";
    else if (state.state === "error")
      base = `-- 读取 DDL 失败：${state.message}\n-- 下面根据列信息生成，不含约束名、索引和存储参数\n${createTableSql(object().schema, object().name, tableColumns(tab()), dialect())}`;
    else base = state.value;
    return props.pending.length ? `${base}\n\n-- 尚未执行的修改\n${props.pending.join("\n")}` : base;
  });
  return (
    <View class="flex-1">
      <View class="flex-row items-center gap-1 px-2 h-9 border-b border-border bg-muted/60">
        <Button label="复制" icon="copy" variant="ghost" size="sm" onPress={() => void copyText(text(), " DDL")} />
        <Button label="在查询中打开" icon="query" variant="ghost" size="sm" onPress={() => newQueryTab(text(), `${object().name} DDL`, tab().connectionId)} />
        <View class="flex-1" />
        {loaded()?.state === "ready" && dialect() === "oracle" ? <Badge label="DBMS_METADATA" /> : null}
        <IconButton
          label="重新读取 DDL"
          icon="refresh"
          size="sm"
          disabled={!isConnected()}
          onPress={() => tab().connectionId && isConnected() && void ensureDdl(tab().connectionId!, object().schema, object().name, true)}
        />
      </View>
      {loaded()?.state === "error" ? (
        <View class="px-3 py-2">
          <Notice tone="warning" text="没能从数据库读取 DDL，下面是根据列信息生成的简化版本" />
        </View>
      ) : null}
      <SqlCodeView class="flex-1 bg-background border-t border-border" label="DDL" value={text()} />
    </View>
  );
}
