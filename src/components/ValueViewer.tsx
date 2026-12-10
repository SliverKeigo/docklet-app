// A cell's whole value (double click, or Return on a selected cell): long
// text, JSON and multi-line values the grid cuts to one line. With `onSave`
// the value is edited (or set to NULL) and staged; without it, read-only.
import { keymap, signal, Text, View } from "nsh";
import { Editor } from "nsh/base";
import { copyText } from "../state/commands";
import { cellText } from "../state/gridText";
import type { QueryColumn, Value } from "../types/database";
import type { Typed } from "../sql/edits";
import { Button } from "../ui/Button";
import { CheckField } from "../ui/form";
import { Empty, Panel } from "../ui/surface";

export interface ViewedCell {
  column: QueryColumn;
  value: Value;
  /** The row, from 1, as the grid numbers it. */
  row: number;
}

/** JSON is shown indented; anything else as it is. */
function pretty(text: string): string {
  const t = text.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return text;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return text;
  }
}

export function ValueViewer(props: {
  cell: ViewedCell;
  onClose: () => void;
  onFilter?: () => void;
  /** Editing: the value as staged so far, if it was changed. */
  staged?: Typed;
  onSave?: (text: Typed) => void;
  /** Why a typed value cannot be saved, or null. */
  validate?: (text: Typed) => string | null;
}) {
  const { column, value, row } = props.cell;
  const isNull = value.type === "null";
  const text = isNull ? "" : pretty(cellText(value));
  const length = isNull ? 0 : cellText(value).length;

  keymap.bind({ escape: props.onClose }, { when: "always" });

  if (props.onSave) return <ValueEditor {...props} onSave={props.onSave} />;

  return (
    <Panel
      label="查看值"
      title={column.name}
      subtitle={`${column.dataType} · 第 ${row} 行 · ${isNull ? "NULL" : `${length} 个字符`}`}
      width="lg"
      height="h-[440px]"
      onClose={props.onClose}
      footerStart={
        props.onFilter ? (
          <Button
            label={isNull ? "筛选为空" : "筛选此值"}
            icon="filter"
            variant="ghost"
            onPress={() => {
              props.onFilter!();
              props.onClose();
            }}
          />
        ) : undefined
      }
      footer={
        <>
          <Button label="复制" icon="copy" disabled={isNull} onPress={() => void copyText(cellText(value), "值")} />
          <Button label="关闭" variant="primary" onPress={props.onClose} />
        </>
      }
    >
      {isNull ? (
        <Empty title="NULL" detail="这个单元格没有值" />
      ) : (
        <Editor
          class="flex-1 bg-background border-t border-border"
          accessibilityLabel="值"
          readOnly
          softWrap
          highlighting={false}
          fontSize={12}
          lineHeight={18}
          classes={{ content: "px-4 pt-2 font-mono", selection: "bg-signal/25" }}
          value={text}
        />
      )}
    </Panel>
  );
}

function ValueEditor(props: {
  cell: ViewedCell;
  staged?: Typed;
  onClose: () => void;
  onSave: (text: Typed) => void;
  validate?: (text: Typed) => string | null;
}) {
  const { column, value, row } = props.cell;
  const start: Typed = props.staged !== undefined ? props.staged : value.type === "null" ? null : cellText(value);
  const draft = signal(start ?? "");
  const isNull = signal(start === null);
  const typed = (): Typed => (isNull() ? null : draft());
  const error = () => props.validate?.(typed()) ?? null;
  const save = () => {
    if (error()) return;
    props.onSave(typed());
    props.onClose();
  };
  keymap.bind({ "mod+enter": save }, { when: "always" });

  return (
    <Panel
      label="编辑值"
      title={column.name}
      subtitle={`${column.dataType} · 第 ${row} 行 · 确定后加入待写入修改，点底部「写入数据库」才会生效`}
      width="lg"
      height="h-[440px]"
      onClose={props.onClose}
      footerStart={
        <View class="flex-row items-center gap-3">
          <CheckField label="设为 NULL" checked={isNull()} onChange={(on) => isNull.set(on)} />
          <View>{error() ? <Text class="text-ui-xs text-destructive">{error()!}</Text> : null}</View>
        </View>
      }
      footer={
        <>
          <Button label="取消" onPress={props.onClose} />
          <Button label="确定" hint="加入待写入修改（尚未写入数据库）" variant="primary" keys="mod+enter" disabled={!!error()} onPress={save} />
        </>
      }
    >
      <View class="flex-1">
        {isNull() ? (
          <Empty title="NULL" detail="取消勾选「设为 NULL」后可输入值" />
        ) : (
          <Editor
            class="flex-1 bg-background border-t border-border"
            accessibilityLabel="值"
            softWrap
            autoFocus
            highlighting={false}
            fontSize={12}
            lineHeight={18}
            classes={{ content: "px-4 pt-2 font-mono", selection: "bg-signal/25" }}
            value={draft()}
            onChange={({ value }) => draft.set(value)}
          />
        )}
      </View>
    </Panel>
  );
}
