// Create Table wizard: pick a table name, define columns with dialect-specific
// types and primary keys, preview the generated CREATE TABLE SQL, and execute.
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
  if (dialect === "postgres" || dialect === "mysql") {
    return { name: "id", type: "BIGINT", length: "", precision: "", scale: "", nullable: false, defaultValue: "", comment: "", primaryKey: true };
  }
  return { name: "id", type: "INTEGER", length: "", precision: "", scale: "", nullable: false, defaultValue: "", comment: "", primaryKey: true };
}

export function CreateTableDialog(props: { connectionId: string; schema: string; onClose: () => void }) {
  const dialect = connectionKindOf(props.connectionId);
  const catalogTypes = typesFor(dialect);
  const typeItems = catalogTypes.map((t) => ({ value: t.name, title: t.name, group: t.group }));
  const readOnly = isReadOnlyConnection(props.connectionId);

  const tableName = signal("");
  const tableComment = signal("");
  const columns = signal<CreateColumnDraft[]>([
    initialIdColumn(dialect),
    { ...emptyDraft(dialect), name: dialect === "oracle" ? "NAME" : "name", primaryKey: false },
  ]);
  const touched = signal(false);
  const busy = signal(false);
  const runError = signal<string | null>(null);

  function updateColumn(index: number, patch: Partial<CreateColumnDraft>) {
    columns.set(columns().map((c, i) => (i === index ? { ...c, ...patch } : c)));
  }

  function addColumn() {
    columns.set([...columns(), { ...emptyDraft(dialect), primaryKey: false }]);
  }

  function removeColumn(index: number) {
    if (columns().length <= 1) return;
    columns.set(columns().filter((_, i) => i !== index));
  }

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

  keymap.bind({ escape: props.onClose }, { when: "always" });

  return (
    <Panel
      label="新建表"
      icon="table"
      title="新建表"
      subtitle={`模式 ${props.schema || "默认"} · 确认后执行 CREATE TABLE`}
      width="xl"
      height="h-[580px]"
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
            {columns().map((col, index) => {
              const spec = typeSpec(col.type, dialect);
              return (
                <View class="flex-row items-center gap-2">
                  <View class="w-36">
                    <TextField
                      label={`第 ${index + 1} 列名称`}
                      mono
                      size="sm"
                      value={col.name}
                      placeholder="column_name"
                      onChange={(name) => updateColumn(index, { name })}
                    />
                  </View>
                  <View class="w-36">
                    <SelectField
                      label={`第 ${index + 1} 列类型`}
                      compact
                      items={typeItems}
                      value={col.type}
                      onChange={(type) =>
                        updateColumn(index, {
                          type,
                          length: typeSpec(type, dialect).defaultLength ?? "",
                          precision: "",
                          scale: "",
                        })
                      }
                    />
                  </View>
                  <View class="w-24">
                    {spec.size === "length" ? (
                      <TextField
                        label={`第 ${index + 1} 列长度`}
                        mono
                        size="sm"
                        value={col.length}
                        placeholder="长度"
                        onChange={(length) => updateColumn(index, { length })}
                      />
                    ) : spec.size === "precision" || spec.size === "fraction" ? (
                      <TextField
                        label={`第 ${index + 1} 列精度`}
                        mono
                        size="sm"
                        value={col.precision}
                        placeholder="精度"
                        onChange={(precision) => updateColumn(index, { precision })}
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
                      value={col.defaultValue}
                      placeholder="可选"
                      onChange={(defaultValue) => updateColumn(index, { defaultValue })}
                    />
                  </View>
                  <View class="w-12 items-center">
                    <CheckField
                      label={`第 ${index + 1} 列主键`}
                      checked={col.primaryKey}
                      onChange={(primaryKey) => updateColumn(index, { primaryKey, ...(primaryKey ? { nullable: false } : {}) })}
                    />
                  </View>
                  <View class="w-12 items-center">
                    <CheckField
                      label={`第 ${index + 1} 列可空`}
                      checked={col.nullable}
                      onChange={(nullable) => updateColumn(index, { nullable })}
                    />
                  </View>
                  <View class="flex-1 items-end">
                    <IconButton
                      label={`删除第 ${index + 1} 列`}
                      icon="trash"
                      size="sm"
                      tone="muted-foreground"
                      disabled={columns().length <= 1}
                      onPress={() => removeColumn(index)}
                    />
                  </View>
                </View>
              );
            })}
          </View>
        </Scroll>

        <View class="px-5 py-3 gap-2 border-t border-border bg-muted/20">
          {runError() ? <Notice tone="danger" text={runError()!} /> : null}
          {touched() && errors().length ? <Notice tone="warning" text={errors()[0]} /> : null}
          <View class="gap-1 px-3 py-2 rounded-(--radius) bg-muted border border-border max-h-28 overflow-hidden">
            <Text class="text-ui-xs font-medium text-muted-foreground">SQL 预览</Text>
            <Text class="text-ui-xs font-mono text-foreground">{statements().length ? statements().join("\n") : "填写完整表名与列信息后预览 SQL"}</Text>
          </View>
        </View>
      </View>
    </Panel>
  );
}
