// 导入数据: rows of a CSV or Excel file inserted into a table, each table
// column fed from the file column the user picks.
import { effect, keymap, Scroll, signal, Text, untracked, View } from "nsh";
import { autoMapping, fileColumns, type Mapping, unmappedRequired } from "../sql/load";
import { connect } from "../state/commands";
import { type ImportOutcome, importProgress, runImport, stopImport } from "../state/importing";
import { cachedColumns, ensureColumns, errorText, transactionOf } from "../state/live";
import { files, type ImportFile } from "../state/native";
import { importDialog } from "../state/store";
import type { ColumnInfo } from "../types/database";
import { Button } from "../ui/Button";
import { CheckField, SelectField } from "../ui/form";
import { Empty, Notice, Panel } from "../ui/surface";

const SKIP = "skip";

export function ImportDialog() {
  const request = importDialog()!;
  const { connectionId, schema, table } = request;
  const file = signal<ImportFile | null>(null);
  const headerRow = signal(true);
  const mapping = signal<Mapping>({});
  const error = signal<string | null>(null);
  const opening = signal(false);
  const outcome = signal<ImportOutcome | null>(null);

  effect(() => {
    untracked(async () => {
      if (await connect(connectionId)) await ensureColumns(connectionId, schema, table);
    });
  });

  const loaded = () => cachedColumns(connectionId, schema, table);
  const columns = (): ColumnInfo[] => {
    const state = loaded();
    return state?.state === "ready" ? state.value : [];
  };
  const titles = () => {
    const f = file();
    return f ? fileColumns(f.preview[0], f.columnCount, headerRow()) : [];
  };
  const samples = () => (file()?.preview ?? []).slice(headerRow() ? 1 : 0, (headerRow() ? 1 : 0) + 3);
  const dataRows = () => Math.max(0, (file()?.rowCount ?? 0) - (headerRow() ? 1 : 0));
  const mapped = () => columns().filter((c) => mapping()[c.name] != null);
  const missing = () => unmappedRequired(columns(), mapping());
  const running = () => importProgress() != null;

  function remap() {
    mapping.set(autoMapping(columns(), titles(), headerRow()));
  }

  async function use(next: Promise<ImportFile | null>) {
    opening.set(true);
    error.set(null);
    try {
      const picked = await next;
      if (!picked) return;
      const old = file();
      if (old && old.id !== picked.id) void files.closeImport(old.id);
      file.set(picked);
      outcome.set(null);
      remap();
    } catch (e) {
      error.set(errorText(e));
    } finally {
      opening.set(false);
    }
  }

  const close = () => {
    if (running()) return stopImport();
    const f = file();
    if (f) void files.closeImport(f.id);
    importDialog.set(null);
  };
  keymap.bind({ escape: close }, { when: "always" });

  async function start() {
    const f = file()!;
    outcome.set(await runImport({ connectionId, schema, table, file: f, headerRow: headerRow(), columns: columns(), mapping: mapping() }));
  }

  const summary = () => {
    const p = importProgress();
    if (p) return `已处理 ${p.done} / ${p.total} 行，插入 ${p.inserted} 行${p.failed ? `，${p.failed} 行失败` : ""}`;
    if (!file()) return "先选择要导入的文件";
    if (!mapped().length) return "没有选择任何要导入的列";
    return `将把 ${dataRows()} 行导入到 ${mapped().length} 列`;
  };

  const commitNote = () => {
    const t = transactionOf(connectionId);
    if (t && !t.autoCommit) return "导入后不会自动提交：确认数据无误后，点工具栏「提交」写入数据库，或点「回滚」全部撤销。";
    return "当前是自动提交：每批行插入后立即写入数据库，无法回滚。";
  };

  const options = () => [{ value: SKIP, title: "不导入" }, ...titles().map((t, i) => ({ value: String(i), title: t }))];

  return (
    <Panel
      label="导入"
      title={`导入数据到 ${schema}.${table}`}
      subtitle="把 CSV 或 Excel 文件中的行插入到这张表"
      icon="upload"
      width="xl"
      height="h-[540px]"
      onClose={close}
      footerStart={
        <View class="flex-1">
          <Text class="text-ui-xs text-muted-foreground line-clamp-1">{summary()}</Text>
        </View>
      }
      footer={
        <View class="flex-row items-center gap-2">
          {running() ? (
            <Button label="停止导入" onPress={stopImport} />
          ) : outcome() ? (
            <Button label="关闭" variant="primary" onPress={close} />
          ) : (
            <>
              <Button label="取消" onPress={close} />
              <Button
                label="开始导入"
                variant="primary"
                disabled={!file() || !mapped().length || missing().length > 0 || !dataRows()}
                onPress={() => void start()}
              />
            </>
          )}
        </View>
      }
    >
      <View class="flex-1 border-t border-border">
        {loaded()?.state === "error" ? (
          <View class="p-4">
            <Notice tone="danger" text={`无法读取表的列：${(loaded() as { message: string }).message}`} />
          </View>
        ) : !file() ? (
          <Empty icon="upload" title="选择要导入的文件" detail="支持 CSV、TSV 和 Excel（.xlsx / .xls）。CSV 可以是 UTF-8 或 GBK 编码。">
            <View class="items-center gap-2 max-w-md">
              <Button label={opening() ? "正在读取文件…" : "选择文件…"} variant="primary" disabled={opening()} onPress={() => void use(files.openImport())} />
              {error() ? <Notice tone="danger" text={error()!} /> : null}
            </View>
          </Empty>
        ) : outcome() ? (
          <Result outcome={outcome()!} table={`${schema}.${table}`} pending={!!transactionOf(connectionId)?.pending} />
        ) : (
          <>
            <View class="px-4 py-3 gap-2 border-b border-border">
              <View class="flex-row items-center gap-3 min-w-0">
                <Text class="flex-1 min-w-0 text-ui text-foreground line-clamp-1">{`${file()!.name}${file()!.sheet ? ` · ${file()!.sheet}` : ""} · ${file()!.rowCount} 行`}</Text>
                {file()!.sheets.length > 1 ? (
                  <View class="w-44 shrink-0">
                    <SelectField
                      label="工作表"
                      compact
                      items={file()!.sheets.map((s) => ({ value: s, title: `工作表：${s}` }))}
                      value={file()!.sheet}
                      onChange={(sheet) => void use(files.readImport(file()!.path, sheet))}
                    />
                  </View>
                ) : null}
                <Button label="换一个文件…" size="sm" disabled={running() || opening()} onPress={() => void use(files.openImport())} />
              </View>
              <CheckField
                label="第一行是列名（不导入）"
                checked={headerRow()}
                onChange={(on) => {
                  headerRow.set(on);
                  remap();
                }}
              />
              {missing().length ? (
                <Notice tone="warning" text={`这些列不能为空也没有默认值，请为它们选择文件中的列：${missing().join("、")}`} />
              ) : null}
              {error() ? <Notice tone="danger" text={error()!} /> : null}
            </View>
            <View class="flex-row px-4 h-7 gap-2 items-center border-b border-border bg-muted">
              <Text class="w-56 shrink-0 text-ui-xs text-muted-foreground">表中的列</Text>
              <Text class="w-52 shrink-0 text-ui-xs text-muted-foreground">取自文件中的列</Text>
              <Text class="flex-1 min-w-0 text-ui-xs text-muted-foreground">前几行的值</Text>
            </View>
            <Scroll class="flex-1">
              <View class="px-4">
                {columns().map((column) => {
                  const at = () => mapping()[column.name];
                  return (
                    <View class="flex-row items-center h-9 gap-2 border-b border-border">
                      <View class="w-56">
                        <Text class="text-ui text-foreground font-mono line-clamp-1">{`${column.name}${column.nullable ? "" : " *"}`}</Text>
                        <Text class="text-ui-xs text-muted-foreground line-clamp-1">{column.dataType}</Text>
                      </View>
                      <View class="w-52">
                        <SelectField
                          label={`${column.name} 取自文件中的列`}
                          compact
                          searchable={titles().length > 12}
                          items={options()}
                          value={at() == null ? SKIP : String(at())}
                          onChange={(value) => mapping.set({ ...mapping(), [column.name]: value === SKIP ? null : Number(value) })}
                        />
                      </View>
                      <Text class="flex-1 text-ui-sm text-muted-foreground font-mono line-clamp-1">
                        {at() == null
                          ? column.defaultValue != null
                            ? "使用默认值"
                            : "留空"
                          : samples()
                              .map((row) => row[at()!] ?? "（空）")
                              .join("  ·  ")}
                      </Text>
                    </View>
                  );
                })}
              </View>
            </Scroll>
            <View class="px-4 py-2 border-t border-border">
              <Text class="text-ui-xs text-muted-foreground">{commitNote()}</Text>
            </View>
          </>
        )}
      </View>
    </Panel>
  );
}

function Result(props: { outcome: ImportOutcome; table: string; pending: boolean }) {
  const o = props.outcome;
  return (
    <View class="flex-1">
      <View class="px-4 py-3 gap-2 border-b border-border">
        <Text class="text-ui text-foreground">{`${o.stopped ? "导入已停止。" : ""}已插入 ${o.inserted} 行到 ${props.table}${o.failedCount ? `，${o.failedCount} 行没有导入` : ""}`}</Text>
        {props.pending ? <Notice tone="warning" text="这些行尚未提交：确认无误后点工具栏「提交」写入数据库，或点「回滚」全部撤销。" /> : null}
      </View>
      {o.failed.length ? (
        <Scroll class="flex-1">
          <View class="px-4 py-2 gap-1">
            <Text class="text-ui-xs text-muted-foreground">
              {o.failedCount > o.failed.length ? `没有导入的行（只列出前 ${o.failed.length} 行）：` : "没有导入的行："}
            </Text>
            {o.failed.map((f) => (
              <Text class="text-ui-sm text-foreground font-mono">{`第 ${f.row} 行：${f.message}`}</Text>
            ))}
          </View>
        </Scroll>
      ) : null}
    </View>
  );
}
