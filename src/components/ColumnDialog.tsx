// Stages a new column, or a change of an existing one (name, type, default,
// nullability). Nothing runs here: the change joins the tab's unapplied
// changes, and the dialog previews the SQL it will become.
import { computed, keymap, Scroll, signal, Text, View } from "nsh";
import { Button } from "../ui/Button";
import { Notice, Panel } from "../ui/surface";
import {
  changeSql,
  type ColumnDraft,
  type DraftField,
  emptyDraft,
  typesFor,
  typeSpec,
  validateDraft,
} from "../sql/ddl";
import { CheckField, Divider, Row, SelectField, TextField } from "../ui/form";
import type { ColumnInfo, DatabaseKind } from "../types/database";

export function ColumnDialog(props: {
  schema: string;
  table: string;
  dialect?: DatabaseKind;
  /** Names the column must not take (the others of the table). */
  existingNames: string[];
  /** The form's first values: an existing column's, or a staged one's. */
  initial?: ColumnDraft;
  /** The column as the database has it, when editing one. */
  original?: ColumnInfo;
  onSave: (draft: ColumnDraft) => void;
  onClose: () => void;
}) {
  const dialect = props.dialect ?? "oracle";
  const editing = !!props.initial;
  const catalogTypes = typesFor(dialect);
  const draft = signal<ColumnDraft>(props.initial ?? emptyDraft(dialect));
  // A type the form cannot split stays a choice of its own.
  const typeItems = [
    ...catalogTypes.map((t) => ({ value: t.name, title: t.name, group: t.group })),
    ...(props.initial && !catalogTypes.some((t) => t.name === props.initial!.type)
      ? [{ value: props.initial.type, title: props.initial.type, group: "当前类型" }]
      : []),
  ];
  // Errors show once the user tried to add, not while typing the first time.
  const touched = signal(false);
  const set = (change: Partial<ColumnDraft>) => draft.set({ ...draft(), ...change });
  const check = computed(() => validateDraft(draft(), props.existingNames, dialect));
  const valid = computed(() => Object.keys(check().errors).length === 0);
  const preview = computed(() => {
    if (!valid()) return "填写完整后显示";
    const statements = props.original
      ? changeSql(props.schema, props.table, { kind: "modify", original: props.original, column: draft() }, dialect)
      : changeSql(props.schema, props.table, { kind: "add", column: draft() }, dialect);
    return statements.length ? statements.join("\n") : "没有修改";
  });
  const shown = (field: DraftField) => (touched() ? check().errors[field] ?? null : null);
  const spec = computed(() => typeSpec(draft().type, dialect), { equals: (a, b) => a.name === b.name });
  const sizeKind = computed(() => spec().size);

  function add() {
    touched.set(true);
    if (!valid()) return;
    props.onSave(draft());
    props.onClose();
  }

  keymap.bind({ "mod+enter": add, escape: props.onClose }, { when: "always" });

  return (
    <Panel
      label={editing ? "编辑列" : "添加列"}
      icon={editing ? "pencil" : "plus"}
      title={editing ? `编辑列 ${props.initial!.name}` : "添加列"}
      subtitle={`${props.schema}.${props.table} · 确定后列入待执行的修改，点「执行修改」才会改动数据库`}
      width="md"
      onClose={props.onClose}
      footer={
        <>
          <Button label="取消" onPress={props.onClose} />
          <Button label={editing ? "确定" : "添加"} variant="primary" disabled={touched() && !valid()} onPress={add} />
        </>
      }
    >
      <Scroll class="max-h-[420px]">
        <View class="gap-3 px-5 pt-1 pb-4">
          <Row label="列名" error={shown("name")} hint={dialect === "oracle" ? "不加引号的名称会转成大写" : "保持区分大小写"}>
            <TextField
              label="列名"
              value={draft().name}
              placeholder={dialect === "oracle" ? "MIDDLE_NAME" : "middle_name"}
              invalid={!!shown("name")}
              autoFocus
              onChange={(name) => set({ name })}
            />
          </Row>
          {dialect === "sqlite" && props.original ? (
            <Notice tone="neutral" text="SQLite 仅支持直接重命名列；修改类型、默认值或可空性需要重建表。" />
          ) : null}
          <Row label="类型">
            <SelectField
              label="类型"
              items={typeItems}
              value={draft().type}
              onChange={(value) => set({ type: value, length: typeSpec(value, dialect).defaultLength ?? "", precision: "", scale: "" })}
            />
          </Row>
          {sizeKind() === "length" ? (
            <Row label="长度" error={shown("length")} hint={`1–${spec().maxLength}`}>
              <View class="w-28">
                <TextField label="长度" value={draft().length} invalid={!!shown("length")} onChange={(length) => set({ length })} />
              </View>
            </Row>
          ) : null}
          {sizeKind() === "precision" ? (
            <Row label="精度" error={shown("precision") ?? shown("scale")} hint={`都留空表示不限精度的 ${spec().name}`}>
              <View class="flex-row items-center gap-2">
                <View class="w-20">
                  <TextField label="精度" value={draft().precision} placeholder={dialect === "oracle" ? "1–38" : "10"} invalid={!!shown("precision")} onChange={(precision) => set({ precision })} />
                </View>
                <Text class="text-ui-sm text-muted-foreground">小数位</Text>
                <View class="w-20">
                  <TextField label="小数位" value={draft().scale} placeholder="0" invalid={!!shown("scale")} onChange={(scale) => set({ scale })} />
                </View>
              </View>
            </Row>
          ) : null}
          {sizeKind() === "fraction" ? (
            <Row label="秒精度" error={shown("precision")} hint={dialect === "oracle" ? "0–9，留空为 6" : "0–6，留空为默认"}>
              <View class="w-20">
                <TextField label="秒精度" value={draft().precision} placeholder="6" invalid={!!shown("precision")} onChange={(precision) => set({ precision })} />
              </View>
            </Row>
          ) : null}
        </View>
        <Divider />

        <View class="gap-3 px-5 py-4">
          <Row label="">
            <CheckField label="允许为空" checked={draft().nullable} onChange={(nullable) => set({ nullable })} />
          </Row>
          <Row label="默认值" hint={dialect === "oracle" ? "按 SQL 表达式填写，如 0、SYSDATE、'N'；可留空" : "按 SQL 表达式填写，如 0、CURRENT_TIMESTAMP、'N'；可留空"}>
            <TextField label="默认值" value={draft().defaultValue} onChange={(defaultValue) => set({ defaultValue })} />
          </Row>
          {dialect !== "sqlite" ? (
            <Row label="注释" hint={dialect === "mysql" ? "列注释（COMMENT）；可留空" : dialect === "mssql" ? "列扩展属性说明（MS_Description）；可留空" : "COMMENT ON COLUMN；可留空"}>
              <TextField label="注释" value={draft().comment ?? ""} onChange={(comment) => set({ comment })} />
            </Row>
          ) : null}
          {check().warnings.map((warning) => (
            <Notice tone="warning" text={warning} />
          ))}
          <View class="gap-1 px-3 py-2 rounded-(--radius) bg-muted border border-border">
            <Text class="text-ui-xs font-medium text-muted-foreground">SQL 预览</Text>
            <Text class="text-ui-sm font-mono text-foreground">
              {preview()}
            </Text>
          </View>
        </View>
      </Scroll>
    </Panel>
  );
}
