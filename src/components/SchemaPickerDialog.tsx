// Chooses which schemas a connection's tree displays; persisted with the connection.
import { computed, keymap, signal, Text, View, Scroll } from "nsh";
import { defaultSchemaOf, schemaLists } from "../state/live";
import { connections, schemaPicker, setVisibleSchemas, visibleSchemas } from "../state/store";
import { Button } from "../ui/Button";
import { CheckField, SearchField } from "../ui/form";
import { Badge, Panel } from "../ui/surface";

export function SchemaPickerDialog(props: { connectionId: string }) {
  const connection = connections().find((c) => c.id === props.connectionId)!;
  const loaded = schemaLists()[props.connectionId];
  const all = loaded?.state === "ready" ? loaded.value : [];
  const own = defaultSchemaOf(connection);
  const chosen = signal<string[]>(visibleSchemas(connection, all));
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

  return (
    <Panel
      label="选择显示的模式"
      icon="schema"
      title="选择显示的模式"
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
        <SearchField label="查找模式" clearLabel="清除查找" autoFocus value={query()} onChange={(v) => query.set(v)} />
        <View class="flex-row flex-wrap items-center gap-1">
          <Button label="全选" variant="ghost" size="sm" onPress={() => chosen.set([...all])} />
          <Button label="全不选" variant="ghost" size="sm" onPress={() => chosen.set([])} />
          {all.includes(own) ? (
            <Button label={`只选 ${own}`} accessibilityLabel="只选自己的模式" variant="ghost" size="sm" class="max-w-48" onPress={() => chosen.set([own])} />
          ) : null}
        </View>
      </View>
      <Scroll class="max-h-72 mx-3 mb-2">
        {shown().map((schema) => (
          <CheckField label={schema} row checked={chosen().includes(schema)} onChange={(on) => toggle(schema, on)}>
            {schema === own ? <Badge label="当前用户" /> : null}
          </CheckField>
        ))}
        {shown().length === 0 ? <Text class="px-2 py-3 text-ui-sm text-muted-foreground">没有匹配的模式</Text> : null}
      </Scroll>
    </Panel>
  );
}
