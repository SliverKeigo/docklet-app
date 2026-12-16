// A new row's values, one field per column. An empty field is left out of
// the INSERT, so the column takes its default (or NULL).
import { keymap, Scroll, signal, Text, View } from "nsh";
import { isBinary, missingValues, type Typed, validateTyped } from "../sql/edits";
import type { ColumnInfo } from "../types/database";
import { Button } from "../ui/Button";
import { TextField } from "../ui/form";
import { Panel } from "../ui/surface";

export function RowForm(props: {
  table: string;
  columns: ColumnInfo[];
  /** A staged row being changed; a new one when absent. */
  values?: Record<string, Typed>;
  onSave: (values: Record<string, Typed>) => void;
  onRemove?: () => void;
  onClose: () => void;
}) {
  const draft = signal<Record<string, string>>(
    Object.fromEntries(props.columns.map((c) => [c.name, props.values?.[c.name] ?? ""])),
  );
  const values = (): Record<string, Typed> =>
    Object.fromEntries(Object.entries(draft()).map(([name, text]) => [name, text === "" ? null : text]));
  const errors = () =>
    props.columns.map((c) => {
      const text = values()[c.name];
      return text === null ? null : validateTyped(text, c);
    });
  const missing = () => missingValues(values(), props.columns);
  const ready = () => !errors().some((e) => e) && missing().length === 0;
  const save = () => {
    if (!ready()) return;
    props.onSave(values());
    props.onClose();
  };
  keymap.bind({ escape: props.onClose, "mod+enter": save }, { when: "always" });

  return (
    <Panel
      label={props.values ? "修改待新增的行" : "新增行"}
      title={props.values ? "修改待新增的行" : "新增行"}
      subtitle={`${props.table} · 留空的列使用默认值或 NULL；确定后加入待写入列表，点底部「写入数据库」才会生效`}
      icon="plus"
      width="lg"
      height="h-[480px]"
      onClose={props.onClose}
      footerStart={
        <View class="flex-1 min-w-0 flex-row items-center gap-2">
          {props.onRemove ? (
            <Button
              label="不新增这一行"
              icon="trash"
              variant="ghost"
              onPress={() => {
                props.onRemove!();
                props.onClose();
              }}
            />
          ) : null}
          {missing().length ? (
            <Text class="flex-1 min-w-0 text-ui-xs text-muted-foreground line-clamp-1">{`必填项未填：${missing().join("、")}`}</Text>
          ) : null}
        </View>
      }
      footer={
        <>
          <Button label="取消" onPress={props.onClose} />
          <Button label="确定" variant="primary" keys="mod+enter" disabled={!ready()} onPress={save} />
        </>
      }
    >
      <Scroll class="flex-1 border-t border-border">
        <View class="px-4 py-3 gap-2">
          {props.columns.map((column, index) => (
            <View class="gap-0.5">
              <View class="flex-row items-center gap-3">
                <View class="w-48 shrink-0 overflow-hidden flex-row items-center gap-1.5">
                  <Text class="min-w-0 shrink text-ui-sm font-mono text-foreground line-clamp-1">{column.name}</Text>
                  {column.primaryKey ? <Text class="shrink-0 text-ui-xs text-signal">PK</Text> : null}
                  {!column.nullable && column.defaultValue == null ? <Text class="shrink-0 text-ui-xs text-destructive">*</Text> : null}
                </View>
                {isBinary(column.dataType) ? (
                  <Text class="flex-1 text-ui-xs text-muted-foreground">二进制数据，无法在此填写</Text>
                ) : (
                  <TextField
                    class="flex-1"
                    mono
                    label={column.name}
                    placeholder={column.defaultValue != null ? `默认 ${column.defaultValue.trim()}` : column.nullable ? "NULL" : ""}
                    invalid={!!errors()[index]}
                    value={draft()[column.name]}
                    onChange={(text) => draft.set({ ...draft(), [column.name]: text })}
                    onSubmit={save}
                  />
                )}
                <Text class="w-28 text-ui-xs font-mono text-muted-foreground line-clamp-1">{column.dataType}</Text>
              </View>
              {errors()[index] ? <Text class="pl-51 text-ui-xs text-destructive">{errors()[index]!}</Text> : null}
            </View>
          ))}
        </View>
      </Scroll>
    </Panel>
  );
}
