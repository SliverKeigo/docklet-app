// Asked when a saved connection has no saved password, or the database
// refused the saved one. The password goes to the native bridge to connect
// and, when 记住密码 is on, into the local docklet.db.
import { keymap, signal, View } from "nsh";
import { errorText, openSession } from "../state/live";
import { vault } from "../state/native";
import { passwordPrompt, status } from "../state/store";
import type { SavedConnection } from "../types/app";
import { Button } from "../ui/Button";
import { CheckField, PasswordField, Row } from "../ui/form";
import { Panel } from "../ui/surface";

export function PasswordDialog(props: { connection: SavedConnection; message: string | null; done: (connected: boolean) => void }) {
  // Taken once: the props read `passwordPrompt`, which closing clears.
  const { connection, done } = props;
  const password = signal("");
  const remember = signal(true);
  const busy = signal(false);
  const message = signal<string | null>(props.message);
  const config = connection.config;
  const where =
    config.kind === "oracle"
      ? `${config.user}@${config.host}:${config.port}/${config.serviceName}`
      : config.kind === "postgres"
        ? `${config.user}@${config.host}:${config.port}/${config.database}`
        : config.kind === "mysql" || config.kind === "mssql"
          ? `${config.user}@${config.host}:${config.port}${config.database ? `/${config.database}` : ""}`
          : config.kind === "redis"
            ? `${config.user ? `${config.user}@` : ""}${config.host}:${config.port}/db${config.database ?? 0}`
            : config.kind === "mongodb"
              ? `${config.user ? `${config.user}@` : ""}${config.host}${config.srv ? "" : `:${config.port}`}${config.database ? `/${config.database}` : ""}`
              : connection.name;

  function close(connected: boolean) {
    passwordPrompt.set(null);
    done(connected);
  }

  async function submit() {
    if (busy()) return;
    busy.set(true);
    message.set(null);
    const outcome = await openSession(connection, password());
    busy.set(false);
    if (outcome === "needsPassword") {
      message.set("用户名或密码错误");
      return;
    }
    if (outcome === "error") {
      // The session's error is in the tree; the dialog closes so the user can read it there.
      close(false);
      return;
    }
    if (remember()) {
      try {
        await vault.setPassword(connection.id, password());
      } catch (error) {
        status.set(`已连接，但密码没能保存：${errorText(error)}`);
      }
    }
    close(true);
  }

  keymap.bind({ enter: () => void submit(), escape: () => close(false) }, { when: "always" });

  return (
    <Panel
      label="输入密码"
      icon="database"
      title={`连接「${connection.name}」`}
      subtitle={where}
      width="sm"
      onClose={() => close(false)}
      footer={
        <>
          <Button label="取消" onPress={() => close(false)} />
          <Button label={busy() ? "连接中…" : "连接"} accessibilityLabel="连接" variant="primary" loading={busy()} onPress={() => void submit()} />
        </>
      }
    >
      <View class="gap-3 px-5 pt-1 pb-4">
        <Row label="密码" error={message()}>
          <PasswordField label="密码" value={password()} autoFocus invalid={!!message()} onChange={(v) => password.set(v)} onSubmit={() => void submit()} />
        </Row>
        <Row label="" hint="保存在本机的 Docklet 数据文件中，下次连接不再询问">
          <CheckField label="记住密码" checked={remember()} onChange={(on) => remember.set(on)} />
        </Row>
      </View>
    </Panel>
  );
}
