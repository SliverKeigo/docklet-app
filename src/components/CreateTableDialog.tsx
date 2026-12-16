// Create Table wizard: pick a table name, define columns with dialect-specific
// types and primary keys, preview the generated CREATE TABLE SQL, and execute.
// Each column row owns stable per-field signals so typing never remounts inputs.
import { computed, keymap, Scroll, signal, Text, View } from "nsh";
import {
  type CreateColumnDraft,
  createTableStatements,
  emptyDraft,
  storedName,
  typesFor,
  typeSpec,
  validateDraft,
} from "../sql/ddl";
import { nameError } from "../sql/objects";
import { confirmMutation, connect } from "../state/commands";
import { errorText, execute, loadSchemaObjects } from "../state/live";
import { connectionKindOf, isReadOnlyConnection, openTableOf, status } from "../state/store";
import type { DatabaseKind } from "../types/database";
import { Button, IconButton } from "../ui/Button";
import { CheckField, Divider, Row, SelectField, TextField } from "../ui/form";
import { Notice, Panel } from "../ui/surface";

function initialIdColumn(dialect: DatabaseKind): CreateColumnDraft {
  if (dialect === "oracle") {
    return { name: "ID", type: "NUMBER", length: "", precision: "20", scale: "", nullable: false, defaultValue: "", comment: "", primaryKey: true };
  }
  if (dialect === "postgres" || dialect === "mysql" || dialect === "mssql") {
    return { name: "id", type: "BIGINT", length: "", precision: "", scale: "", nullable: false, defaultValue: "", comment: "", primaryKey: true };
  }
  return { name: "id", type: "INTEGER", length: "", precision: "", scale: "", nullable: false, defaultValue: "", comment: "", primaryKey: true };
}

let nextRowKey = 1;
function makeRow(initial: CreateColumnDraft, dialect: DatabaseKind) {
  const id = nextRowKey++;
  const name = signal(initial.name);
  const type = signal(initial.type);
  const length = signal(initial.length);
  const precision = signal(initial.precision);
  const scale = signal(initial.scale);
  const nullable = signal(initial.nullable);
  const defaultValue = signal(initial.defaultValue);
  const comment = signal(initial.comment ?? "");
  const primaryKey = signal(initial.primaryKey);
  const sizeKind = computed(() => typeSpec(type(), dialect).size);
  const toDraft = (): CreateColumnDraft => ({
    name: name(),
    type: type(),
    length: length(),
    precision: precision(),
    scale: scale(),
    nullable: nullable(),
    defaultValue: defaultValue(),
    comment: comment(),
    primaryKey: primaryKey(),
  });
  return { id, name, type, length, precision, scale, nullable, defaultValue, comment, primaryKey, sizeKind, toDraft };
}

export function CreateTableDialog(props: { connectionId: string; schema: string; onClose: () => void }) {
  const dialect = connectionKindOf(props.connectionId);
  const catalogTypes = typesFor(dialect);
  const typeItems = catalogTypes.map((t) => ({ value: t.name, title: t.name, group: t.group }));
  const readOnly = isReadOnlyConnection(props.connectionId);

  const tableName = signal("");
  const tableComment = signal("");
  const rows = signal([
    makeRow(initialIdColumn(dialect), dialect),
    makeRow({ ...emptyDraft(dialect), name: dialect === "oracle" ? "NAME" : "name", primaryKey: false }, dialect),
  ]);
  const touched = signal(false);
  const busy = signal(false);
  const runError = signal<string | null>(null);

  function addColumn() {
    rows.set([...rows(), makeRow({ ...emptyDraft(dialect), primaryKey: false }, dialect)]);
  }

  function removeColumn(id: number) {
    if (rows().length <= 1) return;
    rows.set(rows().filter((r) => r.id !== id));
  }

  const columns = computed<CreateColumnDraft[]>(() => rows().map((r) => r.toDraft()));

  const errors = computed(() => {
    const out: string[] = [];
    const nameErr = nameError(tableName());
    if (nameErr) out.push(`表名：${nameErr}`);
    const cols = columns();
    if (!cols.length) out.push("至少需要一列");
    cols.forEach((col, i) => {
      const others = cols.filter((_, j) => j !== i).map((c) => c.name);
      const check = validateDraft(col, others, dialect);
      for (const err of Object.values(check.errors)) {
        if (err) out.push(`第 ${i + 1} 列：${err}`);
      }
    });
    return out;
  });

  const statements = computed(() =>
    errors().length ? [] : createTableStatements(props.schema, tableName().trim(), columns(), tableComment(), dialect),
  );

  async function submit() {
    touched.set(true);
    if (errors().length || busy() || readOnly) return;
    busy.set(true);
    runError.set(null);
    try {
      if (!(await connect(props.connectionId))) return;
      const sqls = statements();
      if (!(await confirmMutation(props.connectionId, sqls.join("\n")))) return;
      for (const sql of sqls) {
        await execute(props.connectionId, sql, { allowMutation: true });
      }
      const createdName = dialect === "oracle" ? storedName(tableName()) : tableName().trim();
      await loadSchemaObjects(props.connectionId, props.schema, true);
      status.set(`已创建表 ${props.schema ? `${props.schema}.` : ""}${createdName}`);
      props.onClose();
      openTableOf(props.connectionId, { schema: props.schema, name: createdName, view: false }, "columns");
    } catch (error) {
      runError.set(`创建表失败：${errorText(error)}`);
    } finally {
      busy.set(false);
    }
  }

  keymap.bind({ escape: props.onClose, "mod+enter": () => void submit() }, { when: "always" });

  return (
    <Panel
      label="新建表"
      icon="table"
      title="新建表"
      subtitle={`模式 ${props.schema || "默认"} · 确认后立即执行 CREATE TABLE`}
      width="xl"
      height="h-[520px]"
      onClose={props.onClose}
      footerStart={
        <Button label="添加列" icon="plus" variant="ghost" size="sm" onPress={addColumn} />
      }
      footer={
        <>
          <Button label="取消" onPress={props.onClose} />
          <Button
            label={busy() ? "创建中…" : "创建表"}
            accessibilityLabel="创建表"
            variant="primary"
            loading={busy()}
            disabled={readOnly || (touched() && errors().length > 0)}
            onPress={() => void submit()}
          />
        </>
      }
    >
      <View class="flex-1">
        <View class="gap-3 px-5 pt-1 pb-3">
          {readOnly ? <Notice tone="warning" text="当前连接已开启「只读保护」，无法创建表。" /> : null}
          <View class="flex-row gap-4">
            <View class="flex-1">
              <Row label="表名" error={touched() ? nameError(tableName()) : null}>
                <TextField
                  label="新表名"
                  mono
                  value={tableName()}
                  placeholder={dialect === "oracle" ? "TB_ORDERS" : "orders"}
                  autoFocus
                  invalid={touched() && !!nameError(tableName())}
                  onChange={(v) => tableName.set(v)}
                />
              </Row>
            </View>
            {dialect !== "sqlite" ? (
              <View class="flex-1">
                <Row label="表注释">
                  <TextField label="表注释" value={tableComment()} placeholder="可选" onChange={(v) => tableComment.set(v)} />
                </Row>
              </View>
            ) : null}
          </View>
        </View>
        <Divider />

        <View class="flex-row items-center gap-2 px-5 py-1.5 bg-muted/40 border-b border-border">
          <Text class="w-36 text-ui-xs font-medium text-muted-foreground">列名</Text>
          <Text class="w-36 text-ui-xs font-medium text-muted-foreground">类型</Text>
          <Text class="w-24 text-ui-xs font-medium text-muted-foreground">长度 / 精度</Text>
          <Text class="w-28 text-ui-xs font-medium text-muted-foreground">默认值</Text>
          <Text class="w-12 text-ui-xs font-medium text-muted-foreground text-center">主键</Text>
          <Text class="w-12 text-ui-xs font-medium text-muted-foreground text-center">可空</Text>
          <View class="flex-1" />
        </View>

        <Scroll class="flex-1">
          <View class="px-5 py-2 gap-2">
            {rows().map((row, index) => (
              <View class="flex-row items-center gap-2">
                <View class="w-36">
                  <TextField
                    label={`第 ${index + 1} 列名称`}
                    mono
                    size="sm"
                    value={row.name()}
                    placeholder="column_name"
                    onChange={(v) => row.name.set(v)}
                  />
                </View>
                <View class="w-36">
                  <SelectField
                    label={`第 ${index + 1} 列类型`}
                    compact
                    items={typeItems}
                    value={row.type()}
                    onChange={(t) => {
                      row.type.set(t);
                      row.length.set(typeSpec(t, dialect).defaultLength ?? "");
                      row.precision.set("");
                      row.scale.set("");
                    }}
                  />
                </View>
                <View class="w-24">
                  {row.sizeKind() === "length" ? (
                    <TextField
                      label={`第 ${index + 1} 列长度`}
                      mono
                      size="sm"
                      value={row.length()}
                      placeholder="长度"
                      onChange={(v) => row.length.set(v)}
                    />
                  ) : row.sizeKind() === "precision" || row.sizeKind() === "fraction" ? (
                    <TextField
                      label={`第 ${index + 1} 列精度`}
                      mono
                      size="sm"
                      value={row.precision()}
                      placeholder="精度"
                      onChange={(v) => row.precision.set(v)}
                    />
                  ) : (
                    <Text class="text-ui-xs text-muted-foreground px-2">—</Text>
                  )}
                </View>
                <View class="w-28">
                  <TextField
                    label={`第 ${index + 1} 列默认值`}
                    mono
                    size="sm"
                    value={row.defaultValue()}
                    placeholder="可选"
                    onChange={(v) => row.defaultValue.set(v)}
                  />
                </View>
                <View class="w-12 items-center">
                  <CheckField
                    label=""
                    accessibilityLabel={`第 ${index + 1} 列主键`}
                    hideLabel
                    checked={row.primaryKey()}
                    onChange={(pk) => {
                      row.primaryKey.set(pk);
                      if (pk) row.nullable.set(false);
                    }}
                  />
                </View>
                <View class="w-12 items-center">
                  <CheckField
                    label=""
                    accessibilityLabel={`第 ${index + 1} 列可空`}
                    hideLabel
                    checked={row.nullable()}
                    onChange={(v) => row.nullable.set(v)}
                  />
                </View>
                <View class="flex-1 items-end">
                  <IconButton
                    label={`删除第 ${index + 1} 列`}
                    icon="trash"
                    size="sm"
                    tone="muted-foreground"
                    disabled={rows().length <= 1}
                    onPress={() => removeColumn(row.id)}
                  />
                </View>
              </View>
            ))}
          </View>
        </Scroll>

        <View class="px-5 py-3 gap-2 border-t border-border bg-muted/20">
          {runError() ? <Notice tone="danger" text={runError()!} /> : null}
          {touched() && errors().length ? <Notice tone="warning" text={errors()[0]} /> : null}
          <View class="gap-1 px-3 py-2 rounded-(--radius) bg-muted border border-border">
            <Text class="text-ui-xs font-medium text-muted-foreground">SQL 预览</Text>
            <Scroll class="max-h-20">
              <Text class="text-ui-xs font-mono text-foreground">{statements().length ? statements().join("\n") : "填写完整表名与列信息后预览 SQL"}</Text>
            </Scroll>
          </View>
        </View>
      </View>
    </Panel>
  );
}
