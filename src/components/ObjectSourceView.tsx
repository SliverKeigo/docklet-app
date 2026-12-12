// Read-only source / DDL viewer tab for programmable schema objects
// (procedures, functions, packages, sequences, triggers).
import { computed, Text, View } from "nsh";
import { copyText } from "../state/commands";
import { ensureDdl, tableDdlCache } from "../state/live";
import { activeTab, newQueryTab, PROGRAMMABLE_KIND_LABELS, type ProgrammableRef } from "../state/store";
import { Button, IconButton } from "../ui/Button";
import { Badge, Empty, SqlCodeView } from "../ui/surface";

export function ObjectSourceView(props: { connectionId: string | null; routine: ProgrammableRef }) {
  const { connectionId, routine } = props;
  const key = `${connectionId}/${routine.schema}.${routine.name}`;
  if (connectionId) void ensureDdl(connectionId, routine.schema, routine.name);

  const loaded = computed(() => tableDdlCache()[key] ?? null);
  const kindLabel = PROGRAMMABLE_KIND_LABELS[routine.kind] ?? routine.kind;
  const errorMessage = computed(() => {
    const state = loaded();
    return state?.state === "error" ? state.message : null;
  });
  const source = computed(() => {
    const state = loaded();
    if (!state || state.state !== "ready") return "";
    return state.value;
  });

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center gap-2 px-3 h-9 border-b border-border bg-muted/60">
        <Badge tone="signal" label={kindLabel} />
        <Text class="text-ui-sm font-mono font-medium text-foreground">{`${routine.schema}.${routine.name}`}</Text>
        <View class="flex-1" />
        <Button
          label="复制源码"
          icon="copy"
          variant="ghost"
          size="sm"
          disabled={!source()}
          onPress={() => void copyText(source(), ` ${routine.name} 源码`)}
        />
        <Button
          label="在新建查询中打开"
          icon="query"
          variant="ghost"
          size="sm"
          disabled={!source()}
          onPress={() => newQueryTab(source(), `${routine.name} DDL`, connectionId ?? activeTab()?.connectionId)}
        />
        <IconButton
          label="重新读取源码"
          icon="refresh"
          size="sm"
          disabled={!connectionId}
          onPress={() => connectionId && void ensureDdl(connectionId, routine.schema, routine.name, true)}
        />
      </View>

      {!loaded() || loaded()!.state === "loading" ? (
        <Empty title={`正在读取 ${routine.name} 源码…`} />
      ) : errorMessage() !== null ? (
        <Empty icon="close" tone="destructive" title="读取源码失败" detail={errorMessage()!}>
          {connectionId ? (
            <Button label="重试" size="sm" onPress={() => void ensureDdl(connectionId, routine.schema, routine.name, true)} />
          ) : null}
        </Empty>
      ) : (
        <SqlCodeView class="flex-1 bg-background" label={`${routine.name} 源码`} value={source()} />
      )}
    </View>
  );
}
