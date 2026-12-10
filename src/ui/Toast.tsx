// Floating feedback toast: surfaces confirmations, warnings and errors near
// the bottom-right corner so actions feel immediate without scanning the status bar.
import { effect, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { status } from "../state/store";
import { Icon, type IconName, type IconTone } from "./Icon";

const TOAST_MS = 2800;

type ToastTone = "success" | "warning" | "danger" | "neutral";

function classify(text: string): ToastTone | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith("正在")) return null;
  if (/失败|错误|不可用|无法|没有连接|已拦截/.test(trimmed)) return "danger";
  if (/未提交|已取消|停止|只读/.test(trimmed)) return "warning";
  if (trimmed.startsWith("已")) return "success";
  return "neutral";
}

const STYLE: Record<ToastTone, { frame: string; icon: IconName; iconTone: IconTone }> = {
  success: { frame: "border-success/35 bg-popover", icon: "check", iconTone: "success" },
  warning: { frame: "border-warning/40 bg-popover", icon: "undo", iconTone: "warning" },
  danger: { frame: "border-destructive/40 bg-popover", icon: "close", iconTone: "destructive" },
  neutral: { frame: "border-border bg-popover", icon: "check", iconTone: "muted-foreground" },
};

export function Toast() {
  const visible = signal<{ text: string; tone: ToastTone } | null>(null);

  effect(() => {
    const text = status();
    const tone = classify(text);
    if (!tone) {
      visible.set(null);
      return;
    }
    visible.set({ text, tone });
    const timer = setTimeout(() => visible.set(null), TOAST_MS);
    return () => clearTimeout(timer);
  });

  const item = () => visible();
  return item() ? (
    <View class="absolute right-4 bottom-9">
      <BaseButton
        class={`flex-row items-center gap-2 max-w-[420px] pl-3 pr-2.5 py-2 rounded-(--radius-panel) border shadow-lg transition-colors duration-100 hover:bg-accent/40 ${STYLE[item()!.tone].frame}`}
        accessibilityLabel={`提示：${item()!.text}`}
        onPress={() => visible.set(null)}
      >
        <Icon name={STYLE[item()!.tone].icon} size={13} tone={STYLE[item()!.tone].iconTone} />
        <Text class="text-ui-sm font-medium text-popover-foreground line-clamp-2">{item()!.text}</Text>
      </BaseButton>
    </View>
  ) : null;
}
