import { Scroll, Text, View } from "nsh";
import { Button, ContextMenu, MenuItem, MenuSeparator } from "nsh/base";
import { closeTabAsking, copyText, newQuery } from "../state/commands";
import { activeTabId, closeOtherTabs, closeTabsAfter, connections, type QueryTab, tabs, tabSql, unsavedCount } from "../state/store";
import { Hint } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { SHORTCUTS } from "./MainToolbar";

function Item(props: { label: string; disabled?: boolean; onSelect: () => void }) {
  return (
    <MenuItem
      class="px-2.5 h-7 justify-center rounded-(--radius) hover:bg-accent focus:bg-accent disabled:opacity-40"
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onSelect={props.onSelect}
    >
      <Text class="text-ui text-foreground">{props.label}</Text>
    </MenuItem>
  );
}

function TabMenu(props: { tab: QueryTab; index: number }) {
  const last = () => props.index === tabs().length - 1;
  return (
    <>
      <Item label="关闭" onSelect={() => void closeTabAsking(props.tab.id)} />
      <Item label="关闭其他标签" disabled={tabs().length < 2} onSelect={() => closeOtherTabs(props.tab.id)} />
      <Item label="关闭右侧标签" disabled={last()} onSelect={() => closeTabsAfter(props.tab.id)} />
      {props.tab.kind === "query" ? (
        <>
          <MenuSeparator class="h-px my-1 mx-1 bg-border" />
          <Item label="复制 SQL" disabled={!tabSql(props.tab.id).trim()} onSelect={() => void copyText(tabSql(props.tab.id), " SQL")} />
        </>
      ) : null}
    </>
  );
}

function TabItem(props: { tab: QueryTab; index: number; duplicate: () => boolean }) {
  const active = () => props.tab.id === activeTabId();
  const connection = () => connections().find((c) => c.id === props.tab.connectionId);
  const pending = () => unsavedCount(props.tab) > 0;
  const running = () => props.tab.running != null;

  return (
    <ContextMenu
      popupClass="min-w-40 p-1 rounded-(--radius-panel) bg-popover border border-border shadow-lg"
      trigger={
        <View
          class={
            active()
              ? "h-7 flex-row items-center pl-2.5 pr-1 gap-1.5 rounded-md bg-background border border-border/80 shadow-2xs transition-colors duration-100"
              : "h-7 flex-row items-center pl-2.5 pr-1 gap-1.5 rounded-md border border-transparent hover:bg-background/60 transition-colors duration-100"
          }
        >
          <Button
            class="flex-row items-center gap-1.5 max-w-64"
            accessibilityLabel={props.tab.title}
            tooltip={connection() ? `${props.tab.title} · ${connection()!.name}` : `${props.tab.title} · 未选择连接`}
            onPress={() => activeTabId.set(props.tab.id)}
          >
            {running() ? (
              <View class="w-2 h-2 rounded-full bg-signal" />
            ) : (
              <Icon
                name={props.tab.kind === "table" ? (props.tab.object?.view ? "view" : "table") : "query"}
                size={12}
                tone={active() ? "signal" : "muted-foreground"}
              />
            )}
            <Text class={active() ? "text-ui-sm font-medium text-foreground line-clamp-1" : "text-ui-sm text-muted-foreground line-clamp-1"}>{props.tab.title}</Text>
            {connection() && props.duplicate() ? (
              <Text class="text-ui-xs text-muted-foreground line-clamp-1">{`· ${connection()!.name}`}</Text>
            ) : null}
          </Button>
          {pending() ? <View class="w-1.5 h-1.5 rounded-full bg-warning" /> : null}
          <Button
            class={`w-4 h-4 items-center justify-center rounded hover:bg-accent transition-colors duration-100 ${active() ? "opacity-75 hover:opacity-100" : "opacity-40 hover:opacity-100"}`}
            accessibilityLabel={`关闭 ${props.tab.title}`}
            tooltip={<Hint text={pending() ? "关闭（有未保存的改动）" : "关闭标签"} keys={active() ? SHORTCUTS.closeTab : undefined} />}
            onPress={() => void closeTabAsking(props.tab.id)}
          >
            <Icon name="close" size={9} />
          </Button>
        </View>
      }
    >
      <TabMenu tab={props.tab} index={props.index} />
    </ContextMenu>
  );
}

export function QueryTabs() {
  // Show connection name on a tab when another open tab has the same title on a different connection.
  const duplicateTitle = (tab: QueryTab) =>
    tabs().some((other) => other.id !== tab.id && other.title === tab.title && other.connectionId !== tab.connectionId);

  return (
    <View class="flex-row items-center h-9 pl-1.5 pr-1 gap-1 bg-muted/70 border-b border-border">
      <Scroll horizontal scrollbar={false} smoothWheel class="flex-1" contentClass="flex-row items-center h-9 gap-1 pr-2">
        {tabs().map((tab, index) => (
          <TabItem tab={tab} index={index} duplicate={() => duplicateTitle(tab)} />
        ))}
      </Scroll>
      <View class="w-px h-4 bg-border/80" />
      <Button
        class="w-6 h-6 items-center justify-center rounded-md hover:bg-background/80 focus-visible:ring-2 focus-visible:ring-ring/50 transition-colors duration-100"
        accessibilityLabel="标签栏新建查询"
        tooltip={<Hint text="新建查询" keys={SHORTCUTS.newQuery} />}
        onPress={newQuery}
      >
        <Icon name="plus" size={13} tone="muted-foreground" />
      </Button>
    </View>
  );
}
