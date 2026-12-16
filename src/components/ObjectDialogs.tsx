// New indexes, constraints and foreign keys of the active table tab's table.
// Each previews its SQL and runs it at once (after the usual confirmation).
import { computed, keymap, Scroll, signal, Text, View, type JSX } from "nsh";
import { quoteIdentifier, storedName } from "../sql/ddl";
import {
  addConstraintSql,
  constraintErrors,
  type ConstraintDraft,
  createIndexSql,
  type IndexDraft,
  nameError,
  ON_DELETE_LABELS,
  type OnDelete,
} from "../sql/objects";
import { runTableStatements } from "../state/commands";
import { cachedColumns, ensureColumns } from "../state/live";
import { activeTab, catalogOf, connectionKindOf, tableColumns } from "../state/store";
import { Button } from "../ui/Button";
import { CheckField, Row, Segmented, SelectField, TextField } from "../ui/form";
import { Notice, Panel } from "../ui/surface";

const tab = () => activeTab()!;
const object = () => tab().object!;

/** Columns picked in order: the order is the key's. */
function ColumnPicker(props: { label: string; columns: string[]; picked: string[]; onChange: (picked: string[]) => void; extra?: (column: string) => JSX.Element | null }) {
  return (
    <Scroll class="max-h-44 rounded-(--radius) border border-input bg-card">
      <View class="p-1">
        {props.columns.length === 0 ? <Text class="px-2 py-1 text-ui-sm text-muted-foreground">没有可选的列</Text> : null}
        {props.columns.map((column) => {
          const at = props.picked.indexOf(column);
          return (
            <View class="flex-row items-center min-w-0">
              <View class="flex-1 min-w-0">
                <CheckField
                  row
                  hideLabel
                  label={column}
                  accessibilityLabel={`${props.label} ${column}`}
                  checked={at >= 0}
                  onChange={(on) => props.onChange(on ? [...props.picked, column] : props.picked.filter((c) => c !== column))}
                >
                  <Text class="flex-1 min-w-0 text-ui-sm font-mono text-foreground line-clamp-1">{column}</Text>
                  {at >= 0 ? <Text class="shrink-0 text-ui-xs text-muted-foreground">{`第 ${at + 1} 列`}</Text> : null}
                </CheckField>
              </View>
              {at >= 0 && props.extra ? props.extra(column) : null}
            </View>
          );
        })}
      </View>
    </Scroll>
  );
}

function Preview(props: { sql: string; errors: string[] }) {
  return (
    <View class="gap-2">
      {props.errors.map((e) => (
        <Notice tone="warning" text={e} />
      ))}
      <View class="gap-1 px-3 py-2 rounded-(--radius) bg-muted border border-border">
        <Text class="text-ui-xs font-medium text-muted-foreground">SQL 预览</Text>
        <Text class="text-ui-sm font-mono text-foreground">{props.errors.length ? "填写完整后显示" : props.sql}</Text>
      </View>
    </View>
  );
}

function Footer(props: { label: string; disabled: boolean; busy: boolean; onCancel: () => void; onSubmit: () => void }) {
  return (
    <>
      <Button label="取消" onPress={props.onCancel} />
      <Button label={props.label} variant="primary" disabled={props.disabled || props.busy} loading={props.busy} onPress={props.onSubmit} />
    </>
  );
}

async function submit(busy: { set(v: boolean): void }, statements: string[], done: string, close: () => void) {
  busy.set(true);
  const ok = await runTableStatements(tab().id, statements, done);
  busy.set(false);
  if (ok) close();
}

export function IndexDialog(props: { onClose: () => void }) {
  const { schema, name: table } = object();
  const dialect = connectionKindOf(tab().connectionId);
  const columns = tableColumns(tab()).map((c) => c.name);
  const draft = signal<IndexDraft>({ name: `IDX_${table}_`.slice(0, 128), unique: false, bitmap: false, columns: [] });
  const busy = signal(false);
  const set = (change: Partial<IndexDraft>) => draft.set({ ...draft(), ...change });
  const errors = computed(() => [nameError(draft().name), draft().columns.length ? null : "至少选择一列"].filter((e): e is string => !!e));
  const sql = computed(() => (errors().length ? "" : createIndexSql(schema, table, draft(), dialect)));
  const indexLabel = () => (dialect === "oracle" ? storedName(draft().name) : draft().name.trim());
  const go = () => !errors().length && void submit(busy, [sql()], `已创建索引 ${indexLabel()}`, props.onClose);
  keymap.bind({ escape: props.onClose, "mod+enter": go }, { when: "always" });
  return (
    <Panel label="新建索引" icon="plus" title="新建索引" subtitle={`${schema}.${table} · 确认后立即执行`} width="md" onClose={props.onClose} footer={<Footer label="创建" disabled={!!errors().length} busy={busy()} onCancel={props.onClose} onSubmit={go} />}>
      <Scroll class="max-h-[420px]">
      <View class="gap-3 px-5 pt-1 pb-4">
        <Row label="名称" hint={dialect === "oracle" ? "不加引号的名称会转成大写" : undefined}>
          <TextField label="索引名称" mono value={draft().name} autoFocus onChange={(name) => set({ name })} />
        </Row>
        <Row label="类型">
          <Segmented
            label="索引类型"
            value={draft().unique ? "unique" : draft().bitmap ? "bitmap" : "normal"}
            options={[
              { value: "normal", label: "普通" },
              { value: "unique", label: "唯一" },
              ...(dialect === "oracle" ? [{ value: "bitmap", label: "位图" }] : []),
            ]}
            onChange={(kind) => set({ unique: kind === "unique", bitmap: kind === "bitmap" })}
          />
        </Row>
        <Row label="列" hint="按勾选的顺序组成索引键">
          <ColumnPicker
            label="索引列"
            columns={columns}
            picked={draft().columns.map((c) => c.name)}
            onChange={(picked) => set({ columns: picked.map((name) => draft().columns.find((c) => c.name === name) ?? { name, descending: false }) })}
            extra={(column) => (
              <CheckField
                hideLabel
                label="降序"
                accessibilityLabel={`${column} 降序`}
                checked={!!draft().columns.find((c) => c.name === column)?.descending}
                onChange={(descending) => set({ columns: draft().columns.map((c) => (c.name === column ? { ...c, descending } : c)) })}
              >
                <Text class="pr-2 text-ui-xs text-muted-foreground">降序</Text>
              </CheckField>
            )}
          />
        </Row>
        <Preview sql={sql()} errors={errors()} />
      </View>
      </Scroll>
    </Panel>
  );
}

type KeyKind = "primaryKey" | "unique" | "check";

export function ConstraintDialog(props: { hasPrimaryKey: boolean; onClose: () => void }) {
  const { schema, name: table } = object();
  const dialect = connectionKindOf(tab().connectionId);
  const columns = tableColumns(tab()).map((c) => c.name);
  const kind = signal<KeyKind>(props.hasPrimaryKey ? "unique" : "primaryKey");
  const name = signal("");
  const picked = signal<string[]>([]);
  const condition = signal("");
  const busy = signal(false);
  const draft = computed<ConstraintDraft>(() => ({ kind: kind(), name: name(), columns: kind() === "check" ? [] : picked(), condition: condition(), references: null }));
  const errors = computed(() => constraintErrors(draft()));
  // Only once complete: a foreign key without its target has no SQL yet.
  const sql = computed(() => (errors().length ? "" : addConstraintSql(schema, table, draft(), dialect)));
  const go = () => !errors().length && void submit(busy, [sql()], "约束已添加", props.onClose);
  keymap.bind({ escape: props.onClose, "mod+enter": go }, { when: "always" });
  return (
    <Panel label="新建约束" icon="plus" title="新建约束" subtitle={`${schema}.${table} · 确认后立即执行`} width="md" onClose={props.onClose} footer={<Footer label="添加" disabled={!!errors().length} busy={busy()} onCancel={props.onClose} onSubmit={go} />}>
      <Scroll class="max-h-[420px]">
      <View class="gap-3 px-5 pt-1 pb-4">
        <Row label="类型" hint={props.hasPrimaryKey ? "这张表已有主键" : null}>
          <Segmented
            label="约束类型"
            value={kind()}
            options={[
              { value: "primaryKey", label: "主键", disabled: props.hasPrimaryKey },
              { value: "unique", label: "唯一" },
              { value: "check", label: "检查" },
            ]}
            onChange={(k) => kind.set(k)}
          />
        </Row>
        <Row label="名称" hint={dialect === "oracle" ? "可留空，由数据库自动命名（SYS_C…）" : "可留空，由数据库自动命名"}>
          <TextField label="约束名称" mono value={name()} placeholder={kind() === "primaryKey" ? `PK_${table}` : kind() === "unique" ? `UK_${table}_` : `CK_${table}_`} autoFocus onChange={(v) => name.set(v)} />
        </Row>
        {kind() === "check" ? (
          <Row label="条件" hint="SQL 条件表达式，例如 STATUS IN ('A', 'D') 或 AMOUNT >= 0">
            <TextField label="检查条件" mono value={condition()} onChange={(v) => condition.set(v)} />
          </Row>
        ) : (
          <Row label="列" hint="按勾选的顺序组成键；表中已有重复值或 NULL 时会失败">
            <ColumnPicker label="约束列" columns={columns} picked={picked()} onChange={(p) => picked.set(p)} />
          </Row>
        )}
        <Preview sql={sql()} errors={errors()} />
      </View>
      </Scroll>
    </Panel>
  );
}

export function ForeignKeyDialog(props: { onClose: () => void }) {
  const { schema, name: table } = object();
  const connectionId = tab().connectionId;
  const dialect = connectionKindOf(connectionId);
  const columns = tableColumns(tab()).map((c) => c.name);
  const tables = catalogOf(connectionId).tables.filter((t) => !t.view);
  const name = signal(`FK_${table}_`);
  const picked = signal<string[]>([]);
  const target = signal<string>("");
  const targetPicked = signal<string[] | null>(null);
  const onDelete = signal<OnDelete>("NO ACTION");
  const busy = signal(false);

  const targetRef = computed(() => {
    const [s, ...rest] = target().split(".");
    return target() ? { schema: s, table: rest.join(".") } : null;
  });
  const targetColumns = computed(() => {
    const ref = targetRef();
    const loaded = ref ? cachedColumns(connectionId, ref.schema, ref.table) : null;
    return loaded?.state === "ready" ? loaded.value : [];
  });
  // Until the user picks, the target's primary key.
  const referenced = computed(() => targetPicked() ?? targetColumns().filter((c) => c.primaryKey).map((c) => c.name));
  function chooseTarget(value: string) {
    target.set(value);
    targetPicked.set(null);
    const ref = targetRef();
    if (ref && connectionId) void ensureColumns(connectionId, ref.schema, ref.table);
  }

  const draft = computed<ConstraintDraft>(() => ({
    kind: "foreignKey",
    name: name(),
    columns: picked(),
    condition: "",
    references: targetRef() ? { ...targetRef()!, columns: referenced(), onDelete: onDelete() } : null,
  }));
  const errors = computed(() => constraintErrors(draft()));
  // Only once complete: a foreign key without its target has no SQL yet.
  const sql = computed(() => (errors().length ? "" : addConstraintSql(schema, table, draft(), dialect)));
  const go = () => !errors().length && void submit(busy, [sql()], `已添加外键 ${name().trim() ? quoteIdentifier(name(), dialect) : ""}`, props.onClose);
  keymap.bind({ escape: props.onClose, "mod+enter": go }, { when: "always" });

  return (
    <Panel label="新建外键" icon="plus" title="新建外键" subtitle={`${schema}.${table} · 确认后立即执行`} width="lg" onClose={props.onClose} footer={<Footer label="添加" disabled={!!errors().length} busy={busy()} onCancel={props.onClose} onSubmit={go} />}>
      <Scroll class="max-h-[420px]">
      <View class="gap-3 px-5 pt-1 pb-4">
        <Row label="名称" hint="可留空，由数据库命名">
          <TextField label="外键名称" mono value={name()} autoFocus onChange={(v) => name.set(v)} />
        </Row>
        <Row label="引用表" hint={tables.length ? null : "左侧树里还没有读取到表；展开对应模式后再试"}>
          <SelectField
            label="被引用的表"
            searchable
            value={target()}
            items={tables.map((t) => ({ value: `${t.schema}.${t.name}`, title: t.name, group: t.schema }))}
            onChange={chooseTarget}
          />
        </Row>
        <View class="flex-row gap-4">
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-ui-xs font-medium text-muted-foreground line-clamp-1">本表的列</Text>
            <ColumnPicker label="外键列" columns={columns} picked={picked()} onChange={(p) => picked.set(p)} />
          </View>
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-ui-xs font-medium text-muted-foreground line-clamp-1">{targetRef() ? `${targetRef()!.table} 的列（默认为它的主键）` : "被引用的列"}</Text>
            <ColumnPicker label="被引用列" columns={targetColumns().map((c) => c.name)} picked={referenced()} onChange={(p) => targetPicked.set(p)} />
          </View>
        </View>
        <Row label="删除时">
          <SelectField
            label="删除被引用的行时"
            value={onDelete()}
            items={(["NO ACTION", "CASCADE", "SET NULL"] as OnDelete[]).map((v) => ({ value: v, title: ON_DELETE_LABELS[v] }))}
            onChange={(v) => onDelete.set(v as OnDelete)}
          />
        </Row>
        <Preview sql={sql()} errors={errors()} />
      </View>
      </Scroll>
    </Panel>
  );
}
