import { effect, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { ENVIRONMENT_META, KIND_LABELS } from "../types/app";
import { connect } from "../state/commands";
import { activeConnection, activeTab, cursor, isReadOnlyConnection, status } from "../state/store";
import { sessions } from "../state/live";
import { Hint } from "../ui/Button";
import { Badge, Dot } from "../ui/surface";

/** How long a message stays in the status bar. */
const MESSAGE_MS = 6000;

function messageTone(text: string): "danger" | "warning" | "success" | "neutral" {
  if (/失败|错误|不可用|无法|没有连接/.test(text)) return "danger";
  if (/未提交|已取消|停止/.test(text)) return "warning";
  if (text.startsWith("已")) return "success";
  return "neutral";
}

export function StatusBar(props: { health: string | null }) {
  // A message is news, not state: it goes after a while (a newer one restarts the wait).
  effect(() => {
    if (!status()) return;
    const timer = setTimeout(() => status.set(""), MESSAGE_MS);
    return () => clearTimeout(timer);
  });

  /** The active connection's session, as a dot colour and a word. */
  const state = () => {
    const connection = activeConnection();
    if (!connection) return { dot: "neutral" as const, text: "", connectable: false };
    const session = sessions()[connection.id];
    if (session?.state === "open" && session.pending) return { dot: "warning" as const, text: " · 有未提交的改动", connectable: false };
    if (session?.state === "open") return { dot: "success" as const, text: session.serverVersion ? ` · ${session.serverVersion}` : " · 已连接", connectable: false };
    if (session?.state === "connecting") return { dot: "warning" as const, text: session.installing ? ` · 正在安装 ${session.installing} 驱动` : " · 正在连接", connectable: false };
    if (session?.state === "error") return { dot: "danger" as const, text: " · 连接失败（点击重试）", connectable: true };
    return { dot: "neutral" as const, text: " · 未连接（点击连接）", connectable: true };
  };

  const connectionLabel = () =>
    activeConnection()
      ? `${activeConnection()!.name} · ${KIND_LABELS[activeConnection()!.config.kind]}${state().text}`
      : "未选择连接";

  const tone = () => messageTone(status());
  const messageClass = () =>
    ({
      danger: "flex-1 text-ui-xs text-destructive line-clamp-1",
      warning: "flex-1 text-ui-xs text-warning line-clamp-1",
      success: "flex-1 text-ui-xs text-foreground line-clamp-1",
      neutral: "flex-1 text-ui-xs text-muted-foreground line-clamp-1",
    })[tone()];

  return (
    <View
      class={`flex-row items-center gap-3 px-3 h-6 border-t ${
        activeConnection()?.environment === "prod" ? "border-destructive/40 bg-destructive/10" : "border-border bg-sidebar"
      }`}
    >
      {activeConnection()?.environment ? (
        <Badge tone={ENVIRONMENT_META[activeConnection()!.environment!].tone} label={ENVIRONMENT_META[activeConnection()!.environment!].label} />
      ) : null}
      {isReadOnlyConnection(activeConnection()?.id) ? <Badge tone="warning" label="只读" /> : null}
      {state().connectable && activeConnection() ? (
        <BaseButton
          class={`flex-row items-center gap-1.5 px-1.5 h-5 min-w-0 shrink rounded hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40 ${
            activeConnection()?.environment || isReadOnlyConnection(activeConnection()?.id) ? "" : "-ml-1.5"
          }`}
          accessibilityLabel={`连接 ${activeConnection()!.name}`}
          tooltip={<Hint text={`点击连接「${activeConnection()!.name}」`} />}
          onPress={() => void connect(activeConnection()!.id)}
        >
          <Dot tone={state().dot} />
          <Text class="max-w-[320px] min-w-0 text-ui-xs text-muted-foreground line-clamp-1">{connectionLabel()}</Text>
        </BaseButton>
      ) : (
        <View class="flex-row items-center gap-1.5 min-w-0 shrink">
          <Dot tone={state().dot} />
          <Text class="max-w-[320px] min-w-0 text-ui-xs text-muted-foreground line-clamp-1">{connectionLabel()}</Text>
        </View>
      )}
      <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
        {status() && tone() !== "neutral" ? <Dot tone={tone()} /> : null}
        <Text class={messageClass()}>{status()}</Text>
      </View>
      {activeTab()?.kind === "query" ? (
        <Text class="shrink-0 text-ui-xs font-mono text-muted-foreground">{`${cursor().line + 1}:${cursor().column + 1}`}</Text>
      ) : null}
      {/* The native layer is news only when it fails. */}
      {props.health ? <Text class="shrink-0 text-ui-xs text-destructive line-clamp-1">{props.health}</Text> : null}
    </View>
  );
}
