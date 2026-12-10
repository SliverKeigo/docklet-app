// Add or edit a connection, laid out as a macOS form: labels right-aligned on
// the left, controls on the right, in the order a user fills them in (where
// the database is, how to name it, who signs in, and last what to call it).
// The connection and, when 记住密码 is on, its password are saved in the
// local docklet.db by the native bridge.
import { computed, keymap, Scroll, signal, Text, View } from "nsh";
import { Button } from "../ui/Button";
import { Notice, Panel } from "../ui/surface";
import { CheckField, Divider, Row, Segmented, TextField } from "../ui/form";
import type { ConnectionEnvironment, SavedConnection, SshTunnelConfig } from "../types/app";
import { KIND_LABELS } from "../types/app";
import type { ConnectionConfig, DatabaseKind, OracleConnectBy, SslMode } from "../types/database";
import { describeError, files, native, NativeError, vault } from "../state/native";
import { endTransactionAsking } from "../state/commands";
import { closeSession, errorText, requireDriver } from "../state/live";
import { driverRevision, saveConnection, settingsOpen } from "../state/store";

type TestState = { kind: "idle" } | { kind: "testing" } | { kind: "ok"; text: string } | { kind: "error"; text: string };
type EnvChoice = "none" | ConnectionEnvironment;

const DEFAULT_PORTS: Record<Exclude<DatabaseKind, "sqlite">, string> = {
  oracle: "1521",
  postgres: "5432",
  mysql: "3306",
};

export function ConnectionDialog(props: { editing: SavedConnection | null; onClose: () => void }) {
  const initialConfig = props.editing?.config ?? null;
  const initialTunnel = props.editing?.tunnel ?? null;
  // Read again when drivers change in the settings opened from here.
  const drivers = computed(() => {
    driverRevision();
    try {
      return native.health().drivers;
    } catch {
      return [] as DatabaseKind[];
    }
  });

  const kind = signal<DatabaseKind>(initialConfig?.kind ?? "oracle");
  const name = signal(props.editing?.name ?? "");
  const host = signal(initialConfig && initialConfig.kind !== "sqlite" ? initialConfig.host : "localhost");
  const port = signal(
    initialConfig && initialConfig.kind !== "sqlite" ? String(initialConfig.port) : DEFAULT_PORTS.oracle,
  );
  const connectBy = signal<OracleConnectBy>(initialConfig?.kind === "oracle" ? (initialConfig.connectBy ?? "serviceName") : "serviceName");
  const serviceName = signal(initialConfig?.kind === "oracle" ? initialConfig.serviceName : "");
  const database = signal(
    initialConfig?.kind === "postgres"
      ? initialConfig.database
      : initialConfig?.kind === "mysql"
        ? (initialConfig.database ?? "")
        : "postgres",
  );
  const sslMode = signal<SslMode>(
    initialConfig && initialConfig.kind !== "sqlite" ? (initialConfig.sslMode ?? "disable") : "disable",
  );
  const user = signal(initialConfig && initialConfig.kind !== "sqlite" ? initialConfig.user : "");
  const filePath = signal(initialConfig?.kind === "sqlite" ? initialConfig.path : "");
  const readOnly = signal(
    Boolean(props.editing?.readOnly) || (initialConfig?.kind === "sqlite" && Boolean(initialConfig.readOnly)),
  );
  const environment = signal<EnvChoice>(props.editing?.environment ?? "none");
  const password = signal("");
  const remember = signal(true);

  // Optional SSH bastion tunnel (network databases only).
  const sshEnabled = signal(Boolean(initialTunnel?.enabled));
  const sshHost = signal(initialTunnel?.host ?? "");
  const sshPort = signal(String(initialTunnel?.port ?? 22));
  const sshUser = signal(initialTunnel?.user ?? "");
  const sshAuth = signal<"key" | "password">(initialTunnel?.auth ?? "key");
  const sshKeyPath = signal(initialTunnel?.keyPath ?? "");
  const sshPassword = signal("");
  const sshSaved = signal(false);

  // Whether this connection's password is already saved: then an empty field keeps it.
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
  // Errors show once the user tried to save or test, not while typing the first time.
  const touched = signal(false);

  function selectKind(next: DatabaseKind) {
    if (next === kind()) return;
    const prev = kind();
    kind.set(next);
    test.set({ kind: "idle" });
    if (next !== "sqlite") {
      const currentPort = port().trim();
      const prevDefault = prev !== "sqlite" ? DEFAULT_PORTS[prev] : "";
      if (!currentPort || currentPort === prevDefault) port.set(DEFAULT_PORTS[next]);
      if (next === "postgres" && !database().trim()) database.set("postgres");
      if (next === "mysql" && database().trim() === "postgres") database.set("");
    }
  }

  const errors = computed(() => {
    const k = kind();
    if (k === "sqlite") {
      return {
        host: null,
        port: null,
        serviceName: null,
        database: null,
        user: null,
        path: filePath().trim() ? null : "请输入数据库文件路径",
        sshHost: null,
        sshPort: null,
        sshUser: null,
      };
    }
    const portNumber = Number(port());
    const sshPortNumber = Number(sshPort());
    return {
      host: host().trim() ? null : "请输入主机地址",
      port: Number.isInteger(portNumber) && portNumber > 0 && portNumber < 65536 ? null : "端口应为 1–65535",
      serviceName: k === "oracle" && !serviceName().trim() ? (connectBy() === "sid" ? "请输入 SID" : "请输入服务名") : null,
      database: k === "postgres" && !database().trim() ? "请输入数据库名" : null,
      user: user().trim() ? null : "请输入用户名",
      path: null,
      sshHost: sshEnabled() && !sshHost().trim() ? "请输入 SSH 跳板机地址" : null,
      sshPort: sshEnabled() && (!Number.isInteger(sshPortNumber) || sshPortNumber <= 0 || sshPortNumber >= 65536) ? "SSH 端口应为 1–65535" : null,
      sshUser: sshEnabled() && !sshUser().trim() ? "请输入 SSH 用户名" : null,
    };
  });
  const valid = computed(() => Object.values(errors()).every((e) => e === null));
  const shown = (key: keyof ReturnType<typeof errors>) => (touched() ? errors()[key] : null);
  const suggestedName = () => {
    if (kind() === "sqlite") {
      const p = filePath().trim();
      if (!p) return "SQLite";
      if (p === ":memory:") return "SQLite 内存库";
      return p.split(/[\\/]/).filter(Boolean).pop() ?? "SQLite";
    }
    return `${user().trim() || "user"}@${host().trim() || "host"}`;
  };

  const sslOrUndefined = (): { sslMode?: SslMode } => (sslMode() === "disable" ? {} : { sslMode: sslMode() });

  const config = (): ConnectionConfig => {
    const k = kind();
    if (k === "sqlite") {
      return {
        kind: "sqlite",
        path: filePath().trim(),
        readOnly: readOnly(),
      };
    }
    if (k === "postgres") {
      return {
        kind: "postgres",
        host: host().trim(),
        port: Number(port()),
        database: database().trim(),
        user: user().trim(),
        ...sslOrUndefined(),
      };
    }
    if (k === "mysql") {
      return {
        kind: "mysql",
        host: host().trim(),
        port: Number(port()),
        database: database().trim() || null,
        user: user().trim(),
        ...sslOrUndefined(),
      };
    }
    return {
      kind: "oracle",
      host: host().trim(),
      port: Number(port()),
      serviceName: serviceName().trim(),
      connectBy: connectBy(),
      user: user().trim(),
      ...sslOrUndefined(),
    };
  };

  const tunnel = (): SshTunnelConfig | undefined => {
    if (kind() === "sqlite" || !sshEnabled()) return undefined;
    return {
      enabled: true,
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
      const pwd = kind() === "sqlite" ? null : password() || (kind() === "mysql" ? "" : null);
      const summary = await native.testConnection(config(), pwd, tunnel(), sshPassword() || null);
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
      // Another host, tunnel or user ends the open session: its uncommitted changes are asked about first.
      const nextConfig = config();
      const nextTunnel = tunnel();
      const reconnects =
        props.editing &&
        (JSON.stringify(props.editing.config) !== JSON.stringify(nextConfig) ||
          JSON.stringify(props.editing.tunnel ?? null) !== JSON.stringify(nextTunnel ?? null));
      if (reconnects && !(await endTransactionAsking([props.editing!.id], "修改连接"))) return;
      const envChoice = environment();
      const env = envChoice === "none" ? undefined : envChoice;
      const id = await saveConnection({
        id: props.editing?.id,
        name: name().trim() || suggestedName(),
        config: nextConfig,
        ...(env ? { environment: env } : {}),
        ...(readOnly() ? { readOnly: true } : {}),
        ...(nextTunnel ? { tunnel: nextTunnel } : {}),
      });
      if (nextConfig.kind === "sqlite") {
        if (props.editing) await vault.deletePassword(id).catch(() => null);
      } else if (!remember()) {
        await vault.deletePassword(id);
      } else if (password() || (!props.editing && nextConfig.kind === "mysql")) {
        await vault.setPassword(id, password());
        // A new password: the open session (if any) was made with the old one.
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

  keymap.bind({ enter: () => void save(), escape: props.onClose }, { when: "always" });

  return (
    <Panel
      label={props.editing ? "编辑连接" : "新建连接"}
      icon="database"
      title={props.editing ? "编辑连接" : "新建连接"}
      subtitle={`${KIND_LABELS[kind()]} 数据库`}
      width="lg"
      onClose={props.onClose}
      footerStart={
        <Button
          label={test().kind === "testing" ? "测试中…" : "测试连接"}
          accessibilityLabel="测试连接"
          icon="play"
          variant="ghost"
          loading={test().kind === "testing"}
          onPress={runTest}
        />
      }
      footer={
        <>
          <Button label="取消" onPress={props.onClose} />
          <Button
            label={saving() ? "保存中…" : "保存"}
            accessibilityLabel="保存"
            variant="primary"
            loading={saving()}
            disabled={touched() && !valid()}
            onPress={() => void save()}
          />
        </>
      }
    >
      <Scroll class="max-h-[540px]">
        <View class="gap-3 px-5 pt-1 pb-4">
          {!drivers().includes(kind()) ? (
            <View class="flex-row items-center gap-2">
              <View class="flex-1">
                <Notice tone="neutral" text={`本机还没有安装 ${KIND_LABELS[kind()]} 驱动，请前往 设置 → 驱动 安装。`} />
              </View>
              <Button label="打开设置" variant="secondary" size="sm" onPress={() => settingsOpen.set(true)} />
            </View>
          ) : null}
          <Row label="类型" hint={drivers().length < 4 ? "未安装驱动的数据库不能选；驱动可在 设置 → 驱动 中管理" : null}>
            <Segmented
              label="数据库类型"
              value={kind()}
              options={(["oracle", "postgres", "mysql", "sqlite"] as DatabaseKind[]).map((k) => ({
                value: k,
                label: KIND_LABELS[k],
                disabled: (!!props.editing && k !== kind()) || (!drivers().includes(k) && k !== kind()),
              }))}
              onChange={(k) => selectKind(k)}
            />
          </Row>

          {kind() === "sqlite" ? (
            <Row label="数据库文件" error={shown("path")} hint="本地 SQLite 文件路径，或填写 :memory: 使用内存库">
              <View class="gap-1.5">
                <TextField
                  label="数据库文件"
                  value={filePath()}
                  placeholder="/path/to/data.db"
                  invalid={!!shown("path")}
                  autoFocus
                  onChange={(v) => filePath.set(v)}
                />
                <View class="flex-row items-center gap-1.5">
                  <Button
                    label="选择已有文件…"
                    size="sm"
                    variant="secondary"
                    onPress={() =>
                      void files.pickSqlite().then(
                        (picked) => picked && filePath.set(picked.path),
                        (error) => saveError.set(`选择文件失败：${errorText(error)}`),
                      )
                    }
                  />
                  <Button
                    label="新建数据库文件…"
                    size="sm"
                    variant="ghost"
                    onPress={() =>
                      void files.createSqlite().then(
                        (picked) => picked && filePath.set(picked.path),
                        (error) => saveError.set(`新建文件失败：${errorText(error)}`),
                      )
                    }
                  />
                </View>
              </View>
            </Row>
          ) : (
            <>
              <Row label="主机" error={shown("host") ?? shown("port")}>
                <View class="flex-row items-center gap-2">
                  <View class="flex-1">
                    <TextField label="主机" value={host()} placeholder="localhost" invalid={!!shown("host")} autoFocus onChange={(v) => host.set(v)} />
                  </View>
                  <Text class="text-ui text-muted-foreground">:</Text>
                  <View class="w-20">
                    <TextField
                      label="端口"
                      value={port()}
                      placeholder={DEFAULT_PORTS[kind() as Exclude<DatabaseKind, "sqlite">]}
                      invalid={!!shown("port")}
                      onChange={(v) => port.set(v)}
                    />
                  </View>
                </View>
              </Row>

              {kind() === "oracle" ? (
                <>
                  <Row label="连接方式">
                    <Segmented
                      label="连接方式"
                      value={connectBy()}
                      options={[
                        { value: "serviceName", label: "服务名" },
                        { value: "sid", label: "SID" },
                      ]}
                      onChange={(v) => connectBy.set(v)}
                    />
                  </Row>

                  <Row
                    label={connectBy() === "sid" ? "SID" : "服务名"}
                    error={shown("serviceName")}
                    hint={connectBy() === "sid" ? "旧式实例标识，如 orcl" : "如 ORCLPDB1、FREEPDB1"}
                  >
                    <TextField
                      label={connectBy() === "sid" ? "SID" : "服务名"}
                      value={serviceName()}
                      placeholder={connectBy() === "sid" ? "orcl" : "ORCLPDB1"}
                      invalid={!!shown("serviceName")}
                      onChange={(v) => serviceName.set(v)}
                    />
                  </Row>
                </>
              ) : null}

              {kind() === "postgres" ? (
                <Row label="数据库" error={shown("database")} hint="如 postgres">
                  <TextField
                    label="数据库"
                    value={database()}
                    placeholder="postgres"
                    invalid={!!shown("database")}
                    onChange={(v) => database.set(v)}
                  />
                </Row>
              ) : null}

              {kind() === "mysql" ? (
                <Row label="默认库" hint="可选；留空则连接后列出所有有权限的库">
                  <TextField
                    label="默认库"
                    value={database()}
                    placeholder="可留空"
                    onChange={(v) => database.set(v)}
                  />
                </Row>
              ) : null}

              <Row label="SSL / TLS" hint="连接云数据库或公网实例时建议开启强制加密">
                <Segmented
                  label="SSL 模式"
                  value={sslMode()}
                  options={[
                    { value: "disable", label: "关闭" },
                    { value: "prefer", label: "优先加密" },
                    { value: "require", label: "强制加密" },
                  ]}
                  onChange={(v) => sslMode.set(v)}
                />
              </Row>
            </>
          )}
        </View>
        <Divider />

        <View class="gap-3 px-5 py-4">
          {kind() !== "sqlite" ? (
            <>
              <Row label="用户名" error={shown("user")}>
                <TextField label="用户名" value={user()} invalid={!!shown("user")} onChange={(v) => user.set(v)} />
              </Row>
              <Row
                label="密码"
                hint={
                  remember()
                    ? saved()
                      ? "已保存密码；留空则保持不变"
                      : "加密保存在本机的 Docklet 数据文件中"
                    : "不保存：每次连接时询问"
                }
              >
                <TextField
                  label="密码"
                  value={password()}
                  placeholder={saved() && remember() ? "••••••••（已保存）" : undefined}
                  masked
                  onChange={(v) => password.set(v)}
                />
              </Row>
              <Row label="">
                <CheckField label="记住密码" checked={remember()} onChange={(on) => remember.set(on)} />
              </Row>
            </>
          ) : null}
          <Row label="连接名称" hint="显示在左侧列表中，可留空">
            <TextField label="连接名称" value={name()} placeholder={suggestedName()} onChange={(v) => name.set(v)} />
          </Row>
          <Row label="环境标签" hint="标记为「生产」时界面会红色高亮，且每次写入都会弹窗确认">
            <Segmented
              label="环境标签"
              value={environment()}
              options={[
                { value: "none", label: "未标记" },
                { value: "dev", label: "开发" },
                { value: "test", label: "测试" },
                { value: "staging", label: "预发" },
                { value: "prod", label: "生产" },
              ]}
              onChange={(v) => environment.set(v)}
            />
          </Row>
          <Row label="">
            <CheckField
              label="只读保护（禁止任何写入、导入和修改表结构）"
              checked={readOnly()}
              onChange={(on) => readOnly.set(on)}
            />
          </Row>
        </View>

        {kind() !== "sqlite" ? (
          <>
            <Divider />
            <View class="gap-3 px-5 py-4">
              <Row label="SSH 隧道" hint="通过跳板机转发端口连接内网数据库（依赖本机 OpenSSH）">
                <CheckField label="通过 SSH 跳板机连接" checked={sshEnabled()} onChange={(on) => sshEnabled.set(on)} />
              </Row>
              {sshEnabled() ? (
                <>
                  <Row label="跳板机" error={shown("sshHost") ?? shown("sshPort")}>
                    <View class="flex-row items-center gap-2">
                      <View class="flex-1">
                        <TextField label="SSH 主机" value={sshHost()} placeholder="bastion.example.com" invalid={!!shown("sshHost")} onChange={(v) => sshHost.set(v)} />
                      </View>
                      <Text class="text-ui text-muted-foreground">:</Text>
                      <View class="w-20">
                        <TextField label="SSH 端口" value={sshPort()} placeholder="22" invalid={!!shown("sshPort")} onChange={(v) => sshPort.set(v)} />
                      </View>
                    </View>
                  </Row>
                  <Row label="SSH 用户" error={shown("sshUser")}>
                    <TextField label="SSH 用户名" value={sshUser()} placeholder="ubuntu" invalid={!!shown("sshUser")} onChange={(v) => sshUser.set(v)} />
                  </Row>
                  <Row label="认证方式">
                    <Segmented
                      label="SSH 认证方式"
                      value={sshAuth()}
                      options={[
                        { value: "key", label: "私钥文件" },
                        { value: "password", label: "密码" },
                      ]}
                      onChange={(v) => sshAuth.set(v)}
                    />
                  </Row>
                  {sshAuth() === "key" ? (
                    <Row label="私钥路径" hint="留空则使用默认 ~/.ssh 私钥或 ssh-agent">
                      <View class="flex-row items-center gap-1.5">
                        <View class="flex-1">
                          <TextField label="SSH 私钥路径" mono value={sshKeyPath()} placeholder="~/.ssh/id_ed25519" onChange={(v) => sshKeyPath.set(v)} />
                        </View>
                        <Button
                          label="选择私钥…"
                          size="sm"
                          variant="secondary"
                          onPress={() =>
                            void files.pickSshKey().then(
                              (picked) => picked && sshKeyPath.set(picked.path),
                              (error) => saveError.set(`选择私钥失败：${errorText(error)}`),
                            )
                          }
                        />
                      </View>
                    </Row>
                  ) : null}
                  <Row
                    label={sshAuth() === "key" ? "私钥口令" : "SSH 密码"}
                    hint={sshSaved() ? "已加密保存；留空则保持不变" : sshAuth() === "key" ? "无口令私钥可留空" : "加密保存在本机 Docklet 数据文件中"}
                  >
                    <TextField
                      label={sshAuth() === "key" ? "SSH 私钥口令" : "SSH 密码"}
                      value={sshPassword()}
                      placeholder={sshSaved() ? "••••••••（已保存）" : undefined}
                      masked
                      onChange={(v) => sshPassword.set(v)}
                    />
                  </Row>
                </>
              ) : null}
            </View>
          </>
        ) : null}

        {saveError() ? (
          <View class="px-5 pb-4">
            <Notice tone="danger" text={saveError()!} />
          </View>
        ) : null}

        {test().kind !== "idle" ? (
          <View class="px-5 pb-4">
            <Notice
              tone={test().kind === "ok" ? "success" : test().kind === "error" ? "danger" : "neutral"}
              text={(() => {
                const state = test();
                if (state.kind === "testing") return "正在测试连接…";
                if (state.kind === "ok") return `连接成功 · ${state.text}`;
                if (state.kind === "error") return state.text;
                return "";
              })()}
            />
          </View>
        ) : null}
      </Scroll>
    </Panel>
  );
}
