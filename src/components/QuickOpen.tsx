// ⌘P: jump to any table or view read so far by typing part of its name.
import { computed, Text, View } from "nsh";
import { Command, Dialog } from "nsh/base";
import { connect } from "../state/commands";
import { sessions } from "../state/live";
import { connections, openableObjects, openTable, quickOpen, selectNode } from "../state/store";
import { Icon } from "../ui/Icon";

export function QuickOpen() {
  // Saved connections not yet open: choosing one connects it and comes back here.
  const offline = computed(() =>
    connections().filter((c) => sessions()[c.id]?.state !== "open"),
  );
  const items = computed(() => [
    ...openableObjects().map((o) => ({ id: o.id, label: o.label, group: o.group, keywords: [o.group] })),
    ...offline().map((c) => ({ id: `connect:${c.id}`, label: `连接「${c.name}」`, group: "未连接", keywords: ["connect", c.name] })),
  ]);
  const kinds = computed(() => new Map(openableObjects().map((o) => [o.id, o.view])));
  const close = () => quickOpen.set(false);
  function choose(id: string) {
    close();
    if (id.startsWith("connect:")) {
      void connect(id.slice("connect:".length)).then((ok) => ok && quickOpen.set(true));
      return;
    }
    selectNode(id);
    openTable(id);
  }

  return (
    <Dialog
      open
      animation="fade"
      accessibilityLabel="快速打开"
      class="absolute inset-0 items-center pt-24"
      backdropClass="bg-scrim"
      onClose={close}
      onCancel={close}
    >
      <View class="w-[520px] rounded-(--radius-panel) bg-popover border border-border shadow-xl overflow-hidden">
        <Command
          autoFocus
          items={items()}
          placeholder="输入表名或视图名…"
          accessibilityLabel="表和视图"
          searchAccessibilityLabel="快速打开"
          searchBarClass="flex-row items-center gap-2 px-3 h-11 border-b border-border"
          searchClass="flex-1 text-title text-foreground"
          searchPrefix={<Icon name="search" size={15} />}
          listClass="max-h-[360px] py-1"
          groupClass="px-3 pt-2 pb-1 text-ui-xs font-medium text-muted-foreground"
          itemClass="mx-1 px-2 h-8 rounded-(--radius) flex-row items-center focus:bg-accent"
          renderItem={(item) => (
            <View class="flex-1 flex-row items-center gap-2">
              <Icon name={item.id.startsWith("connect:") ? "database" : kinds().get(item.id) ? "view" : "table"} size={13} />
              <Text class="flex-1 text-ui text-foreground line-clamp-1">{item.label}</Text>
            </View>
          )}
          empty={
            <View class="px-4 py-6 items-center gap-1">
              <Text class="text-ui text-muted-foreground">没有匹配的表或视图</Text>
              <Text class="text-ui-xs text-muted-foreground">只列出已连接、已显示的模式里的对象</Text>
            </View>
          }
          footer={
            <View class="flex-row gap-4 px-3 h-8 items-center border-t border-border">
              <Text class="text-ui-xs text-muted-foreground">↑↓ 选择</Text>
              <Text class="text-ui-xs text-muted-foreground">↵ 打开数据</Text>
              <Text class="text-ui-xs text-muted-foreground">esc 关闭</Text>
              <Text class="flex-1 text-right text-ui-xs text-muted-foreground">{`${openableObjects().length} 个对象`}</Text>
            </View>
          }
          onSelect={({ id }) => choose(id)}
          onCancel={close}
        />
      </View>
    </Dialog>
  );
}
