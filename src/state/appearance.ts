// Appearance preferences: color mode, theme presets, accent colors, corner
// radius, SQL editor typography/behavior, and data grid density/display.
// Applied immediately via NSH's `setColorScheme` / `setTheme` and persisted
// cross-platform in `docklet.db` (`preferences` table).
import { computed, setColorScheme, setTheme, signal, type Theme } from "nsh";
import baseTheme from "../../theme.json";
import { vault } from "./native";

export type ColorMode = "system" | "light" | "dark";
export type ThemePresetId = "default" | "ocean" | "forest" | "warm" | "contrast";
export type AccentId = "theme" | "blue" | "indigo" | "emerald" | "amber" | "rose";
export type RadiusPreset = "sharp" | "normal" | "rounded";
export type EditorLineHeight = "compact" | "normal" | "relaxed";
export type GridDensity = "compact" | "comfortable" | "spacious";
export type NullDisplay = "NULL" | "(null)" | "∅";

export interface AppearanceSettings {
  colorMode: ColorMode;
  themePreset: ThemePresetId;
  accent: AccentId;
  radius: RadiusPreset;
  uiFont: string;
  editorFont: string;
  editorFontSize: number;
  editorLineHeight: EditorLineHeight;
  editorTabSize: 2 | 4;
  editorLineNumbers: boolean;
  editorActiveLine: boolean;
  editorSoftWrap: boolean;
  /** Empty string means follow UI font; `"__editor__"` follows editor monospace font. */
  gridFont: string;
  gridFontSize: number;
  gridDensity: GridDensity;
  gridStripe: boolean;
  nullDisplay: NullDisplay;
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  colorMode: "system",
  themePreset: "default",
  accent: "theme",
  radius: "normal",
  uiFont: "system-ui",
  editorFont: "Menlo",
  editorFontSize: 13,
  editorLineHeight: "normal",
  editorTabSize: 2,
  editorLineNumbers: true,
  editorActiveLine: true,
  editorSoftWrap: false,
  gridFont: "",
  gridFontSize: 13,
  gridDensity: "comfortable",
  gridStripe: true,
  nullDisplay: "NULL",
};

export interface ThemePresetMeta {
  id: ThemePresetId;
  name: string;
  description: string;
  /** Preview swatches: [lightBg, lightSidebar, darkBg, accent]. */
  swatches: [string, string, string, string];
  light?: Record<string, string>;
  dark?: Record<string, string>;
}

export const THEME_PRESETS: ThemePresetMeta[] = [
  {
    id: "default",
    name: "原生默认",
    description: "清爽中性 macOS 风格",
    swatches: ["#ffffff", "#f3f4f6", "#1b1c1e", "#0066dc"],
  },
  {
    id: "ocean",
    name: "海洋蓝",
    description: "冷灰蓝调与清透高光",
    swatches: ["#f8fbff", "#ebf1f8", "#0f1722", "#0284c7"],
    light: {
      background: "#f8fbff",
      card: "#ffffff",
      popover: "#ffffff",
      sidebar: "#ebf1f8",
      "sidebar-accent": "#dce6f2",
      "sidebar-border": "#d2dfee",
      muted: "#f0f5fb",
      accent: "#e5eef8",
      border: "#d5e1ee",
      input: "#c3d4e8",
      primary: "#0284c7",
      signal: "#0284c7",
      "sidebar-primary": "#0284c7",
      "code-keyword": "#7c3aed",
      "code-table": "#0369a1",
      "code-function": "#0f766e",
    },
    dark: {
      background: "#0f1722",
      card: "#152030",
      popover: "#182538",
      sidebar: "#121c29",
      "sidebar-accent": "#1e2e44",
      "sidebar-border": "#1f3047",
      muted: "#162233",
      accent: "#1f3047",
      border: "#22344d",
      input: "#2d4363",
      primary: "#38bdf8",
      signal: "#38bdf8",
      "sidebar-primary": "#38bdf8",
      "code-keyword": "#c084fc",
      "code-table": "#38bdf8",
      "code-function": "#2dd4bf",
    },
  },
  {
    id: "forest",
    name: "松林绿",
    description: "低饱和护眼青绿基底",
    swatches: ["#fafdfb", "#eef4f0", "#141d18", "#15803d"],
    light: {
      background: "#fafdfb",
      card: "#ffffff",
      popover: "#ffffff",
      sidebar: "#eef4f0",
      "sidebar-accent": "#dde9e1",
      "sidebar-border": "#d3e2d8",
      muted: "#f2f7f4",
      accent: "#e6efe9",
      border: "#d5e2da",
      input: "#c2d4c8",
      primary: "#15803d",
      signal: "#15803d",
      "sidebar-primary": "#15803d",
      "code-keyword": "#7e22ce",
      "code-table": "#166534",
      "code-function": "#0f766e",
    },
    dark: {
      background: "#141d18",
      card: "#1a261f",
      popover: "#1f2d25",
      sidebar: "#17221c",
      "sidebar-accent": "#25372d",
      "sidebar-border": "#24352b",
      muted: "#1b2821",
      accent: "#26382e",
      border: "#293b31",
      input: "#364d40",
      primary: "#4ade80",
      signal: "#4ade80",
      "sidebar-primary": "#4ade80",
      "code-keyword": "#e879f9",
      "code-table": "#86efac",
      "code-function": "#5eead4",
    },
  },
  {
    id: "warm",
    name: "暖纸米",
    description: "柔和羊皮纸与深焙暖调",
    swatches: ["#fdfbf7", "#f4efe6", "#1e1b18", "#b45309"],
    light: {
      background: "#fdfbf7",
      card: "#fffdf9",
      popover: "#fffdf9",
      foreground: "#231f1a",
      "card-foreground": "#231f1a",
      "popover-foreground": "#231f1a",
      "sidebar-foreground": "#231f1a",
      sidebar: "#f4efe6",
      "sidebar-accent": "#e7dfd1",
      "sidebar-border": "#e2d9ca",
      muted: "#f6f2ea",
      "muted-foreground": "#6f6659",
      accent: "#ede6da",
      border: "#e3dbcd",
      input: "#d4c9b8",
      primary: "#b45309",
      signal: "#b45309",
      "sidebar-primary": "#b45309",
    },
    dark: {
      background: "#1e1b18",
      card: "#26221e",
      popover: "#2b2622",
      foreground: "#ede7de",
      "card-foreground": "#ede7de",
      "popover-foreground": "#ede7de",
      "sidebar-foreground": "#ede7de",
      sidebar: "#231f1c",
      "sidebar-accent": "#36302a",
      "sidebar-border": "#332d27",
      muted: "#282420",
      "muted-foreground": "#a3988a",
      accent: "#352f29",
      border: "#38322c",
      input: "#4a423a",
      primary: "#f59e0b",
      signal: "#f59e0b",
      "sidebar-primary": "#f59e0b",
    },
  },
  {
    id: "contrast",
    name: "高对比",
    description: "锐利边框与极致文字清晰度",
    swatches: ["#ffffff", "#f0f0f0", "#0e0f12", "#0050c8"],
    light: {
      background: "#ffffff",
      foreground: "#09090b",
      "card-foreground": "#09090b",
      "popover-foreground": "#09090b",
      "sidebar-foreground": "#09090b",
      sidebar: "#f0f1f4",
      "muted-foreground": "#4b515c",
      border: "#bfc5cf",
      "sidebar-border": "#bfc5cf",
      input: "#9ca4b3",
      primary: "#0050c8",
      signal: "#0050c8",
      "sidebar-primary": "#0050c8",
    },
    dark: {
      background: "#0e0f12",
      card: "#16181d",
      popover: "#1a1d24",
      foreground: "#f8fafc",
      "card-foreground": "#f8fafc",
      "popover-foreground": "#f8fafc",
      "sidebar-foreground": "#f8fafc",
      sidebar: "#13151a",
      "muted-foreground": "#b4bcc8",
      border: "#444a57",
      "sidebar-border": "#444a57",
      input: "#586070",
      primary: "#3b9eff",
      signal: "#3b9eff",
      "sidebar-primary": "#3b9eff",
    },
  },
];

export const ACCENT_OPTIONS: { id: AccentId; label: string; light: string; dark: string }[] = [
  { id: "theme", label: "跟随主题", light: "#0066dc", dark: "#1a8cff" },
  { id: "blue", label: "海蓝", light: "#0066dc", dark: "#2196ff" },
  { id: "indigo", label: "靛紫", light: "#5b4fe0", dark: "#818cf8" },
  { id: "emerald", label: "翠绿", light: "#15803d", dark: "#34d399" },
  { id: "amber", label: "琥珀", light: "#c26a0a", dark: "#f59e0b" },
  { id: "rose", label: "玫红", light: "#d62958", dark: "#fb7185" },
];

export const UI_FONT_OPTIONS = [
  { value: "system-ui", title: "系统默认字体" },
  { value: "PingFang SC, system-ui", title: "苹方（PingFang SC）" },
  { value: "SF Pro Text, system-ui", title: "SF Pro" },
  { value: "Helvetica Neue, system-ui", title: "Helvetica Neue" },
];

export const EDITOR_FONT_OPTIONS = [
  { value: "Menlo", title: "Menlo（macOS 默认）" },
  { value: "SF Mono", title: "SF Mono" },
  { value: "JetBrains Mono", title: "JetBrains Mono" },
  { value: "Fira Code", title: "Fira Code" },
  { value: "Monaco", title: "Monaco" },
  { value: "Cascadia Code", title: "Cascadia Code" },
  { value: "Consolas", title: "Consolas" },
  { value: "monospace", title: "系统等宽字体" },
];

export const GRID_FONT_OPTIONS = [
  { value: "", title: "跟随界面字体" },
  { value: "__editor__", title: "与 SQL 编辑器一致（等宽）" },
  { value: "Menlo", title: "Menlo" },
  { value: "SF Mono", title: "SF Mono" },
  { value: "JetBrains Mono", title: "JetBrains Mono" },
];

const RADIUS_VALUES: Record<RadiusPreset, { radius: string; panel: string }> = {
  sharp: { radius: "3px", panel: "6px" },
  normal: { radius: "6px", panel: "10px" },
  rounded: { radius: "10px", panel: "14px" },
};

const LINE_HEIGHT_MULT: Record<EditorLineHeight, number> = {
  compact: 1.38,
  normal: 1.54,
  relaxed: 1.75,
};

const DENSITY_PAD: Record<GridDensity, number> = {
  compact: 9,
  comfortable: 13,
  spacious: 19,
};

const PREF_KEY = "appearance";

export const appearance = signal<AppearanceSettings>({ ...DEFAULT_APPEARANCE });

export const editorLineHeightPx = computed(() =>
  Math.round(appearance().editorFontSize * LINE_HEIGHT_MULT[appearance().editorLineHeight]),
);

export const gridFontSize = computed(() => appearance().gridFontSize);

export const gridRowHeight = computed(() => appearance().gridFontSize + DENSITY_PAD[appearance().gridDensity]);

export const gridFontFamily = computed<string | null>(() => {
  const f = appearance().gridFont;
  if (!f) return null;
  return f === "__editor__" ? appearance().editorFont : f;
});

export const gridStripe = computed(() => appearance().gridStripe);

export const nullDisplayText = computed(() => appearance().nullDisplay);

function buildTheme(settings: AppearanceSettings): Theme {
  const preset = THEME_PRESETS.find((p) => p.id === settings.themePreset) ?? THEME_PRESETS[0];
  const radius = RADIUS_VALUES[settings.radius] ?? RADIUS_VALUES.normal;
  const accent = settings.accent === "theme" ? null : ACCENT_OPTIONS.find((a) => a.id === settings.accent) ?? null;

  const light: Record<string, string | number> = {
    ...baseTheme.cssVars.light,
    ...(preset.light ?? {}),
    ...(accent ? { primary: accent.light, signal: accent.light, "sidebar-primary": accent.light } : {}),
  };
  const dark: Record<string, string | number> = {
    ...baseTheme.cssVars.dark,
    ...(preset.dark ?? {}),
    ...(accent ? { primary: accent.dark, signal: accent.dark, "sidebar-primary": accent.dark } : {}),
  };

  return {
    cssVars: {
      theme: {
        ...baseTheme.cssVars.theme,
        radius: radius.radius,
        "radius-panel": radius.panel,
        "font-sans": settings.uiFont || "system-ui",
        "font-mono": `${settings.editorFont}, Menlo, monospace`,
      },
      light,
      dark,
    },
  };
}

function applyNativeAppearance(settings: AppearanceSettings) {
  try {
    setColorScheme(settings.colorMode);
  } catch {
    // Ignore in environments without system appearance support.
  }
  try {
    const isDefaultTheme =
      settings.themePreset === "default" &&
      settings.accent === "theme" &&
      settings.radius === "normal" &&
      settings.uiFont === "system-ui" &&
      settings.editorFont === "Menlo";
    setTheme(isDefaultTheme ? null : buildTheme(settings));
  } catch {
    // Keep current theme if an invalid token ever occurs.
  }
}

function sanitize(raw: Partial<AppearanceSettings> | null | undefined): AppearanceSettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_APPEARANCE };
  const clamp = (n: unknown, min: number, max: number, fallback: number) =>
    typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  return {
    colorMode: raw.colorMode === "light" || raw.colorMode === "dark" || raw.colorMode === "system" ? raw.colorMode : DEFAULT_APPEARANCE.colorMode,
    themePreset: THEME_PRESETS.some((p) => p.id === raw.themePreset) ? raw.themePreset! : DEFAULT_APPEARANCE.themePreset,
    accent: ACCENT_OPTIONS.some((a) => a.id === raw.accent) ? raw.accent! : DEFAULT_APPEARANCE.accent,
    radius: raw.radius === "sharp" || raw.radius === "normal" || raw.radius === "rounded" ? raw.radius : DEFAULT_APPEARANCE.radius,
    uiFont: typeof raw.uiFont === "string" && raw.uiFont.trim() ? raw.uiFont : DEFAULT_APPEARANCE.uiFont,
    editorFont: typeof raw.editorFont === "string" && raw.editorFont.trim() ? raw.editorFont : DEFAULT_APPEARANCE.editorFont,
    editorFontSize: clamp(raw.editorFontSize, 11, 20, DEFAULT_APPEARANCE.editorFontSize),
    editorLineHeight:
      raw.editorLineHeight === "compact" || raw.editorLineHeight === "normal" || raw.editorLineHeight === "relaxed"
        ? raw.editorLineHeight
        : DEFAULT_APPEARANCE.editorLineHeight,
    editorTabSize: raw.editorTabSize === 4 ? 4 : 2,
    editorLineNumbers: typeof raw.editorLineNumbers === "boolean" ? raw.editorLineNumbers : DEFAULT_APPEARANCE.editorLineNumbers,
    editorActiveLine: typeof raw.editorActiveLine === "boolean" ? raw.editorActiveLine : DEFAULT_APPEARANCE.editorActiveLine,
    editorSoftWrap: typeof raw.editorSoftWrap === "boolean" ? raw.editorSoftWrap : DEFAULT_APPEARANCE.editorSoftWrap,
    gridFont: typeof raw.gridFont === "string" ? raw.gridFont : DEFAULT_APPEARANCE.gridFont,
    gridFontSize: clamp(raw.gridFontSize, 11, 18, DEFAULT_APPEARANCE.gridFontSize),
    gridDensity:
      raw.gridDensity === "compact" || raw.gridDensity === "comfortable" || raw.gridDensity === "spacious"
        ? raw.gridDensity
        : DEFAULT_APPEARANCE.gridDensity,
    gridStripe: typeof raw.gridStripe === "boolean" ? raw.gridStripe : DEFAULT_APPEARANCE.gridStripe,
    nullDisplay: raw.nullDisplay === "NULL" || raw.nullDisplay === "(null)" || raw.nullDisplay === "∅" ? raw.nullDisplay : DEFAULT_APPEARANCE.nullDisplay,
  };
}

let loaded = false;

/** Loads persisted appearance settings from `docklet.db` once at startup. */
export async function loadAppearance() {
  if (loaded) return;
  loaded = true;
  try {
    const raw = await vault.getPreference(PREF_KEY);
    if (!raw) return;
    const next = sanitize(JSON.parse(raw));
    appearance.set(next);
    applyNativeAppearance(next);
  } catch {
    // Fall back silently to defaults if storage is unavailable.
  }
}

/** Updates one or more appearance settings, applies them immediately, and saves to `docklet.db`. */
export function updateAppearance(patch: Partial<AppearanceSettings>) {
  const next = sanitize({ ...appearance(), ...patch });
  appearance.set(next);
  applyNativeAppearance(next);
  void vault.setPreference(PREF_KEY, JSON.stringify(next)).catch(() => {});
}

/** Restores every appearance setting to its factory default. */
export function resetAppearance() {
  const next = { ...DEFAULT_APPEARANCE };
  appearance.set(next);
  applyNativeAppearance(next);
  void vault.setPreference(PREF_KEY, JSON.stringify(next)).catch(() => {});
}
