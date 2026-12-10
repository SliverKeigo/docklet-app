// Schema Diff dialog: compares a source table against any target table across
// schemas or open connections, lists column/index diffs, and generates migration SQL.
import { computed, effect, keymap, Scroll, signal, Text, untracked, View } from "nsh";
import { Editor } from "nsh/base";
import { diffTables, type SchemaDiffResult } from "../sql/diff";
import { appearance, editorLineHeightPx } from "../state/appearance";
import { copyText } from "../state/commands";
import { cachedColumns, cachedDetails, ensureColumns, ensureDetails, loadSchemaObjects, schemaLists, schemaObjects, sessions } from "../state/live";
import { connectionKindOf, connections, newQueryTab, schemaDiffDialog, status } from "../state/store";
import { Button } from "../ui/Button";
import { CheckField, SelectField } from "../ui/form";
import { Badge, Empty, Panel } from "../ui/surface";

export function SchemaDiffDialog(props: { sourceConnectionId: string; sourceSchema: string; sourceTable: string; onClose: () => void }) {
  const openConnections = computed(() => connections().filter((c) => sessions()[c.id]?.state === "open"));

  const targetConnId = signal<string>(props.sourceConnectionId);
  const targetSchemas = computed(() => {
    const loaded = schemaLists()[targetConnId()];
    return loaded?.state === "ready" ? loaded.value : [];
  });
  const targetSchema = signal<string>(props.sourceSchema);
  const targetTables = computed(() => {
    const loaded = schemaObjects()[`${targetConnId()}/${targetSchema()}`];
    return loaded?.state === "ready" ? loaded.value.tables : [];
  });
  const targetTable = signal<string>("");
  const includeDrops = signal(false);

  // Ensure source metadata is loaded.
  void ensureColumns(props.sourceConnectionId, props.sourceSchema, props.sourceTable);
  void ensureDetails(props.sourceConnectionId, props.sourceSchema, props.sourceTable);

  // Keep target schema valid when switching target connection.
  effect(() => {
    const schemas = targetSchemas();
    if (!schemas.length) return;
    const current = untracked(targetSchema);
    if (!schemas.includes(current)) {
      const next = schemas.includes(props.sourceSchema) ? props.sourceSchema : schemas[0];
      targetSchema.set(next);
    }
  });

  // Load tables for the chosen target schema.
  effect(() => {
    const connId = targetConnId();
    const schema = targetSchema();
    if (connId && schema) void loadSchemaObjects(connId, schema);
  });

  // Auto-select a matching table name (when comparing across connections/schemas) or another table.
  effect(() => {
    const list = targetTables();
    if (!list.length) return;
    const current = untracked(targetTable);
    if (current && list.includes(current)) return;
    const sameTarget = targetConnId() === props.sourceConnectionId && targetSchema() === props.sourceSchema;
    if (!sameTarget && list.includes(props.sourceTable)) {
      targetTable.set(props.sourceTable);
    } else {
      const other = list.find((t) => !sameTarget || t !== props.sourceTable) ?? list[0];
      targetTable.set(other);
    }
  });

  // Load target metadata once chosen.
  effect(() => {
    const connId = targetConnId();
    const schema = targetSchema();
    const table = targetTable();
    if (connId && schema && table) {
      void ensureColumns(connId, schema, table);
      void ensureDetails(connId, schema, table);
    }
  });

  const srcCols = computed(() => cachedColumns(props.sourceConnectionId, props.sourceSchema, props.sourceTable));
  const dstCols = computed(() =>
    targetTable() ? cachedColumns(targetConnId(), targetSchema(), targetTable()) : null,
  );
  const srcDetails = computed(() => cachedDetails(props.sourceConnectionId, props.sourceSchema, props.sourceTable));
  const dstDetails = computed(() =>
    targetTable() ? cachedDetails(targetConnId(), targetSchema(), targetTable()) : null,
  );

  const loading = computed(() => srcCols()?.state !== "ready" || (targetTable() !== "" && dstCols()?.state !== "ready"));

  const diff = computed<SchemaDiffResult | null>(() => {
    if (srcCols()?.state !== "ready" || dstCols()?.state !== "ready" || !targetTable()) return null;
    const dialect = connectionKindOf(targetConnId());
    return diffTables(
      {
        schema: props.sourceSchema,
        table: props.sourceTable,
        columns: srcCols()!.state === "ready" ? (srcCols() as { state: "ready"; value: any }).value : [],
        details: srcDetails()?.state === "ready" ? (srcDetails() as { state: "ready"; value: any }).value : null,
      },
      {
        schema: targetSchema(),
        table: targetTable(),
        columns: dstCols()!.state === "ready" ? (dstCols() as { state: "ready"; value: any }).value : [],
        details: dstDetails()?.state === "ready" ? (dstDetails() as { state: "ready"; value: any }).value : null,
      },
      dialect,
    );
  });

  const sql = computed(() => diff()?.migrationSql(includeDrops()) ?? "");
  const totalChanges = computed(() => (diff()?.columnDiffs.length ?? 0) + (diff()?.indexDiffs.length ?? 0));
  const sourceConnName = () => connections().find((c) => c.id === props.sourceConnectionId)?.name ?? "";

  keymap.bind({ escape: props.onClose }, { when: "always" });

  function openInQuery() {
    const script = sql();
    if (!script.trim()) return;
    newQueryTab(script, `迁移 ${targetTable()}`, targetConnId());
    schemaDiffDialog.set(null);
    status.set(`已在查询中打开「${targetTable()}」的迁移脚本`);
  }

  return (
    <Panel
      label="表结构对比"
      title="表结构对比（Schema Diff）"
      subtitle={`基准表：${sourceConnName()} · ${props.sourceSchema}.${props.sourceTable}`}
      icon="table"
      width="xl"
      height="h-[600px]"
      onClose={props.onClose}
      footerStart={
        <CheckField
          label="包含删除目标表多余列/索引的 DROP 语句"
          checked={includeDrops()}
          onChange={(on) => includeDrops.set(on)}
        />
      }
      footer={
        <>
          <Button label="关闭" onPress={props.onClose} />
          <Button label="复制迁移 SQL" icon="copy" disabled={!sql().trim()} onPress={() => void copyText(sql(), "迁移 SQL")} />
          <Button label="在查询中打开" icon="query" variant="primary" disabled={!sql().trim()} onPress={openInQuery} />
        </>
      }
    >
      <View class="flex-1 border-t border-border">
        <View class="flex-row items-center gap-2 px-5 py-3 border-b border-border bg-muted/40">
          <Text class="text-ui-sm font-medium text-foreground">对比目标表</Text>
          <View class="w-40">
            <SelectField
              label="目标连接"
              compact
              value={targetConnId()}
              items={openConnections().map((c) => ({ value: c.id, title: c.name }))}
              onChange={(id) => {
                targetConnId.set(id);
                targetTable.set("");
              }}
            />
          </View>
          <View class="w-36">
            <SelectField
              label="目标模式"
              compact
              searchable
              value={targetSchema()}
              items={targetSchemas().map((s) => ({ value: s, title: s }))}
              onChange={(s) => {
                targetSchema.set(s);
                targetTable.set("");
              }}
            />
          </View>
          <View class="flex-1">
            <SelectField
              label="目标表"
              compact
              searchable
              value={targetTable()}
              items={targetTables().map((t) => ({ value: t, title: t }))}
              onChange={(t) => targetTable.set(t)}
            />
          </View>
        </View>

        {!targetTable() ? (
          <Empty icon="table" title="请选择要对比的目标表" detail="支持跨模式或跨已连接数据库对比列与索引差异" />
        ) : loading() ? (
          <Empty title="正在读取两张表的结构…" />
        ) : !diff() || totalChanges() === 0 ? (
          <Empty icon="check" tone="success" title="两张表结构完全一致" detail="未发现列定义、默认值、注释或索引差异" />
        ) : (
          <View class="flex-1">
            <View class="flex-row items-center gap-2 px-5 py-2 border-b border-border bg-background">
              <Text class="text-ui-xs text-muted-foreground">差异汇总</Text>
              {diff()!.columnDiffs.filter((d) => d.kind === "add").length ? (
                <Badge tone="success" label={`新增 ${diff()!.columnDiffs.filter((d) => d.kind === "add").length} 列`} />
              ) : null}
              {diff()!.columnDiffs.filter((d) => d.kind === "modify").length ? (
                <Badge tone="warning" label={`修改 ${diff()!.columnDiffs.filter((d) => d.kind === "modify").length} 列`} />
              ) : null}
              {diff()!.columnDiffs.filter((d) => d.kind === "drop").length ? (
                <Badge tone="danger" label={`多余 ${diff()!.columnDiffs.filter((d) => d.kind === "drop").length} 列`} />
              ) : null}
              {diff()!.indexDiffs.length ? (
                <Badge tone="signal" label={`索引差异 ${diff()!.indexDiffs.length} 项`} />
              ) : null}
            </View>
            <Scroll class="h-52 border-b border-border bg-background">
              <View class="p-3 gap-1.5">
                {diff()!.columnDiffs.map((item) => (
                  <View class="flex-row items-center gap-2.5 px-3 py-1.5 rounded-(--radius) border border-border/70 bg-card">
                    <Badge
                      tone={item.kind === "add" ? "success" : item.kind === "modify" ? "warning" : "danger"}
                      label={item.kind === "add" ? "新增列" : item.kind === "modify" ? "修改列" : "多余列"}
                    />
                    <Text class="w-40 text-ui-sm font-mono font-medium text-foreground line-clamp-1">{item.name}</Text>
                    <Text class="flex-1 text-ui-xs text-muted-foreground line-clamp-1">{item.changes.join(" · ")}</Text>
                  </View>
                ))}
                {diff()!.indexDiffs.map((item) => (
                  <View class="flex-row items-center gap-2.5 px-3 py-1.5 rounded-(--radius) border border-border/70 bg-card">
                    <Badge tone={item.kind === "add" ? "success" : "danger"} label={item.kind === "add" ? "新增索引" : "多余索引"} />
                    <Text class="w-40 text-ui-sm font-mono font-medium text-foreground line-clamp-1">{item.name}</Text>
                    <Text class="flex-1 text-ui-xs text-muted-foreground line-clamp-1">{item.summary}</Text>
                  </View>
                ))}
              </View>
            </Scroll>
            <View class="flex-1">
              <View class="px-5 py-1.5 border-b border-border bg-muted/30">
                <Text class="text-ui-xs font-medium text-muted-foreground">
                  {sql().trim() ? "生成的迁移 SQL 预览（目标方言）" : "当前仅有多余列/索引差异，勾选左下角选项可生成 DROP 语句"}
                </Text>
              </View>
              <Editor
                class="flex-1 bg-background"
                accessibilityLabel="迁移 SQL 预览"
                readOnly
                softWrap
                fontFamily={appearance().editorFont}
                fontSize={appearance().editorFontSize}
                lineHeight={editorLineHeightPx()}
                classes={{ content: "px-4 pt-2 font-mono", selection: "bg-signal/25" }}
                value={sql()}
              />
            </View>
          </View>
        )}
      </View>
    </Panel>
  );
}
