// Add or edit a saved connection (Oracle, PostgreSQL, MySQL, SQLite) with optional SSL & SSH tunnel.
import { computed, effect, keymap, Scroll, signal, Text, View } from "nsh";
import { Button } from "../ui/Button";
import { Notice, Panel } from "../ui/surface";
import { CheckField, Divider, PasswordField, Row, Segmented, SelectField, TextField } from "../ui/form";
import type { ConnectionEnvironment, SavedConnection, SshTunnelConfig } from "../types/app";
import { KIND_LABELS } from "../types/app";
import type { ConnectionConfig, DatabaseKind, OracleConnectBy, SslMode } from "../types/database";
import { parseConnectionUri } from "../sql/connectionUri";
import { describeError, files, native, NativeError, vault } from "../state/native";
import { endTransactionAsking } from "../state/commands";
import { closeSession, errorText, requireDriver } from "../state/live";
import { connectionGroups, driverRevision, saveConnection, settingsOpen } from "../state/store";

type TestState = { kind: "idle" } | { kind: "testing" } | { kind: "ok"; text: string } | { kind: "error"; text: string };
type EnvChoice = "none" | ConnectionEnvironment;
type TunnelMode = "none" | "ssh" | "cloudflared";
const ALL_KINDS: DatabaseKind[] = ["oracle", "postgres", "mysql", "mssql", "sqlite", "redis", "mongodb"];

/** Extracts a pure hostname when a user pastes a full `cloudflared access tcp --hostname ...` command or URL. */
export function extractCloudflaredHostname(raw: string): string {
  const s = raw.trim();
  const flagMatch = /(?:--hostname|--tunnel-host|-T)(?:=|\s+)([^\s"']+)/.exec(s);
  if (flagMatch) return flagMatch[1].replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (/^(?:https?|tcp):\/\//i.test(s)) {
    return s.replace(/^(?:https?|tcp):\/\//i, "").replace(/[:/].*$/, "");
  }
  return raw;
}
const DEFAULT_PORTS: Record<Exclude<DatabaseKind, "sqlite">, string> = { oracle: "1521", postgres: "5432", mysql: "3306", mssql: "1433", redis: "6379", mongodb: "27017" };
const validPort = (raw: string) => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536;
};

function HostPortRow(props: {
  label: string;
  hostLabel: string;
  portLabel: string;
  host: string;
  port: string;
  hostPlaceholder: string;
  portPlaceholder: string;
  hostError: string | null;
  portError: string | null;
  autoFocus?: boolean;
  onHost: (v: string) => void;
  onPort: (v: string) => void;
}) {
  return (
    <Row label={props.label} error={props.hostError ?? props.portError}>
      <View class="flex-row items-center gap-2">
        <View class="flex-1">
          <TextField label={props.hostLabel} value={props.host} placeholder={props.hostPlaceholder} invalid={!!props.hostError} autoFocus={props.autoFocus} onChange={props.onHost} />
        </View>
        <Text class="text-ui text-muted-foreground">:</Text>
        <View class="w-20">
          <TextField label={props.portLabel} value={props.port} placeholder={props.portPlaceholder} invalid={!!props.portError} onChange={props.onPort} />
        </View>
      </View>
    </Row>
  );
}

export function ConnectionDialog(props: { editing: SavedConnection | null; onClose: () => void }) {
  const init = props.editing?.config ?? null;
  const initTunnel = props.editing?.tunnel ?? null;
  const drivers = computed(() => {
    driverRevision();
    try {
      return native.health().drivers;
    } catch {
      return [] as DatabaseKind[];
    }
  });

  const initialInstalled = ALL_KINDS.filter((k) => drivers().includes(k));
  const initialKind: DatabaseKind = init?.kind ?? initialInstalled[0] ?? "oracle";
  const kind = signal<DatabaseKind>(initialKind);
  const name = signal(props.editing?.name ?? "");
  const host = signal(init && init.kind !== "sqlite" ? init.host : "localhost");
  const port = signal(
    init && init.kind !== "sqlite"
      ? String(init.port)
      : initialKind === "sqlite"
        ? DEFAULT_PORTS.oracle
        : DEFAULT_PORTS[initialKind],
  );
  const connectBy = signal<OracleConnectBy>(init?.kind === "oracle" ? (init.connectBy ?? "serviceName") : "serviceName");
  const serviceName = signal(init?.kind === "oracle" ? init.serviceName : "");
  const database = signal(
    init?.kind === "postgres"
      ? init.database
      : init?.kind === "mysql"
        ? (init.database ?? "")
        : init?.kind === "mssql"
          ? init.database
          : init?.kind === "redis"
            ? String(init.database ?? 0)
            : init?.kind === "mongodb"
              ? (init.database ?? "")
              : initialKind === "mssql"
                ? "master"
                : initialKind === "mysql" || initialKind === "mongodb"
                  ? ""
                  : initialKind === "redis"
                    ? "0"
                    : "postgres",
  );
  const authSource = signal(init?.kind === "mongodb" ? (init.authSource ?? "") : "");
  const mongoSrv = signal(init?.kind === "mongodb" ? Boolean(init.srv) : false);
  const mongoDirect = signal(init?.kind === "mongodb" ? Boolean(init.directConnection) : false);
  const sslMode = signal<SslMode>(init && init.kind !== "sqlite" ? (init.sslMode ?? "disable") : "disable");
  const user = signal(init && init.kind !== "sqlite" ? (init.user ?? "") : "");
  const filePath = signal(init?.kind === "sqlite" ? init.path : "");
  const readOnly = signal(Boolean(props.editing?.readOnly) || (init?.kind === "sqlite" && Boolean(init.readOnly)));
  const environment = signal<EnvChoice>(props.editing?.environment ?? "none");
  const group = signal(props.editing?.group ?? "");
  const password = signal("");
  const remember = signal(true);

  const initialTunnelMode: TunnelMode = !initTunnel?.enabled
    ? "none"
    : initTunnel.kind === "cloudflared"
      ? "cloudflared"
      : "ssh";
  const tunnelMode = signal<TunnelMode>(initialTunnelMode);
  const sshHost = signal(initTunnel?.host ?? "");
  const sshPort = signal(String(initTunnel?.port ?? 22));
  const sshUser = signal(initTunnel?.user ?? "");
  const sshAuth = signal<"key" | "password">(initTunnel?.auth ?? "key");
  const sshKeyPath = signal(initTunnel?.keyPath ?? "");
  const sshPassword = signal("");
  const sshSaved = signal(false);
  const cfHostname = signal(initTunnel?.cfHostname ?? "");
  const cfServiceTokenId = signal(initTunnel?.cfServiceTokenId ?? "");
  const cfBinPath = signal(initTunnel?.cfBinPath ?? "");

  const saved = signal(false);
  const saving = signal(false);
  const saveError = signal<string | null>(null);
  if (props.editing && props.editing.config.kind !== "sqlite") {
    void vault.hasPassword(props.editing.id).then((has) => saved.set(has), () => saved.set(false));
    if (props.editing.tunnel?.enabled) {
      void vault.hasPassword(`ssh:${props.editing.id}`).then((has) => sshSaved.set(has), () => sshSaved.set(false));
    }
  }
  const test = signal<TestState>({ kind: "idle" });
  const touched = signal(false);
  const uriText = signal("");
  const uriFeedback = signal<{ ok: boolean; text: string } | null>(null);

  function applyUri() {
    const parsed = parseConnectionUri(uriText());
    if (!parsed.ok) {
      uriFeedback.set({ ok: false, text: parsed.error });
      return;
    }
    const v = parsed.value;
    kind.set(v.kind);
    test.set({ kind: "idle" });
    if (v.kind === "sqlite") {
      if (v.filePath) filePath.set(v.filePath);
      if (v.readOnly !== undefined) readOnly.set(v.readOnly);
    } else {
      if (v.host) host.set(v.host);
      if (v.port) port.set(String(v.port));
      if (v.user !== undefined) user.set(v.user);
      if (v.password !== undefined) password.set(v.password);
      if (v.sslMode) sslMode.set(v.sslMode);
      if (v.kind === "oracle") {
        if (v.connectBy) connectBy.set(v.connectBy);
        if (v.serviceName !== undefined) serviceName.set(v.serviceName);
      } else if (v.kind === "mongodb") {
        if (v.database !== undefined) database.set(v.database);
        if (v.authSource !== undefined) authSource.set(v.authSource);
        mongoSrv.set(Boolean(v.srv));
        mongoDirect.set(Boolean(v.directConnection));
      } else if (v.database !== undefined) {
        database.set(v.database);
      }
    }
    uriFeedback.set({
      ok: true,
      text: `已自动填充 ${KIND_LABELS[v.kind]} 连接字段${v.password ? "（含密码）" : ""}`,
    });
  }

  const pickInto = (picker: () => Promise<{ path: string } | null>, target: { set(v: string): void }, label: string) =>
    void picker().then((picked) => picked && target.set(picked.path), (err) => saveError.set(`${label}失败：${errorText(err)}`));

  function selectKind(next: DatabaseKind) {
    if (next === kind()) return;
    const prev = kind();
    kind.set(next);
    test.set({ kind: "idle" });
    if (next !== "sqlite") {
      const prevDefault = prev !== "sqlite" ? DEFAULT_PORTS[prev] : "";
      if (!port().trim() || port().trim() === prevDefault) port.set(DEFAULT_PORTS[next]);
      if (next === "postgres" && (!database().trim() || database().trim() === "master" || database().trim() === "0")) database.set("postgres");
      if (next === "mssql" && (!database().trim() || database().trim() === "postgres" || database().trim() === "0")) database.set("master");
      if (next === "mysql" && (database().trim() === "postgres" || database().trim() === "master" || database().trim() === "0")) database.set("");
      if (next === "mongodb" && (database().trim() === "postgres" || database().trim() === "master" || database().trim() === "0")) database.set("");
      if (next === "redis" && (!database().trim() || database().trim() === "postgres" || database().trim() === "master")) database.set("0");
    }
  }

  const errors = computed(() => {
    const k = kind();
    const tm = tunnelMode();
    const empty = {
      host: null as string | null,
      port: null as string | null,
      serviceName: null as string | null,
      database: null as string | null,
      user: null as string | null,
      path: null as string | null,
      sshHost: null as string | null,
      sshPort: null as string | null,
      sshUser: null as string | null,
      cfHostname: null as string | null,
    };
    if (k === "sqlite") return { ...empty, path: filePath().trim() ? null : "请输入数据库文件路径" };
    return {
      ...empty,
      host: tm === "cloudflared" || host().trim() ? null : "请输入主机地址",
      port: tm === "cloudflared" || (k === "mongodb" && mongoSrv()) || validPort(port()) ? null : "端口应为 1–65535",
      serviceName: k === "oracle" && !serviceName().trim() ? (connectBy() === "sid" ? "请输入 SID" : "请输入服务名") : null,
      database:
        k === "postgres" && !database().trim()
          ? "请输入数据库名"
          : k === "redis" && database().trim() && (!Number.isInteger(Number(database().trim())) || Number(database().trim()) < 0 || Number(database().trim()) > 65535)
            ? "数据库编号应为 0–65535 的整数"
            : null,
      user: k === "redis" || k === "mongodb" ? null : user().trim() ? null : "请输入用户名",
      sshHost: tm === "ssh" && !sshHost().trim() ? "请输入 SSH 跳板机地址" : null,
      sshPort: tm === "ssh" && !validPort(sshPort()) ? "SSH 端口应为 1–65535" : null,
      sshUser: tm === "ssh" && !sshUser().trim() ? "请输入 SSH 用户名" : null,
      cfHostname:
        tm === "cloudflared" && (!cfHostname().trim() || /[\s/:@]/.test(cfHostname().trim()))
          ? "请输入 Cloudflare Access 域名（如 redis.example.com）"
          : null,
    };
  });
  const valid = computed(() => Object.values(errors()).every((e) => e === null));
  const shown = (key: keyof ReturnType<typeof errors>) => (touched() ? errors()[key] : null);
  const suggestedName = () => {
    const cfHost = tunnelMode() === "cloudflared" ? cfHostname().trim() : "";
    if (kind() === "redis") return cfHost ? `Redis ${cfHost}` : `Redis ${host().trim() || "localhost"}:${port().trim() || "6379"}`;
    if (kind() === "mongodb") {
      if (cfHost) return `MongoDB ${cfHost}`;
      if (mongoSrv()) return `MongoDB ${host().trim() || "cluster"}`;
      return `MongoDB ${host().trim() || "localhost"}:${port().trim() || "27017"}`;
    }
    if (kind() !== "sqlite") return `${user().trim() || "user"}@${cfHost || host().trim() || "host"}`;
    const p = filePath().trim();
    return !p ? "SQLite" : p === ":memory:" ? "SQLite 内存库" : (p.split(/[\\/]/).filter(Boolean).pop() ?? "SQLite");
  };

  const config = (): ConnectionConfig => {
    const k = kind();
    if (k === "sqlite") return { kind: "sqlite", path: filePath().trim(), readOnly: readOnly() };
    const effectiveHost = host().trim() || (tunnelMode() === "cloudflared" ? cfHostname().trim() : "") || "localhost";
    const effectivePort = validPort(port()) ? Number(port()) : Number(DEFAULT_PORTS[k]);
    if (k === "redis") {
      const dbNum = database().trim() ? Number(database().trim()) : 0;
      const u = user().trim();
      return {
        kind: "redis",
        host: effectiveHost,
        port: effectivePort,
        database: Number.isInteger(dbNum) && dbNum >= 0 ? dbNum : 0,
        ...(u ? { user: u } : {}),
        ...(sslMode() === "disable" ? {} : { sslMode: sslMode() }),
      };
    }
    if (k === "mongodb") {
      const db = database().trim();
      const authSrc = authSource().trim();
      const u = user().trim();
      return {
        kind: "mongodb",
        host: effectiveHost,
        port: effectivePort,
        ...(db ? { database: db } : {}),
        ...(authSrc ? { authSource: authSrc } : {}),
        ...(u ? { user: u } : {}),
        ...(sslMode() === "disable" ? {} : { sslMode: sslMode() }),
        ...(mongoSrv() ? { srv: true } : {}),
        ...(mongoDirect() ? { directConnection: true } : {}),
      };
    }
    const base = { host: effectiveHost, port: effectivePort, user: user().trim(), ...(sslMode() === "disable" ? {} : { sslMode: sslMode() }) };
    if (k === "postgres") return { kind: "postgres", ...base, database: database().trim() };
    if (k === "mysql") return { kind: "mysql", ...base, database: database().trim() || null };
    if (k === "mssql") return { kind: "mssql", ...base, database: database().trim() };
    return { kind: "oracle", ...base, serviceName: serviceName().trim(), connectBy: connectBy() };
  };

  const tunnel = (): SshTunnelConfig | undefined => {
    if (kind() === "sqlite") return undefined;
    const tm = tunnelMode();
    if (tm === "none") return undefined;
    if (tm === "cloudflared") {
      const tokenId = cfServiceTokenId().trim();
      const bin = cfBinPath().trim();
      return {
        enabled: true,
        kind: "cloudflared",
        host: "",
        port: 0,
        user: "",
        auth: "key",
        cfHostname: cfHostname().trim(),
        ...(tokenId ? { cfServiceTokenId: tokenId } : {}),
        ...(bin ? { cfBinPath: bin } : {}),
      };
    }
    return {
      enabled: true,
      kind: "ssh",
      host: sshHost().trim(),
      port: Number(sshPort()),
      user: sshUser().trim(),
      auth: sshAuth(),
      ...(sshAuth() === "key" && sshKeyPath().trim() ? { keyPath: sshKeyPath().trim() } : {}),
    };
  };

  async function runTest() {
    touched.set(true);
    if (!valid()) return;
    test.set({ kind: "testing" });
    try {
      requireDriver(kind());
      const savedId = props.editing?.id ?? null;
      const pwd = kind() === "sqlite" ? null : password() ? password() : savedId ? null : kind() === "mysql" || kind() === "redis" || kind() === "mongodb" ? "" : null;
      const sshPwd = sshPassword() ? sshPassword() : null;
      const summary = await native.testConnection(config(), pwd, tunnel(), sshPwd, savedId);
      test.set({ kind: "ok", text: summary.serverVersion ?? "连接成功" });
    } catch (error) {
      test.set({ kind: "error", text: error instanceof NativeError ? describeError(error.error) : error instanceof Error ? error.message : String(error) });
    }
  }

  async function save() {
    touched.set(true);
    if (!valid() || saving()) return;
    saving.set(true);
    saveError.set(null);
    try {
      const nextConfig = config(), nextTunnel = tunnel();
      const reconnects =
        props.editing &&
        (JSON.stringify(props.editing.config) !== JSON.stringify(nextConfig) ||
          JSON.stringify(props.editing.tunnel ?? null) !== JSON.stringify(nextTunnel ?? null));
      if (reconnects && !(await endTransactionAsking([props.editing!.id], "修改连接"))) return;
      const env = environment() === "none" ? undefined : (environment() as ConnectionEnvironment);
      const grp = group().trim() || undefined;
      const id = await saveConnection({
        id: props.editing?.id,
        name: name().trim() || suggestedName(),
        config: nextConfig,
        ...(env ? { environment: env } : {}),
        ...(grp ? { group: grp } : {}),
        ...(readOnly() ? { readOnly: true } : {}),
        ...(nextTunnel ? { tunnel: nextTunnel } : {}),
      });
      if (nextConfig.kind === "sqlite") {
        if (props.editing) await vault.deletePassword(id).catch(() => null);
      } else if (!remember()) {
        await vault.deletePassword(id);
      } else if (password() || (!props.editing && nextConfig.kind === "mysql")) {
        await vault.setPassword(id, password());
        await closeSession(id);
      }
      if (nextTunnel) {
        if (sshPassword()) {
          await vault.setPassword(`ssh:${id}`, sshPassword());
          await closeSession(id);
        }
      } else if (props.editing?.tunnel?.enabled) {
        await vault.deletePassword(`ssh:${id}`).catch(() => null);
      }
      props.onClose();
    } catch (error) {
      saveError.set(`保存失败：${errorText(error)}`);
    } finally {
      saving.set(false);
    }
  }

  effect(() => {
    if (settingsOpen()) return;
    return keymap.bind({ "mod+enter": () => void save(), escape: props.onClose }, { when: "always" });
  });
  const title = props.editing ? "编辑连接" : "新建连接";
  const testNotice = () => {
    const s = test();
    return s.kind === "testing" ? "正在测试连接…" : s.kind === "ok" ? `连接成功 · ${s.text}` : s.kind === "error" ? s.text : "";
  };

  // Only show installed drivers (preserving canonical order), plus the active kind when editing or pasting an uninstalled URI.
  const visibleKinds = computed<DatabaseKind[]>(() => {
    const active = kind();
    if (props.editing) return [active];
    const installed = ALL_KINDS.filter((k) => drivers().includes(k));
    if (!installed.length) return [active];
    return installed.includes(active) ? installed : ALL_KINDS.filter((k) => k === active || installed.includes(k));
  });

  // If the user installs a driver while this dialog is open on an uninstalled default, snap to it automatically.
  effect(() => {
    if (props.editing) return;
    const installed = ALL_KINDS.filter((k) => drivers().includes(k));
    if (installed.length && !installed.includes(kind()) && !uriText().trim()) {
      selectKind(installed[0]);
    }
  });

  return (
    <Panel
      label={title}
      icon="database"
      title={title}
      subtitle={`${KIND_LABELS[kind()]} 数据库`}
      width="lg"
      onClose={props.onClose}
      footerStart={
        <Button label={test().kind === "testing" ? "测试中…" : "测试连接"} accessibilityLabel="测试连接" icon="play" variant="ghost" loading={test().kind === "testing"} onPress={runTest} />
      }
      footer={
        <>
          <Button label="取消" onPress={props.onClose} />
          <Button label={saving() ? "保存中…" : "保存"} accessibilityLabel="保存" variant="primary" loading={saving()} disabled={touched() && !valid()} onPress={() => void save()} />
        </>
      }
    >
      <Scroll class="max-h-[380px] shrink min-h-0">
        <View class="gap-3 px-5 pt-1 pb-4">
          {!props.editing ? (
            <Row
              label="快捷 URI"
              error={uriFeedback() && !uriFeedback()!.ok ? uriFeedback()!.text : null}
              hint={uriFeedback()?.ok ? uriFeedback()!.text : "可选：粘贴 postgres://、mysql://、oracle://、mssql://、sqlite://、redis:// 或 mongodb:// 一键拆填下方字段"}
            >
              <View class="flex-row items-center gap-2">
                <View class="flex-1">
                  <TextField
                    label="连接 URI"
                    mono
                    size="sm"
                    placeholder="postgres://user:pass@host:5432/dbname?sslmode=require"
                    value={uriText()}
                    onChange={(v) => {
                      uriText.set(v);
                      if (uriFeedback()) uriFeedback.set(null);
                    }}
                    onSubmit={applyUri}
                  />
                </View>
                <Button label="解析填充" variant="secondary" size="sm" disabled={!uriText().trim()} onPress={applyUri} />
              </View>
            </Row>
          ) : null}
          {!drivers().includes(kind()) ? (
            <View class="flex-row items-center gap-2">
              <View class="flex-1"><Notice tone="neutral" text={`本机还没有安装 ${KIND_LABELS[kind()]} 驱动，请前往 设置 → 驱动 安装。`} /></View>
              <Button label="打开设置" variant="secondary" size="sm" onPress={() => settingsOpen.set(true)} />
            </View>
          ) : null}
          <Row
            label="类型"
            hint={
              props.editing
                ? null
                : drivers().length < ALL_KINDS.length
                  ? "仅显示已安装的驱动；如需其他数据库请在 设置 → 驱动 中安装"
                  : null
            }
          >
            <View class="flex-row items-center gap-2 min-w-0">
              {visibleKinds().length > 5 ? (
                <View class="flex-1 min-w-0">
                  <SelectField
                    label="数据库类型"
                    value={kind()}
                    items={visibleKinds().map((k) => ({ value: k, title: KIND_LABELS[k] }))}
                    onChange={(v) => selectKind(v as DatabaseKind)}
                  />
                </View>
              ) : (
                <Segmented
                  label="数据库类型"
                  inline
                  value={kind()}
                  options={visibleKinds().map((k) => ({
                    value: k,
                    label: KIND_LABELS[k],
                    disabled: !!props.editing && k !== kind(),
                  }))}
                  onChange={selectKind}
                />
              )}
              {!props.editing && drivers().length < ALL_KINDS.length && drivers().includes(kind()) ? (
                <Button label="安装更多…" variant="ghost" size="sm" onPress={() => settingsOpen.set(true)} />
              ) : null}
            </View>
          </Row>

          {kind() === "sqlite" ? (
            <Row label="数据库文件" error={shown("path")} hint="本地 SQLite 文件路径，或填写 :memory: 使用内存库">
              <View class="gap-1.5">
                <TextField label="数据库文件" value={filePath()} placeholder="/path/to/data.db" invalid={!!shown("path")} autoFocus onChange={(v) => filePath.set(v)} />
                <View class="flex-row items-center gap-1.5">
                  <Button label="选择已有文件…" size="sm" variant="secondary" onPress={() => pickInto(files.pickSqlite, filePath, "选择文件")} />
                  <Button label="新建数据库文件…" size="sm" variant="ghost" onPress={() => pickInto(files.createSqlite, filePath, "新建文件")} />
                </View>
              </View>
            </Row>
          ) : (
            <>
              <HostPortRow
                label="主机"
                hostLabel="主机"
                portLabel="端口"
                host={host()}
                port={port()}
                hostPlaceholder="localhost"
                portPlaceholder={DEFAULT_PORTS[kind() as Exclude<DatabaseKind, "sqlite">]}
                hostError={shown("host")}
                portError={shown("port")}
                autoFocus
                onHost={(v) => host.set(v)}
                onPort={(v) => port.set(v)}
              />
              {kind() === "oracle" ? (
                <>
                  <Row label="连接方式">
                    <Segmented label="连接方式" value={connectBy()} options={[{ value: "serviceName", label: "服务名" }, { value: "sid", label: "SID" }]} onChange={(v) => connectBy.set(v)} />
                  </Row>
                  <Row label={connectBy() === "sid" ? "SID" : "服务名"} error={shown("serviceName")} hint={connectBy() === "sid" ? "旧式实例标识，如 orcl" : "如 ORCLPDB1、FREEPDB1"}>
                    <TextField label={connectBy() === "sid" ? "SID" : "服务名"} value={serviceName()} placeholder={connectBy() === "sid" ? "orcl" : "ORCLPDB1"} invalid={!!shown("serviceName")} onChange={(v) => serviceName.set(v)} />
                  </Row>
                </>
              ) : null}
              {kind() === "postgres" ? (
                <Row label="数据库" error={shown("database")} hint="如 postgres">
                  <TextField label="数据库" value={database()} placeholder="postgres" invalid={!!shown("database")} onChange={(v) => database.set(v)} />
                </Row>
              ) : null}
              {kind() === "mysql" ? (
                <Row label="默认库" hint="可选；留空则连接后列出所有有权限的库">
                  <TextField label="默认库" value={database()} placeholder="可留空" onChange={(v) => database.set(v)} />
                </Row>
              ) : null}
              {kind() === "mssql" ? (
                <Row label="数据库" hint="如 master 或业务库名；留空则使用登录默认库（支持主机填写 host\\INSTANCE）">
                  <TextField label="数据库" value={database()} placeholder="master" onChange={(v) => database.set(v)} />
                </Row>
              ) : null}
              {kind() === "redis" ? (
                <Row label="默认库编号" error={shown("database")} hint="逻辑库编号（0–15，默认 0）；连接后可自由切换其他库">
                  <TextField label="默认库编号" mono value={database()} placeholder="0" invalid={!!shown("database")} onChange={(v) => database.set(v)} />
                </Row>
              ) : null}
              {kind() === "mongodb" ? (
                <>
                  <Row label="默认库" hint="可选；留空则连接后列出所有有权限的数据库">
                    <TextField label="默认库" value={database()} placeholder="可留空" onChange={(v) => database.set(v)} />
                  </Row>
                  <Row label="认证库" hint="authSource（如 admin）；填写用户名密码且未指定时默认使用默认库或 admin">
                    <TextField label="认证库" value={authSource()} placeholder="admin" onChange={(v) => authSource.set(v)} />
                  </Row>
                  <Row label="" hint="连接 MongoDB Atlas 等 SRV 集群时勾选（使用 mongodb+srv:// 且默认开启 TLS）">
                    <CheckField label="使用 SRV 集群记录（mongodb+srv://）" checked={mongoSrv()} onChange={(on) => { mongoSrv.set(on); if (on && sslMode() === "disable") sslMode.set("require"); }} />
                  </Row>
                  {!mongoSrv() ? (
                    <Row label="" hint="单节点容器、端口映射或副本集直连时建议勾选（SSH / Cloudflare 隧道会自动启用）">
                      <CheckField label="直连单节点（directConnection）" checked={mongoDirect()} onChange={(on) => mongoDirect.set(on)} />
                    </Row>
                  ) : null}
                </>
              ) : null}
              <Row label="SSL / TLS" hint="连接云数据库或公网实例时建议开启强制加密">
                <Segmented label="SSL 模式" value={sslMode()} options={[{ value: "disable", label: "关闭" }, { value: "prefer", label: "优先加密" }, { value: "require", label: "强制加密" }]} onChange={(v) => sslMode.set(v)} />
              </Row>
            </>
          )}
        </View>
        <Divider />

        <View class="gap-3 px-5 py-4">
          {kind() !== "sqlite" ? (
            <>
              <Row
                label="用户名"
                error={shown("user")}
                hint={
                  kind() === "redis"
                    ? "可选：仅 Redis 6+ 启用 ACL 用户名时填写，普通密码认证请留空"
                    : kind() === "mongodb"
                      ? "可选：无认证的本机 MongoDB 可留空"
                      : undefined
                }
              >
                <TextField label="用户名" value={user()} placeholder={kind() === "redis" ? "可选（ACL 用户名）" : kind() === "mongodb" ? "可选" : undefined} invalid={!!shown("user")} onChange={(v) => user.set(v)} />
              </Row>
              <Row label="密码" hint={remember() ? (saved() ? "已保存密码；留空则沿用已保存密码（测试连接同样生效）" : kind() === "redis" || kind() === "mongodb" ? "无密码的本机实例可留空；填写后将加密保存在本机" : "加密保存在本机的 Docklet 数据文件中") : "不保存：每次连接时询问"}>
                <PasswordField label="密码" value={password()} placeholder={saved() && remember() ? "••••••••（已保存）" : undefined} onChange={(v) => password.set(v)} />
              </Row>
              <Row label=""><CheckField label="记住密码" checked={remember()} onChange={(on) => remember.set(on)} /></Row>
            </>
          ) : null}
          <Row label="连接名称" hint="显示在左侧列表中，可留空">
            <TextField label="连接名称" value={name()} placeholder={suggestedName()} onChange={(v) => name.set(v)} />
          </Row>
          <Row label="所属分组" hint="可选：按项目或业务线归类（如「资产系统」「电商」），侧边栏支持一键按分组筛选">
            <View class="gap-1.5">
              <TextField label="连接分组" value={group()} placeholder="未分组（留空）" onChange={(v) => group.set(v)} />
              {connectionGroups().length > 0 ? (
                <View class="flex-row flex-wrap items-center gap-1">
                  {connectionGroups().map((g) => (
                    <Button label={g} size="sm" variant={group().trim() === g ? "primary" : "ghost"} onPress={() => group.set(g)} />
                  ))}
                </View>
              ) : null}
            </View>
          </Row>
          <Row label="环境标签" hint="标记为「生产」时界面会红色高亮，且每次写入都会弹窗确认">
            <Segmented
              label="环境标签"
              value={environment()}
              options={[{ value: "none", label: "未标记" }, { value: "dev", label: "开发" }, { value: "test", label: "测试" }, { value: "staging", label: "预发" }, { value: "prod", label: "生产" }]}
              onChange={(v) => environment.set(v)}
            />
          </Row>
          <Row label=""><CheckField label="只读保护（禁止任何写入、导入和修改表结构）" checked={readOnly()} onChange={(on) => readOnly.set(on)} /></Row>
        </View>

        {kind() !== "sqlite" ? (
          <>
            <Divider />
            <View class="gap-3 px-5 py-4">
              <Row
                label="网络隧道"
                hint={
                  tunnelMode() === "cloudflared"
                    ? "连接时自动运行 cloudflared access tcp 并分配随机本地端口，断线或退出时自动清理，无需在终端手动开启"
                    : tunnelMode() === "ssh"
                      ? "通过跳板机转发端口连接内网数据库（依赖本机 OpenSSH）"
                      : "可选：通过 SSH 跳板机或 Cloudflare Access TCP 隧道连接内网数据库"
                }
              >
                <Segmented<TunnelMode>
                  label="网络隧道类型"
                  value={tunnelMode()}
                  options={[
                    { value: "none", label: "不使用" },
                    { value: "ssh", label: "SSH 跳板机" },
                    { value: "cloudflared", label: "Cloudflare Access" },
                  ]}
                  onChange={(v) => tunnelMode.set(v)}
                />
              </Row>
              {tunnelMode() === "ssh" ? (
                <>
                  <HostPortRow
                    label="跳板机"
                    hostLabel="SSH 主机"
                    portLabel="SSH 端口"
                    host={sshHost()}
                    port={sshPort()}
                    hostPlaceholder="bastion.example.com"
                    portPlaceholder="22"
                    hostError={shown("sshHost")}
                    portError={shown("sshPort")}
                    onHost={(v) => sshHost.set(v)}
                    onPort={(v) => sshPort.set(v)}
                  />
                  <Row label="SSH 用户" error={shown("sshUser")}>
                    <TextField label="SSH 用户名" value={sshUser()} placeholder="ubuntu" invalid={!!shown("sshUser")} onChange={(v) => sshUser.set(v)} />
                  </Row>
                  <Row label="认证方式">
                    <Segmented label="SSH 认证方式" value={sshAuth()} options={[{ value: "key", label: "私钥文件" }, { value: "password", label: "密码" }]} onChange={(v) => sshAuth.set(v)} />
                  </Row>
                  {sshAuth() === "key" ? (
                    <Row label="私钥路径" hint="留空则使用默认 ~/.ssh 私钥或 ssh-agent">
                      <View class="flex-row items-center gap-1.5">
                        <View class="flex-1"><TextField label="SSH 私钥路径" mono value={sshKeyPath()} placeholder="~/.ssh/id_ed25519" onChange={(v) => sshKeyPath.set(v)} /></View>
                        <Button label="选择私钥…" variant="secondary" onPress={() => pickInto(files.pickSshKey, sshKeyPath, "选择私钥")} />
                      </View>
                    </Row>
                  ) : null}
                  <Row
                    label={sshAuth() === "key" ? "私钥口令" : "SSH 密码"}
                    hint={sshSaved() ? "已加密保存；留空则沿用已保存密码" : sshAuth() === "key" ? "无口令私钥可留空" : "加密保存在本机 Docklet 数据文件中"}
                  >
                    <PasswordField label={sshAuth() === "key" ? "SSH 私钥口令" : "SSH 密码"} value={sshPassword()} placeholder={sshSaved() ? "••••••••（已保存）" : undefined} onChange={(v) => sshPassword.set(v)} />
                  </Row>
                </>
              ) : null}
              {tunnelMode() === "cloudflared" ? (
                <>
                  <Row
                    label="CF 域名"
                    error={shown("cfHostname")}
                    hint="填写 Cloudflare Access 域名（如 redis.sliverkeigo.fun），也可直接粘贴整条 cloudflared access tcp 命令自动提取"
                  >
                    <TextField
                      label="Cloudflare Access 域名"
                      mono
                      value={cfHostname()}
                      placeholder="redis.sliverkeigo.fun"
                      invalid={!!shown("cfHostname")}
                      onChange={(v) => cfHostname.set(extractCloudflaredHostname(v))}
                    />
                  </Row>
                  <Row label="Token ID" hint="可选：使用 Cloudflare Service Token 免浏览器登录时填写（CF-Access-Client-Id）">
                    <TextField label="Cloudflare Service Token ID" mono value={cfServiceTokenId()} placeholder="可留空（使用浏览器 SSO 登录）" onChange={(v) => cfServiceTokenId.set(v)} />
                  </Row>
                  <Row
                    label="Token 密钥"
                    hint={sshSaved() ? "已加密保存；留空则沿用已保存密钥" : "可选：CF-Access-Client-Secret，加密保存在本机 Docklet 数据文件中"}
                  >
                    <PasswordField label="Cloudflare Service Token 密钥" value={sshPassword()} placeholder={sshSaved() ? "••••••••（已保存）" : "可留空"} onChange={(v) => sshPassword.set(v)} />
                  </Row>
                  <Row label="程序路径" hint="可选：留空时自动检测 PATH 与 Homebrew 路径（如 /opt/homebrew/bin/cloudflared）">
                    <TextField label="cloudflared 可执行文件路径" mono value={cfBinPath()} placeholder="自动检测 cloudflared" onChange={(v) => cfBinPath.set(v)} />
                  </Row>
                </>
              ) : null}
            </View>
          </>
        ) : null}

      </Scroll>
      {saveError() || test().kind !== "idle" ? (
        <View class="gap-2 px-5 py-3 border-t border-border bg-popover shrink-0">
          {saveError() ? <Notice tone="danger" text={saveError()!} /> : null}
          {test().kind !== "idle" ? (
            <Notice tone={test().kind === "ok" ? "success" : test().kind === "error" ? "danger" : "neutral"} text={testNotice()} />
          ) : null}
        </View>
      ) : null}
    </Panel>
  );
}
