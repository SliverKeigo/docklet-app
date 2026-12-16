// Buttons: the one press feedback, focus ring and disabled look of the app.
// Callers choose a variant and size by meaning and give only layout classes.
import { keymap, Text, View } from "nsh";
import { Button as BaseButton, Tooltip } from "nsh/base";
import { Icon, type IconName, type IconTone } from "./Icon";

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "sm" | "md";

const FRAME: Record<ButtonSize, string> = {
  sm: "flex-row items-center justify-center shrink-0 h-6 px-2 gap-1 rounded-(--radius)",
  md: "flex-row items-center justify-center shrink-0 h-7 px-2.5 gap-1.5 rounded-(--radius)",
};
const LOOK: Record<ButtonVariant, string> = {
  primary: "bg-primary hover:bg-primary/85 active:bg-primary/75 transition-colors duration-100",
  secondary: "bg-card border border-input hover:bg-accent active:bg-accent transition-colors duration-100",
  ghost: "hover:bg-accent active:bg-accent selected:bg-accent transition-colors duration-100",
  danger: "bg-destructive hover:bg-destructive/90 active:bg-destructive/80 transition-colors duration-100",
};
const STATES = "disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring/50";
const LABEL: Record<ButtonVariant, string> = {
  primary: "font-medium text-primary-foreground",
  secondary: "text-foreground",
  ghost: "text-foreground",
  danger: "font-medium text-destructive-foreground",
};
const TONE: Record<ButtonVariant, IconTone> = {
  primary: "primary-foreground",
  secondary: "foreground",
  ghost: "foreground",
  danger: "destructive-foreground",
};

/** A keyboard shortcut as the platform writes it (⌘↵). */
export function Kbd(props: { keys: string }) {
  return <Text class="shrink-0 text-ui-xs text-muted-foreground">{keymap.label(props.keys)}</Text>;
}

/** The tooltip of a control: what it does and its shortcut. */
export function Hint(props: { text: string; keys?: string | null }) {
  return (
    <Tooltip>
      <View class="flex-row items-center gap-2 px-2 min-h-6 py-0.5 max-w-80 rounded-(--radius) bg-popover border border-border shadow-md">
        <Text class="text-ui-sm text-popover-foreground line-clamp-2">{props.text}</Text>
        {props.keys ? <Kbd keys={props.keys} /> : null}
      </View>
    </Tooltip>
  );
}

export function Button(props: {
  label: string;
  /** What the screen reader says when the label alone is ambiguous. */
  accessibilityLabel?: string;
  icon?: IconName;
  iconTone?: IconTone;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  loading?: boolean;
  selected?: boolean;
  hint?: string;
  keys?: string;
  /** Layout only: flex, width, alignment, margin. */
  class?: string;
  onPress: () => void;
}) {
  const variant = () => props.variant ?? "secondary";
  const size = () => props.size ?? "md";
  // A filled button that cannot be pressed would read as a grey slab at low
  // opacity; it becomes a quiet outlined one instead, so only the enabled
  // primary action carries weight. While loading it keeps its fill.
  const dimmed = () => {
    const v = variant();
    return (v === "primary" || v === "danger") && !!props.disabled && !props.loading;
  };
  const look = () => (dimmed() ? "bg-muted border border-border" : LOOK[variant()]);
  const states = () => (dimmed() ? "" : STATES);
  const labelClass = () => (dimmed() ? "font-medium text-muted-foreground" : LABEL[variant()]);
  const tone = (): IconTone => (dimmed() ? "muted-foreground" : props.iconTone ?? TONE[variant()]);
  const hint = () => props.hint ?? (props.keys ? props.label : undefined);
  return (
    <BaseButton
      class={`${FRAME[size()]} ${look()} ${states()} ${props.class ?? ""}`}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      tooltip={hint() ? <Hint text={hint()!} keys={props.keys} /> : undefined}
      disabled={props.disabled || props.loading}
      busy={props.loading}
      selected={props.selected}
      onPress={props.onPress}
    >
      {props.icon ? <Icon name={props.icon} size={size() === "sm" ? 12 : 14} tone={tone()} /> : null}
      <Text class={`line-clamp-1 ${size() === "sm" ? "text-ui-sm" : "text-ui"} ${labelClass()}`}>{props.label}</Text>
    </BaseButton>
  );
}

/** A square button that shows only its icon; the label is its tooltip and accessible name. */
export function IconButton(props: {
  label: string;
  accessibilityLabel?: string;
  icon: IconName;
  tone?: IconTone;
  size?: ButtonSize;
  disabled?: boolean;
  selected?: boolean;
  keys?: string;
  /** No tooltip: for buttons whose meaning the row already shows. */
  quiet?: boolean;
  class?: string;
  onPress: () => void;
}) {
  const size = props.size ?? "md";
  return (
    <BaseButton
      class={`${size === "sm" ? "w-6 h-6" : "w-7 h-7"} shrink-0 items-center justify-center rounded-(--radius) ${LOOK.ghost} ${STATES} ${props.class ?? ""}`}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      tooltip={props.quiet ? undefined : <Hint text={props.label} keys={props.keys} />}
      disabled={props.disabled}
      selected={props.selected}
      onPress={props.onPress}
    >
      <Icon name={props.icon} size={size === "sm" ? 13 : 15} tone={props.disabled ? "muted-foreground" : props.tone ?? "foreground"} />
    </BaseButton>
  );
}
