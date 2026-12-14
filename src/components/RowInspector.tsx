// Right-side vertical Row Inspector drawer (shared by TableDataView and ResultGrid)
// plus the compact SelectionStatsBar shown in grid footers for multi-cell selections.
import { computed, effect, signal, Scroll, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import { inspectJson } from "./ValueViewer";
import { copyText } from "../state/commands";
import { formatRows } from "../state/copyFormats";
import { cellText } from "../state/gridText";
import type { SelectionStats, StatChip } from "../state/gridStats";
import { isBinary, type Typed, validateTyped, valueText } from "../sql/edits";
import type { ColumnInfo, QueryColumn, Value } from "../types/database";
import { Button, Hint, IconButton } from "../ui/Button";
import { SearchField } from "../ui/form";
import { Badge, Empty } from "../ui/surface";

/** Formats a 10-digit (seconds) or 13-digit (milliseconds) Unix timestamp (2000–2100) into local readable time. */
export function formatUnixTimestampHint(raw: string | null): { formatted: string; unit: "秒" | "毫秒" } | null {
  if (!raw) return null;
  const s = raw.trim();
  let ms: number;
  let unit: "秒" | "毫秒";
  if (/^\d{10}$/.test(s)) {
    const sec = Number(s);
    if (sec < 946_684_800 || sec > 4_102_444_800) return null;
    ms = sec * 1000;
    unit = "秒";
  } else if (/^\d{13}$/.test(s)) {
    ms = Number(s);
    if (ms < 946_684_800_000 || ms > 4_102_444_800_000) return null;
    unit = "毫秒";
  } else {
    return null;
  }
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const base = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const formatted = unit === "毫秒" && d.getMilliseconds() > 0 ? `${base}.${p(d.getMilliseconds(), 3)}` : base;
  return { formatted, unit };
}

/** Click-to-copy descriptive statistics chips shown beside selection summaries. */
export function SelectionStatsBar(props: { stats: SelectionStats | null; chips: StatChip[] }) {
  if (!props.stats || !props.chips.length) return null;
  return (
    <View class="flex-row items-center gap-1">
      {props.chips.map((chip) => (
        <BaseButton
          accessibilityLabel={`复制${chip.label}：${chip.display}`}
          tooltip={<Hint text={`点击复制${chip.label}（${chip.copyValue}）${props.stats?.partial ? " · 基于当前已加载行计算" : ""}`} />}
          class="flex-row items-center gap-1 px-1.5 h-5 rounded bg-background/80 border border-border/80 hover:border-signal/60 hover:bg-accent transition-colors duration-100"
          onPress={() => void copyText(chip.copyValue, `${chip.label}（${chip.copyValue}）`)}
        >
          <Text class="text-ui-xs text-muted-foreground">{chip.label}</Text>
          <Text class="text-ui-xs font-mono font-medium text-foreground">{chip.display}</Text>
        </BaseButton>
      ))}
      {props.stats.partial ? (
        <Text class="text-ui-xs text-muted-foreground">{`(已统计 ${props.stats.scannedCells} 格)`}</Text>
      ) : null}
    </View>
  );
}

export function RowInspector(props: {
  /** 1-based row number displayed to the user. */
  rowNumber: () => number | null;
  /** 0-based row index inside the current view, or null when no row is selected. */
  rowIndex: () => number | null;
  totalRows: () => number;
  columns: () => QueryColumn[];
  columnInfos?: () => ColumnInfo[];
  row: () => Value[] | null;
  /** Currently focused column index (highlights that field without remounting inputs). */
  focusedColumn?: () => number | null;
  /** Editable table mode: staged values keyed by column name. */
  stagedValues?: () => Record<string, Typed>;
  editable?: () => boolean;
  /** Label explaining why editing is disabled (read-only / no PK / query result). */
  modeHint?: () => string | null;
  onStage?: (columnIndex: number, value: Typed) => void;
  onRevertField?: (columnIndex: number) => void;
  onOpenViewer?: (columnIndex: number) => void;
  onFilterValue?: (columnIndex: number) => void;
  onNavigateRow: (nextRowIndex: number) => void;
  onClose: () => void;
}) {
  const fieldFilter = signal("");
  // Keep any field the user started editing visible even if its edited value stops matching `fieldFilter`.
  const pinnedCols = new Set<number>();
  effect(() => {
    fieldFilter();
    props.rowIndex();
    pinnedCols.clear();
  });
  const infoByName = computed(() => {
    const map = new Map<string, ColumnInfo>();
    for (const info of props.columnInfos?.() ?? []) map.set(info.name, info);
    return map;
  });

  // Keyed only by column names + filter query so typing in a field never remounts inputs.
  const visibleColumnIndices = computed<number[]>(
    () => {
      const cols = props.columns();
      const q = fieldFilter().trim().toLowerCase();
      if (!q) return cols.map((_, i) => i);
      const infos = infoByName();
      const currentRow = props.row();
      const staged = props.stagedValues?.() ?? {};
      const out: number[] = [];
      for (let i = 0; i < cols.length; i++) {
        if (pinnedCols.has(i)) {
          out.push(i);
          continue;
        }
        const col = cols[i];
        const info = infos.get(col.name);
        if (col.name.toLowerCase().includes(q) || col.dataType.toLowerCase().includes(q) || info?.comment?.toLowerCase().includes(q)) {
          out.push(i);
          continue;
        }
        const val = currentRow?.[i];
        const shown = col.name in staged ? (staged[col.name] ?? "null") : !val || val.type === "null" ? "null" : cellText(val);
        if (shown.toLowerCase().includes(q)) out.push(i);
      }
      return out;
    },
    { equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]) },
  );

  const stagedCount = computed(() => {
    const staged = props.stagedValues?.();
    return staged ? Object.keys(staged).length : 0;
  });
  const canPrev = () => {
    const idx = props.rowIndex();
    return idx != null && idx > 0;
  };
  const canNext = () => {
    const idx = props.rowIndex();
    return idx != null && idx + 1 < props.totalRows();
  };

  function copyRowJson() {
    const row = props.row();
    const cols = props.columns();
    if (!row) return;
    const staged = props.stagedValues?.() ?? {};
    const effective = row.map((val, idx) => {
      const name = cols[idx]?.name;
      if (name && name in staged) {
        const s = staged[name];
        return s === null ? ({ type: "null" } as Value) : ({ type: "text", value: s } as Value);
      }
      return val;
    });
    void copyText(formatRows("json", cols, [effective]), "本行 JSON");
  }

  const hasRow = computed(() => props.row() !== null);

  return (
    <View class="flex-1 bg-sidebar border-l border-border">
      <View class="flex-row items-center gap-1 px-2.5 h-9 border-b border-border bg-background/70">
        <Text class="flex-1 text-ui-sm font-semibold text-foreground line-clamp-1">
          {props.rowNumber() != null ? `行详情 · 第 ${props.rowNumber()} 行` : "行详情"}
        </Text>
        <IconButton
          label="上一行"
          icon="chevron-up"
          size="sm"
          tone="muted-foreground"
          disabled={!canPrev()}
          onPress={() => {
            const idx = props.rowIndex();
            if (idx != null && idx > 0) props.onNavigateRow(idx - 1);
          }}
        />
        <IconButton
          label="下一行"
          icon="chevron-down"
          size="sm"
          tone="muted-foreground"
          disabled={!canNext()}
          onPress={() => {
            const idx = props.rowIndex();
            if (idx != null && idx + 1 < props.totalRows()) props.onNavigateRow(idx + 1);
          }}
        />
        <IconButton
          label="复制整行 JSON"
          icon="copy"
          size="sm"
          tone="muted-foreground"
          disabled={!hasRow()}
          onPress={copyRowJson}
        />
        <IconButton label="关闭行详情" icon="close" size="sm" tone="muted-foreground" onPress={props.onClose} />
      </View>

      {!hasRow() ? (
        <Empty icon="table" title="未选中行" detail="点击左侧表格中的任意一行，即可在这里竖排查看或编辑全部字段" />
      ) : (
        <View class="flex-1">
          <View class="px-2.5 py-2 gap-1.5 border-b border-border/70">
            <SearchField
              label="筛选行详情字段"
              placeholder={`筛选 ${props.columns().length} 个字段（列名、注释或值）`}
              size="sm"
              clearLabel="清除字段筛选"
              value={fieldFilter()}
              onChange={(v) => fieldFilter.set(v)}
            />
            {stagedCount() > 0 ? (
              <Text class="text-ui-xs text-warning">
                {`本行已修改 ${stagedCount()} 处，尚未写入数据库；请点底部「写入数据库」生效`}
              </Text>
            ) : props.modeHint?.() ? (
              <Text class="text-ui-xs text-muted-foreground">{props.modeHint!()!}</Text>
            ) : null}
          </View>

          <Scroll class="flex-1">
            <View class="p-2.5 gap-2">
              {visibleColumnIndices().length === 0 ? (
                <Text class="py-6 text-center text-ui-sm text-muted-foreground">{`没有匹配「${fieldFilter()}」的字段`}</Text>
              ) : (
                visibleColumnIndices().map((index) => (
                  <InspectorFieldCard
                    index={index}
                    rowIndex={props.rowIndex}
                    column={() => props.columns()[index]}
                    info={() => {
                      const col = props.columns()[index];
                      return col ? infoByName().get(col.name) : undefined;
                    }}
                    value={() => props.row()?.[index] ?? ({ type: "null" } as Value)}
                    staged={() => {
                      const col = props.columns()[index];
                      const map = props.stagedValues?.();
                      return col && map && col.name in map ? map[col.name] : undefined;
                    }}
                    canEdit={() => {
                      const info = props.columns()[index] ? infoByName().get(props.columns()[index].name) : undefined;
                      return !!(props.editable?.() && props.onStage && info && !info.primaryKey && !isBinary(info.dataType));
                    }}
                    focused={() => props.focusedColumn?.() === index}
                    onStage={
                      props.onStage
                        ? (v) => {
                            pinnedCols.add(index);
                            props.onStage!(index, v);
                          }
                        : undefined
                    }
                    onRevert={props.onRevertField ? () => props.onRevertField!(index) : undefined}
                    onOpenViewer={props.onOpenViewer ? () => props.onOpenViewer!(index) : undefined}
                    onFilterValue={props.onFilterValue ? () => props.onFilterValue!(index) : undefined}
                  />
                ))
              )}
            </View>
          </Scroll>
        </View>
      )}
    </View>
  );
}

function InspectorFieldCard(props: {
  index: number;
  rowIndex: () => number | null;
  column: () => QueryColumn | undefined;
  info: () => ColumnInfo | undefined;
  value: () => Value;
  staged: () => Typed | undefined;
  canEdit: () => boolean;
  focused: () => boolean;
  onStage?: (value: Typed) => void;
  onRevert?: () => void;
  onOpenViewer?: () => void;
  onFilterValue?: () => void;
}) {
  const effectiveTyped = computed<Typed>(() => {
    const s = props.staged();
    return s !== undefined ? s : valueText(props.value());
  });
  const isModified = () => props.staged() !== undefined;
  const textValue = () => effectiveTyped() ?? "";
  // Only switch to multiline preview on external/DB values (never unmount inline <Input> mid-typing past 140 chars).
  const isLongOrMultiline = computed(() => {
    const raw = valueText(props.value()) ?? "";
    return raw.includes("\n") || raw.length > 140;
  });
  const jsonInfo = computed(() => {
    const t = effectiveTyped();
    return t === null ? { looksJson: false, valid: false } : inspectJson(t);
  });
  const tsHint = computed(() => formatUnixTimestampHint(effectiveTyped()));

  // Local input buffer keeps smooth typing even while the user types an
  // intermediate invalid value (e.g. "-" or "12." before finishing a number).
  const draft = signal(textValue());
  const draftNull = signal(effectiveTyped() === null);
  let lastExternal: Typed = effectiveTyped();
  let lastRow: number | null = props.rowIndex();
  effect(() => {
    const ext = effectiveTyped();
    const row = props.rowIndex();
    if (ext !== lastExternal || row !== lastRow) {
      lastExternal = ext;
      lastRow = row;
      draftNull.set(ext === null);
      draft.set(ext ?? "");
    }
  });

  const liveTyped = (): Typed => (draftNull() ? null : draft());
  const validationError = computed(() => {
    const info = props.info();
    return props.canEdit() && info ? validateTyped(liveTyped(), info) : null;
  });

  function commitText(next: string) {
    draftNull.set(false);
    draft.set(next);
    if (!props.canEdit() || !props.onStage) return;
    const info = props.info();
    if (info && validateTyped(next, info)) return;
    lastExternal = next;
    props.onStage(next);
  }

  function setNull() {
    draftNull.set(true);
    draft.set("");
    if (!props.canEdit() || !props.onStage) return;
    const info = props.info();
    if (info && validateTyped(null, info)) return;
    lastExternal = null;
    props.onStage(null);
  }

  const col = () => props.column();
  if (!col()) return null;

  const cardBorder = () =>
    validationError()
      ? "border-destructive/60 bg-destructive/5"
      : isModified()
        ? "border-warning/60 bg-warning/8"
        : props.focused()
          ? "border-signal/70 bg-card"
          : "border-border/80 bg-card";

  return (
    <View class={`rounded-(--radius) border p-2 gap-1.5 transition-colors duration-100 ${cardBorder()}`}>
      <View class="flex-row items-center gap-1.5">
        <Text class="flex-1 text-ui-xs font-mono font-semibold text-foreground line-clamp-1">{col()!.name}</Text>
        {props.info()?.primaryKey ? <Badge tone="signal" label="主键" /> : null}
        {isModified() ? <Badge tone="warning" label="待写入" /> : null}
        {jsonInfo().valid ? <Badge tone="signal" label="JSON" /> : null}
        <Text class="text-ui-xs font-mono text-muted-foreground">{col()!.dataType}</Text>
      </View>

      {props.info()?.comment ? (
        <Text class="text-ui-xs text-muted-foreground line-clamp-2">{props.info()!.comment!}</Text>
      ) : null}

      {props.canEdit() && !isLongOrMultiline() ? (
        <View class="flex-row items-center gap-1">
          <Input
            class={`flex-1 h-7 px-2 rounded-(--radius) border text-ui-sm font-mono bg-background text-foreground placeholder:text-muted-foreground ${
              validationError()
                ? "border-destructive"
                : draftNull()
                  ? "border-input/70 italic text-muted-foreground"
                  : "border-input focus:border-ring focus:ring-2 focus:ring-ring/20"
            }`}
            accessibilityLabel={`字段 ${col()!.name}`}
            placeholder={draftNull() ? "NULL（直接输入即可赋值）" : ""}
            autoCorrect={false}
            value={draftNull() ? "" : draft()}
            onChange={({ value }) => commitText(value)}
          />
          {props.info()?.nullable && !draftNull() ? (
            <Button
              label="NULL"
              accessibilityLabel={`将 ${col()!.name} 设为 NULL`}
              variant="ghost"
              size="sm"
              hint="设为 NULL"
              onPress={setNull}
            />
          ) : null}
          {isModified() && props.onRevert ? (
            <IconButton label={`恢复 ${col()!.name} 原值`} icon="undo" size="sm" tone="muted-foreground" onPress={props.onRevert} />
          ) : null}
        </View>
      ) : (
        <View class="rounded bg-muted/50 border border-border/60 px-2 py-1.5">
          {effectiveTyped() === null ? (
            <Text class="text-ui-xs font-mono italic text-muted-foreground">NULL</Text>
          ) : (
            <Text class="text-ui-xs font-mono text-foreground line-clamp-5">
              {jsonInfo().valid && jsonInfo().pretty ? jsonInfo().pretty! : textValue()}
            </Text>
          )}
        </View>
      )}

      {validationError() ? <Text class="text-ui-xs text-destructive">{validationError()!}</Text> : null}
      {tsHint() ? (
        <View class="flex-row items-center gap-1.5 px-2 py-1 rounded bg-signal/8 border border-signal/20">
          <Text class="flex-1 text-ui-xs font-mono text-signal line-clamp-1">{`时间戳（${tsHint()!.unit}）· ${tsHint()!.formatted}`}</Text>
          <Button
            label="复制时间"
            accessibilityLabel={`复制 ${col()!.name} 的解析时间`}
            variant="ghost"
            size="sm"
            onPress={() => void copyText(tsHint()!.formatted, "解析时间")}
          />
        </View>
      ) : null}

      <View class="flex-row items-center gap-1 pt-0.5">
        {effectiveTyped() !== null ? (
          <Button
            label="复制"
            accessibilityLabel={`复制 ${col()!.name} 的值`}
            variant="ghost"
            size="sm"
            onPress={() => void copyText(jsonInfo().valid && jsonInfo().pretty ? jsonInfo().pretty! : textValue(), col()!.name)}
          />
        ) : null}
        {props.onOpenViewer ? (
          <Button
            label={props.canEdit() ? "展开编辑…" : "查看完整值…"}
            accessibilityLabel={`${props.canEdit() ? "展开编辑" : "查看完整值"} ${col()!.name}`}
            variant="ghost"
            size="sm"
            onPress={props.onOpenViewer}
          />
        ) : null}
        {props.onFilterValue ? (
          <Button
            label={effectiveTyped() === null ? "筛选为空" : "筛选此值"}
            accessibilityLabel={`按 ${col()!.name} 筛选`}
            variant="ghost"
            size="sm"
            onPress={props.onFilterValue}
          />
        ) : null}
        {props.canEdit() && isLongOrMultiline() && isModified() && props.onRevert ? (
          <Button label="恢复原值" variant="ghost" size="sm" onPress={props.onRevert} />
        ) : null}
      </View>
    </View>
  );
}
