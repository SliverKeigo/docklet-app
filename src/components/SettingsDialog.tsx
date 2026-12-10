// 设置 (⌘,): the database drivers, each a process installed apart from the
// app, and the general options. Laid out as macOS settings: a grouped list
// per section, a row per thing, the rarely needed parts one press away.
import { colorScheme, openUrl, Scroll, setColorScheme, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { AlertDialog, Button as BaseButton } from "nsh/base";
import { setResultPageSize } from "../state/commands";
import { errorText } from "../state/live";
import { drivers as nativeDrivers } from "../state/native";
import { driverRevision, forgetSessionsOf, resultPageSize, settingsOpen, status } from "../state/store";
import type { CatalogEntry, DriverCheck, DriverInfo, DriverStatus } from "../types/database";
import { Button, IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/Icon";
import { Segmented, SelectField, SwitchField, TextField } from "../ui/form";
import { Notice, Panel } from "../ui/surface";

type Section = "drivers" | "general";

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
/** The driver whose details are open: one at a time. */
const expanded = signal<string | null>(null);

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

/** Newer by dotted numbers. */
function newer(a: string, b: string) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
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
        <View class="w-8 h-8 items-center justify-center rounded-(--radius) bg-muted">
          <Icon name="database" size={15} tone="muted-foreground" />
        </View>
        <View class="flex-1 gap-0.5">
          <View class="flex-row items-center gap-2">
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
    <View class="flex-row items-center h-7">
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

  async function install() {
    if (await apply(nativeDrivers.install(source()), "驱动已安装")) {
      source.set("");
      manual.set(false);
    }
  }

  return (
    <View class="gap-3">
      <SectionTitle title="驱动">
        <Button label={catalog() === null && !catalogError() ? "检查中…" : "检查更新"} variant="ghost" size="sm" disabled={catalog() === null && !catalogError()} onPress={() => void loadCatalog(true)} />
      </SectionTitle>

      {loadError() ? <Notice tone="danger" text={loadError()!} /> : null}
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

      <View class="flex-row items-center gap-1">
        <Text class="flex-1 text-ui-xs text-muted-foreground">
          {catalogError() ? "连不上 GitHub，只显示已安装的驱动。" : "驱动不会自动更新，可随时在此手动安装或升级。"}
        </Text>
        <Button label="打开驱动目录" variant="ghost" size="sm" disabled={!directory} onPress={() => void openUrl(`file://${encodeURI(directory)}`)} />
        <Button label="从目录安装…" variant="ghost" size="sm" selected={manual()} onPress={() => manual.set(!manual())} />
        <IconButton label="重新读取驱动" icon="refresh" size="sm" onPress={() => void reload()} />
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

function GeneralSection() {
  return (
    <View class="gap-3">
      <SectionTitle title="通用" />
      <Group>
        <SettingRow label="外观" first>
          <Segmented
            label="外观"
            value={colorScheme() === "dark" ? "dark" : "light"}
            options={[
              { value: "light", label: "浅色" },
              { value: "dark", label: "深色" },
            ]}
            onChange={(scheme) => setColorScheme(scheme)}
          />
        </SettingRow>
        <SettingRow label="每页行数" detail="SELECT 结果按页读取；「全部行」一次取完">
          <SelectField
            label="查询结果每页行数"
            value={String(resultPageSize())}
            items={[...PAGE_SIZES.map((n) => ({ value: String(n), title: `${n} 行` })), { value: "0", title: "全部行" }]}
            onChange={(value) => void setResultPageSize(Number(value))}
          />
        </SettingRow>
      </Group>
    </View>
  );
}

function NavItem(props: { icon: IconName; label: string; selected: boolean; onPress: () => void }) {
  return (
    <BaseButton
      accessibilityLabel={props.label}
      class={`flex-row items-center gap-2 px-2 h-7 rounded-(--radius) ${props.selected ? "bg-sidebar-accent" : "hover:bg-accent"}`}
      onPress={props.onPress}
    >
      <Icon name={props.icon} size={14} tone={props.selected ? "foreground" : "muted-foreground"} />
      <Text class={`text-ui ${props.selected ? "text-foreground font-medium" : "text-muted-foreground"}`}>{props.label}</Text>
    </BaseButton>
  );
}

export function SettingsDialog() {
  const section = signal<Section>("drivers");
  void reload();
  void loadCatalog();
  const close = () => settingsOpen.set(false);
  return (
    <Panel label="设置" title="设置" width="lg" height="h-[520px]" closeButton onClose={close}>
      <View class="flex-1 flex-row border-t border-border">
        <View class="w-36 gap-0.5 p-2 border-r border-border bg-sidebar">
          <NavItem icon="database" label="驱动" selected={section() === "drivers"} onPress={() => section.set("drivers")} />
          <NavItem icon="settings" label="通用" selected={section() === "general"} onPress={() => section.set("general")} />
        </View>
        <Scroll class="flex-1">
          <View class="px-6 py-5">{section() === "drivers" ? <DriversSection /> : <GeneralSection />}</View>
        </Scroll>
      </View>
    </Panel>
  );
}
