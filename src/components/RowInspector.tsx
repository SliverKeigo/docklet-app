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
import type { ColumnInfo, QueryColumn, TableDetails, Value } from "../types/database";
import { Button, Hint, IconButton } from "../ui/Button";
import { SearchField } from "../ui/form";
import { Badge, Empty } from "../ui/surface";

/** A clickable foreign-key navigation target derived from a table's constraints and incoming references. */
export interface ForeignKeyLink {
  direction: "outgoing" | "incoming";
  schema: string;
  table: string;
  column: string;
  value: string;
  label: string;
}

/** Strips SQL identifier quoting (`"a"`, `` `a` ``, `[a]`) from a single segment. */
function unquoteIdent(segment: string): string {
  const s = segment.trim();
  if (s.length >= 2) {
    if (s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/""/g, '"');
    if (s.startsWith("`") && s.endsWith("`")) return s.slice(1, -1).replace(/``/g, "`");
    if (s.startsWith("[") && s.endsWith("]")) return s.slice(1, -1).replace(/\]\]/g, "]");
  }
  return s;
}

/** Splits a SQL `FROM` target (e.g. `HR.EMPLOYEES`, `"public"."orders"`, `users`) into `{ schema, table }`. */
export function parseSourceTableRef(raw: string | null, defaultSchema: string | null): { schema: string; table: string } | null {
  if (!raw) return null;
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "`" | "[" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      current += ch;
      if (quote === "[" && ch === "]") {
        if (raw[i + 1] === "]") { current += raw[++i]; } else { quote = null; }
      } else if (quote !== "[" && ch === quote) {
        if (raw[i + 1] === quote) { current += raw[++i]; } else { quote = null; }
      }
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      quote = ch;
      current += ch;
    } else if (ch === ".") {
      parts.push(unquoteIdent(current));
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(unquoteIdent(current));
  const clean = parts.filter(Boolean);
  if (!clean.length) return null;
  if (clean.length === 1) {
    return defaultSchema ? { schema: defaultSchema, table: clean[0] } : null;
  }
  // `catalog.schema.table` or `schema.table`: use the last two parts.
  return { schema: clean[clean.length - 2], table: clean[clean.length - 1] };
}

/** Returns true when `columnName` participates in any outgoing foreign key on `details`. */
export function isForeignKeyColumn(columnName: string, details: TableDetails | null): boolean {
  if (!details || !columnName) return false;
  const colUpper = columnName.toUpperCase();
  return details.constraints.some(
    (c) => c.kind === "foreignKey" && c.references != null && c.columns.some((col) => col.toUpperCase() === colUpper),
  );
}

/** Computes outgoing (parent table) and incoming (child table) foreign-key jump targets for a cell value. */
export function foreignKeyLinksForCell(
  columnName: string,
  rawValue: string | null,
  details: TableDetails | null,
): ForeignKeyLink[] {
  if (!details || !columnName || rawValue === null) return [];
  const colUpper = columnName.toUpperCase();
  const preview = rawValue.length > 24 ? `${rawValue.slice(0, 24)}…` : rawValue;
  const out: ForeignKeyLink[] = [];
  const seen = new Set<string>();
  for (const constraint of details.constraints) {
    if (constraint.kind !== "foreignKey" || !constraint.references) continue;
    const pos = constraint.columns.findIndex((c) => c.toUpperCase() === colUpper);
    const targetCol = pos >= 0 ? constraint.references.columns[pos] : undefined;
    if (!targetCol) continue;
    const ref = constraint.references;
    const key = `out:${ref.schema}.${ref.table}.${targetCol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      direction: "outgoing",
      schema: ref.schema,
      table: ref.table,
      column: targetCol,
      value: rawValue,
      label: `跳转到关联表 ${ref.table} (${targetCol} = ${preview})`,
    });
  }
  for (const rb of details.referencedBy) {
    const pos = rb.referencedColumns.findIndex((c) => c.toUpperCase() === colUpper);
    const childCol = pos >= 0 ? rb.columns[pos] : undefined;
    if (!childCol) continue;
    const key = `in:${rb.schema}.${rb.table}.${childCol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      direction: "incoming",
      schema: rb.schema,
      table: rb.table,
      column: childCol,
      value: rawValue,
      label: `查看被引用记录：${rb.table}.${childCol}`,
    });
  }
  return out;
}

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
    <View class="flex-row items-center gap-1 shrink-0">
      {props.chips.map((chip) => (
        <BaseButton
          accessibilityLabel={`复制${chip.label}：${chip.display}`}
          tooltip={<Hint text={`点击复制${chip.label}（${chip.copyValue}）${props.stats?.partial ? " · 基于当前已加载行计算" : ""}`} />}
          class="flex-row items-center gap-1 shrink-0 px-1.5 h-5 rounded bg-background/80 border border-border/80 hover:border-signal/60 hover:bg-accent transition-colors duration-100"
          onPress={() => void copyText(chip.copyValue, `${chip.label}（${chip.copyValue}）`)}
        >
          <Text class="text-ui-xs text-muted-foreground line-clamp-1">{chip.label}</Text>
          <Text class="text-ui-xs font-mono font-medium text-foreground line-clamp-1">{chip.display}</Text>
        </BaseButton>
      ))}
      {props.stats.partial ? (
        <Text class="shrink-0 text-ui-xs text-muted-foreground line-clamp-1">{`(已统计 ${props.stats.scannedCells} 格)`}</Text>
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
  /** Optional table metadata enabling inline foreign-key jump buttons on fields. */
  tableDetails?: () => TableDetails | null;
  onJumpForeignKey?: (link: ForeignKeyLink) => void;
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
                    tableDetails={props.tableDetails}
                    onJumpForeignKey={props.onJumpForeignKey}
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
  tableDetails?: () => TableDetails | null;
  onJumpForeignKey?: (link: ForeignKeyLink) => void;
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
  const isFk = computed(() => isForeignKeyColumn(props.column()?.name ?? "", props.tableDetails?.() ?? null));
  const fkLinks = computed(() =>
    props.onJumpForeignKey
      ? foreignKeyLinksForCell(props.column()?.name ?? "", effectiveTyped(), props.tableDetails?.() ?? null)
      : [],
  );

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
      <View class="flex-row items-center gap-1.5 min-w-0">
        <Text class="flex-1 min-w-0 text-ui-xs font-mono font-semibold text-foreground line-clamp-1">{col()!.name}</Text>
        {props.info()?.primaryKey ? <Badge tone="signal" label="主键" /> : null}
        {isFk() ? <Badge tone="neutral" label="外键" /> : null}
        {isModified() ? <Badge tone="warning" label="待写入" /> : null}
        {jsonInfo().valid ? <Badge tone="signal" label="JSON" /> : null}
        <Text class="max-w-28 shrink text-ui-xs font-mono text-muted-foreground line-clamp-1">{col()!.dataType}</Text>
      </View>

      {props.info()?.comment ? (
        <Text class="text-ui-xs text-muted-foreground line-clamp-2">{props.info()!.comment!}</Text>
      ) : null}

      {props.canEdit() && !isLongOrMultiline() ? (
        <View class="flex-row items-center gap-1">
          <Input
            class={`flex-1 min-w-0 h-6 px-2 rounded-(--radius) border text-ui-sm font-mono bg-background text-foreground placeholder:text-muted-foreground ${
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

      {fkLinks().length > 0 && props.onJumpForeignKey ? (
        <View class="gap-1">
          {fkLinks().map((link) => (
            <BaseButton
              accessibilityLabel={link.label}
              tooltip={<Hint text={`打开「${link.schema}.${link.table}」并按 ${link.column} = ${link.value} 筛选`} />}
              class="flex-row items-center gap-1.5 px-2 h-6 rounded bg-signal/8 border border-signal/25 hover:bg-signal/15 transition-colors duration-100"
              onPress={() => props.onJumpForeignKey!(link)}
            >
              <Text class="flex-1 text-ui-xs font-medium text-signal line-clamp-1">{link.label}</Text>
            </BaseButton>
          ))}
        </View>
      ) : null}

      <View class="flex-row flex-wrap items-center gap-1 pt-0.5">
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
