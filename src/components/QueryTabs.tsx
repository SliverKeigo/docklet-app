import { computed, Scroll, Text, untracked, View } from "nsh";
import { Button, ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import { closeTabAsking, copyText, newQuery } from "../state/commands";
import { activeTabId, closeOtherTabs, closeTabsAfter, connections, tabs, tabSql, unsavedCount } from "../state/store";
import { ENVIRONMENT_META } from "../types/app";
import { Hint } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Dot } from "../ui/surface";
import { SHORTCUTS } from "./MainToolbar";

// Stable id list: changing one tab's running/edits/query state never rebuilds
// sibling tabs in the tab bar.
const tabIds = computed(() => tabs().map((t) => t.id), {
  equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
});

function Item(props: { label: string; disabled?: boolean; onSelect: () => void }) {
  return (
    <MenuItem
      class="px-2.5 h-7 justify-center rounded-(--radius) hover:bg-accent focus:bg-accent disabled:opacity-40"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onSelect={props.onSelect}
    >
      <Text class="text-ui text-foreground line-clamp-1">{props.label}</Text>
    </MenuItem>
  );
}

function TabMenu(props: { tabId: string }) {
  const tab = computed(() => tabs().find((t) => t.id === props.tabId) ?? null, { equals: Object.is });
  const last = () => tabs().findIndex((t) => t.id === props.tabId) === tabs().length - 1;
  return (
    <>
      <Item label="关闭" onSelect={() => void closeTabAsking(props.tabId)} />
      <Item label="关闭其他标签" disabled={tabs().length < 2} onSelect={() => closeOtherTabs(props.tabId)} />
      <Item label="关闭右侧标签" disabled={last()} onSelect={() => closeTabsAfter(props.tabId)} />
      {tab()?.kind === "query" ? (
        <>
          <MenuSeparator class="h-px my-1 mx-1 bg-border" />
          <Item label="复制 SQL" disabled={!tabSql(props.tabId).trim()} onSelect={() => void copyText(tabSql(props.tabId), " SQL")} />
        </>
      ) : null}
    </>
  );
}

function TabItem(props: { tabId: string }) {
  const live = computed(() => tabs().find((t) => t.id === props.tabId) ?? null, { equals: Object.is });
  const initial = untracked(live)!;
  const tab = () => live() ?? initial;
  const active = computed(() => props.tabId === activeTabId());
  const connection = computed(() => connections().find((c) => c.id === tab().connectionId), { equals: Object.is });
  const pending = computed(() => unsavedCount(tab()) > 0);
  const running = computed(() => tab().running != null);
  // Show connection name when another open tab has the same title on a different connection.
  const duplicate = computed(() => {
    const t = tab();
    return tabs().some((other) => other.id !== t.id && other.title === t.title && other.connectionId !== t.connectionId);
  });
  const envTone = computed(() => {
    const env = connection()?.environment;
    if (!env) return null;
    const tone = ENVIRONMENT_META[env].tone;
    return tone === "signal" ? "neutral" : tone;
  });

  return (
    <ContextMenu
      popupClass="min-w-40 p-1 rounded-(--radius-panel) bg-popover border border-border shadow-lg"
      trigger={
        <View
          class={
            active()
              ? "h-7 flex-row items-center pl-2.5 pr-1 gap-1.5 rounded-(--radius) bg-background border border-border/80 shadow-2xs transition-colors duration-100"
              : "h-7 flex-row items-center pl-2.5 pr-1 gap-1.5 rounded-(--radius) border border-transparent hover:bg-background/60 transition-colors duration-100"
          }
        >
          <Button
            class="flex-row items-center gap-1.5 max-w-64 min-w-0"
            accessibilityLabel={tab().title}
            tooltip={connection() ? `${tab().title} · ${connection()!.name}` : `${tab().title} · 未选择连接`}
            onPress={() => activeTabId.set(props.tabId)}
          >
            {running() ? (
              <View class="w-2 h-2 shrink-0 rounded-full bg-signal" />
            ) : (
              <Icon
                name={
                  tab().kind === "table"
                    ? tab().object?.view
                      ? "view"
                      : "table"
                    : tab().kind === "mongo"
                      ? tab().mongo?.view
                        ? "view"
                        : "table"
                      : tab().kind === "redis"
                        ? "database"
                      : tab().kind === "object"
                        ? "file-code"
                        : tab().kind === "extension"
                          ? "schema"
                          : "query"
                }
                size={12}
                tone={active() ? "signal" : "muted-foreground"}
              />
            )}
            {connection()?.environment ? (
              <Dot tone={envTone()!} />
            ) : null}
            <Text class={`min-w-0 shrink ${active() ? "text-ui-sm font-medium text-foreground line-clamp-1" : "text-ui-sm text-muted-foreground line-clamp-1"}`}>{tab().title}</Text>
            {connection() && duplicate() ? (
              <Text class="max-w-24 shrink-0 text-ui-xs text-muted-foreground line-clamp-1">{`· ${connection()!.name}`}</Text>
            ) : null}
          </Button>
          {pending() ? <View class="w-1.5 h-1.5 shrink-0 rounded-full bg-warning" /> : null}
          <Button
            class={`w-4 h-4 shrink-0 items-center justify-center rounded hover:bg-accent transition-colors duration-100 ${active() ? "opacity-75 hover:opacity-100" : "opacity-40 hover:opacity-100"}`}
            accessibilityLabel={`关闭 ${tab().title}`}
            tooltip={<Hint text={pending() ? "关闭（有未保存的改动）" : "关闭标签"} keys={active() ? SHORTCUTS.closeTab : undefined} />}
            onPress={() => void closeTabAsking(props.tabId)}
          >
            <Icon name="close" size={9} />
          </Button>
        </View>
      }
    >
      <TabMenu tabId={props.tabId} />
    </ContextMenu>
  );
}

export function QueryTabs() {
  return (
    <View class="flex-row items-center h-9 pl-1.5 pr-1 gap-1 bg-muted/70 border-b border-border">
      <Scroll horizontal scrollbar={false} smoothWheel class="flex-1" contentClass="flex-row items-center h-9 gap-1 pr-2">
        {tabIds().map((id) => (
          <TabItem tabId={id} />
        ))}
      </Scroll>
      <View class="w-px h-4 bg-border/80" />
      <Button
        class="w-6 h-6 shrink-0 items-center justify-center rounded-(--radius) hover:bg-background/80 focus-visible:ring-2 focus-visible:ring-ring/50 transition-colors duration-100"
        accessibilityLabel="标签栏新建查询"
        tooltip={<Hint text="新建查询" keys={SHORTCUTS.newQuery} />}
        onPress={newQuery}
      >
        <Icon name="plus" size={13} tone="muted-foreground" />
      </Button>
    </View>
  );
}
