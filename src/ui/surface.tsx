// Surfaces and small status pieces: dialog panels, badges, empty states,
// separators and the shared look of the data grids.
import { Text, View } from "nsh";
import type { JSX } from "nsh";
import { Dialog, Editor } from "nsh/base";
import { appearance, editorLineHeightPx } from "../state/appearance";
import { highlight } from "../sql/highlight";
import { IconButton } from "./Button";
import { Icon, type IconName, type IconTone } from "./Icon";

const WIDTH = { sm: "w-[400px]", md: "w-[480px]", lg: "w-[640px]", xl: "w-[760px]" } as const;

/**
 * A modal panel: a title row (icon, title, subtitle), the body, and a footer
 * of actions on a quieter band. Escape and the backdrop call `onClose`.
 */
export function Panel(props: {
  label: string;
  title: string;
  subtitle?: string | null;
  icon?: IconName;
  width?: keyof typeof WIDTH;
  /** A fixed height for bodies that scroll (lists, editors). */
  height?: string;
  footer?: JSX.Element;
  /** Pinned to the start of the footer: a status, a secondary action. */
  footerStart?: JSX.Element;
  /** A close button at the end of the title row, for panels with no footer. */
  closeButton?: boolean;
  children: JSX.Element;
  onClose: () => void;
}) {
  return (
    <Dialog
      open
      animation="fade"
      accessibilityLabel={props.label}
      class="absolute inset-0 items-center justify-center"
      backdropClass="bg-scrim"
      onClose={props.onClose}
      onCancel={props.onClose}
    >
      <View class={`${WIDTH[props.width ?? "md"]} max-w-[96%] max-h-[92%] ${props.height ?? ""} rounded-(--radius-panel) bg-popover border border-border shadow-xl overflow-hidden`}>
        <View class="flex-row items-center gap-3 px-5 pt-4 pb-3 shrink-0">
          {props.icon ? (
            <View class="w-8 h-8 shrink-0 items-center justify-center rounded-(--radius) bg-muted border border-border">
              <Icon name={props.icon} size={16} tone="foreground" />
            </View>
          ) : null}
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-title font-semibold text-popover-foreground line-clamp-1">{props.title}</Text>
            {props.subtitle ? <Text class="text-ui-sm text-muted-foreground line-clamp-1">{props.subtitle}</Text> : null}
          </View>
          {props.closeButton ? <IconButton label="关闭" icon="close" size="sm" quiet onPress={props.onClose} /> : null}
        </View>
        <View class={props.height ? "flex-1 min-h-0" : "shrink min-h-0 overflow-hidden"}>{props.children}</View>
        {props.footer ? (
          <View class="flex-row items-center gap-2 px-5 py-3 border-t border-border bg-muted/60 shrink-0">
            <View class="flex-1 min-w-0 flex-row items-center">{props.footerStart ?? null}</View>
            {props.footer}
          </View>
        ) : null}
      </View>
    </Dialog>
  );
}

export type BadgeTone = "neutral" | "signal" | "success" | "warning" | "danger";
const BADGE: Record<BadgeTone, [string, string]> = {
  neutral: ["bg-muted border border-border", "text-muted-foreground"],
  signal: ["bg-signal/12", "text-signal"],
  success: ["bg-success/12", "text-success"],
  warning: ["bg-warning/15", "text-warning"],
  danger: ["bg-destructive/12", "text-destructive"],
};

/** A short state or classification: 表, 视图, 未提交 3 处. */
export function Badge(props: { label: string; tone?: BadgeTone; mono?: boolean; class?: string }) {
  const frame = () => BADGE[props.tone ?? "neutral"][0];
  const text = () => BADGE[props.tone ?? "neutral"][1];
  return (
    <View class={`self-center shrink-0 overflow-hidden px-1.5 h-[18px] justify-center rounded ${frame()} ${props.class ?? ""}`}>
      <Text class={`text-ui-xs font-medium line-clamp-1 ${text()} ${props.mono ? "font-mono" : ""}`}>{props.label}</Text>
    </View>
  );
}

const NOTICE: Record<BadgeTone, [string, string]> = {
  neutral: ["bg-muted border-border", "text-muted-foreground"],
  signal: ["bg-signal/8 border-signal/25", "text-signal"],
  success: ["bg-success/8 border-success/25", "text-success"],
  warning: ["bg-warning/10 border-warning/30", "text-warning"],
  danger: ["bg-destructive/8 border-destructive/25", "text-destructive"],
};

/** A message inside a panel: a test's result, a warning, an error to read before going on. */
export function Notice(props: { tone?: BadgeTone; text: string; mono?: boolean }) {
  const frame = () => NOTICE[props.tone ?? "neutral"][0];
  const text = () => NOTICE[props.tone ?? "neutral"][1];
  return (
    <View class={`px-3 py-2 rounded-(--radius) border ${frame()}`}>
      <Text class={`text-ui-sm ${text()} ${props.mono ? "font-mono" : ""}`}>{props.text}</Text>
    </View>
  );
}

const DOT_COLOR: Record<"success" | "warning" | "danger" | "neutral", string> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  neutral: "bg-muted-foreground/40",
};

/** A small round state light: connected, connecting, failed. */
export function Dot(props: { tone: "success" | "warning" | "danger" | "neutral" }) {
  return <View class={`w-1.5 h-1.5 shrink-0 rounded-full ${DOT_COLOR[props.tone]}`} />;
}

/** What shows where content will be: what is missing and what to do next. */
export function Empty(props: { icon?: IconName; tone?: IconTone; title: string; detail?: string | null; children?: JSX.Element }) {
  return (
    <View class="flex-1 items-center justify-center gap-2 px-8">
      {props.icon ? (
        <View class="w-10 h-10 mb-1 items-center justify-center rounded-(--radius-panel) bg-muted border border-border">
          <Icon name={props.icon} size={18} tone={props.tone ?? "muted-foreground"} />
        </View>
      ) : null}
      <Text class="text-ui font-medium text-foreground text-center">{props.title}</Text>
      {props.detail ? <Text class="text-ui-sm text-muted-foreground text-center">{props.detail}</Text> : null}
      {props.children ? <View class="flex-row gap-2 mt-2">{props.children}</View> : null}
    </View>
  );
}

/** A thin rule between groups in a toolbar. */
export function ToolbarSeparator() {
  return <View class="w-px h-4 mx-1 shrink-0 bg-border" />;
}

/** The look of every data grid: a quiet header, hairline rules, the signal colour for selection. */
export const GRID_CLASSES = {
  root: "bg-background",
  header: "bg-muted/75 border-b border-border",
  headerCell: "px-2.5 border-r border-border/60 text-ui-sm font-medium text-foreground",
  // Every title starts at the left and its sort button sits at the right edge.
  headerContent: "flex-1 flex-row items-center justify-between gap-1",
  headerCellSorted: "bg-accent/80",
  sortAscending: "text-muted-foreground/40 selected:text-signal",
  sortDescending: "text-muted-foreground/40 selected:text-signal",
  row: "border-b border-border/40",
  rowOdd: "bg-muted/25",
  rowHover: "bg-accent/60",
  rowSelected: "bg-signal/10",
  cell: "px-2.5 border-r border-border/40 text-foreground",
  cellSelected: "bg-signal/20",
  selectionFill: "bg-signal/12",
  selectionOutline: "border border-signal",
  rowHeader: "px-2 bg-muted/60 border-r border-border/70 text-ui-xs font-mono text-muted-foreground",
  rowHeaderCorner: "bg-muted/75 border-r border-b border-border",
};

/** Cells of numbers and identifiers: monospaced and aligned to the end. */
export const NUMERIC_CELL = "font-mono text-right justify-end items-end";

/** Shared read-only syntax-highlighted SQL viewer (used by DDL, Snippets, Diff, and Edit Preview). */
export function SqlCodeView(props: { value: string; label?: string; class?: string }) {
  return (
    <Editor
      class={props.class ?? "flex-1 bg-background"}
      accessibilityLabel={props.label ?? "SQL 预览"}
      language="sql"
      highlighting={false}
      decorations={highlight(props.value)}
      readOnly
      lineNumbers={appearance().editorLineNumbers}
      softWrap={appearance().editorSoftWrap}
      fontFamily={appearance().editorFont}
      fontSize={appearance().editorFontSize}
      lineHeight={editorLineHeightPx()}
      classes={{ gutter: "pl-3 pr-3 bg-background", lineNumber: "text-muted-foreground", content: "pl-1 pt-1 font-mono", selection: "bg-signal/25" }}
      value={props.value}
    />
  );
}
