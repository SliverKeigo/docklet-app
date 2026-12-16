// ⌘Y: the statements run from the editor, newest first, searchable; one
// opens again in a new query tab on the connection it ran on.
import { effect, keymap, signal, Scroll, Text, untracked, View } from "nsh";
import { AlertDialog, Button as BaseButton } from "nsh/base";
import { copyText } from "../state/commands";
import { historyRevision } from "../state/history";
import { errorText } from "../state/live";
import { vault } from "../state/native";
import { connections, historyOpen, newQueryTab, status } from "../state/store";
import type { HistoryEntry } from "../types/app";
import { Button, IconButton } from "../ui/Button";
import { SearchField } from "../ui/form";
import { Dot, Empty, Panel } from "../ui/surface";

/** Entries listed at most; a search finds older ones. */
const SHOWN = 200;

const pad = (n: number) => String(n).padStart(2, "0");

/** 今天 14:03, 昨天 09:12, or 12-07 18:40 (with the year when not this one). */
function whenText(ranAt: number, now = new Date()): string {
  const at = new Date(ranAt);
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  if (days === 0) return `今天 ${time}`;
  if (days === 1) return `昨天 ${time}`;
  const date = `${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return `${at.getFullYear() === now.getFullYear() ? date : `${at.getFullYear()}-${date}`} ${time}`;
}

function outcomeText(entry: HistoryEntry): string {
  if (entry.error) return entry.error;
  return entry.rows != null ? `${entry.rows} 行 · ${entry.ms} ms` : `${entry.ms} ms`;
}

export function HistoryDialog() {
  const search = signal("");
  const listed = signal<{ entries: HistoryEntry[]; error: string | null; loading: boolean }>({ entries: [], error: null, loading: true });
  let latest = 0;
  effect(() => {
    const text = search().trim();
    historyRevision();
    const ticket = ++latest;
    untracked(() =>
      vault.listHistory(text, SHOWN).then(
        (entries) => ticket === latest && listed.set({ entries, error: null, loading: false }),
        (error) => ticket === latest && listed.set({ entries: [], error: errorText(error), loading: false }),
      ),
    );
  });
  const close = () => historyOpen.set(false);
  keymap.bind({ escape: close }, { when: "always" });
  const connectionName = (id: string) => connections().find((c) => c.id === id)?.name ?? "已删除的连接";

  function open(entry: HistoryEntry) {
    close();
    const known = connections().some((c) => c.id === entry.connectionId);
    newQueryTab(entry.sql, undefined, known ? entry.connectionId : null);
  }

  async function clear() {
    const { action } = await AlertDialog.show({
      title: "清空查询历史？",
      description: "所有连接的执行记录都会删除，无法恢复。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "clear", label: "清空", role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action !== "clear") return;
    try {
      await vault.clearHistory();
      historyRevision.set(historyRevision() + 1);
      status.set("已清空查询历史");
    } catch (error) {
      status.set(`清空失败：${errorText(error)}`);
    }
  }

  return (
    <Panel
      label="查询历史"
      title="查询历史"
      subtitle={`在编辑器中执行过的语句，最新的在前；点击一条在新查询标签中打开`}
      icon="history"
      width="xl"
      height="h-[520px]"
      onClose={close}
      footerStart={<Button label="清空历史" variant="ghost" disabled={!listed().entries.length || !!search()} onPress={() => void clear()} />}
      footer={<Button label="关闭" variant="primary" onPress={close} />}
    >
      <View class="flex-1 border-t border-border">
        <View class="px-4 py-2 border-b border-border">
          <SearchField label="搜索查询历史" placeholder="按 SQL 内容搜索" clearLabel="清除搜索" autoFocus value={search()} onChange={(text) => search.set(text)} />
        </View>
        <View class="flex-1">
          {listed().error ? (
            <Empty icon="close" tone="destructive" title="读取查询历史失败" detail={listed().error!} />
          ) : !listed().entries.length ? (
            <Empty
              icon="history"
              title={listed().loading ? "正在读取…" : search() ? "没有找到匹配的语句" : "还没有执行记录"}
              detail={listed().loading || search() ? null : "在查询编辑器中执行的语句会记录在这里"}
            />
          ) : (
            <Scroll class="flex-1">
              <View class="py-1">
                {listed().entries.map((entry) => (
                  <View class="flex-row items-start gap-2 px-4 py-2 border-b border-border hover:bg-accent/60 min-w-0">
                    <BaseButton class="flex-1 min-w-0 items-stretch gap-1" accessibilityLabel={`打开：${entry.sql}`} onPress={() => open(entry)}>
                      <Text class="text-ui-sm font-mono text-foreground line-clamp-2">{entry.sql.replace(/\s+/g, " ")}</Text>
                      <View class="flex-row items-center gap-1.5 min-w-0">
                        <Dot tone={entry.error ? "danger" : "success"} />
                        <Text class="max-w-[45%] shrink-0 text-ui-xs text-muted-foreground line-clamp-1">{`${whenText(entry.ranAt)} · ${connectionName(entry.connectionId)}`}</Text>
                        <Text class={`flex-1 min-w-0 text-ui-xs line-clamp-1 ${entry.error ? "text-destructive" : "text-muted-foreground"}`}>{`· ${outcomeText(entry)}`}</Text>
                      </View>
                    </BaseButton>
                    <IconButton label="复制这条 SQL" icon="copy" size="sm" tone="muted-foreground" onPress={() => void copyText(entry.sql, " SQL")} />
                  </View>
                ))}
              </View>
            </Scroll>
          )}
        </View>
      </View>
    </Panel>
  );
}
