// Prompt dialog shown when running SQL containing bind placeholders (`:id`, `$1`, `?`).
// Remembers the last values entered per parameter key during the app session.
import { computed, keymap, Scroll, signal, Text, View } from "nsh";
import type { DatabaseKind } from "../types/database";
import { substituteSqlParams, type DetectedParams, type ParamInput, type ParamValueMode } from "../sql/params";
import { Button } from "../ui/Button";
import { Segmented, TextField } from "../ui/form";
import { Badge, Panel, SqlCodeView } from "../ui/surface";

const remembered = new Map<string, ParamInput>();

export interface SqlParamsPromptState {
  statements: string[];
  detected: DetectedParams;
  dialect: DatabaseKind;
  actionLabel: string;
  done: (resolved: string[] | null) => void;
}

const MODE_OPTIONS: { value: ParamValueMode; label: string }[] = [
  { value: "auto", label: "自动" },
  { value: "text", label: "文本" },
  { value: "null", label: "NULL" },
  { value: "raw", label: "原样" },
];

export function SqlParamsDialog(props: SqlParamsPromptState) {
  // One pair of signals per parameter row so typing never remounts sibling inputs.
  const rows = props.detected.params.map((param) => {
    const prev = remembered.get(param.key);
    return {
      param,
      value: signal<string>(prev?.value ?? ""),
      mode: signal<ParamValueMode>(prev?.mode ?? "auto"),
    };
  });

  const resolved = computed(() => {
    const map: Record<string, ParamInput> = {};
    for (const r of rows) map[r.param.key] = { value: r.value(), mode: r.mode() };
    return substituteSqlParams(props.statements, props.detected, map, props.dialect);
  });

  const previewSql = computed(() => {
    const list = resolved();
    const joined = list.length === 1 ? list[0] : list.map((s) => `${s};`).join("\n");
    return joined.length > 2000 ? `${joined.slice(0, 2000)}\n-- …` : joined;
  });

  function submit() {
    for (const r of rows) {
      remembered.set(r.param.key, { value: r.value(), mode: r.mode() });
    }
    props.done(resolved());
  }

  function cancel() {
    props.done(null);
  }

  keymap.bind({ "mod+enter": submit, escape: cancel }, { when: "always" });

  return (
    <Panel
      label="填写 SQL 参数"
      icon="play"
      title="填写 SQL 绑定参数"
      subtitle={`检测到 ${rows.length} 个参数，代入后仅本次执行生效，不会改写编辑器原文`}
      width="lg"
      onClose={cancel}
      footer={
        <>
          <Button label="取消" onPress={cancel} />
          <Button label={props.actionLabel} icon="play" variant="primary" onPress={submit} />
        </>
      }
    >
      <View class="px-5 pt-2 pb-4 gap-3">
        <Scroll class="max-h-[260px]">
          <View class="gap-2.5 pr-1">
            {rows.map((row, idx) => (
              <View class="p-2.5 rounded-(--radius) border border-border bg-muted/25 gap-1.5">
                <View class="flex-row items-center gap-2 min-w-0">
                  <Badge tone="signal" mono class="max-w-44" label={row.param.label} />
                  {row.param.count > 1 ? <Text class="shrink-0 text-ui-xs text-muted-foreground">{`共出现 ${row.param.count} 处`}</Text> : null}
                  <Text class="flex-1 min-w-0 text-ui-xs font-mono text-muted-foreground line-clamp-1">{row.param.hint}</Text>
                  <Segmented<ParamValueMode>
                    label={`参数 ${row.param.label} 类型`}
                    bareLabels
                    size="sm"
                    inline
                    value={row.mode()}
                    options={MODE_OPTIONS}
                    onChange={(m) => row.mode.set(m)}
                  />
                </View>
                {row.mode() === "null" ? (
                  <View class="h-6 px-2.5 justify-center rounded-(--radius) border border-border/60 bg-muted/40">
                    <Text class="text-ui-xs font-mono text-muted-foreground line-clamp-1">将代入 NULL（切换上方模式可输入其他值）</Text>
                  </View>
                ) : (
                  <TextField
                    label={`参数 ${row.param.label} 值`}
                    mono
                    size="sm"
                    autoFocus={idx === 0}
                    placeholder={
                      row.mode() === "raw"
                        ? "输入原样 SQL 表达式，如 1, 2, 3 或 SYSDATE"
                        : row.mode() === "text"
                          ? "始终按字符串加单引号并转义"
                          : "数字或 NULL 自动识别，其余按字符串安全转义"
                    }
                    value={row.value()}
                    onChange={(v) => row.value.set(v)}
                    onSubmit={submit}
                  />
                )}
              </View>
            ))}
          </View>
        </Scroll>

        <View class="gap-1">
          <Text class="text-ui-xs font-medium text-muted-foreground">代入后的 SQL 预览</Text>
          <View class="h-28 rounded-(--radius) border border-border overflow-hidden bg-background">
            <SqlCodeView class="flex-1 bg-background" label="参数代入预览" value={previewSql()} />
          </View>
        </View>
      </View>
    </Panel>
  );
}
