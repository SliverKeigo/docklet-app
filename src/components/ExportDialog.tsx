// 导出: a schema's objects (or the tables the user right-clicked) as a SQL
// script of their structure and rows, or their rows as CSV or Excel.
import { effect, keymap, Scroll, signal, Text, untracked, View } from "nsh";
import { KIND_NAMES, KIND_ORDER } from "../sql/dump";
import { type DumpContent, type DumpFormat, dumpProgress, runDump, stopDump } from "../state/dumping";
import { connect } from "../state/commands";
import { errorText, openNativeId } from "../state/live";
import { native, NativeError } from "../state/native";
import { exportDialog } from "../state/store";
import type { SchemaObject } from "../types/database";
import { Button } from "../ui/Button";
import { CheckField, SearchField, Segmented } from "../ui/form";
import { Empty, Notice, Panel } from "../ui/surface";

const keyOf = (o: SchemaObject) => `${o.kind}:${o.name}`;

const FORMATS: { value: DumpFormat; label: string }[] = [
  { value: "sql", label: "SQL 脚本" },
  { value: "csv", label: "CSV" },
  { value: "xlsx", label: "Excel" },
];

const CONTENTS: { value: DumpContent; label: string }[] = [
  { value: "both", label: "结构和数据" },
  { value: "structure", label: "仅结构" },
  { value: "data", label: "仅数据" },
];

const SQL_NOTES: Record<DumpContent, string> = {
  both: "CREATE 语句、每行一条 INSERT，外键和触发器在数据之后创建。在 Docklet 中打开后点「运行全部」即可导入。",
  structure: "CREATE 语句，外键在最后添加。不含数据。",
  data: "每行一条 INSERT，表按外键依赖排序，每张表之后 COMMIT。不含建表语句。",
};

export function ExportDialog() {
  const request = exportDialog()!;
  const { connectionId, schema } = request;
  const listed = signal<{ objects: SchemaObject[]; error: string | null; loading: boolean }>({ objects: [], error: null, loading: true });
  const checked = signal<Set<string>>(new Set());
  const format = signal<DumpFormat>("sql");
  const content = signal<DumpContent>("both");
  const search = signal("");

  effect(() => {
    untracked(async () => {
      try {
        if (!(await connect(connectionId))) throw new Error("没有连接到数据库");
        const objects = await native.listObjects(openNativeId(connectionId)!, schema);
        const wanted = request.tables ? new Set(request.tables) : null;
        checked.set(new Set(objects.filter((o) => (wanted ? o.kind === "TABLE" && wanted.has(o.name) : true)).map(keyOf)));
        listed.set({ objects, error: null, loading: false });
      } catch (error) {
        const old = error instanceof NativeError && error.error.code === "unsupported";
        listed.set({ objects: [], error: old ? "当前驱动版本不支持导出表结构。请在「设置 → 驱动」中更新驱动后重新连接。" : errorText(error), loading: false });
      }
    });
  });

  const running = () => dumpProgress() != null;
  const close = () => {
    if (running()) stopDump();
    else exportDialog.set(null);
  };
  keymap.bind({ escape: close }, { when: "always" });

  /** Rows of a table only, for CSV, Excel and data alone. */
  const tablesOnly = () => format() !== "sql" || content() === "data";
  const eligible = () => listed().objects.filter((o) => !tablesOnly() || o.kind === "TABLE");
  const shown = () => {
    const q = search().trim().toLowerCase();
    return q ? eligible().filter((o) => o.name.toLowerCase().includes(q)) : eligible();
  };
  const groups = () =>
    KIND_ORDER.map((kind) => ({ kind, objects: shown().filter((o) => o.kind === kind) })).filter((g) => g.objects.length);
  const selected = () => eligible().filter((o) => checked().has(keyOf(o)));

  function toggle(keys: string[], on: boolean) {
    const next = new Set(checked());
    for (const key of keys) {
      if (on) next.add(key);
      else next.delete(key);
    }
    checked.set(next);
  }

  async function start() {
    const ok = await runDump({ connectionId, schema, objects: selected(), content: content(), format: format() });
    if (ok) exportDialog.set(null);
  }

  const summary = () => {
    const tables = selected().filter((o) => o.kind === "TABLE").length;
    const others = selected().length - tables;
    if (!selected().length) return "没有选择任何对象";
    return `已选 ${tables} 张表${others ? `、${others} 个其他对象` : ""}`;
  };

  const note = () => {
    if (format() === "sql") return SQL_NOTES[content()];
    const tables = selected().length;
    if (format() === "csv") return tables > 1 ? "只导出数据：每张表一个 CSV 文件，放在你选择的文件夹里。" : "只导出数据：一个 CSV 文件。";
    return "只导出数据：一个 Excel 文件，每张表一个工作表（每表最多 1048575 行）。";
  };

  return (
    <Panel
      label="导出"
      title={request.tables?.length === 1 ? `导出 ${schema}.${request.tables[0]}` : `导出模式 ${schema}`}
      subtitle="导出表结构、数据，或两者都导出"
      icon="download"
      width="xl"
      height="h-[560px]"
      onClose={close}
      footerStart={
        <View class="flex-1">
          <Text class="text-ui-xs text-muted-foreground line-clamp-1">{running() ? dumpProgress()!.text : summary()}</Text>
        </View>
      }
      footer={
        <View class="flex-row items-center gap-2">
          {running() ? (
            <Button label="停止导出" onPress={stopDump} />
          ) : (
            <>
              <Button label="取消" onPress={close} />
              <Button label="导出…" variant="primary" disabled={!selected().length || listed().loading} onPress={() => void start()} />
            </>
          )}
        </View>
      }
    >
      <View class="flex-1 border-t border-border">
        <View class="px-4 py-3 gap-2 border-b border-border">
          <View class="flex-row items-center gap-3">
            <Text class="w-10 text-ui-sm text-muted-foreground">格式</Text>
            <Segmented label="导出格式" value={format()} options={FORMATS} onChange={(value) => format.set(value)} />
          </View>
          <View class="flex-row items-center gap-3">
            <Text class="w-10 text-ui-sm text-muted-foreground">内容</Text>
            <Segmented
              label="导出内容"
              value={format() === "sql" ? content() : "data"}
              options={CONTENTS.map((c) => ({ ...c, disabled: format() !== "sql" && c.value !== "data" }))}
              onChange={(value) => content.set(value)}
            />
          </View>
          <Text class="text-ui-xs text-muted-foreground">{note()}</Text>
        </View>
        <View class="flex-1">
          {running() ? (
            <View class="flex-1 items-center justify-center gap-3 px-8">
              <Text class="text-ui text-foreground">{dumpProgress()!.text}</Text>
              <View class="w-80 h-1.5 rounded-full bg-muted overflow-hidden">
                <View
                  class="h-full bg-signal rounded-full"
                  style={{ width: `${Math.round((dumpProgress()!.step / Math.max(1, dumpProgress()!.steps)) * 100)}%` }}
                />
              </View>
              <Text class="text-ui-xs text-muted-foreground">{`第 ${dumpProgress()!.step} / ${dumpProgress()!.steps} 步 · 停止后会删除写了一半的文件`}</Text>
            </View>
          ) : listed().error ? (
            <View class="p-4">
              <Notice tone="danger" text={listed().error!} />
            </View>
          ) : listed().loading ? (
            <Empty title="正在读取模式中的对象…" />
          ) : !eligible().length ? (
            <Empty title={tablesOnly() ? "这个模式里没有表" : "这个模式里没有可导出的对象"} />
          ) : (
            <View class="flex-1">
              <View class="flex-row items-center gap-2 px-4 py-2 border-b border-border bg-muted/30">
                <SearchField
                  class="flex-1"
                  label="筛选导出对象"
                  placeholder="按名称筛选表或对象"
                  clearLabel="清除对象筛选"
                  size="sm"
                  value={search()}
                  onChange={(value) => search.set(value)}
                />
                <Button label="全选" variant="ghost" size="sm" disabled={!shown().length} onPress={() => toggle(shown().map(keyOf), true)} />
                <Button label="全不选" variant="ghost" size="sm" disabled={!shown().length} onPress={() => toggle(shown().map(keyOf), false)} />
              </View>
              {!shown().length ? (
                <Empty icon="search" title={`没有匹配「${search()}」的对象`} />
              ) : (
                <Scroll class="flex-1">
                  <View class="px-4 py-2 gap-2">
                    {groups().map((group) => {
                      const keys = group.objects.map(keyOf);
                      const all = keys.every((k) => checked().has(k));
                      const some = keys.filter((k) => checked().has(k)).length;
                      return (
                        <View class="gap-0.5">
                          <View class="flex-row items-center gap-2">
                            <CheckField label={`${KIND_NAMES[group.kind]}（${some} / ${keys.length}）`} checked={all} onChange={(on) => toggle(keys, on)} />
                          </View>
                          <View class="pl-6 flex-row flex-wrap">
                            {group.objects.map((o) => (
                              <View class="w-1/3 pr-2 overflow-hidden">
                                <CheckField label={o.name} truncate checked={checked().has(keyOf(o))} onChange={(on) => toggle([keyOf(o)], on)} />
                              </View>
                            ))}
                          </View>
                        </View>
                      );
                    })}
                  </View>
                </Scroll>
              )}
            </View>
          )}
        </View>
      </View>
    </Panel>
  );
}
