// Searchable, non-closing Popover column manager shared by TableDataView and ResultGrid.
// Supports instant search (name / type / comment), All / Visible / Hidden filter tabs,
// batch actions (show all, keep first, hide all-NULL columns, show/hide search matches),
// left-pinning, drag-handle reordering, button/keyboard reordering (↑↓ select, Enter
// toggle, ⌥↑/⌥↓ reorder), and optional per-table persistence hint.
import { computed, effect, keymap, PanResponder, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Popover } from "nsh/base";
import { Icon } from "../ui/Icon";
import { SearchField } from "../ui/form";
import { Hint } from "../ui/Button";

export interface ManagedColumn {
  /** Stable identifier (column name in TableDataView; original index string in ResultGrid). */
  key: string;
  /** Visible column title. */
  name: string;
  /** SQL data type label (optional). */
  dataType?: string;
  /** Optional column comment / description. */
  comment?: string;
  /** Whether the column is part of the table's primary key. */
  primaryKey?: boolean;
  /** Whether all loaded rows on the current page are NULL in this column. */
  allNull?: boolean;
}

type FilterTab = "all" | "visible" | "hidden";

const ROW_HEIGHT = 36;

export interface ColumnManagerProps {
  /** Columns in their current resolved display order. */
  columns: () => ManagedColumn[];
  hiddenKeys: () => string[];
  pinnedKeys: () => string[];
  hasCustomOrder: () => boolean;
  /** Toolbar trigger text, e.g. `列` or `列 (12/45)`. */
  triggerLabel: () => string;
  /** Accessible name of the toolbar trigger button. */
  accessibilityLabel: string;
  /** Whether layout changes are persisted per table in `docklet.db`. */
  persisted?: boolean;
  onToggleHide: (key: string) => void;
  onTogglePin: (key: string) => void;
  onMove: (key: string, targetIndex: number) => void;
  onShowAll: () => void;
  onKeepFirstOnly: () => void;
  onShowOnlyKeys: (keys: string[]) => void;
  onHideKeys: (keys: string[]) => void;
  onShowKeys: (keys: string[]) => void;
  onReset: () => void;
}

function ActionChip(props: {
  label: string;
  hint?: string;
  disabled?: boolean;
  tone?: "default" | "accent";
  onPress: () => void;
}) {
  return (
    <BaseButton
      class={`px-2 h-6 justify-center rounded border transition-colors duration-100 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring/50 ${
        props.tone === "accent"
          ? "bg-signal/12 border-signal/40 hover:bg-signal/20"
          : "bg-card border-input hover:bg-accent"
      }`}
      accessibilityLabel={props.label}
      tooltip={props.hint}
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <Text class={`text-ui-xs ${props.tone === "accent" ? "font-medium text-signal" : "text-foreground"}`}>
        {props.label}
      </Text>
    </BaseButton>
  );
}

export function ColumnManager(props: ColumnManagerProps) {
  const open = signal(false);
  const search = signal("");
  const tab = signal<FilterTab>("all");
  const activeKey = signal<string | null>(null);
  const drag = signal<{ key: string; from: number; to: number } | null>(null);

  const hiddenSet = computed(() => new Set(props.hiddenKeys()));
  const pinnedSet = computed(() => new Set(props.pinnedKeys()));
  const customized = computed(
    () => props.hiddenKeys().length > 0 || props.pinnedKeys().length > 0 || props.hasCustomOrder(),
  );

  const totalCount = computed(() => props.columns().length);
  const hiddenCount = computed(() => {
    const h = hiddenSet();
    let n = 0;
    for (const c of props.columns()) if (h.has(c.key)) n++;
    return n;
  });
  const visibleCount = computed(() => Math.max(0, totalCount() - hiddenCount()));

  const searchTerm = computed(() => search().trim().toLowerCase());
  const matchesQuery = (col: ManagedColumn, q: string) =>
    !q ||
    col.name.toLowerCase().includes(q) ||
    (col.dataType?.toLowerCase().includes(q) ?? false) ||
    (col.comment?.toLowerCase().includes(q) ?? false);

  const matchedAll = computed(() => {
    const q = searchTerm();
    const cols = props.columns();
    return q ? cols.filter((c) => matchesQuery(c, q)) : cols;
  });

  const filtered = computed(() => {
    const t = tab();
    const h = hiddenSet();
    const base = matchedAll();
    if (t === "visible") return base.filter((c) => !h.has(c.key));
    if (t === "hidden") return base.filter((c) => h.has(c.key));
    return base;
  });

  const visibleEmptyKeys = computed(() => {
    const h = hiddenSet();
    return props.columns().filter((c) => c.allNull && !h.has(c.key)).map((c) => c.key);
  });

  const visibleMatchedKeys = computed(() => {
    const h = hiddenSet();
    return matchedAll().filter((c) => !h.has(c.key)).map((c) => c.key);
  });

  const hiddenMatchedKeys = computed(() => {
    const h = hiddenSet();
    return matchedAll().filter((c) => h.has(c.key)).map((c) => c.key);
  });

  const canDrag = computed(() => !searchTerm() && tab() === "all" && props.columns().length > 1);

  function fullIndexOf(key: string): number {
    return props.columns().findIndex((c) => c.key === key);
  }

  function moveWithinFiltered(key: string, delta: -1 | 1) {
    const list = filtered();
    const idx = list.findIndex((c) => c.key === key);
    if (idx < 0) return;
    const neighbor = list[idx + delta];
    if (!neighbor) return;
    const targetFullIndex = fullIndexOf(neighbor.key);
    if (targetFullIndex >= 0) {
      props.onMove(key, targetFullIndex);
      activeKey.set(key);
    }
  }

  function stepActive(delta: -1 | 1) {
    const list = filtered();
    if (!list.length) return;
    const cur = activeKey();
    const idx = cur ? list.findIndex((c) => c.key === cur) : -1;
    const nextIdx = idx < 0 ? (delta > 0 ? 0 : list.length - 1) : (idx + delta + list.length) % list.length;
    activeKey.set(list[nextIdx].key);
  }

  function toggleActive() {
    const list = filtered();
    if (!list.length) return;
    const cur = activeKey();
    const target = (cur && list.find((c) => c.key === cur)) || list[0];
    if (!target) return;
    activeKey.set(target.key);
    props.onToggleHide(target.key);
  }

  function moveActive(delta: -1 | 1) {
    const list = filtered();
    if (list.length < 2) return;
    const cur = activeKey();
    const target = (cur && list.find((c) => c.key === cur)) || list[0];
    if (target) moveWithinFiltered(target.key, delta);
  }

  // Keyboard navigation and reordering while the popover is open.
  effect(() => {
    if (!open()) return;
    return keymap.bind(
      {
        down: () => stepActive(1),
        up: () => stepActive(-1),
        "alt+up": () => moveActive(-1),
        "alt+down": () => moveActive(1),
      },
      { when: "always" },
    );
  });

  function handleOpenChange(next: boolean) {
    open.set(next);
    if (!next) {
      search.set("");
      tab.set("all");
      activeKey.set(null);
      drag.set(null);
    }
  }

  const listHeight = computed(() => Math.max(88, Math.min(264, Math.max(1, filtered().length) * ROW_HEIGHT)));

  return (
    <Popover
      open={open()}
      onOpenChange={({ open: next }) => handleOpenChange(next)}
      placement="bottom"
      align="end"
      offset={6}
      closeOnEscape
      closeOnPressOutside
      popupClass="w-[376px] rounded-(--radius-panel) bg-popover border border-border shadow-lg overflow-hidden"
      trigger={
        <View
          role="button"
          accessibilityLabel={props.accessibilityLabel}
          class={`flex-row items-center justify-center shrink-0 h-6 px-2 gap-1 rounded-(--radius) transition-colors duration-100 hover:bg-accent active:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 ${
            customized() || open() ? "bg-accent" : ""
          }`}
        >
          <Icon name="table" size={13} tone="foreground" />
          <Text class="text-ui-sm text-foreground line-clamp-1">{props.triggerLabel()}</Text>
          <Hint text="搜索、勾选显隐、拖动调序或固定列" />
        </View>
      }
    >
      <View class="w-[376px]">
        {/* Search header (stays mounted while popover is open so typing never loses focus). */}
        <View class="px-3 pt-3 pb-2 gap-2 border-b border-border bg-muted/35">
          <SearchField
            label="搜索列"
            placeholder="搜索列名、类型或注释…"
            clearLabel="清除列搜索"
            size="sm"
            autoFocus
            value={search()}
            onChange={(v) => {
              search.set(v);
              activeKey.set(null);
            }}
            onSubmit={toggleActive}
          />

          {/* Filter tabs: All / Visible / Hidden */}
          <View class="flex-row items-center gap-1">
            {(
              [
                { id: "all", label: () => `全部 (${totalCount()})` },
                { id: "visible", label: () => `已显示 (${visibleCount()})` },
                { id: "hidden", label: () => `已隐藏 (${hiddenCount()})` },
              ] as const
            ).map((item) => (
              <BaseButton
                class={
                  tab() === item.id
                    ? "px-2 h-6 shrink-0 justify-center rounded-(--radius-inner) bg-card border border-border shadow-xs"
                    : "px-2 h-6 shrink-0 justify-center rounded-(--radius-inner) border border-transparent hover:bg-card/70"
                }
                accessibilityLabel={item.label()}
                selected={tab() === item.id}
                onPress={() => {
                  tab.set(item.id);
                  activeKey.set(null);
                }}
              >
                <Text class={tab() === item.id ? "text-ui-xs font-medium text-foreground" : "text-ui-xs text-muted-foreground"}>
                  {item.label()}
                </Text>
              </BaseButton>
            ))}
          </View>

          {/* Context-aware batch actions */}
          <View class="flex-row items-center flex-wrap gap-1.5">
            {searchTerm() ? (
              <>
                <ActionChip
                  label={`仅显示匹配 (${matchedAll().length})`}
                  hint="只保留当前搜索匹配的列，其余列全部隐藏"
                  tone="accent"
                  disabled={matchedAll().length === 0}
                  onPress={() => props.onShowOnlyKeys(matchedAll().map((c) => c.key))}
                />
                <ActionChip
                  label={`隐藏匹配 (${visibleMatchedKeys().length})`}
                  hint="一键隐藏当前搜索匹配的全部可见列（至少保留 1 列）"
                  disabled={visibleMatchedKeys().length === 0}
                  onPress={() => props.onHideKeys(visibleMatchedKeys())}
                />
                {hiddenMatchedKeys().length > 0 ? (
                  <ActionChip
                    label={`显示匹配 (${hiddenMatchedKeys().length})`}
                    hint="一键恢复当前搜索匹配的隐藏列"
                    onPress={() => props.onShowKeys(hiddenMatchedKeys())}
                  />
                ) : null}
              </>
            ) : (
              <>
                <ActionChip
                  label="全部显示"
                  hint="显示全部已隐藏的列"
                  disabled={hiddenCount() === 0}
                  onPress={props.onShowAll}
                />
                <ActionChip
                  label="仅留首列"
                  hint="隐藏除第 1 列外的所有列，方便从零勾选想看的几列"
                  disabled={totalCount() <= 1 || (visibleCount() === 1 && !hiddenSet().has(props.columns()[0]?.key ?? ""))}
                  onPress={props.onKeepFirstOnly}
                />
                {visibleEmptyKeys().length > 0 ? (
                  <ActionChip
                    label={`隐藏全空列 (${visibleEmptyKeys().length})`}
                    hint="隐藏当前页所有行均为 NULL 的列"
                    tone="accent"
                    onPress={() => props.onHideKeys(visibleEmptyKeys())}
                  />
                ) : null}
              </>
            )}
          </View>
        </View>

        {/* Scrollable column rows */}
        <Scroll style={{ height: listHeight() }} class="bg-popover">
          {filtered().length === 0 ? (
            <View class="h-[88px] items-center justify-center px-4">
              <Text class="text-ui-sm text-muted-foreground">
                {searchTerm() ? "没有匹配的列" : tab() === "hidden" ? "当前没有已隐藏的列" : "没有可显示的列"}
              </Text>
            </View>
          ) : (
            <View class="py-0.5">
              {filtered().map((col, idx) => {
                const isVisible = () => !hiddenSet().has(col.key);
                const isPinned = () => pinnedSet().has(col.key);
                const isActive = () => activeKey() === col.key;
                const isDragging = () => drag()?.key === col.key;
                const dropBefore = () => {
                  const d = drag();
                  return !!d && d.key !== col.key && d.to === idx && d.from > d.to;
                };
                const dropAfter = () => {
                  const d = drag();
                  return !!d && d.key !== col.key && d.to === idx && d.from < d.to;
                };
                const meta = col.comment
                  ? col.dataType
                    ? `${col.dataType} · ${col.comment}`
                    : col.comment
                  : col.dataType ?? "";

                const pan = PanResponder.create({
                  onStartShouldSetPanResponder: () => canDrag(),
                  onMoveShouldSetPanResponder: (_, gs) => canDrag() && Math.abs(gs.dy) > 3,
                  onPanResponderGrant: () => {
                    if (!canDrag()) return;
                    const from = fullIndexOf(col.key);
                    if (from < 0) return;
                    drag.set({ key: col.key, from, to: from });
                    activeKey.set(col.key);
                  },
                  onPanResponderMove: (_, gs) => {
                    const cur = drag();
                    if (!cur) return;
                    const delta = Math.round(gs.dy / ROW_HEIGHT);
                    const to = Math.max(0, Math.min(props.columns().length - 1, cur.from + delta));
                    if (to !== cur.to) drag.set({ ...cur, to });
                  },
                  onPanResponderRelease: () => {
                    const cur = drag();
                    drag.set(null);
                    if (cur && cur.to !== cur.from) props.onMove(cur.key, cur.to);
                  },
                  onPanResponderTerminate: () => drag.set(null),
                });

                return (
                  <View
                    class={`flex-row items-center h-9 px-2 gap-1 ${
                      isDragging()
                        ? "bg-signal/15 opacity-75"
                        : isActive()
                          ? "bg-accent"
                          : "hover:bg-accent/60"
                    } ${dropBefore() ? "border-t-2 border-t-signal" : ""} ${dropAfter() ? "border-b-2 border-b-signal" : ""}`}
                  >
                    {/* Drag grip handle */}
                    <View
                      class={`w-4 h-7 shrink-0 items-center justify-center rounded ${canDrag() ? "opacity-60 hover:opacity-100" : "opacity-20"}`}
                      {...pan.panHandlers}
                    >
                      <Text class="text-ui-xs font-mono text-muted-foreground">⋮⋮</Text>
                      <Hint text={canDrag() ? "上下拖动调整列顺序" : "切回「全部」并清空搜索后可拖动排序"} />
                    </View>

                    {/* Clickable checkbox + column name & metadata (toggles visibility without closing) */}
                    <BaseButton
                      class="flex-1 min-w-0 flex-row items-center gap-2 h-8 px-1 rounded focus-visible:ring-2 focus-visible:ring-ring/50"
                      accessibilityLabel={isVisible() ? `隐藏列 ${col.name}` : `显示列 ${col.name}`}
                      onPress={() => {
                        activeKey.set(col.key);
                        props.onToggleHide(col.key);
                      }}
                    >
                      <View
                        class={`w-4 h-4 shrink-0 items-center justify-center rounded-[4px] border ${
                          isVisible() ? "bg-signal border-signal" : "bg-card border-input"
                        }`}
                      >
                        {isVisible() ? <Icon name="check" size={10} tone="signal-foreground" /> : null}
                      </View>
                      <View class="flex-1 min-w-0 justify-center overflow-hidden">
                        <View class="flex-row items-center gap-1 min-w-0">
                          <Text
                            class={`min-w-0 shrink text-ui-sm line-clamp-1 ${
                              isVisible() ? "font-medium text-foreground" : "text-muted-foreground"
                            }`}
                          >
                            {col.name}
                          </Text>
                          {col.primaryKey ? (
                            <View class="px-1 h-3.5 shrink-0 justify-center rounded bg-signal/15">
                              <Text class="text-[10px] font-medium text-signal">PK</Text>
                            </View>
                          ) : null}
                        </View>
                        {meta ? (
                          <Text class="text-[10px] text-muted-foreground line-clamp-1">{meta}</Text>
                        ) : null}
                      </View>
                    </BaseButton>

                    {/* Move up / down buttons */}
                    <View class="flex-row items-center gap-0.5 shrink-0">
                      <BaseButton
                        class="w-5 h-5 items-center justify-center rounded hover:bg-card disabled:opacity-25"
                        accessibilityLabel={`上移列 ${col.name}`}
                        tooltip="上移一列（⌥↑）"
                        disabled={idx === 0}
                        onPress={() => moveWithinFiltered(col.key, -1)}
                      >
                        <Icon name="chevron-up" size={11} tone="muted-foreground" />
                      </BaseButton>
                      <BaseButton
                        class="w-5 h-5 items-center justify-center rounded hover:bg-card disabled:opacity-25"
                        accessibilityLabel={`下移列 ${col.name}`}
                        tooltip="下移一列（⌥↓）"
                        disabled={idx === filtered().length - 1}
                        onPress={() => moveWithinFiltered(col.key, 1)}
                      >
                        <Icon name="chevron-down" size={11} tone="muted-foreground" />
                      </BaseButton>
                    </View>

                    {/* Self-explanatory pin toggle */}
                    <BaseButton
                      class={`w-12 h-5 shrink-0 items-center justify-center rounded border transition-colors duration-100 ${
                        isPinned()
                          ? "bg-signal/15 border-signal/50"
                          : "border-transparent hover:border-border hover:bg-card"
                      }`}
                      accessibilityLabel={isPinned() ? `取消固定列 ${col.name}` : `固定列 ${col.name} 到左侧`}
                      tooltip={isPinned() ? "取消固定在左侧" : "固定到表格左侧，横向滚动时保持可见"}
                      onPress={() => {
                        activeKey.set(col.key);
                        props.onTogglePin(col.key);
                      }}
                    >
                      <Text class={`line-clamp-1 ${isPinned() ? "text-[11px] font-medium text-signal" : "text-[11px] text-muted-foreground"}`}>
                        {isPinned() ? "已固定" : "固定"}
                      </Text>
                    </BaseButton>
                  </View>
                );
              })}
            </View>
          )}
        </Scroll>

        {/* Footer: summary, keyboard hint, and one-click reset */}
        <View class="px-3 py-2 gap-1 border-t border-border bg-muted/35">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-ui-xs text-muted-foreground">
              {`已显示 ${visibleCount()} / ${totalCount()} 列${props.persisted ? " · 自动记忆" : ""}`}
            </Text>
            <BaseButton
              class="px-2 h-6 justify-center rounded border border-input bg-card hover:bg-accent disabled:opacity-40"
              accessibilityLabel="恢复全部列显示并取消固定"
              tooltip="恢复全部列显示、取消固定并还原默认顺序"
              disabled={!customized()}
              onPress={props.onReset}
            >
              <Text class="text-ui-xs text-foreground">恢复默认</Text>
            </BaseButton>
          </View>
          <Text class="text-[10px] text-muted-foreground">
            ↑↓ 选列 · 回车 显隐 · ⌥↑↓ 或拖动 ⋮⋮ 调整顺序 · 表头也可直接拖动换位
          </Text>
        </View>
      </View>
    </Popover>
  );
}
