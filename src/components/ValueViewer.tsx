// A cell's whole value (double click, or Return on a selected cell): long
// text, JSON and multi-line values the grid cuts to one line. Detects JSON
// automatically for pretty-printing, minifying and syntax validation.
import { computed, keymap, signal, Text, untracked, View } from "nsh";
import { Editor, type EditorRef } from "nsh/base";
import { appearance, editorLineHeightPx } from "../state/appearance";
import { copyText } from "../state/commands";
import { cellText } from "../state/gridText";
import type { QueryColumn, Value } from "../types/database";
import type { Typed } from "../sql/edits";
import { Button } from "../ui/Button";
import { CheckField, Segmented } from "../ui/form";
import { Badge, Empty, Panel } from "../ui/surface";

export interface ViewedCell {
  column: QueryColumn;
  value: Value;
  /** The row, from 1, as the grid numbers it. */
  row: number;
}

/** Checks whether `text` looks like JSON and parses it when valid. */
export function inspectJson(text: string): { looksJson: boolean; valid: boolean; pretty?: string; compact?: string; error?: string } {
  const t = text.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return { looksJson: false, valid: false };
  try {
    const parsed = JSON.parse(t);
    return {
      looksJson: true,
      valid: true,
      pretty: JSON.stringify(parsed, null, 2),
      compact: JSON.stringify(parsed),
    };
  } catch (err) {
    return { looksJson: true, valid: false, error: err instanceof Error ? err.message : String(err) };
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
  const raw = isNull ? "" : cellText(value);
  const json = inspectJson(raw);
  const viewMode = signal<"pretty" | "raw">(json.valid ? "pretty" : "raw");
  const shown = () => (viewMode() === "pretty" && json.pretty ? json.pretty : raw);

  keymap.bind({ escape: props.onClose }, { when: "always" });

  if (props.onSave) return <ValueEditor {...props} onSave={props.onSave} />;

  return (
    <Panel
      label="查看值"
      title={column.name}
      subtitle={`${column.dataType} · 第 ${row} 行 · ${isNull ? "NULL" : `${raw.length} 个字符`}`}
      width="lg"
      height="h-[460px]"
      onClose={props.onClose}
      footerStart={
        <View class="flex-row items-center gap-2">
          {props.onFilter ? (
            <Button
              label={isNull ? "筛选为空" : "筛选此值"}
              icon="filter"
              variant="ghost"
              onPress={() => {
                props.onFilter!();
                props.onClose();
              }}
            />
          ) : null}
          {json.valid ? <Badge tone="signal" label="JSON" /> : null}
        </View>
      }
      footer={
        <>
          {json.valid ? (
            <Button
              label="复制格式化 JSON"
              icon="copy"
              variant="ghost"
              onPress={() => void copyText(json.pretty!, "格式化 JSON")}
            />
          ) : null}
          <Button label="复制" icon="copy" disabled={isNull} onPress={() => void copyText(raw, "值")} />
          <Button label="关闭" variant="primary" onPress={props.onClose} />
        </>
      }
    >
      <View class="flex-1">
        {json.valid ? (
          <View class="flex-row items-center justify-between px-4 h-9 border-t border-border bg-muted/40">
            <Text class="text-ui-xs text-muted-foreground">已自动识别 JSON 内容</Text>
            <Segmented<"pretty" | "raw">
              label="JSON 显示格式"
              size="sm"
              inline
              value={viewMode()}
              options={[
                { value: "pretty", label: "格式化" },
                { value: "raw", label: "原始文本" },
              ]}
              onChange={(m) => viewMode.set(m)}
            />
          </View>
        ) : null}
        {isNull ? (
          <Empty title="NULL" detail="这个单元格没有值" />
        ) : (
          <Editor
            class="flex-1 bg-background border-t border-border"
            accessibilityLabel="值"
            readOnly
            softWrap
            highlighting={false}
            fontFamily={appearance().editorFont}
            fontSize={appearance().editorFontSize}
            lineHeight={editorLineHeightPx()}
            classes={{ content: "px-4 pt-2 font-mono", selection: "bg-signal/25" }}
            value={shown()}
          />
        )}
      </View>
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
  const initialJson = start ? inspectJson(start) : { looksJson: false, valid: false };
  const draft = signal(initialJson.valid && initialJson.pretty ? initialJson.pretty : (start ?? ""));
  const isNull = signal(start === null);
  let valueEditor: EditorRef | undefined;
  const applyExternalDraft = (next: string) => {
    draft.set(next);
    valueEditor?.setValue(next);
  };
  const jsonInfo = computed(() => (isNull() ? { looksJson: false, valid: false } : inspectJson(draft())));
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
      height="h-[460px]"
      onClose={props.onClose}
      footerStart={
        <View class="flex-1 min-w-0 flex-row items-center gap-3">
          <CheckField label="设为 NULL" checked={isNull()} onChange={(on) => isNull.set(on)} />
          {error() ? <Text class="flex-1 min-w-0 text-ui-xs text-destructive line-clamp-1">{error()!}</Text> : null}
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
        {!isNull() && jsonInfo().looksJson ? (
          <View class="flex-row items-center gap-2 px-4 h-9 border-t border-border bg-muted/40 min-w-0">
            <Badge tone={jsonInfo().valid ? "success" : "danger"} label={jsonInfo().valid ? "JSON 有效" : "JSON 语法错误"} />
            {jsonInfo().error ? (
              <Text class="flex-1 min-w-0 text-ui-xs text-destructive line-clamp-1">{jsonInfo().error!}</Text>
            ) : (
              <View class="flex-1" />
            )}
            <Button
              label="格式化 JSON"
              variant="ghost"
              size="sm"
              disabled={!jsonInfo().valid}
              onPress={() => jsonInfo().pretty && applyExternalDraft(jsonInfo().pretty!)}
            />
            <Button
              label="压缩 JSON"
              variant="ghost"
              size="sm"
              disabled={!jsonInfo().valid}
              onPress={() => jsonInfo().compact && applyExternalDraft(jsonInfo().compact!)}
            />
          </View>
        ) : null}
        {isNull() ? (
          <Empty title="NULL" detail="取消勾选「设为 NULL」后可输入值" />
        ) : (
          <Editor
            ref={(ref) => (valueEditor = ref)}
            class="flex-1 bg-background border-t border-border"
            accessibilityLabel="值"
            softWrap
            autoFocus
            highlighting={false}
            fontFamily={appearance().editorFont}
            fontSize={appearance().editorFontSize}
            lineHeight={editorLineHeightPx()}
            classes={{ content: "px-4 pt-2 font-mono", selection: "bg-signal/25" }}
            defaultValue={untracked(draft)}
            onChange={({ value }) => draft.set(value)}
          />
        )}
      </View>
    </Panel>
  );
}
