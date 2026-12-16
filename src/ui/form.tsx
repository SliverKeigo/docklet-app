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
      <View class="h-7 shrink-0 justify-center items-end" style={{ width: LABEL_WIDTH }}>
        <Text class="text-ui text-muted-foreground line-clamp-1">{props.label}</Text>
      </View>
      <View class="flex-1 min-w-0 gap-1">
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
  /** Compact `h-6` height to align with `Button size="sm"` and `SelectField compact` in toolbars. */
  size?: "sm" | "md";
  /** Placed inside a horizontal `flex-row items-center` bar: centers vertically instead of pinning to top. */
  inline?: boolean;
  onChange: (value: T) => void;
}) {
  const sm = props.size === "sm";
  const btnFrame = sm ? "px-2 h-[18px]" : "px-2.5 h-[22px]";
  return (
    <View class={`flex-row ${props.inline ? "self-center" : "self-start"} items-center ${sm ? "h-6" : "h-7"} p-0.5 rounded-(--radius) bg-muted border border-border shrink-0`}>
      {props.options.map((option) => (
        <Button
          class={
            option.value === props.value
              ? `${btnFrame} shrink-0 justify-center rounded-(--radius-inner) bg-card border border-border shadow-2xs transition-colors duration-100`
              : `${btnFrame} shrink-0 justify-center rounded-(--radius-inner) border border-transparent hover:bg-card/60 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring/50 transition-colors duration-100`
          }
          accessibilityLabel={props.bareLabels ? option.label : `${props.label}：${option.label}`}
          selected={option.value === props.value}
          disabled={option.disabled}
          onPress={() => props.onChange(option.value)}
        >
          <Text class={`line-clamp-1 ${option.value === props.value ? "text-ui-sm font-medium text-foreground" : "text-ui-sm text-muted-foreground"}`}>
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
  /** Clamps the label to one line inside fixed-width multi-column grids. */
  truncate?: boolean;
  children?: JSX.Element;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Checkbox
      class={`flex-row items-center gap-2 min-h-7 py-0.5 rounded-(--radius) focus-visible:ring-2 focus-visible:ring-ring/50 ${
        props.row ? "px-2 hover:bg-accent" : props.truncate ? "w-full" : "self-start max-w-full"
      }`}
      indicatorClass="w-4 h-4 shrink-0 items-center justify-center rounded-[4px] border border-input bg-card checked:bg-signal checked:border-signal"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      checked={props.checked}
      onChange={({ checked }) => props.onChange(checked)}
      indicator={props.checked ? <Icon name="check" size={11} tone="signal-foreground" /> : undefined}
    >
      {props.hideLabel ? null : (
        <Text class={`${props.row || props.truncate ? "flex-1 min-w-0 line-clamp-1" : "shrink"} text-ui text-foreground`}>
          {props.label}
        </Text>
      )}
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
      class={`flex-row items-center gap-1.5 px-2 min-w-0 ${props.size === "sm" ? "h-6" : "h-7"} rounded-(--radius) border border-input bg-card focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20 ${props.class ?? ""}`}
    >
      <Icon name="search" size={12} />
      <Input
        class={`flex-1 min-w-0 ${props.size === "sm" ? "text-ui-sm" : "text-ui"} text-foreground placeholder:text-muted-foreground`}
        accessibilityLabel={props.label}
        placeholder={props.placeholder ?? props.label}
        value={props.value}
        autoFocus={props.autoFocus}
        autoCorrect={false}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={props.onSubmit}
      />
      {props.clearLabel && props.value ? (
        <Button class="w-4 h-4 shrink-0 items-center justify-center rounded-full bg-muted-foreground/25 hover:bg-muted-foreground/40" accessibilityLabel={props.clearLabel} onPress={() => props.onChange("")}>
          <Icon name="close" size={8} tone="foreground" />
        </Button>
      ) : null}
    </View>
  );
}

export function Divider() {
  return <View class="h-px bg-border" />;
}


const POPUP_CLASS = "p-1 max-w-[360px] rounded-(--radius-panel) bg-popover border border-border shadow-lg";
const LIST_CLASS = "max-h-64";
const ITEM_CLASS = "px-2.5 h-7 justify-center rounded-(--radius-inner) focus:bg-accent selected:bg-accent";
const GROUP_CLASS = "px-2.5 pt-1.5 pb-0.5 text-ui-xs font-medium text-muted-foreground";
const SEARCH_CLASS = "mx-1 mb-1 h-7 px-2 rounded-(--radius-inner) border border-input bg-card text-ui-sm text-foreground placeholder:text-muted-foreground focus:border-ring";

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
      cover={false}
      offset={4}
      popupClass={POPUP_CLASS}
      listClass={LIST_CLASS}
      itemClass={ITEM_CLASS}
      groupClass={GROUP_CLASS}
      searchClass={SEARCH_CLASS}
      searchPlaceholder="筛选…"
      searchable={props.searchable}
      items={props.items}
      value={props.value}
      onChange={({ value }) => value && props.onChange(value)}
      renderItem={(item) => (
        <Text class="text-ui-sm text-popover-foreground line-clamp-1">{item.title}</Text>
      )}
      empty={<Text class="px-2.5 py-2 text-ui-xs text-muted-foreground text-center">无匹配项</Text>}
      trigger={
        <View
          class={
            props.compact
              ? "flex-row items-center gap-1 min-w-0 h-6 px-2 rounded-(--radius) border border-input bg-card hover:bg-accent transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/50"
              : "flex-row items-center gap-1.5 min-w-0 h-7 px-2 rounded-(--radius) border border-input bg-card hover:bg-accent transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/50"
          }
        >
          {title() ? (
            <Text class={`flex-1 min-w-0 ${props.compact ? "text-ui-sm" : "text-ui"} text-foreground line-clamp-1`}>{title()}</Text>
          ) : (
            <Text class={`flex-1 min-w-0 ${props.compact ? "text-ui-sm" : "text-ui"} text-muted-foreground line-clamp-1`}>请选择</Text>
          )}
          <Icon name="chevron-down" size={12} />
        </View>
      }
    />
  );
}
