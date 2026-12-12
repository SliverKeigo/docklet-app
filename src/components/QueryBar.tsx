// Above the SQL editor: the connection the query runs against (each query
// tab has its own), and which statement ⌘↵ runs when there are several.
import { Text, View } from "nsh";
import { connect } from "../state/commands";
import { sessions } from "../state/live";
import { activeCatalog, activeStatementIndex, connectionOf, connections, editorSelection, isReadOnlyConnection, queryStatements, queryTab, schemaPicker, setTabConnection } from "../state/store";
import { ENVIRONMENT_META } from "../types/app";
import { Button, IconButton } from "../ui/Button";
import { SelectField } from "../ui/form";
import { Badge, Dot } from "../ui/surface";
import { openSqlFind } from "./SqlEditor";

export function QueryBar() {
  const connectionId = () => queryTab()?.connectionId ?? null;
  const connection = () => connectionOf(connectionId());
  const session = () => (connectionId() ? sessions()[connectionId()!] : undefined);
  const dotTone = () =>
    ({ open: "success", connecting: "warning", error: "danger" } as const)[session()?.state as "open"] ?? "neutral";
  const statements = queryStatements;
  const scopeText = () =>
    editorSelection()
      ? "将运行选中的 SQL"
      : statements().length > 1
        ? `共 ${statements().length} 条语句，将运行第 ${activeStatementIndex() + 1} 条`
        : "";

  return (
    <View
      class={`flex-row items-center gap-2 px-3 h-8 border-b min-w-0 overflow-hidden ${
        connection()?.environment === "prod" ? "border-destructive/40 bg-destructive/8" : "border-border bg-muted/30"
      }`}
    >
      <Dot tone={dotTone()} />
      <Text class="text-ui-xs text-muted-foreground">连接</Text>
      <View class="w-36">
        {connections().length ? (
          <SelectField
            label="查询的连接"
            compact
            items={connections().map((c) => ({ value: c.id, title: c.name }))}
            value={connectionId() ?? ""}
            onChange={(id) => queryTab() && setTabConnection(queryTab()!.id, id)}
          />
        ) : (
          <Text class="text-ui-xs text-muted-foreground">没有连接</Text>
        )}
      </View>
      {connection()?.environment ? (
        <Badge tone={ENVIRONMENT_META[connection()!.environment!].tone} label={`${ENVIRONMENT_META[connection()!.environment!].label}环境`} />
      ) : null}
      {isReadOnlyConnection(connectionId()) ? <Badge tone="warning" label="只读保护" /> : null}
      {connectionId() && session()?.state === "connecting" ? (
        <Badge tone="warning" label="正在连接…" />
      ) : connectionId() && (!session() || session()?.state === "error") ? (
        <Button
          label={session()?.state === "error" ? "重新连接" : "连接"}
          accessibilityLabel="连接当前查询所选数据库"
          variant="ghost"
          size="sm"
          onPress={() => void connect(connectionId()!)}
        />
      ) : null}
      {activeCatalog().defaultSchema ? (
        <Button
          label={`默认模式 ${activeCatalog().defaultSchema}`}
          accessibilityLabel="选择显示的模式"
          variant="ghost"
          size="sm"
          hint="点击切换或选择侧边栏显示的模式"
          onPress={() => connectionId() && schemaPicker.set(connectionId()!)}
        />
      ) : null}
      <View class="flex-1" />
      {scopeText() ? (
        <View class="px-2 h-5 justify-center rounded bg-muted border border-border min-w-0">
          <Text class="text-ui-xs text-muted-foreground line-clamp-1">{scopeText()}</Text>
        </View>
      ) : null}
      <IconButton
        label="在 SQL 中查找和替换"
        icon="search"
        size="sm"
        tone="muted-foreground"
        keys="mod+alt+f"
        onPress={() => openSqlFind(true)}
      />
    </View>
  );
}
