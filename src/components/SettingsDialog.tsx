// 设置 (⌘,): the database drivers, each a process installed apart from the
// app, and the general options. Laid out as macOS settings: a grouped list
// per section, a row per thing, the rarely needed parts one press away.
import { appInfo, computed, effect, keymap, openUrl, Scroll, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { AlertDialog, Button as BaseButton } from "nsh/base";
import { Application } from "nsh/desktop";
import {
  ACCENT_OPTIONS,
  appearance,
  DEFAULT_APPEARANCE,
  EDITOR_FONT_OPTIONS,
  GRID_FONT_OPTIONS,
  gridFontFamily,
  gridFontSize,
  gridRowHeight,
  nullDisplayText,
  resetAppearance,
  THEME_PRESETS,
  UI_FONT_OPTIONS,
  updateAppearance,
  type ColorMode,
  type EditorLineHeight,
  type GridDensity,
  type NullDisplay,
  type RadiusPreset,
} from "../state/appearance";
import { confirmSafeQuit, setResultPageSize } from "../state/commands";
import { sizeText } from "../sql/objects";
import { errorText } from "../state/live";
import { parseReleaseNotes } from "../state/releaseNotes";
import { drivers as nativeDrivers, extensions as nativeExtensions, updater, vault as nativeVault, type AppUpdateCheck, type AppUpdateProgress, type BackupPreview, type DownloadedAppUpdate } from "../state/native";
import { installedExtensions, setInstalledExtensions } from "../state/extensions";
import { connections, driverRevision, forgetSessionsOf, resultPageSize, settingsOpen, status } from "../state/store";
import type { CatalogEntry, DriverCheck, DriverInfo, DriverStatus, ExtCatalogEntry, ExtensionInfo } from "../types/database";
import { Button, IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { CheckField, SearchField, Segmented, SelectField, SwitchField, TextField } from "../ui/form";
import { Badge, Notice, Panel } from "../ui/surface";

type Section = "drivers" | "extensions" | "appearance" | "general" | "update";

const STATUS: Record<DriverStatus, [string, string]> = {
  ready: ["可用", "bg-success"],
  disabled: ["已停用", "bg-muted-foreground/50"],
  incompatible: ["接口版本不兼容", "bg-destructive"],
  missing: ["缺少可执行文件", "bg-destructive"],
  duplicate: ["同类驱动已启用", "bg-warning"],
};

/** The installed drivers, as the native side last answered. */
const installed = signal<DriverInfo[] | null>(null);
const loadError = signal<string | null>(null);
/** The downloadable drivers; null while being read. */
const catalog = signal<CatalogEntry[] | null>(null);
const catalogError = signal<string | null>(null);
/** The id being downloaded. */
const downloading = signal<string | null>(null);
/** Progress text while batch-updating multiple drivers, or null when idle. */
const updatingAllDrivers = signal<string | null>(null);
const driverBatchError = signal<string | null>(null);
/** Module-level app-update state so closing/switching settings preserves active downloads & installer state. */
const updateChecking = signal(false);
const updateResult = signal<AppUpdateCheck | null>(null);
const updateCheckError = signal<string | null>(null);
const updateDownloading = signal(false);
const updateProgress = signal<AppUpdateProgress>({ active: false, received: 0, total: 0 });
const updateDownloaded = signal<DownloadedAppUpdate | null>(null);
const updateInstalling = signal(false);
const updateDlError = signal<string | null>(null);
/** Module-level extension catalog & batch/install state shared with the toolbar update badge. */
const extCatalog = signal<ExtCatalogEntry[] | null>(null);
const extBusy = signal<string | null>(null);
const extUpdatingAll = signal<string | null>(null);
const extErr = signal<string | null>(null);
/** The driver whose details are open: one at a time. */
const expanded = signal<string | null>(null);

export interface AvailableUpdates {
  drivers: number;
  extensions: number;
  app: boolean;
  appVersion: string | null;
  total: number;
}

/** Reactive summary of available updates across installed drivers, installed extensions, and the app itself. */
export const availableUpdates = computed<AvailableUpdates>(() => {
  const instDrivers = installed() ?? [];
  const driverCat = catalog() ?? [];
  let drivers = 0;
  for (const e of driverCat) {
    if (!e.available) continue;
    const have = instDrivers.find((d) => d.id === e.id);
    if (have && newer(e.version, have.version)) drivers++;
  }
  const instExts = installedExtensions();
  const extCat = extCatalog() ?? [];
  let extensions = 0;
  for (const e of extCat) {
    if (!e.available) continue;
    const have = instExts.find((x) => x.id === e.id);
    if (have && newer(e.version, have.version)) extensions++;
  }
  const res = updateResult();
  const app = Boolean(res?.hasUpdate);
  const appVersion = app ? res!.latestVersion : null;
  return { drivers, extensions, app, appVersion, total: drivers + extensions + (app ? 1 : 0) };
});

/** Self-explanatory tooltip text summarizing available updates for the toolbar Settings button. */
export function formatUpdatesTooltip(u: AvailableUpdates): string {
  if (u.total === 0) return "设置";
  const parts: string[] = [];
  if (u.app && u.appVersion) parts.push(`应用新版本 v${u.appVersion}`);
  if (u.drivers > 0) parts.push(`${u.drivers} 个驱动`);
  if (u.extensions > 0) parts.push(`${u.extensions} 个扩展`);
  return `设置 · 有可手动更新项：${parts.join("、")}`;
}

/** Silently reads local/cached catalogs at launch (zero network, never auto-installs) to surface outdated installed components. */
export async function loadLocalUpdateState() {
  try {
    const [drvList, drvCat, extCat] = await Promise.all([
      nativeDrivers.list().catch(() => null),
      nativeDrivers.catalog(false).catch(() => null),
      nativeExtensions.catalog(false).catch(() => null),
    ]);
    if (drvList) installed.set(drvList);
    if (drvCat) catalog.set(drvCat);
    if (extCat) extCatalog.set(extCat);
  } catch {
    // Non-fatal: startup must never block on update checks.
  }
}

const FALLBACK_APP_VERSION = "0.4.3";

/** Non-blocking background check against GitHub Releases (never downloads or installs, ignores offline errors). */
export async function checkRemoteUpdatesSilent() {
  const currentVersion = appInfo().version ?? FALLBACK_APP_VERSION;
  try {
    const [drvCat, extCat, appRes] = await Promise.all([
      nativeDrivers.catalog(true).catch(() => null),
      nativeExtensions.catalog(true).catch(() => null),
      updater.check(currentVersion).catch(() => null),
    ]);
    if (drvCat) catalog.set(drvCat);
    if (extCat) extCatalog.set(extCat);
    if (appRes) updateResult.set(appRes);
  } catch {
    // Offline or proxy unreachable: stay completely silent.
  }
}

async function loadCatalog(refresh = false) {
  try {
    if (refresh) catalog.set(null);
    catalog.set(await nativeDrivers.catalog(refresh));
    catalogError.set(null);
  } catch (error) {
    catalogError.set(errorText(error));
  }
}

/** The kinds whose driver is not what it was: another version, settings, on or off, gone. */
function changedKinds(before: DriverInfo[], after: DriverInfo[]) {
  const shape = (d: DriverInfo | undefined) => (d ? JSON.stringify([d.version, d.dir, d.values, d.status]) : "");
  const kinds = new Set([...before, ...after].map((d) => d.kind));
  return [...kinds].filter((kind) => {
    const was = before.filter((d) => d.kind === kind);
    const now = after.filter((d) => d.kind === kind);
    return was.length !== now.length || was.some((d) => shape(d) !== shape(now.find((n) => n.id === d.id)));
  });
}

async function apply(change: Promise<DriverInfo[]>, done?: string) {
  try {
    const before = installed() ?? [];
    const after = await change;
    installed.set(after);
    // Their connections went with the old driver process.
    await forgetSessionsOf(changedKinds(before, after));
    loadError.set(null);
    driverRevision.set(driverRevision() + 1);
    if (done) status.set(done);
    return true;
  } catch (error) {
    status.set(errorText(error));
    return false;
  }
}

async function reload() {
  try {
    installed.set(await nativeDrivers.list());
    loadError.set(null);
    driverRevision.set(driverRevision() + 1);
  } catch (error) {
    loadError.set(errorText(error));
  }
}

async function download(entry: CatalogEntry) {
  downloading.set(entry.id);
  try {
    await apply(nativeDrivers.installFromCatalog(entry.id), `已安装 ${entry.name} 驱动 ${entry.version}`);
  } finally {
    downloading.set(null);
  }
}

/** Semver-aware newer check: strips leading `v` and build metadata, handles prereleases. */
function newer(a: string, b: string) {
  const split = (s: string) => {
    const [core, pre = ""] = s.trim().replace(/^v/i, "").split("+")[0].split("-", 2);
    return { nums: core.split(".").map((n) => Number(n) || 0), pre };
  };
  const pa = split(a), pb = split(b);
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d) return d > 0;
  }
  return (!pa.pre && !!pb.pre) || (!!pa.pre && !!pb.pre && pa.pre > pb.pre);
}

/** A section's rows on one card, hairlines between them. */
function Group(props: { children: JSX.Element }) {
  return <View class="rounded-(--radius-panel) border border-border bg-card overflow-hidden">{props.children}</View>;
}

/** A row of a group: what it is at the start, its control at the end. */
function SettingRow(props: { label: string; detail?: string | null; first?: boolean; children: JSX.Element }) {
  return (
    <View class={`flex-row items-center gap-4 px-4 py-2.5 min-h-11 ${props.first ? "" : "border-t border-border"}`}>
      <View class="flex-1 gap-0.5">
        <Text class="text-ui text-foreground">{props.label}</Text>
        {props.detail ? <Text class="text-ui-xs text-muted-foreground">{props.detail}</Text> : null}
      </View>
      {props.children}
    </View>
  );
}

/** One driver: installed, downloadable, or both. */
function DriverRow(props: { id: string; first: boolean }) {
  const driver = () => installed()?.find((d) => d.id === props.id) ?? null;
  const entry = () => catalog()?.find((e) => e.id === props.id) ?? null;
  const name = () => driver()?.name ?? entry()?.name ?? props.id;
  const open = () => expanded() === props.id;
  /** Download or update, when there is something to get. */
  const action = () => {
    const e = entry();
    if (!e?.available) return null;
    const have = driver();
    if (!have) return "下载安装";
    return newer(e.version, have.version) ? `更新到 ${e.version}` : null;
  };
  const state = () => {
    const d = driver();
    if (d) return STATUS[d.status];
    return [entry()?.available === false ? "本机不可用" : "未安装", "bg-transparent border border-muted-foreground/40"] as [string, string];
  };

  return (
    <View class={props.first ? "" : "border-t border-border"}>
      <View class="flex-row items-center gap-3 px-4 min-h-14 py-2">
        <View class="w-8 h-8 shrink-0 items-center justify-center rounded-(--radius) bg-muted">
          <Icon name="database" size={15} tone="muted-foreground" />
        </View>
        <View class="flex-1 min-w-0 gap-0.5">
          <View class="flex-row flex-wrap items-center gap-2">
            <Text class="text-ui font-medium text-foreground">{name()}</Text>
            <Text class="text-ui-xs font-mono text-muted-foreground">{driver()?.version ?? entry()?.version ?? ""}</Text>
            <View class="flex-row items-center gap-1">
              <View class={`w-1.5 h-1.5 rounded-full ${state()[1]}`} />
              <Text class="text-ui-xs text-muted-foreground">{state()[0]}</Text>
            </View>
          </View>
          <Text class="text-ui-xs text-muted-foreground line-clamp-1">{driver()?.description || entry()?.description || ""}</Text>
        </View>
        {action() ? (
          <Button
            label={downloading() === props.id ? "下载中…" : action()!}
            accessibilityLabel={`${action()} ${name()} 驱动`}
            variant={driver() ? "secondary" : "primary"}
            size="sm"
            loading={downloading() === props.id}
            disabled={downloading() !== null}
            onPress={() => void download(entry()!)}
          />
        ) : null}
        {driver() ? (
          <>
            <SwitchField
              label={`启用 ${name()} 驱动`}
              checked={driver()!.enabled}
              onChange={(on) => void apply(nativeDrivers.setEnabled(props.id, on), `${name()} 驱动已${on ? "启用" : "停用"}`)}
            />
            <IconButton
              label={`${name()} 驱动详情`}
              icon={open() ? "chevron-down" : "chevron-right"}
              size="sm"
              quiet
              onPress={() => expanded.set(open() ? null : props.id)}
            />
          </>
        ) : null}
      </View>
      {driver() && open() ? <DriverDetails driver={driver()!} /> : null}
    </View>
  );
}

/** What few need: the driver's settings, where it is, checking and removing it. */
function DriverDetails(props: { driver: DriverInfo }) {
  const d = props.driver;
  const draft = signal<Record<string, string>>({ ...d.values });
  const checked = signal<DriverCheck | "checking" | null>(null);
  const dirty = () => d.settings.some((s) => (draft()[s.key] ?? "") !== (d.values[s.key] ?? ""));
  const save = () => dirty() && void apply(nativeDrivers.saveSettings(d.id, draft()), `${d.name} 驱动的设置已保存`);

  async function check() {
    checked.set("checking");
    try {
      checked.set(await nativeDrivers.check(d.id));
    } catch (error) {
      checked.set({ ok: false, message: errorText(error) });
    }
  }

  async function uninstall() {
    const { action } = await AlertDialog.show({
      title: `卸载 ${d.name} 驱动？`,
      description: "用它打开的连接会断开，已保存的连接配置保留。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "uninstall", label: "卸载", role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action === "uninstall") await apply(nativeDrivers.uninstall(d.id), `已卸载 ${d.name} 驱动`);
  }

  return (
    <View class="gap-3 pl-[60px] pr-4 pb-3">
      {d.settings.map((setting) => (
        <View class="gap-1">
          <Text class="text-ui-xs text-muted-foreground">{setting.label}</Text>
          <TextField
            label={setting.label}
            mono={setting.type === "directory"}
            value={draft()[setting.key] ?? ""}
            placeholder={setting.hint || ""}
            onChange={(value) => draft.set({ ...draft(), [setting.key]: value })}
            onSubmit={save}
          />
        </View>
      ))}
      <Text class="text-ui-xs font-mono text-muted-foreground line-clamp-1">{d.dir}</Text>
      <View class="flex-row items-center gap-1">
        {d.settings.length ? <Button label="保存设置" size="sm" disabled={!dirty()} onPress={save} /> : null}
        <Button
          label={checked() === "checking" ? "检测中…" : "检测"}
          accessibilityLabel={`检测 ${d.name} 驱动`}
          size="sm"
          loading={checked() === "checking"}
          disabled={dirty() || d.status === "missing" || d.status === "incompatible"}
          hint={dirty() ? "先保存设置再检测" : "启动驱动进程，看它在本机能否工作"}
          onPress={() => void check()}
        />
        <View class="flex-1" />
        <Button label="卸载" accessibilityLabel={`卸载 ${d.name} 驱动`} variant="ghost" size="sm" iconTone="destructive" icon="trash" onPress={() => void uninstall()} />
      </View>
      {checked() && checked() !== "checking" ? (
        <Notice tone={(checked() as DriverCheck).ok ? "success" : "danger"} text={(checked() as DriverCheck).message} />
      ) : null}
    </View>
  );
}

function SectionTitle(props: { title: string; children?: JSX.Element }) {
  return (
    <View class="flex-row items-center gap-1.5 h-7">
      <Text class="flex-1 text-title font-semibold text-foreground">{props.title}</Text>
      {props.children ?? null}
    </View>
  );
}

function DriversSection() {
  const source = signal("");
  const manual = signal(false);
  const directory = (() => {
    try {
      return nativeDrivers.directory();
    } catch {
      return "";
    }
  })();
  /** Installed first, then what can be downloaded. */
  const ids = () => {
    const out = (installed() ?? []).map((d) => d.id);
    for (const e of catalog() ?? []) if (!out.includes(e.id)) out.push(e.id);
    return out;
  };
  const updatable = (): CatalogEntry[] => {
    const inst = installed() ?? [];
    const cat = catalog() ?? [];
    return cat.filter((e) => {
      if (!e.available) return false;
      const have = inst.find((d) => d.id === e.id);
      return !!have && newer(e.version, have.version);
    });
  };

  async function updateAll() {
    const list = updatable();
    if (!list.length || downloading() !== null || updatingAllDrivers()) return;
    driverBatchError.set(null);
    let ok = 0;
    const failures: string[] = [];
    try {
      for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        updatingAllDrivers.set(`更新中 (${i + 1}/${list.length})…`);
        downloading.set(entry.id);
        try {
          const after = await nativeDrivers.installFromCatalog(entry.id);
          await apply(Promise.resolve(after));
          ok++;
        } catch (error) {
          failures.push(`${entry.name}：${errorText(error)}`);
        }
      }
      if (failures.length) driverBatchError.set(`部分驱动更新失败：${failures.join("；")}`);
      status.set(failures.length === 0 ? `已全部更新 ${ok} 个驱动` : `已更新 ${ok} 个驱动，${failures.length} 个失败`);
    } finally {
      downloading.set(null);
      updatingAllDrivers.set(null);
    }
  }

  async function install() {
    if (await apply(nativeDrivers.install(source()), "驱动已安装")) {
      source.set("");
      manual.set(false);
    }
  }

  return (
    <View class="gap-3">
      <SectionTitle title="驱动">
        {updatable().length >= 2 || updatingAllDrivers() ? (
          <Button
            label={updatingAllDrivers() ?? `全部更新 (${updatable().length})`}
            accessibilityLabel="全部更新可升级的驱动"
            icon="download"
            variant="primary"
            size="sm"
            loading={!!updatingAllDrivers()}
            disabled={downloading() !== null || !!updatingAllDrivers()}
            onPress={() => void updateAll()}
          />
        ) : null}
        <Button label={catalog() === null && !catalogError() ? "检查中…" : "检查更新"} variant="ghost" size="sm" disabled={(catalog() === null && !catalogError()) || !!updatingAllDrivers()} onPress={() => void loadCatalog(true)} />
      </SectionTitle>

      {loadError() ? <Notice tone="danger" text={loadError()!} /> : null}
      {driverBatchError() ? <Notice tone="danger" text={driverBatchError()!} /> : null}
      {installed() === null ? (
        <Text class="text-ui-sm text-muted-foreground">正在读取驱动…</Text>
      ) : ids().length === 0 ? (
        <Group>
          <View class="items-center gap-1 py-8">
            <Text class="text-ui text-foreground">还没有安装任何驱动</Text>
            <Text class="text-ui-xs text-muted-foreground">{catalogError() ? "连不上 GitHub，可以从目录手动安装" : "正在读取可下载的驱动…"}</Text>
          </View>
        </Group>
      ) : (
        <Group>
          {ids().map((id, i) => (
            <DriverRow id={id} first={i === 0} />
          ))}
        </Group>
      )}

      <View class="flex-row flex-wrap items-center gap-1">
        <Text class="flex-1 min-w-[200px] text-ui-xs text-muted-foreground">
          {catalogError() ? "连不上 GitHub，只显示已安装的驱动。" : "驱动不会自动更新，可随时在此手动安装或升级。"}
        </Text>
        <View class="flex-row items-center gap-1">
          <Button label="打开驱动目录" variant="ghost" size="sm" disabled={!directory} onPress={() => void openUrl(`file://${encodeURI(directory)}`)} />
          <Button label="从目录安装…" variant="ghost" size="sm" selected={manual()} onPress={() => manual.set(!manual())} />
          <IconButton label="重新读取驱动" icon="refresh" size="sm" onPress={() => void reload()} />
        </View>
      </View>

      {manual() ? (
        <View class="flex-row items-center gap-2">
          <TextField
            label="驱动所在目录"
            mono
            class="flex-1"
            value={source()}
            placeholder="包含 manifest.json 的目录"
            autoFocus
            onChange={(v) => source.set(v)}
            onSubmit={() => source().trim() && void install()}
          />
          <Button label="安装" variant="primary" disabled={!source().trim()} onPress={() => void install()} />
        </View>
      ) : null}
    </View>
  );
}

const PAGE_SIZES = [100, 500, 1000, 5000];

function SizeStepper(props: { label: string; value: number; min: number; max: number; onChange: (next: number) => void }) {
  return (
    <View class="flex-row items-center gap-1 p-0.5 rounded-(--radius) bg-muted border border-border">
      <BaseButton
        class="w-6 h-6 items-center justify-center rounded hover:bg-background disabled:opacity-40"
        accessibilityLabel={`减小${props.label}`}
        disabled={props.value <= props.min}
        onPress={() => props.onChange(Math.max(props.min, props.value - 1))}
      >
        <Text class="text-ui font-medium text-foreground">−</Text>
      </BaseButton>
      <Text class="w-11 text-center text-ui-sm font-mono text-foreground">{`${props.value} px`}</Text>
      <BaseButton
        class="w-6 h-6 items-center justify-center rounded hover:bg-background disabled:opacity-40"
        accessibilityLabel={`增大${props.label}`}
        disabled={props.value >= props.max}
        onPress={() => props.onChange(Math.min(props.max, props.value + 1))}
      >
        <Text class="text-ui font-medium text-foreground">+</Text>
      </BaseButton>
    </View>
  );
}

function GroupLabel(props: { title: string }) {
  return <Text class="pt-1 text-ui-xs font-medium text-muted-foreground">{props.title}</Text>;
}

const PREVIEW_SQL: [string, string][] = [
  ["text-code-keyword", "SELECT"],
  ["text-code-column", "id, name"],
  ["text-code-keyword", "FROM"],
  ["text-code-table", "orders"],
  ["text-code-keyword", "WHERE"],
  ["text-code-column", "status"],
  ["text-foreground", "="],
  ["text-code-string", "'ACTIVE'"],
];

function AppearancePreview() {
  const s = appearance;
  const eStyle = () => ({ fontFamily: s().editorFont, fontSize: s().editorFontSize });
  const gStyle = () => ({ fontSize: gridFontSize(), ...(gridFontFamily() ? { fontFamily: gridFontFamily()! } : {}) });
  const rows: { id: string; name: string; note: string; header?: boolean; odd?: boolean; isNull?: boolean }[] = [
    { id: "ID", name: "NAME", note: "NOTE", header: true },
    { id: "1001", name: "Docklet Pro", note: "已启用" },
    { id: "1002", name: "Analytics DB", note: "", odd: true, isNull: true },
  ];
  return (
    <Group>
      <View class="px-3.5 py-2.5 gap-2 bg-background">
        <View class="flex-row items-center justify-between">
          <Text class="text-ui-xs font-medium text-muted-foreground">实时预览</Text>
          <View class="flex-row items-center gap-1.5">
            <View class="px-2 h-5 justify-center rounded-(--radius) bg-primary">
              <Text class="text-ui-xs font-medium text-primary-foreground">运行查询</Text>
            </View>
            <View class="px-1.5 h-5 justify-center rounded-(--radius) bg-signal/12">
              <Text class="text-ui-xs font-medium text-signal">主题强调色</Text>
            </View>
          </View>
        </View>
        <View class="px-3 py-2 rounded-(--radius) border border-border bg-muted/40">
          <View class="flex-row flex-wrap items-center gap-1">
            {s().editorLineNumbers ? <Text class="pr-2 text-muted-foreground" style={eStyle()}>1</Text> : null}
            {PREVIEW_SQL.map(([cls, word]) => <Text class={cls} style={eStyle()}>{word}</Text>)}
          </View>
        </View>
        <View class="rounded-(--radius) border border-border overflow-hidden">
          {rows.map((r) => (
            <View
              class={`flex-row items-center px-2.5 ${r.header ? "bg-muted/75 border-b border-border" : r.odd && s().gridStripe ? "bg-muted/25" : "bg-background"} ${!r.header && !r.odd ? "border-b border-border/40" : ""}`}
              style={{ height: gridRowHeight() }}
            >
              <Text class={`w-16 ${r.header ? "font-medium" : "font-mono"} text-foreground`} style={gStyle()}>{r.id}</Text>
              <Text class={`flex-1 ${r.header ? "font-medium" : ""} text-foreground`} style={gStyle()}>{r.name}</Text>
              <Text class={`w-24 ${r.header ? "font-medium text-foreground" : r.isNull ? "text-muted-foreground italic" : "text-foreground"}`} style={gStyle()}>
                {r.isNull ? nullDisplayText() : r.note}
              </Text>
            </View>
          ))}
        </View>
      </View>
    </Group>
  );
}

function AppearanceSection() {
  const s = appearance;
  const isDefault = () => JSON.stringify(s()) === JSON.stringify(DEFAULT_APPEARANCE);
  const seg = <T extends string>(label: string, a11y: string, value: () => T, options: { value: T; label: string }[], onChange: (v: T) => void, detail?: string, first?: boolean) => (
    <SettingRow label={label} detail={detail} first={first}>
      <Segmented<T> label={a11y} value={value()} options={options} onChange={onChange} />
    </SettingRow>
  );
  const sel = (label: string, value: () => string, items: { value: string; title: string }[], onChange: (v: string) => void, detail?: string, first?: boolean) => (
    <SettingRow label={label} detail={detail} first={first}>
      <View class="w-48"><SelectField label={label} value={value()} items={items} onChange={onChange} /></View>
    </SettingRow>
  );
  const toggle = (label: string, a11y: string, checked: () => boolean, onChange: (v: boolean) => void, detail?: string) => (
    <SettingRow label={label} detail={detail}><SwitchField label={a11y} checked={checked()} onChange={onChange} /></SettingRow>
  );

  return (
    <View class="gap-3">
      <SectionTitle title="外观">
        <Button label="恢复默认外观" icon="undo" variant="ghost" size="sm" disabled={isDefault()} onPress={() => { resetAppearance(); status.set("已恢复默认外观"); }} />
      </SectionTitle>
      <AppearancePreview />

      <GroupLabel title="主题与色彩" />
      <Group>
        {seg<ColorMode>("配色模式", "配色模式", () => s().colorMode, [{ value: "system", label: "跟随系统" }, { value: "light", label: "浅色" }, { value: "dark", label: "深色" }], (colorMode) => updateAppearance({ colorMode }), "跟随系统自动切换浅色/深色，或手动固定", true)}
        <View class="px-4 py-3 gap-2 border-t border-border">
          <Text class="text-ui text-foreground">主题风格</Text>
          <View class="flex-row flex-wrap gap-2">
            {THEME_PRESETS.map((preset) => {
              const active = () => s().themePreset === preset.id;
              return (
                <BaseButton
                  accessibilityLabel={`主题 ${preset.name}`}
                  class={`flex-1 min-w-[92px] p-2 gap-1.5 rounded-(--radius) border transition-colors duration-100 ${active() ? "border-signal bg-signal/8" : "border-border bg-background hover:bg-accent/50"}`}
                  onPress={() => updateAppearance({ themePreset: preset.id })}
                >
                  <View class="flex-row h-4 rounded overflow-hidden border border-border/60">
                    {preset.swatches.slice(0, 3).map((bg) => <View class="flex-1" style={{ backgroundColor: bg }} />)}
                    <View class="w-3" style={{ backgroundColor: preset.swatches[3] }} />
                  </View>
                  <Text class={`text-ui-xs ${active() ? "font-semibold text-signal" : "font-medium text-foreground"}`}>{preset.name}</Text>
                </BaseButton>
              );
            })}
          </View>
        </View>
        <SettingRow label="强调色" detail="按钮、选中状态与高亮边框的主色调">
          <View class="flex-row items-center gap-1.5">
            {ACCENT_OPTIONS.map((opt) => (
              <BaseButton
                accessibilityLabel={`强调色 ${opt.label}`}
                class={`w-6 h-6 items-center justify-center rounded-full border-2 transition-colors duration-100 ${s().accent === opt.id ? "border-foreground" : "border-transparent hover:border-border"}`}
                onPress={() => updateAppearance({ accent: opt.id })}
              >
                <View class="w-4 h-4 rounded-full items-center justify-center" style={{ backgroundColor: opt.light }}>
                  {opt.id === "theme" ? <View class="w-1.5 h-1.5 rounded-full bg-white" /> : null}
                </View>
              </BaseButton>
            ))}
          </View>
        </SettingRow>
        {seg<RadiusPreset>("界面圆角", "界面圆角", () => s().radius, [{ value: "sharp", label: "方正" }, { value: "normal", label: "标准" }, { value: "rounded", label: "圆润" }], (radius) => updateAppearance({ radius }), "按钮、输入框与弹窗卡片的圆角大小")}
        {sel("界面字体", () => s().uiFont, UI_FONT_OPTIONS, (uiFont) => updateAppearance({ uiFont }), "侧边栏、菜单与按钮使用的正文无衬线字体")}
      </Group>

      <GroupLabel title="SQL 编辑器" />
      <Group>
        {sel("编辑器字体", () => s().editorFont, EDITOR_FONT_OPTIONS, (editorFont) => updateAppearance({ editorFont }), "SQL 编辑器、DDL 与代码片段使用的等宽字体", true)}
        <SettingRow label="编辑器字号" detail="默认 13 px，实时生效">
          <SizeStepper label="编辑器字号" value={s().editorFontSize} min={11} max={20} onChange={(editorFontSize) => updateAppearance({ editorFontSize })} />
        </SettingRow>
        {seg<EditorLineHeight>("行高间距", "编辑器行高", () => s().editorLineHeight, [{ value: "compact", label: "紧凑" }, { value: "normal", label: "标准" }, { value: "relaxed", label: "宽松" }], (editorLineHeight) => updateAppearance({ editorLineHeight }))}
        {seg<string>("制表符缩进", "制表符缩进", () => String(s().editorTabSize), [{ value: "2", label: "2 空格" }, { value: "4", label: "4 空格" }], (v) => updateAppearance({ editorTabSize: v === "4" ? 4 : 2 }))}
        {toggle("显示行号", "编辑器显示行号", () => s().editorLineNumbers, (editorLineNumbers) => updateAppearance({ editorLineNumbers }))}
        {toggle("高亮当前行", "编辑器高亮当前行", () => s().editorActiveLine, (editorActiveLine) => updateAppearance({ editorActiveLine }))}
        {toggle("自动换行", "编辑器自动换行", () => s().editorSoftWrap, (editorSoftWrap) => updateAppearance({ editorSoftWrap }), "长 SQL 超出编辑器宽度时自动折行显示")}
      </Group>

      <GroupLabel title="数据表格" />
      <Group>
        {sel("表格字体", () => s().gridFont, GRID_FONT_OPTIONS, (gridFont) => updateAppearance({ gridFont }), "表数据与查询结果网格使用的字体", true)}
        <SettingRow label="表格字号" detail="默认 13 px，同步调整行高">
          <SizeStepper label="表格字号" value={s().gridFontSize} min={11} max={18} onChange={(gridFontSize) => updateAppearance({ gridFontSize })} />
        </SettingRow>
        {seg<GridDensity>("行高密度", "表格行高密度", () => s().gridDensity, [{ value: "compact", label: "紧凑" }, { value: "comfortable", label: "标准" }, { value: "spacious", label: "宽松" }], (gridDensity) => updateAppearance({ gridDensity }), "紧凑适合浏览大量数据，宽松更易阅读")}
        {toggle("斑马纹交替行", "表格斑马纹", () => s().gridStripe, (gridStripe) => updateAppearance({ gridStripe }), "隔行显示浅色底纹，便于横向对齐长记录")}
        {seg<NullDisplay>("NULL 值显示", "NULL 值显示", () => s().nullDisplay, [{ value: "NULL", label: "NULL" }, { value: "(null)", label: "(null)" }, { value: "∅", label: "∅" }], (nullDisplay) => updateAppearance({ nullDisplay }), "单元格为空值时的占位文案")}
      </Group>
    </View>
  );
}

const formatBytes = sizeText;

function UpdateSection() {
  const currentVersion = appInfo().version ?? FALLBACK_APP_VERSION;
  const checking = updateChecking;
  const result = updateResult;
  const checkError = updateCheckError;
  const downloading = updateDownloading;
  const progress = updateProgress;
  const downloaded = updateDownloaded;
  const installing = updateInstalling;
  const dlError = updateDlError;

  effect(() => {
    if (!downloading()) return;
    progress.set(updater.progress());
    const timer = setInterval(() => progress.set(updater.progress()), 200);
    return () => clearInterval(timer);
  });

  async function checkNow() {
    if (checking()) return;
    checking.set(true);
    checkError.set(null);
    dlError.set(null);
    try {
      const info = await updater.check(currentVersion);
      result.set(info);
      if (!info.hasUpdate) status.set(`当前已是最新版本 v${info.currentVersion}`);
    } catch (error) {
      checkError.set(errorText(error));
    } finally {
      checking.set(false);
    }
  }

  async function downloadNow() {
    const info = result();
    if (!info?.downloadUrl || !info.assetName || downloading()) return;
    downloading.set(true);
    dlError.set(null);
    downloaded.set(null);
    progress.set({ active: true, received: 0, total: info.assetSize ?? 0 });
    try {
      const saved = await updater.download(info.downloadUrl, info.assetName, info.sha256 ?? "");
      downloaded.set(saved);
      status.set(`已下载新版本「${saved.fileName}」${saved.verified ? "（SHA-256 校验通过）" : ""}`);
    } catch (error) {
      dlError.set(errorText(error));
    } finally {
      downloading.set(false);
    }
  }

  async function installNow() {
    const item = downloaded();
    if (!item || installing()) return;
    installing.set(true);
    dlError.set(null);
    try {
      const willQuit = item.installMode === "replace_and_relaunch" || item.installMode === "quit_and_install";
      if (willQuit && !(await confirmSafeQuit("退出并升级"))) {
        installing.set(false);
        return;
      }
      const outcome = await updater.install(item.path);
      if (outcome?.mode === "restarting") {
        status.set(outcome.message || "正在退出并自动升级到新版本…");
        Application.quit();
        return;
      }
      status.set(outcome?.message || `已打开安装包「${item.fileName}」`);
      installing.set(false);
    } catch (error) {
      dlError.set(errorText(error));
      installing.set(false);
    }
  }

  const installButtonLabel = () => {
    const mode = downloaded()?.installMode;
    if (mode === "replace_and_relaunch") return installing() ? "正在准备重启升级…" : "安装并重启";
    if (mode === "quit_and_install") return installing() ? "正在退出并启动…" : "退出并启动安装程序";
    return installing() ? "正在打开…" : "打开安装包升级";
  };

  const installSummary = () => {
    const item = downloaded();
    if (!item) return "";
    const base = `已下载 ${item.fileName}${item.verified ? " · 校验通过" : ""}`;
    if (item.installMode === "replace_and_relaunch") return `${base} · 将自动替换并重启`;
    if (item.installMode === "quit_and_install") return `${base} · 将先退出再启动安装向导`;
    return base;
  };

  const pct = () => {
    const p = progress();
    const total = p.total || result()?.assetSize || 0;
    return total > 0 ? Math.min(100, Math.round((p.received / total) * 100)) : 0;
  };

  const parsedNotes = () => parseReleaseNotes(result()?.notes);
  const metaSummary = () => {
    const r = result();
    if (!r) return "";
    return [
      r.publishedAt ? `发布于 ${r.publishedAt.slice(0, 10)}` : "",
      r.assetName ?? "",
      r.assetSize ? formatBytes(r.assetSize) : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };

  return (
    <View class="gap-3">
      <SectionTitle title="应用更新">
        <Button
          label={checking() ? "检查中…" : result()?.hasUpdate ? "重新检查" : "检查更新"}
          accessibilityLabel="检查更新"
          icon="refresh"
          variant={result()?.hasUpdate ? "secondary" : "primary"}
          size="sm"
          loading={checking()}
          disabled={checking() || downloading()}
          onPress={() => void checkNow()}
        />
      </SectionTitle>

      <Group>
        <SettingRow label="当前版本" detail="Docklet 不会在后台自动升级，由你主动决定是否更新" first>
          <Badge tone="neutral" mono label={`v${currentVersion}`} />
        </SettingRow>
        <SettingRow label="发布仓库" detail="GitHub Releases（含 macOS 与 Windows 安装包及 SHA-256 校验）">
          <Button
            label="打开发布页"
            variant="ghost"
            size="sm"
            onPress={() => void openUrl(result()?.releaseUrl ?? "https://github.com/docklet-db/docklet-app/releases")}
          />
        </SettingRow>
      </Group>

      {checkError() ? (
        <Notice
          tone="danger"
          text={`${checkError()!}${/timeout|connect|dns|proxy/i.test(checkError()!) ? "（默认自动读取系统代理；如需指定代理地址，请前往 设置 → 通用 → 网络代理）" : ""}`}
        />
      ) : null}
      {dlError() ? (
        <Notice
          tone="danger"
          text={`${dlError()!}${/timeout|connect|dns|proxy/i.test(dlError()!) ? "（默认自动读取系统代理；如需指定代理地址，请前往 设置 → 通用 → 网络代理）" : ""}`}
        />
      ) : null}

      {result() && !result()!.hasUpdate ? (
        <Notice tone="success" text={`当前版本 v${result()!.currentVersion} 已是最新（最新发布：v${result()!.latestVersion}）。`} />
      ) : null}

      {result()?.hasUpdate ? (
        <Group>
          {/* Release header band */}
          <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-border bg-signal/5">
            <View class="w-9 h-9 shrink-0 items-center justify-center rounded-(--radius) bg-signal/12 border border-signal/25">
              <Icon name="download" size={16} tone="signal" />
            </View>
            <View class="flex-1 min-w-0 gap-1">
              <View class="flex-row flex-wrap items-center gap-2">
                <Badge tone="signal" label={`发现新版本 v${result()!.latestVersion}`} />
                <Text class="text-ui-xs font-mono text-muted-foreground">{`v${currentVersion} → v${result()!.latestVersion}`}</Text>
                {result()!.sha256 ? <Badge tone="success" label="含 SHA-256 校验" /> : null}
              </View>
              {metaSummary() ? (
                <Text class="text-ui-xs text-muted-foreground line-clamp-1">{metaSummary()}</Text>
              ) : null}
            </View>
          </View>

          {/* Structured release notes body */}
          <View class="px-4 py-3 gap-2">
            <View class="flex-row items-center justify-between">
              <Text class="text-ui-xs font-semibold text-muted-foreground">更新内容</Text>
              {parsedNotes().compareRange ? (
                <Text class="text-ui-xs font-mono text-muted-foreground">{parsedNotes().compareRange!}</Text>
              ) : null}
            </View>
            {parsedNotes().blocks.length > 0 ? (
              <Scroll class="max-h-48">
                <View class="gap-1.5 pr-1">
                  {parsedNotes().blocks.map((block) =>
                    block.kind === "heading" ? (
                      <Text class="text-ui-xs font-semibold text-foreground pt-1">{block.text}</Text>
                    ) : block.kind === "bullet" ? (
                      <View class="flex-row items-start gap-2 pl-0.5">
                        <View class="w-1.5 h-1.5 rounded-full bg-signal/75 mt-[6px]" />
                        <Text class="flex-1 text-ui-sm text-foreground">{block.text}</Text>
                      </View>
                    ) : (
                      <Text class="text-ui-sm text-foreground">{block.text}</Text>
                    ),
                  )}
                </View>
              </Scroll>
            ) : (
              <Text class="text-ui-sm text-muted-foreground">
                该版本发布页未附带详细更新摘要，可点击下方「查看完整变更对比」在 GitHub 浏览全部提交记录。
              </Text>
            )}
          </View>

          {downloading() ? (
            <View class="px-4 pb-3 gap-1.5">
              <View class="flex-row items-center justify-between gap-2 min-w-0">
                <Text class="flex-1 min-w-0 text-ui-xs text-muted-foreground line-clamp-1">{`正在下载 ${result()!.assetName ?? "更新包"}…`}</Text>
                <Text class="shrink-0 text-ui-xs font-mono text-foreground">
                  {`${pct()}% · ${formatBytes(progress().received)}${progress().total || result()!.assetSize ? ` / ${formatBytes(progress().total || result()!.assetSize!)}` : ""}`}
                </Text>
              </View>
              <View class="h-1.5 rounded-full bg-muted overflow-hidden">
                <View class="h-full bg-signal rounded-full" style={{ width: `${pct()}%` }} />
              </View>
            </View>
          ) : null}

          {/* Action footer */}
          <View class="flex-row items-center gap-2 px-4 py-2.5 border-t border-border bg-muted/40">
            {downloaded() ? (
              <>
                <Button
                  label={installButtonLabel()}
                  icon="check"
                  variant="primary"
                  size="sm"
                  loading={installing()}
                  disabled={installing()}
                  onPress={() => void installNow()}
                />
                <Text class="flex-1 text-ui-xs text-success line-clamp-1">{installSummary()}</Text>
              </>
            ) : result()!.downloadUrl ? (
              <Button
                label={downloading() ? "下载中…" : "下载新版本"}
                icon="download"
                variant="primary"
                size="sm"
                loading={downloading()}
                disabled={downloading()}
                onPress={() => void downloadNow()}
              />
            ) : (
              <Button
                label="前往 GitHub 下载"
                icon="download"
                variant="primary"
                size="sm"
                onPress={() => void openUrl(result()!.releaseUrl)}
              />
            )}
            {!downloaded() ? <View class="flex-1" /> : null}
            <Button
              label={parsedNotes().compareUrl ? "查看完整变更对比" : "查看发布详情"}
              variant="ghost"
              size="sm"
              onPress={() => void openUrl(parsedNotes().compareUrl ?? result()!.releaseUrl)}
            />
          </View>
        </Group>
      ) : null}
    </View>
  );
}

type ExtCategory = "schema" | "query" | "data" | "other";
type ExtFilterStatus = "all" | "installed" | "available" | "updates";

interface MergedExtension {
  id: string;
  name: string;
  description: string;
  version: string;
  installed: ExtensionInfo | null;
  catalog: ExtCatalogEntry | null;
  hasUpdate: boolean;
  category: ExtCategory;
}

const EXT_CATEGORY_META: Record<ExtCategory, { label: string; icon: IconName }> = {
  schema: { label: "结构与文档", icon: "schema" },
  query: { label: "查询与诊断", icon: "query" },
  data: { label: "数据与代码", icon: "file-code" },
  other: { label: "其他扩展", icon: "folder" },
};

const EXT_SLOT_LABEL: Record<string, string> = {
  connection: "连接右键",
  schema: "模式右键",
  table: "表右键",
  query: "查询栏",
  global: "命令面板",
};

function classifyExtension(id: string, installed: ExtensionInfo | null): ExtCategory {
  if (id === "er-diagram" || id === "schema-diff" || id === "schema-doc") return "schema";
  if (id === "explain-visualizer") return "query";
  if (id === "mock-data" || id === "codegen" || id === "data-diff") return "data";
  const slot = installed?.commands[0]?.slot;
  if (slot === "schema" || slot === "connection") return "schema";
  if (slot === "query") return "query";
  if (slot === "table") return "data";
  const lower = id.toLowerCase();
  if (/(schema|er|doc|diff|migrat)/.test(lower)) return "schema";
  if (/(explain|query|sql|lint|plan|perf)/.test(lower)) return "query";
  if (/(mock|code|gen|data|seed|export|import)/.test(lower)) return "data";
  return "other";
}

function ExtensionsSection() {
  const catalogList = extCatalog;
  const busy = extBusy;
  const updatingAll = extUpdatingAll;
  const localPath = signal("");
  const err = extErr;
  const query = signal("");
  const statusFilter = signal<ExtFilterStatus>("all");
  const categoryFilter = signal<"all" | ExtCategory>("all");
  const expandedExt = signal<string | null>(null);
  const devOpen = signal(false);

  async function refreshList() {
    try {
      setInstalledExtensions(await nativeExtensions.list());
      err.set(null);
    } catch (e) {
      err.set(errorText(e));
    }
  }

  async function refreshCatalog(force = false) {
    try {
      if (force) catalogList.set(null);
      catalogList.set(await nativeExtensions.catalog(force));
    } catch (e) {
      err.set(errorText(e));
    }
  }

  void refreshList();
  void refreshCatalog();

  async function toggleEnabled(ext: ExtensionInfo, enabled: boolean) {
    try {
      setInstalledExtensions(await nativeExtensions.setEnabled(ext.id, enabled));
      status.set(enabled ? `已启用扩展「${ext.name}」` : `已停用扩展「${ext.name}」`);
    } catch (e) {
      err.set(errorText(e));
    }
  }

  async function installLocal(source = "") {
    busy.set("local");
    err.set(null);
    try {
      const next = await nativeExtensions.install(source);
      if (next) {
        setInstalledExtensions(next);
        localPath.set("");
        status.set("已安装本地扩展");
      }
    } catch (e) {
      err.set(errorText(e));
    } finally {
      busy.set(null);
    }
  }

  async function installCatalog(entry: ExtCatalogEntry, isUpdate = false) {
    busy.set(entry.id);
    err.set(null);
    try {
      setInstalledExtensions(await nativeExtensions.installFromCatalog(entry.id));
      if (isUpdate && statusFilter() === "updates" && counts().updates === 0) {
        statusFilter.set("all");
      }
      status.set(isUpdate ? `已将扩展「${entry.name}」更新到 ${entry.version}` : `已安装扩展「${entry.name}」${entry.version}`);
    } catch (e) {
      err.set(errorText(e));
    } finally {
      busy.set(null);
    }
  }

  async function removeExtension(ext: ExtensionInfo) {
    const { action } = await AlertDialog.show({
      title: `卸载扩展「${ext.name}」？`,
      description: "将移除扩展目录与注册菜单，可随时重新安装。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "remove", label: "卸载", role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action !== "remove") return;
    try {
      setInstalledExtensions(await nativeExtensions.uninstall(ext.id));
      if (expandedExt() === ext.id) expandedExt.set(null);
      status.set(`已卸载扩展「${ext.name}」`);
    } catch (e) {
      err.set(errorText(e));
    }
  }

  // Merge installed and catalog entries into one deduplicated, scalable list.
  const merged = (): MergedExtension[] => {
    const byId = new Map<string, MergedExtension>();
    const inst = installedExtensions();
    const cat = catalogList() ?? [];
    const catMap = new Map(cat.map((c) => [c.id, c]));

    for (const ext of inst) {
      const c = catMap.get(ext.id) ?? null;
      byId.set(ext.id, {
        id: ext.id,
        name: ext.name,
        description: ext.description || c?.description || "",
        version: ext.version,
        installed: ext,
        catalog: c,
        hasUpdate: !!c?.available && newer(c.version, ext.version),
        category: classifyExtension(ext.id, ext),
      });
    }
    for (const c of cat) {
      if (byId.has(c.id)) continue;
      byId.set(c.id, {
        id: c.id,
        name: c.name,
        description: c.description,
        version: c.version,
        installed: null,
        catalog: c,
        hasUpdate: false,
        category: classifyExtension(c.id, null),
      });
    }

    const list = [...byId.values()];
    list.sort((a, b) => {
      if (a.hasUpdate !== b.hasUpdate) return a.hasUpdate ? -1 : 1;
      if (!!a.installed !== !!b.installed) return a.installed ? -1 : 1;
      if (a.installed && b.installed && a.installed.enabled !== b.installed.enabled) {
        return a.installed.enabled ? -1 : 1;
      }
      return 0;
    });
    return list;
  };

  const counts = () => {
    const all = merged();
    let installed = 0;
    let available = 0;
    let updates = 0;
    const byCat: Record<ExtCategory, number> = { schema: 0, query: 0, data: 0, other: 0 };
    for (const item of all) {
      if (item.installed) installed++;
      else available++;
      if (item.hasUpdate) updates++;
      byCat[item.category]++;
    }
    return { total: all.length, installed, available, updates, byCat };
  };

  const filtered = (): MergedExtension[] => {
    const q = query().trim().toLowerCase();
    const sf = statusFilter();
    const cf = categoryFilter();
    return merged().filter((item) => {
      if (sf === "installed" && !item.installed) return false;
      if (sf === "available" && item.installed) return false;
      if (sf === "updates" && !item.hasUpdate) return false;
      if (cf !== "all" && item.category !== cf) return false;
      if (!q) return true;
      const haystack = [
        item.name,
        item.id,
        item.description,
        item.catalog?.repository ?? "",
        EXT_CATEGORY_META[item.category].label,
        ...(item.installed?.commands.map((c) => `${EXT_SLOT_LABEL[c.slot] ?? c.slot} ${c.label}`) ?? []),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  };

  const statusOptions = () => {
    const c = counts();
    const opts: { value: ExtFilterStatus; label: string }[] = [
      { value: "all", label: `全部 (${c.total})` },
      { value: "installed", label: `已安装 (${c.installed})` },
      { value: "available", label: `未安装 (${c.available})` },
    ];
    if (c.updates > 0) opts.push({ value: "updates", label: `可更新 (${c.updates})` });
    return opts;
  };

  const activeCategoryTabs = (): { id: "all" | ExtCategory; label: string; count: number }[] => {
    const c = counts();
    const tabs: { id: "all" | ExtCategory; label: string; count: number }[] = [
      { id: "all", label: "全部分类", count: c.total },
      { id: "schema", label: EXT_CATEGORY_META.schema.label, count: c.byCat.schema },
      { id: "query", label: EXT_CATEGORY_META.query.label, count: c.byCat.query },
      { id: "data", label: EXT_CATEGORY_META.data.label, count: c.byCat.data },
    ];
    if (c.byCat.other > 0) tabs.push({ id: "other", label: EXT_CATEGORY_META.other.label, count: c.byCat.other });
    return tabs;
  };

  const hasActiveFilter = () => query().trim() !== "" || statusFilter() !== "all" || categoryFilter() !== "all";
  const resetFilters = () => {
    query.set("");
    statusFilter.set("all");
    categoryFilter.set("all");
  };

  async function updateAllExtensions() {
    const list = merged().filter((m) => m.hasUpdate && m.catalog);
    if (!list.length || busy() !== null || updatingAll()) return;
    err.set(null);
    let ok = 0;
    const failures: string[] = [];
    try {
      for (let i = 0; i < list.length; i++) {
        const entry = list[i].catalog!;
        updatingAll.set(`更新中 (${i + 1}/${list.length})…`);
        busy.set(entry.id);
        try {
          setInstalledExtensions(await nativeExtensions.installFromCatalog(entry.id));
          ok++;
        } catch (e) {
          failures.push(`${entry.name}：${errorText(e)}`);
        }
      }
      if (failures.length) err.set(`部分扩展更新失败：${failures.join("；")}`);
      if (statusFilter() === "updates" && counts().updates === 0) statusFilter.set("all");
      status.set(failures.length === 0 ? `已全部更新 ${ok} 个扩展` : `已更新 ${ok} 个扩展，${failures.length} 个失败`);
    } finally {
      busy.set(null);
      updatingAll.set(null);
    }
  }

  return (
    <View class="gap-3">
      <SectionTitle title="扩展">
        {counts().updates >= 2 || updatingAll() ? (
          <Button
            label={updatingAll() ?? `全部更新 (${counts().updates})`}
            accessibilityLabel="全部更新可升级的扩展"
            icon="download"
            variant="primary"
            size="sm"
            loading={!!updatingAll()}
            disabled={busy() !== null || !!updatingAll()}
            onPress={() => void updateAllExtensions()}
          />
        ) : null}
        <Button label="刷新目录" icon="refresh" variant="ghost" size="sm" disabled={!!updatingAll()} onPress={() => { void refreshList(); void refreshCatalog(true); }} />
        <Button label="从本地目录安装…" icon="plus" variant="secondary" size="sm" loading={busy() === "local"} disabled={!!updatingAll()} onPress={() => void installLocal("")} />
      </SectionTitle>
      <Text class="text-ui-xs text-muted-foreground">
        低频与进阶工具均以独立外部扩展形式按需手动安装，默认不占用主程序体积；已安装 {counts().installed} / 共 {counts().total} 个扩展。
      </Text>
      {err() ? <Notice tone="danger" text={err()!} /> : null}

      {/* Search + status tabs stay mounted continuously so typing never loses focus. */}
      <View class="gap-2">
        <SearchField
          label="搜索扩展"
          size="sm"
          placeholder="搜索扩展名称、功能或入口…"
          clearLabel="清除搜索"
          value={query()}
          onChange={(v) => query.set(v)}
        />
        <View class="flex-row flex-wrap items-center gap-2">
          <Segmented<ExtFilterStatus>
            label="筛选扩展状态"
            bareLabels
            size="sm"
            inline
            value={statusFilter()}
            options={statusOptions()}
            onChange={(v) => statusFilter.set(v)}
          />
          {hasActiveFilter() ? (
            <Button label="重置筛选" variant="ghost" size="sm" onPress={resetFilters} />
          ) : null}
        </View>
        <View class="flex-row flex-wrap items-center gap-1.5">
          {activeCategoryTabs().map((tab) => {
            const active = categoryFilter() === tab.id;
            return (
              <BaseButton
                accessibilityLabel={`分类筛选 ${tab.label}`}
                selected={active}
                class={`flex-row items-center gap-1 px-2.5 h-6 shrink-0 rounded-(--radius) border transition-colors duration-100 ${
                  active
                    ? "bg-signal/12 border-signal/35"
                    : "bg-card border-border hover:bg-accent"
                }`}
                onPress={() => categoryFilter.set(tab.id)}
              >
                <Text class={`text-ui-xs line-clamp-1 ${active ? "font-medium text-signal" : "text-muted-foreground"}`}>{tab.label}</Text>
                {tab.id !== "all" ? (
                  <Text class={`text-ui-xs font-mono ${active ? "text-signal" : "text-muted-foreground/70"}`}>{String(tab.count)}</Text>
                ) : null}
              </BaseButton>
            );
          })}
        </View>
      </View>

      <Group>
        {catalogList() === null && installedExtensions().length === 0 ? (
          <View class="px-4 py-4">
            <Text class="text-ui-sm text-muted-foreground">正在读取扩展目录…</Text>
          </View>
        ) : filtered().length === 0 ? (
          <View class="px-4 py-5 items-center gap-2">
            <Text class="text-ui-sm text-muted-foreground">
              {statusFilter() === "installed" && !query().trim() && categoryFilter() === "all"
                ? "尚未安装任何扩展。切换到「全部」或「未安装」即可按需安装官方扩展。"
                : "没有符合当前筛选条件的扩展。"}
            </Text>
            {hasActiveFilter() ? <Button label="显示全部扩展" variant="secondary" size="sm" onPress={resetFilters} /> : null}
          </View>
        ) : (
          filtered().map((item, i) => {
            const open = expandedExt() === item.id;
            const catMeta = EXT_CATEGORY_META[item.category];
            const [stLabel, stDot] = item.installed
              ? STATUS[item.installed.status]
              : ([item.catalog?.available === false ? "本机暂无预编译包" : "未安装", "bg-transparent border border-muted-foreground/40"] as [string, string]);
            return (
              <View class={i > 0 ? "border-t border-border" : ""}>
                <View class="flex-row items-center gap-3 px-4 min-h-14 py-2">
                  <View class={`w-8 h-8 shrink-0 items-center justify-center rounded-(--radius) ${item.installed?.enabled ? "bg-signal/12" : "bg-muted"}`}>
                    <Icon name={catMeta.icon} size={15} tone={item.installed?.enabled ? "signal" : "muted-foreground"} />
                  </View>
                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-1.5 flex-wrap">
                      <Text class="text-ui font-medium text-foreground">{item.name}</Text>
                      <Text class="text-ui-xs font-mono text-muted-foreground">{`v${item.version}`}</Text>
                      <Badge tone="neutral" label={catMeta.label} />
                      <View class="flex-row items-center gap-1">
                        <View class={`w-1.5 h-1.5 rounded-full ${stDot}`} />
                        <Text class="text-ui-xs text-muted-foreground">{stLabel}</Text>
                      </View>
                      {item.hasUpdate && item.catalog ? (
                        <Badge tone="signal" label={`可更新至 v${item.catalog.version}`} />
                      ) : null}
                    </View>
                    {item.description ? (
                      <Text class="text-ui-xs text-muted-foreground line-clamp-1">{item.description}</Text>
                    ) : null}
                  </View>
                  {item.hasUpdate && item.catalog ? (
                    <Button
                      label={busy() === item.id ? "更新中…" : `更新到 ${item.catalog.version}`}
                      accessibilityLabel={`更新 ${item.name} 扩展`}
                      variant="secondary"
                      size="sm"
                      loading={busy() === item.id}
                      disabled={busy() !== null}
                      onPress={() => void installCatalog(item.catalog!, true)}
                    />
                  ) : !item.installed && item.catalog?.available ? (
                    <Button
                      label={busy() === item.id ? "安装中…" : "安装"}
                      accessibilityLabel={`安装 ${item.name} 扩展`}
                      icon="download"
                      variant="primary"
                      size="sm"
                      loading={busy() === item.id}
                      disabled={busy() !== null}
                      onPress={() => void installCatalog(item.catalog!, false)}
                    />
                  ) : null}
                  {item.installed ? (
                    <SwitchField
                      label={`启用 ${item.name}`}
                      checked={item.installed.enabled}
                      onChange={(on) => void toggleEnabled(item.installed!, on)}
                    />
                  ) : null}
                  <IconButton
                    label={`${item.name} 扩展详情`}
                    icon={open ? "chevron-down" : "chevron-right"}
                    size="sm"
                    quiet
                    onPress={() => expandedExt.set(open ? null : item.id)}
                  />
                </View>

                {open ? (
                  <View class="gap-2.5 pl-[60px] pr-4 pb-3">
                    {item.description ? (
                      <Text class="text-ui-xs text-foreground/85">{item.description}</Text>
                    ) : null}
                    {item.installed?.commands.length ? (
                      <View class="gap-1">
                        <Text class="text-ui-xs text-muted-foreground">已挂载入口</Text>
                        <View class="flex-row flex-wrap items-center gap-1">
                          {item.installed.commands.map((c) => (
                            <Badge tone="signal" label={`${EXT_SLOT_LABEL[c.slot] ?? c.slot} · ${c.label}`} />
                          ))}
                        </View>
                      </View>
                    ) : null}
                    <View class="gap-0.5">
                      <Text class="text-ui-xs font-mono text-muted-foreground">{`ID：${item.id}`}</Text>
                      {item.installed?.dir ? (
                        <Text class="text-ui-xs font-mono text-muted-foreground">{`目录：${item.installed.dir}`}</Text>
                      ) : null}
                      {!item.installed && item.catalog && !item.catalog.available ? (
                        <Text class="text-ui-xs text-muted-foreground">当前系统暂无预编译安装包，可通过本地目录安装或等待发布。</Text>
                      ) : null}
                    </View>
                    <View class="flex-row items-center gap-2 pt-0.5">
                      {item.catalog?.repository ? (
                        <Button
                          label="查看 GitHub 仓库"
                          variant="ghost"
                          size="sm"
                          onPress={() => void openUrl(`https://github.com/${item.catalog!.repository}`)}
                        />
                      ) : null}
                      <View class="flex-1" />
                      {item.installed ? (
                        <Button
                          label="卸载扩展"
                          accessibilityLabel={`卸载 ${item.name} 扩展`}
                          variant="ghost"
                          size="sm"
                          onPress={() => void removeExtension(item.installed!)}
                        />
                      ) : null}
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </Group>

      {/* Collapsible developer local-path loader so daily users aren't cluttered. */}
      <View class="rounded-(--radius-panel) border border-border bg-card overflow-hidden">
        <BaseButton
          accessibilityLabel="展开开发调试本地扩展安装"
          class="flex-row items-center gap-2 px-4 h-10 min-w-0 hover:bg-accent"
          onPress={() => devOpen.set(!devOpen())}
        >
          <Icon name={devOpen() ? "chevron-down" : "chevron-right"} size={12} tone="muted-foreground" />
          <Text class="flex-1 min-w-0 text-ui-sm text-muted-foreground line-clamp-1">开发调试：按本地路径加载扩展</Text>
          <Text class="max-w-[220px] shrink text-ui-xs font-mono text-muted-foreground/70 line-clamp-1">{nativeExtensions.directory() || "extensions"}</Text>
        </BaseButton>
        {devOpen() ? (
          <View class="px-4 py-2.5 border-t border-border flex-row items-center gap-2">
            <View class="flex-1">
              <TextField
                label="本地扩展目录路径"
                mono
                size="sm"
                placeholder="包含 manifest.json 的扩展目录路径"
                value={localPath()}
                onChange={(v) => localPath.set(v)}
                onSubmit={() => localPath().trim() && void installLocal(localPath().trim())}
              />
            </View>
            <Button
              label="安装目录"
              variant="secondary"
              size="sm"
              disabled={!localPath().trim() || busy() === "local"}
              onPress={() => void installLocal(localPath().trim())}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

function GeneralSection() {
  const httpProxy = signal("");
  const proxySaved = signal("");
  const proxyNotice = signal<string | null>(null);
  void nativeVault.getPreference("httpProxy").then(
    (v) => {
      const val = v ?? "";
      httpProxy.set(val);
      proxySaved.set(val);
    },
    () => null,
  );
  async function saveProxy(next: string) {
    const trimmed = next.trim();
    if (trimmed && trimmed !== "direct" && trimmed !== "system" && !/^(?:https?|socks5?|socks4a?):\/\/\S+$/i.test(trimmed)) {
      proxyNotice.set("代理格式无效，请填写如 http://127.0.0.1:7890、socks5://127.0.0.1:7891 或 direct。");
      return;
    }
    await nativeVault.setPreference("httpProxy", trimmed);
    httpProxy.set(trimmed);
    proxySaved.set(trimmed);
    proxyNotice.set(trimmed ? `已保存代理设置（${trimmed === "direct" ? "直连，不使用代理" : trimmed}），下载更新/驱动/扩展立即生效` : "已恢复自动读取系统代理");
  }

  const includePasswords = signal(false);
  const exportPassphrase = signal("");
  const exporting = signal(false);
  const picked = signal<BackupPreview | null>(null);
  const importMode = signal<"merge" | "replace">("merge");
  const importPassphrase = signal("");
  const importing = signal(false);
  const backupNotice = signal<{ tone: "success" | "danger"; text: string } | null>(null);

  async function doExport() {
    backupNotice.set(null);
    if (includePasswords() && exportPassphrase().length < 6) {
      backupNotice.set({ tone: "danger", text: "加密导出含密码的备份时，口令长度不能少于 6 位。" });
      return;
    }
    exporting.set(true);
    try {
      const res = await nativeVault.exportBackup(includePasswords(), exportPassphrase());
      if (res) {
        exportPassphrase.set("");
        const desc = res.encrypted ? "（含密码，已用口令加密保护）" : "（仅连接配置，不含密码）";
        const msg = `已导出 ${res.count} 个连接到「${res.name}」${desc}`;
        backupNotice.set({ tone: "success", text: msg });
        status.set(msg);
      }
    } catch (err) {
      backupNotice.set({ tone: "danger", text: `导出失败：${errorText(err)}` });
    } finally {
      exporting.set(false);
    }
  }

  async function doPick() {
    backupNotice.set(null);
    try {
      const info = await nativeVault.pickBackup();
      if (info) {
        picked.set(info);
        importPassphrase.set("");
      }
    } catch (err) {
      backupNotice.set({ tone: "danger", text: `无法读取备份文件：${errorText(err)}` });
    }
  }

  async function doImport() {
    const file = picked();
    if (!file) return;
    backupNotice.set(null);
    if (file.encrypted && !importPassphrase()) {
      backupNotice.set({ tone: "danger", text: "此备份文件已加密，请先输入导出时设置的口令。" });
      return;
    }
    if (importMode() === "replace" && connections().length > 0) {
      const { action } = await AlertDialog.show({
        title: "覆盖当前全部连接？",
        description: `现有 ${connections().length} 个连接及其保存的密码将被备份文件内容替换，无法撤销。`,
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "replace", label: "覆盖导入", role: "destructive" },
        ],
        closeOnEscape: true,
      });
      if (action !== "replace") return;
    }
    importing.set(true);
    try {
      const res = await nativeVault.importBackup(file.path, importPassphrase(), importMode());
      connections.set(res.connections);
      picked.set(null);
      importPassphrase.set("");
      const pwNote = res.passwordsRestored > 0 ? `，恢复 ${res.passwordsRestored} 项已保存密码` : "";
      const msg = `导入完成：新增 ${res.imported} 个、更新 ${res.updated} 个连接${pwNote}（当前共 ${res.total} 个）`;
      backupNotice.set({ tone: "success", text: msg });
      status.set(msg);
    } catch (err) {
      backupNotice.set({ tone: "danger", text: `导入失败：${errorText(err)}` });
    } finally {
      importing.set(false);
    }
  }

  return (
    <View class="gap-3">
      <SectionTitle title="通用" />
      <Group>
        <SettingRow label="每页行数" detail="SELECT 结果按页读取；「全部行」一次取完" first>
          <View class="w-36 shrink-0">
            <SelectField
              label="查询结果每页行数"
              value={String(resultPageSize())}
              items={[...PAGE_SIZES.map((n) => ({ value: String(n), title: `${n} 行` })), { value: "0", title: "全部行" }]}
              onChange={(value) => void setResultPageSize(Number(value))}
            />
          </View>
        </SettingRow>
      </Group>

      <GroupLabel title="网络代理（应用更新、驱动与扩展下载）" />
      <Group>
        <View class="px-4 py-3 gap-2">
          <Text class="text-ui-xs text-muted-foreground">
            留空时默认自动读取 macOS / Windows 系统代理与环境变量；也可手动指定 HTTP / SOCKS5 代理，或填 direct 强制直连。
          </Text>
          <View class="flex-row items-center gap-2">
            <View class="flex-1">
              <TextField
                label="网络代理地址"
                mono
                size="sm"
                placeholder="自动读取系统代理（如 http://127.0.0.1:7890 或 socks5://127.0.0.1:7891）"
                value={httpProxy()}
                onChange={(v) => {
                  httpProxy.set(v);
                  proxyNotice.set(null);
                }}
                onSubmit={() => void saveProxy(httpProxy())}
              />
            </View>
            <Button
              label="保存代理"
              variant="secondary"
              size="sm"
              disabled={httpProxy().trim() === proxySaved().trim()}
              onPress={() => void saveProxy(httpProxy())}
            />
            {proxySaved() ? (
              <Button label="恢复自动" variant="ghost" size="sm" onPress={() => void saveProxy("")} />
            ) : null}
          </View>
          {proxyNotice() ? <Text class="text-ui-xs text-signal">{proxyNotice()!}</Text> : null}
        </View>
      </Group>

      <GroupLabel title="连接备份与跨设备迁移" />
      <Group>
        <View class="px-4 py-3 gap-2.5">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-1 gap-0.5">
              <Text class="text-ui text-foreground">导出连接配置</Text>
              <Text class="text-ui-xs text-muted-foreground">
                {includePasswords()
                  ? "使用你设置的口令跨平台加密保护，备份文件中不含明文密码"
                  : `当前共 ${connections().length} 个连接；默认仅导出主机、端口、用户名等配置，不含任何密码`}
              </Text>
            </View>
            <Button
              label={exporting() ? "导出中…" : "导出连接备份…"}
              icon="download"
              variant="secondary"
              size="sm"
              loading={exporting()}
              disabled={exporting() || connections().length === 0}
              onPress={() => void doExport()}
            />
          </View>
          <CheckField
            label="同时加密导出已保存的数据库和 SSH 密码"
            checked={includePasswords()}
            onChange={(on) => {
              includePasswords.set(on);
              backupNotice.set(null);
            }}
          />
          {includePasswords() ? (
            <TextField
              label="备份加密口令"
              masked
              size="sm"
              placeholder="设置至少 6 位口令，在新设备导入时需输入此口令"
              value={exportPassphrase()}
              onChange={(v) => exportPassphrase.set(v)}
            />
          ) : null}
        </View>

        <View class="px-4 py-3 gap-2.5 border-t border-border">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-1 gap-0.5">
              <Text class="text-ui text-foreground">从备份文件导入连接</Text>
              <Text class="text-ui-xs text-muted-foreground">
                导入时可选择「合并到现有连接」或「覆盖现有连接」，跨 macOS / Windows / Linux 通用
              </Text>
            </View>
            <Button label="选择备份文件…" icon="upload" variant="secondary" size="sm" onPress={() => void doPick()} />
          </View>

          {picked() ? (
            <View class="p-3 rounded-(--radius) border border-border bg-muted/35 gap-2.5">
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 text-ui-sm font-medium text-foreground line-clamp-1">{picked()!.name}</Text>
                <Badge
                  tone={picked()!.encrypted ? "signal" : "neutral"}
                  label={picked()!.encrypted ? "加密备份（含密码）" : `${picked()!.count ?? 0} 个连接（不含密码）`}
                />
              </View>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-ui-xs text-muted-foreground">导入方式</Text>
                <Segmented<"merge" | "replace">
                  label="导入方式"
                  value={importMode()}
                  options={[
                    { value: "merge", label: "合并到现有连接" },
                    { value: "replace", label: "覆盖现有连接" },
                  ]}
                  onChange={(m) => importMode.set(m)}
                />
              </View>
              {picked()!.encrypted ? (
                <TextField
                  label="解密口令"
                  masked
                  size="sm"
                  placeholder="输入导出此备份时设置的口令"
                  value={importPassphrase()}
                  onChange={(v) => importPassphrase.set(v)}
                  onSubmit={() => void doImport()}
                />
              ) : null}
              <View class="flex-row items-center justify-end gap-2">
                <Button label="取消" variant="ghost" size="sm" onPress={() => { picked.set(null); importPassphrase.set(""); }} />
                <Button
                  label={importing() ? "导入中…" : "确认导入连接"}
                  variant="primary"
                  size="sm"
                  loading={importing()}
                  disabled={importing()}
                  onPress={() => void doImport()}
                />
              </View>
            </View>
          ) : null}
        </View>
      </Group>

      {backupNotice() ? <Notice tone={backupNotice()!.tone} text={backupNotice()!.text} /> : null}
    </View>
  );
}

function NavItem(props: { icon: IconName; label: string; badge?: string | null; selected: boolean; onPress: () => void }) {
  return (
    <BaseButton
      accessibilityLabel={props.label}
      class={`flex-row items-center gap-2 px-2 h-7 rounded-(--radius) ${props.selected ? "bg-sidebar-accent" : "hover:bg-accent"}`}
      onPress={props.onPress}
    >
      <Icon name={props.icon} size={14} tone={props.selected ? "foreground" : "muted-foreground"} />
      <Text class={`flex-1 text-ui ${props.selected ? "text-foreground font-medium" : "text-muted-foreground"}`}>{props.label}</Text>
      {props.badge ? (
        <View class="px-1.5 h-4 min-w-4 items-center justify-center rounded-full bg-destructive">
          <Text class="text-[10px] font-medium text-destructive-foreground">{props.badge}</Text>
        </View>
      ) : null}
    </BaseButton>
  );
}

export function SettingsDialog() {
  const section = signal<Section>("drivers");
  void reload();
  if (catalog() === null) void loadCatalog();
  const close = () => settingsOpen.set(false);
  keymap.bind({ escape: close }, { when: "always" });
  const navBadge = (id: Section): string | null => {
    const u = availableUpdates();
    if (id === "drivers" && u.drivers > 0) return String(u.drivers);
    if (id === "extensions" && u.extensions > 0) return String(u.extensions);
    if (id === "update" && u.app) return "新";
    return null;
  };
  return (
    <Panel label="设置" title="设置" width="xl" height="h-[540px]" closeButton onClose={close}>
      <View class="flex-1 flex-row border-t border-border min-w-0">
        <View class="w-36 shrink-0 gap-0.5 p-2 border-r border-border bg-sidebar">
          {([["drivers", "database", "驱动"], ["extensions", "folder", "扩展"], ["appearance", "sun", "外观"], ["general", "settings", "通用"], ["update", "download", "更新"]] as [Section, IconName, string][]).map(([id, icon, label]) => (
            <NavItem icon={icon} label={label} badge={navBadge(id)} selected={section() === id} onPress={() => section.set(id)} />
          ))}
        </View>
        <Scroll class="flex-1 min-w-0">
          <View class="px-6 py-5">
            {section() === "drivers" ? <DriversSection /> : section() === "extensions" ? <ExtensionsSection /> : section() === "appearance" ? <AppearanceSection /> : section() === "update" ? <UpdateSection /> : <GeneralSection />}
          </View>
        </Scroll>
      </View>
    </Panel>
  );
}
