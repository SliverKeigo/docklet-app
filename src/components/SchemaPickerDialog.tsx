// Chooses which schemas (or Redis logical DBs) a connection's tree displays; persisted with the connection.
import { computed, keymap, signal, Text, View, Scroll } from "nsh";
import { defaultSchemaOf, redisKeyspaces, schemaLists } from "../state/live";
import { connections, schemaPicker, setVisibleSchemas, visibleSchemas } from "../state/store";
import { Button } from "../ui/Button";
import { CheckField, SearchField } from "../ui/form";
import { Badge, Panel } from "../ui/surface";

export function SchemaPickerDialog(props: { connectionId: string }) {
  const connection = connections().find((c) => c.id === props.connectionId)!;
  const isRedis = connection.config.kind === "redis";
  const isMongo = connection.config.kind === "mongodb";
  const loaded = schemaLists()[props.connectionId];
  const all = loaded?.state === "ready" ? loaded.value : [];
  const own = defaultSchemaOf(connection);
  const redisKeysByDb = (() => {
    if (!isRedis) return new Map<string, number>();
    const ks = redisKeyspaces()[props.connectionId];
    const map = new Map<string, number>();
    if (ks?.state === "ready") {
      for (const s of ks.value) map.set(s.name, s.keys);
    }
    return map;
  })();
  const initialChosen = isRedis
    ? connection.schemas
      ? all.filter((s) => connection.schemas!.includes(s))
      : all.filter((s) => s === own || (redisKeysByDb.get(s) ?? 0) > 0)
    : visibleSchemas(connection, all);
  const chosen = signal<string[]>(initialChosen);
  const query = signal("");
  const shown = computed(() => all.filter((s) => s.toLowerCase().includes(query().trim().toLowerCase())));

  const close = () => schemaPicker.set(null);
  function save() {
    void setVisibleSchemas(props.connectionId, all.filter((s) => chosen().includes(s)));
    close();
  }
  const toggle = (schema: string, on: boolean) =>
    chosen.set(on ? [...chosen(), schema] : chosen().filter((s) => s !== schema));

  keymap.bind({ escape: close }, { when: "always" });
  const heading = isRedis ? "选择显示的逻辑库" : isMongo ? "选择显示的数据库" : "选择显示的模式";

  return (
    <Panel
      label={heading}
      icon={isRedis || isMongo ? "database" : "schema"}
      title={heading}
      subtitle={`${connection.name} · 共 ${all.length} 个，已选 ${chosen().length} 个`}
      onClose={close}
      footer={
        <>
          <Button label="取消" onPress={close} />
          <Button label="确定" variant="primary" onPress={save} />
        </>
      }
    >
      <View class="px-5 pb-2 gap-2">
        <SearchField
          label={isRedis ? "查找逻辑库" : isMongo ? "查找数据库" : "查找模式"}
          clearLabel="清除查找"
          autoFocus
          value={query()}
          onChange={(v) => query.set(v)}
        />
        <View class="flex-row flex-wrap items-center gap-1">
          <Button label="全选" variant="ghost" size="sm" onPress={() => chosen.set([...all])} />
          <Button label="全不选" variant="ghost" size="sm" onPress={() => chosen.set([])} />
          {isRedis ? (
            <Button
              label="只选非空库"
              variant="ghost"
              size="sm"
              onPress={() => chosen.set(all.filter((s) => s === own || (redisKeysByDb.get(s) ?? 0) > 0))}
            />
          ) : null}
          {all.includes(own) ? (
            <Button
              label={`只选 ${own}`}
              accessibilityLabel={isRedis ? "只选默认逻辑库" : "只选自己的模式"}
              variant="ghost"
              size="sm"
              class="max-w-48"
              onPress={() => chosen.set([own])}
            />
          ) : null}
        </View>
      </View>
      <Scroll class="max-h-72 mx-3 mb-2">
        {shown().map((schema) => {
          const keyCount = isRedis ? (redisKeysByDb.get(schema) ?? 0) : 0;
          return (
            <CheckField label={schema} row checked={chosen().includes(schema)} onChange={(on) => toggle(schema, on)}>
              <View class="flex-row items-center gap-1 shrink-0">
                {isRedis && keyCount > 0 ? <Badge tone="signal" label={`${keyCount} 键`} /> : null}
                {schema === own ? <Badge label={isRedis ? "默认库" : "当前用户"} /> : null}
              </View>
            </CheckField>
          );
        })}
        {shown().length === 0 ? (
          <Text class="px-2 py-3 text-ui-sm text-muted-foreground">{isRedis ? "没有匹配的逻辑库" : "没有匹配的模式"}</Text>
        ) : null}
      </Scroll>
    </Panel>
  );
}
