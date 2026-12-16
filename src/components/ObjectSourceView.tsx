// Read-only source / DDL viewer tab for programmable schema objects
// (procedures, functions, packages, sequences, triggers).
import { computed, effect, Text, View } from "nsh";
import { connect, copyText } from "../state/commands";
import { ddlCacheKey, ensureDdl, sessions, tableDdlCache } from "../state/live";
import { activeTab, newQueryTab, PROGRAMMABLE_KIND_LABELS, type ProgrammableRef } from "../state/store";
import { Button, IconButton } from "../ui/Button";
import { Badge, Empty, SqlCodeView } from "../ui/surface";

export function ObjectSourceView(props: { connectionId: string | null; routine: ProgrammableRef }) {
  const { routine } = props;
  const connId = () => props.connectionId;
  const isConnected = computed(() => {
    const cid = connId();
    return !!cid && sessions()[cid]?.state === "open";
  });
  const key = computed(() => {
    const cid = connId();
    return cid ? ddlCacheKey(cid, routine.schema, routine.name, routine.kind) : "";
  });

  effect(() => {
    const cid = connId();
    if (cid && isConnected()) void ensureDdl(cid, routine.schema, routine.name, false, routine.kind);
  });

  const loaded = computed(() => (key() ? tableDdlCache()[key()] ?? null : null));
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
      <View class="flex-row items-center gap-2 px-3 h-9 border-b border-border bg-muted/60 min-w-0">
        <Badge tone="signal" label={kindLabel} />
        <Text class="flex-1 min-w-0 text-ui-sm font-mono font-medium text-foreground line-clamp-1">{`${routine.schema}.${routine.name}`}</Text>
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
          onPress={() => newQueryTab(source(), `${routine.name} DDL`, connId() ?? activeTab()?.connectionId)}
        />
        <IconButton
          label="重新读取源码"
          icon="refresh"
          size="sm"
          disabled={!isConnected()}
          onPress={() => {
            const cid = connId();
            if (cid && isConnected()) void ensureDdl(cid, routine.schema, routine.name, true, routine.kind);
          }}
        />
      </View>

      {!isConnected() ? (
        <Empty icon="database" title="数据库连接已断开" detail="重新连接后即可查看该对象的最新源码或 DDL">
          {connId() ? <Button label="重新连接" variant="primary" size="sm" onPress={() => void connect(connId()!)} /> : null}
        </Empty>
      ) : !loaded() || loaded()!.state === "loading" ? (
        <Empty title={`正在读取 ${routine.name} 源码…`} />
      ) : errorMessage() !== null ? (
        <Empty icon="close" tone="destructive" title="读取源码失败" detail={errorMessage()!}>
          {connId() ? (
            <Button label="重试" size="sm" onPress={() => void ensureDdl(connId()!, routine.schema, routine.name, true, routine.kind)} />
          ) : null}
        </Empty>
      ) : (
        <SqlCodeView class="flex-1 bg-background" label={`${routine.name} 源码`} value={source()} />
      )}
    </View>
  );
}
