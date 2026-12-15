// Form controls: macOS-style rows with the label on the left, text fields,
// checkboxes, segmented controls, selects and dividers.
import { signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Switch, Button, Checkbox, Input, Select } from "nsh/base";
import { Button as ActionButton } from "./Button";
import { Icon } from "./Icon";

const LABEL_WIDTH = 72;

/** One form row: the label on the left, the control and its hint or error on the right. */
export function Row(props: { label: string; hint?: string | null; error?: string | null; children: JSX.Element }) {
  return (
    <View class="flex-row gap-3">
      <View class="h-7 justify-center items-end" style={{ width: LABEL_WIDTH }}>
        <Text class="text-ui text-muted-foreground">{props.label}</Text>
      </View>
      <View class="flex-1 gap-1">
        {props.children}
        {props.error ? (
          <Text class="text-ui-xs text-destructive">{props.error}</Text>
        ) : props.hint ? (
          <Text class="text-ui-xs text-muted-foreground">{props.hint}</Text>
        ) : null}
      </View>
    </View>
  );
}

export function TextField(props: {
  label: string;
  value: string;
  placeholder?: string;
  invalid?: boolean;
  masked?: boolean;
  autoFocus?: boolean;
  /** SQL, identifiers: the monospaced font. */
  mono?: boolean;
  size?: "sm" | "md";
  /** Layout only. */
  class?: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
}) {
  return (
    <Input
      class={`${props.size === "sm" ? "h-6 text-ui-sm" : "h-7 text-ui"} ${props.mono ? "font-mono" : ""} px-2 rounded-(--radius) border bg-card text-foreground placeholder:text-muted-foreground ${
        props.invalid ? "border-destructive focus:ring-2 focus:ring-destructive/20" : "border-input focus:border-ring focus:ring-2 focus:ring-ring/20"
      } ${props.class ?? ""}`}
      accessibilityLabel={props.label}
      placeholder={props.placeholder}
      value={props.value}
      masked={props.masked}
      autoFocus={props.autoFocus}
      autoCorrect={false}
      onChange={({ value }) => props.onChange(value)}
      onSubmit={props.onSubmit ? () => props.onSubmit!() : undefined}
    />
  );
}

/** True when a password has accidental leading/trailing spaces or newlines (often from copy-paste). */
export function hasEdgeWhitespace(value: string): boolean {
  return value.length > 0 && value !== value.trim();
}

/**
 * Password input with an explicit Show/Hide toggle and an inline warning + one-click trim
 * when leading/trailing spaces or newlines are detected (keeping Input mounted to preserve focus).
 */
export function PasswordField(props: {
  label: string;
  value: string;
  placeholder?: string;
  invalid?: boolean;
  autoFocus?: boolean;
  onChange: (value: string) => void;
  onSubmit?: () => void;
}) {
  const revealed = signal(false);
  return (
    <View class="gap-1">
      <View class="flex-row items-center gap-1.5">
        <View class="flex-1">
          <TextField
            label={props.label}
            value={props.value}
            placeholder={props.placeholder}
            invalid={props.invalid}
            masked={!revealed()}
            autoFocus={props.autoFocus}
            onChange={props.onChange}
            onSubmit={props.onSubmit}
          />
        </View>
        <ActionButton
          label={revealed() ? "隐藏" : "显示"}
          accessibilityLabel={revealed() ? `隐藏${props.label}` : `显示${props.label}`}
          icon="view"
          size="sm"
          variant="ghost"
          onPress={() => revealed.set(!revealed())}
        />
      </View>
      {hasEdgeWhitespace(props.value) ? (
        <View class="flex-row items-center gap-2">
          <Text class="flex-1 text-ui-xs text-warning">检测到首尾包含空格或换行，可能导致认证失败</Text>
          <ActionButton
            label="去除首尾空白"
            size="sm"
            variant="ghost"
            onPress={() => props.onChange(props.value.trim())}
          />
        </View>
      ) : null}
    </View>
  );
}

/** A segmented control: one choice of a few, side by side. */
export function Segmented<T extends string>(props: {
  label: string;
  value: T;
  options: { value: T; label: string; disabled?: boolean }[];
  /** Each option is named by its own label alone (a view switcher), not "label：option". */
  bareLabels?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <View class="flex-row self-start p-0.5 rounded-(--radius) bg-muted border border-border">
      {props.options.map((option) => (
        <Button
          class={
            option.value === props.value
              ? "px-3 h-6 justify-center rounded bg-card border border-border shadow-xs"
              : "px-3 h-6 justify-center rounded border border-transparent hover:bg-card/60 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring/50"
          }
          accessibilityLabel={props.bareLabels ? option.label : `${props.label}：${option.label}`}
          selected={option.value === props.value}
          disabled={option.disabled}
          onPress={() => props.onChange(option.value)}
        >
          <Text class={option.value === props.value ? "text-ui-sm font-medium text-foreground" : "text-ui-sm text-muted-foreground"}>
            {option.label}
          </Text>
        </Button>
      ))}
    </View>
  );
}

/** An on/off setting that applies at once, as a macOS switch. */
export function SwitchField(props: { label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }) {
  return (
    <Switch
      class="self-center rounded-full focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-40"
      trackClass="w-[30px] h-[18px] justify-center rounded-full bg-input checked:bg-signal transition-colors"
      thumbClass="w-[14px] h-[14px] ml-[2px] rounded-full bg-white shadow-sm checked:translate-x-[12px] transition-transform"
      accessibilityLabel={props.label}
      checked={props.checked}
      disabled={props.disabled}
      onChange={({ checked }) => props.onChange(checked)}
    />
  );
}

export function CheckField(props: {
  label: string;
  accessibilityLabel?: string;
  hideLabel?: boolean;
  checked: boolean;
  /** A full-width list row with a hover band, its extra content at the end. */
  row?: boolean;
  children?: JSX.Element;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Checkbox
      class={`flex-row items-center gap-2 h-7 rounded-(--radius) focus-visible:ring-2 focus-visible:ring-ring/50 ${props.row ? "px-2 hover:bg-accent" : "self-start"}`}
      indicatorClass="w-4 h-4 items-center justify-center rounded-[4px] border border-input bg-card checked:bg-signal checked:border-signal"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      checked={props.checked}
      onChange={({ checked }) => props.onChange(checked)}
      indicator={props.checked ? <Icon name="check" size={11} tone="signal-foreground" /> : undefined}
    >
      {props.hideLabel ? null : <Text class={`${props.row ? "flex-1" : ""} text-ui text-foreground`}>{props.label}</Text>}
      {props.children ?? null}
    </Checkbox>
  );
}

/** A search field with its icon: filters a list as the user types. */
export function SearchField(props: {
  label: string;
  value: string;
  placeholder?: string;
  size?: "sm" | "md";
  autoFocus?: boolean;
  /** Shows a clear button while it holds text. */
  clearLabel?: string;
  class?: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
}) {
  return (
    <View
      class={`flex-row items-center gap-1.5 px-2 ${props.size === "sm" ? "h-6" : "h-7"} rounded-(--radius) border border-input bg-card focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20 ${props.class ?? ""}`}
    >
      <Icon name="search" size={12} />
      <Input
        class={`flex-1 ${props.size === "sm" ? "text-ui-sm" : "text-ui"} text-foreground placeholder:text-muted-foreground`}
        accessibilityLabel={props.label}
        placeholder={props.placeholder ?? props.label}
        value={props.value}
        autoFocus={props.autoFocus}
        autoCorrect={false}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={props.onSubmit}
      />
      {props.clearLabel && props.value ? (
        <Button class="w-4 h-4 items-center justify-center rounded-full bg-muted-foreground/25 hover:bg-muted-foreground/40" accessibilityLabel={props.clearLabel} onPress={() => props.onChange("")}>
          <Icon name="close" size={8} tone="foreground" />
        </Button>
      ) : null}
    </View>
  );
}

export function Divider() {
  return <View class="h-px bg-border" />;
}


const POPUP_CLASS = "p-1 rounded-(--radius-panel) bg-popover border border-border shadow-lg";
const ITEM_CLASS = "px-2 h-7 justify-center rounded-(--radius) focus:bg-accent selected:bg-accent";

/** A `Select` with a trigger that shows the chosen item (the base one draws none). */
export function SelectField(props: {
  label: string;
  items: { value: string; title: string; group?: string }[];
  value: string;
  onChange: (value: string) => void;
  searchable?: boolean;
  compact?: boolean;
}) {
  const title = () => props.items.find((i) => i.value === props.value)?.title ?? "";
  return (
    <Select
      accessibilityLabel={props.label}
      popupClass={POPUP_CLASS}
      itemClass={ITEM_CLASS}
      searchable={props.searchable}
      items={props.items}
      value={props.value}
      onChange={({ value }) => value && props.onChange(value)}
      trigger={
        <View
          class={
            props.compact
              ? "flex-row items-center gap-1 h-6 px-2 rounded-(--radius) border border-input bg-card hover:bg-accent"
              : "flex-row items-center gap-1.5 h-7 px-2 rounded-(--radius) border border-input bg-card hover:bg-accent"
          }
        >
          {title() ? (
            <Text class={`flex-1 ${props.compact ? "text-ui-sm" : "text-ui"} text-foreground line-clamp-1`}>{title()}</Text>
          ) : (
            <Text class={`flex-1 ${props.compact ? "text-ui-sm" : "text-ui"} text-muted-foreground line-clamp-1`}>请选择</Text>
          )}
          <Icon name="chevron-down" size={12} />
        </View>
      }
    />
  );
}
