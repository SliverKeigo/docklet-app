// ⌘F (Ctrl+F) over a grid: finds the text in the rows it holds, marks the
// matches, and moves the selection through them (Return, ⇧Return). It finds
// in what is loaded; a whole table is searched with its conditions.
import { computed, effect, keymap, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Input } from "nsh/base";
import { type CellPosition, findCells } from "../state/gridText";
import { hasOpenModal } from "../state/store";
import type { Value } from "../types/database";
import { Icon } from "../ui/Icon";
import { IconButton } from "../ui/Button";

const MATCH_CLASS = "bg-warning/40";
const CURRENT_MATCH_CLASS = "bg-warning/70";

/**
 * Find state of a grid. `lead` is how many grid columns come before the
 * data's; `reveal` selects and scrolls to a match. Binds ⌘F / Ctrl+F while
 * the component calling it is mounted.
 */
export function gridFind(
  rows: () => Value[][],
  lead: number,
  reveal: (cell: CellPosition) => void,
  enabled?: () => boolean,
) {
  const open = signal(false);
  const query = signal("");
  const index = signal(0);
  const matches = computed(() => (open() ? findCells(rows(), query()) : []));

  /** The matches as grid cell classes, the current one stronger. */
  const classes = computed(() =>
    matches().map((m, i) => ({ row: m.row, column: m.column + lead, class: i === index() ? CURRENT_MATCH_CLASS : MATCH_CLASS })),
  );

  function go(step: number) {
    const list = matches();
    if (!list.length) return;
    const next = (index() + step + list.length) % list.length;
    index.set(next);
    reveal(list[next]);
  }

  function show() {
    open.set(true);
  }
  function hide() {
    open.set(false);
  }
  effect(() => {
    if (hasOpenModal() || (enabled && !enabled())) return;
    return keymap.bind({ "mod+f": show, "ctrl+f": show }, { when: "always" });
  });

  return { open, query, index, matches, classes, go, show, hide, enabled, setQuery(value: string) {
    query.set(value);
    index.set(0);
    const first = matches()[0];
    if (first) reveal(first);
  } };
}

export function FindBar(props: { find: ReturnType<typeof gridFind>; note?: string; extra?: JSX.Element }) {
  const { find } = props;
  effect(() => {
    if (hasOpenModal() || (find.enabled && !find.enabled())) return;
    return keymap.bind({ escape: find.hide, "shift+enter": () => find.go(-1) }, { when: "always" });
  });
  return (
    <View class="flex-row items-center gap-2 px-3 h-9 border-b border-border bg-muted/60 min-w-0">
      <Icon name="search" size={12} />
      <Input
        class="w-56 min-w-28 shrink px-2 h-6 rounded-(--radius) border border-input bg-card text-ui-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/20"
        accessibilityLabel="查找值"
        placeholder="查找值"
        autoFocus
        autoCorrect={false}
        value={find.query()}
        onChange={({ value }) => find.setQuery(value)}
        onSubmit={() => find.go(1)}
      />
      <Text class={find.query().trim() && !find.matches().length ? "shrink-0 text-ui-xs text-destructive line-clamp-1" : "shrink-0 text-ui-xs text-muted-foreground line-clamp-1"}>
        {!find.query().trim() ? "" : find.matches().length ? `${Math.min(find.index(), find.matches().length - 1) + 1} / ${find.matches().length}` : "没有找到"}
      </Text>
      <IconButton label="上一个" icon="chevron-left" size="sm" keys="shift+enter" disabled={!find.matches().length} onPress={() => find.go(-1)} />
      <IconButton label="下一个" icon="chevron-right" size="sm" keys="enter" disabled={!find.matches().length} onPress={() => find.go(1)} />
      {props.extra ?? null}
      <Text class="flex-1 min-w-0 text-ui-xs text-muted-foreground line-clamp-1">{props.note ?? ""}</Text>
      <IconButton label="关闭查找" icon="close" size="sm" tone="muted-foreground" keys="escape" onPress={find.hide} />
    </View>
  );
}
