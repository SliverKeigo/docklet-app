// Global Search dialog (⌘K):
// 1. Structure Search: finds tables, views, table comments, columns, column comments, indexes & constraints in one catalog query.
// 2. Data Search: scans tables in the selected schema(s) with cancellable streaming progress and one-click filtered jump.
import { cleanup, computed, effect, keymap, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Input } from "nsh/base";
import {
  buildStructureSearchSql,
  buildTableDataSearchSql,
  type DataMatchMode,
  type DataTableHit,
  parseStructureSearchRows,
  type StructureHit,
  type StructureHitKind,
  summarizeDataSearchHits,
} from "../sql/globalSearch";
import {
  cachedColumns,
  cachedDetails,
  ensureColumns,
  errorText,
  execute,
  loadSchemaObjects,
  newQueryId,
  openNativeId,
  schemaLists,
  schemaObjects,
  sessions,
} from "../state/live";
import { native } from "../state/native";
import {
  activeTab,
  connectionKindOf,
  connections,
  openTableFiltered,
  openTableOf,
  openTableWhere,
  type TablePane,
  visibleSchemas,
} from "../state/store";
import { ENVIRONMENT_META, KIND_LABELS } from "../types/app";
import { Button } from "../ui/Button";
import { SearchField, Segmented, SelectField } from "../ui/form";
import { Icon, type IconName } from "../ui/Icon";
import { Badge, type BadgeTone, Empty, Notice, Panel } from "../ui/surface";

type SearchMode = "structure" | "data";
type KindFilter = "all" | StructureHitKind;

const KIND_META: Record<StructureHitKind, { label: string; tone: BadgeTone; icon: IconName; pane: TablePane }> = {
  table: { label: "表", tone: "signal", icon: "table", pane: "data" },
  view: { label: "视图", tone: "neutral", icon: "view", pane: "data" },
  column: { label: "列", tone: "success", icon: "table", pane: "columns" },
  index: { label: "索引", tone: "warning", icon: "table", pane: "indexes" },
  constraint: { label: "约束", tone: "neutral", icon: "table", pane: "constraints" },
};

const DATA_LIMIT_PER_TABLE = 20;
const DATA_CONCURRENCY = 3;
const ALL_VISIBLE = "__visible__";

/** Fallback search over already-loaded metadata when a database restricts system catalog views. */
function searchCachedMetadata(connectionId: string, schemas: string[], keyword: string): StructureHit[] {
  const needle = keyword.trim().toLowerCase();
  if (!needle) return [];
  const hits: StructureHit[] = [];
  const objs = schemaObjects();
  for (const schema of schemas) {
    const loaded = objs[`${connectionId}/${schema}`];
    if (loaded?.state !== "ready") continue;
    for (const table of loaded.value.tables) {
      const details = cachedDetails(connectionId, schema, table);
      const comment = details?.state === "ready" ? details.value.comment ?? "" : "";
      if (table.toLowerCase().includes(needle) || comment.toLowerCase().includes(needle)) {
        hits.push({ kind: "table", schema, table, item: "", detail: comment, extra: "" });
      }
      const cols = cachedColumns(connectionId, schema, table);
      if (cols?.state === "ready") {
        for (const col of cols.value) {
          if (col.name.toLowerCase().includes(needle) || (col.comment ?? "").toLowerCase().includes(needle)) {
            hits.push({ kind: "column", schema, table, item: col.name, detail: col.comment ?? "", extra: col.dataType });
          }
        }
      }
      if (details?.state === "ready") {
        for (const idx of details.value.indexes) {
          if (idx.name.toLowerCase().includes(needle)) {
            hits.push({ kind: "index", schema, table, item: idx.name, detail: idx.indexType, extra: idx.unique ? "UNIQUE" : "" });
          }
        }
        for (const con of details.value.constraints) {
          if (con.name.toLowerCase().includes(needle)) {
            hits.push({ kind: "constraint", schema, table, item: con.name, detail: con.kind, extra: "" });
          }
        }
      }
    }
    for (const view of loaded.value.views) {
      if (view.toLowerCase().includes(needle)) {
        hits.push({ kind: "view", schema, table: view, item: "", detail: "", extra: "" });
      }
    }
  }
  return hits;
}

export function GlobalSearchDialog(props: {
  initialConnectionId?: string | null;
  initialSchema?: string | null;
  initialMode?: SearchMode;
  onClose: () => void;
}) {
  const openConnections = computed(() =>
    connections().filter((c) => c.config.kind !== "redis" && c.config.kind !== "mongodb" && sessions()[c.id]?.state === "open"),
  );
  const defaultConn = () => {
    const open = openConnections();
    if (props.initialConnectionId && open.some((c) => c.id === props.initialConnectionId)) return props.initialConnectionId;
    const activeConn = activeTab()?.connectionId;
    if (activeConn && open.some((c) => c.id === activeConn)) return activeConn;
    return open[0]?.id ?? "";
  };

  const mode = signal<SearchMode>(props.initialMode ?? "structure");
  const connectionId = signal(defaultConn());
  const schemaScope = signal(props.initialSchema ?? ALL_VISIBLE);
  const keyword = signal("");
  const matchMode = signal<DataMatchMode>("contains");
  const tableFilter = signal("");
  const kindFilter = signal<KindFilter>("all");

  const running = signal(false);
  const error = signal<string | null>(null);
  const infoNote = signal<string | null>(null);
  const searchedOnce = signal(false);
  const structureHits = signal<StructureHit[]>([]);
  const dataHits = signal<DataTableHit[]>([]);
  const scanProgress = signal<{ scanned: number; total: number; skipped: number; failed: number }>({
    scanned: 0,
    total: 0,
    skipped: 0,
    failed: 0,
  });

  // Track active search generation and in-flight queryId -> nativeConnectionId for instant cancellation.
  let runToken = 0;
  const inflightQueries = new Map<string, string>();

  function cancelRunning() {
    runToken++;
    for (const [qid, nativeId] of inflightQueries) {
      void native.cancelQuery(nativeId, qid).catch(() => null);
    }
    inflightQueries.clear();
    running.set(false);
  }

  cleanup(cancelRunning);
  keymap.bind({ escape: () => { cancelRunning(); props.onClose(); } }, { when: "always" });

  // Available schemas for the chosen connection.
  const connectionSchemas = computed<string[]>(() => {
    const cid = connectionId();
    const list = schemaLists()[cid];
    return list?.state === "ready" ? list.value : [];
  });
  const targetSchemas = computed<string[]>(() => {
    const cid = connectionId();
    const conn = connections().find((c) => c.id === cid);
    const all = connectionSchemas();
    if (!conn || !all.length) return [];
    const scope = schemaScope();
    if (scope !== ALL_VISIBLE && all.includes(scope)) return [scope];
    return visibleSchemas(conn, all);
  });

  // Keep schemaScope valid when switching connections.
  effect(() => {
    const all = connectionSchemas();
    const scope = schemaScope();
    if (scope !== ALL_VISIBLE && all.length && !all.includes(scope)) {
      schemaScope.set(ALL_VISIBLE);
    }
  });

  const viewLookup = computed(() => {
    const cid = connectionId();
    const objs = schemaObjects();
    const set = new Set<string>();
    for (const schema of targetSchemas()) {
      const loaded = objs[`${cid}/${schema}`];
      if (loaded?.state === "ready") {
        for (const v of loaded.value.views) set.add(`${schema}.${v}`);
      }
    }
    return set;
  });

  const structureCounts = computed(() => {
    const counts: Record<KindFilter, number> = { all: 0, table: 0, view: 0, column: 0, index: 0, constraint: 0 };
    for (const h of structureHits()) {
      counts.all++;
      counts[h.kind]++;
    }
    return counts;
  });

  const visibleStructureHits = computed(() => {
    const f = kindFilter();
    return f === "all" ? structureHits() : structureHits().filter((h) => h.kind === f);
  });

  async function runStructureSearch(cid: string, schemas: string[], q: string, token: number) {
    const dialect = connectionKindOf(cid);
    const sql = buildStructureSearchSql(dialect, schemas, q, 300);
    if (!sql) return;
    const qid = newQueryId();
    const nativeId = openNativeId(cid);
    if (nativeId) inflightQueries.set(qid, nativeId);
    try {
      const result = await execute(cid, sql, { queryId: qid, maxRows: 300 });
      if (token !== runToken) return;
      const parsed = parseStructureSearchRows(result.rows);
      structureHits.set(parsed);
      if (parsed.length >= 300) {
        infoNote.set("最多展示前 300 条匹配结果；可缩小模式范围或输入更精确的关键词");
      }
    } catch (err) {
      if (token !== runToken) return;
      const fallback = searchCachedMetadata(cid, schemas, q);
      structureHits.set(fallback);
      infoNote.set(`系统字典查询不可用，已改为搜索已加载缓存（${errorText(err)}）`);
    } finally {
      inflightQueries.delete(qid);
    }
  }

  async function runDataSearch(cid: string, schemas: string[], q: string, token: number) {
    const dialect = connectionKindOf(cid);
    // Ensure schema table lists are loaded for every target schema.
    await Promise.all(schemas.map((s) => loadSchemaObjects(cid, s)));
    if (token !== runToken) return;

    const tblFilter = tableFilter().trim().toLowerCase();
    const candidates: { schema: string; table: string }[] = [];
    const schemaErrors: string[] = [];
    const objs = schemaObjects();
    for (const schema of schemas) {
      const loaded = objs[`${cid}/${schema}`];
      if (loaded?.state === "error") {
        schemaErrors.push(`${schema}：${loaded.message}`);
        continue;
      }
      if (loaded?.state !== "ready") continue;
      for (const table of loaded.value.tables) {
        if (!tblFilter || table.toLowerCase().includes(tblFilter)) {
          candidates.push({ schema, table });
        }
      }
    }

    scanProgress.set({ scanned: 0, total: candidates.length, skipped: 0, failed: 0 });
    if (!candidates.length) {
      if (schemaErrors.length) {
        error.set(`读取表列表失败：${schemaErrors[0]}`);
      } else {
        infoNote.set(tblFilter ? `没有表名包含「${tableFilter().trim()}」的表可扫描` : "所选模式下没有可扫描的表");
      }
      return;
    }

    let cursor = 0;
    let scanned = 0;
    let skipped = 0;
    let failed = 0;
    const currentMatchMode = matchMode();

    const worker = async () => {
      while (token === runToken) {
        const idx = cursor++;
        if (idx >= candidates.length) break;
        const { schema, table } = candidates[idx];
        try {
          await ensureColumns(cid, schema, table);
          if (token !== runToken) break;
          const colsLoaded = cachedColumns(cid, schema, table);
          const cols = colsLoaded?.state === "ready" ? colsLoaded.value : [];
          const built = buildTableDataSearchSql(dialect, schema, table, cols, q, currentMatchMode, DATA_LIMIT_PER_TABLE);
          if (!built) {
            skipped++;
            scanned++;
            scanProgress.set({ scanned, total: candidates.length, skipped, failed });
            continue;
          }
          const qid = newQueryId();
          const nativeId = openNativeId(cid);
          if (nativeId) inflightQueries.set(qid, nativeId);
          try {
            const res = await execute(cid, built.sql, { queryId: qid, maxRows: DATA_LIMIT_PER_TABLE });
            if (token !== runToken) break;
            const hit = summarizeDataSearchHits(schema, table, res.columns, res.rows, q, currentMatchMode, built.whereClause, DATA_LIMIT_PER_TABLE);
            if (hit) dataHits.set([...dataHits(), hit]);
          } finally {
            inflightQueries.delete(qid);
          }
        } catch {
          if (token !== runToken) break;
          failed++;
        }
        scanned++;
        scanProgress.set({ scanned, total: candidates.length, skipped, failed });
      }
    };

    const workers = Array.from({ length: Math.min(DATA_CONCURRENCY, candidates.length) }, () => worker());
    await Promise.all(workers);
    if (token !== runToken) return;
    if (failed > 0) {
      infoNote.set(`扫描完成：共 ${candidates.length} 张表，其中 ${failed} 张表读取失败或无权限已跳过`);
    } else if (skipped > 0) {
      infoNote.set(`已自动跳过 ${skipped} 张不含兼容类型列的表`);
    }
  }

  async function startSearch() {
    const cid = connectionId();
    const q = keyword().trim();
    if (!cid || !openNativeId(cid)) {
      error.set("请先选择一个已连接的数据库");
      return;
    }
    if (!q) {
      error.set("请输入要搜索的关键词");
      return;
    }
    cancelRunning();
    const token = runToken;
    running.set(true);
    error.set(null);
    infoNote.set(null);
    searchedOnce.set(true);
    kindFilter.set("all");
    structureHits.set([]);
    dataHits.set([]);

    const schemas = targetSchemas();
    try {
      if (mode() === "structure") {
        await runStructureSearch(cid, schemas, q, token);
      } else {
        await runDataSearch(cid, schemas, q, token);
      }
    } catch (err) {
      if (token === runToken) error.set(errorText(err));
    } finally {
      if (token === runToken) running.set(false);
    }
  }

  function jumpStructure(hit: StructureHit, paneOverride?: TablePane) {
    const cid = connectionId();
    if (!cid) return;
    const isView = hit.kind === "view" || viewLookup().has(`${hit.schema}.${hit.table}`);
    const pane = paneOverride ?? KIND_META[hit.kind].pane;
    openTableOf(cid, { schema: hit.schema, name: hit.table, view: isView }, pane);
    cancelRunning();
    props.onClose();
  }

  function jumpData(hit: DataTableHit) {
    const cid = connectionId();
    if (!cid) return;
    const q = keyword().trim();
    if (hit.matchedColumns.length === 1 && q) {
      openTableFiltered(cid, { schema: hit.schema, name: hit.table, view: false }, [
        {
          column: hit.matchedColumns[0],
          op: matchMode() === "exact" ? "=" : "LIKE",
          value: matchMode() === "exact" ? q : `%${q}%`,
        },
      ]);
    } else {
      openTableWhere(cid, { schema: hit.schema, name: hit.table, view: false }, hit.whereClause);
    }
    cancelRunning();
    props.onClose();
  }

  const connectionItems = computed(() =>
    openConnections().map((c) => ({
      value: c.id,
      title: `${c.name}（${KIND_LABELS[c.config.kind]}${c.environment ? ` · ${ENVIRONMENT_META[c.environment].label}` : ""}）`,
    })),
  );
  const schemaItems = computed(() => [
    { value: ALL_VISIBLE, title: `全部可见模式（${targetSchemas().length || connectionSchemas().length}）` },
    ...connectionSchemas().map((s) => ({ value: s, title: s })),
  ]);

  const progressPct = computed(() => {
    const p = scanProgress();
    return p.total > 0 ? Math.min(100, Math.round((p.scanned / p.total) * 100)) : 0;
  });

  return (
    <Panel
      label="全局搜索"
      title="全局搜索"
      subtitle="跨表搜索表名、字段名、注释、索引与约束，或在多个表中反查指定数据值"
      icon="search"
      width="xl"
      height="h-[540px]"
      closeButton
      onClose={() => {
        cancelRunning();
        props.onClose();
      }}
      footerStart={
        <Text class="flex-1 min-w-0 text-ui-xs text-muted-foreground line-clamp-1">
          {mode() === "structure"
            ? "点击搜索结果可直接跳转到目标表的「数据」或「列 / 索引 / 约束」页"
            : "点击命中表将打开该表并自动带入对应的 WHERE 筛选条件"}
        </Text>
      }
      footer={<Button label="关闭" onPress={() => { cancelRunning(); props.onClose(); }} />}
    >
      {openConnections().length === 0 ? (
        <Empty icon="database" title="还没有已连接的关系型数据库" detail="请先在左侧连接至少一个 SQL 数据库再使用全局搜索；Redis 请直接点击左侧 db0 等库进入键浏览器搜索" />
      ) : (
        <View class="flex-1">
          <View class="px-5 py-2.5 gap-2.5 border-t border-b border-border bg-muted/25">
            <View class="flex-row items-center gap-2 min-w-0">
              <Segmented<SearchMode>
                label="搜索模式"
                bareLabels
                inline
                value={mode()}
                options={[
                  { value: "structure", label: "结构搜索" },
                  { value: "data", label: "数据搜索" },
                ]}
                onChange={(next) => {
                  if (running()) cancelRunning();
                  mode.set(next);
                  error.set(null);
                  infoNote.set(null);
                }}
              />
              <View class="flex-1 min-w-2" />
              <View class="w-56 shrink min-w-36">
                <SelectField
                  label="搜索连接"
                  items={connectionItems()}
                  value={connectionId()}
                  onChange={(v) => {
                    if (running()) cancelRunning();
                    connectionId.set(v);
                    schemaScope.set(ALL_VISIBLE);
                  }}
                />
              </View>
              <View class="w-44 shrink-0">
                <SelectField
                  label="搜索模式范围"
                  searchable
                  items={schemaItems()}
                  value={schemaScope()}
                  onChange={(v) => schemaScope.set(v)}
                />
              </View>
            </View>

            <View class="flex-row items-center gap-2">
              <SearchField
                class="flex-1"
                label="全局搜索关键词"
                placeholder={
                  mode() === "structure"
                    ? "输入表名、列名、中文注释、索引名或约束名，按回车搜索"
                    : "输入要反查的值（单号、姓名、编码、ID 等），按回车开始扫描"
                }
                autoFocus
                clearLabel="清除搜索关键词"
                value={keyword()}
                onChange={(v) => keyword.set(v)}
                onSubmit={() => void startSearch()}
              />
              {running() ? (
                <Button label="停止搜索" icon="stop" variant="danger" onPress={cancelRunning} />
              ) : (
                <Button label="开始搜索" icon="search" variant="primary" disabled={!keyword().trim()} onPress={() => void startSearch()} />
              )}
            </View>

            {mode() === "data" ? (
              <View class="flex-row items-center gap-2 min-w-0">
                <Text class="shrink-0 text-ui-xs text-muted-foreground">匹配方式</Text>
                <Segmented<DataMatchMode>
                  label="数据匹配方式"
                  bareLabels
                  inline
                  value={matchMode()}
                  options={[
                    { value: "contains", label: "包含（模糊）" },
                    { value: "exact", label: "精确匹配（更快）" },
                  ]}
                  onChange={(m) => matchMode.set(m)}
                />
                <Text class="shrink-0 text-ui-xs text-muted-foreground pl-2">表名范围</Text>
                <Input
                  class="flex-1 min-w-0 h-7 px-2 rounded-(--radius) border border-input bg-card text-ui-sm font-mono text-foreground placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/20"
                  accessibilityLabel="限定扫描的表名"
                  placeholder="可选：只扫表名包含此关键词的表（如 TB_ASSET）"
                  autoCorrect={false}
                  value={tableFilter()}
                  onChange={({ value }) => tableFilter.set(value)}
                  onSubmit={() => void startSearch()}
                />
              </View>
            ) : null}
          </View>

          {error() ? (
            <View class="px-5 pt-3">
              <Notice tone="danger" text={error()!} />
            </View>
          ) : null}

          {infoNote() ? (
            <View class="px-5 pt-2.5">
              <Notice tone="neutral" text={infoNote()!} />
            </View>
          ) : null}

          {mode() === "data" && (running() || (searchedOnce() && scanProgress().total > 0)) ? (
            <View class="px-5 pt-2.5 pb-1 gap-1">
              <View class="flex-row items-center justify-between">
                <Text class="text-ui-xs text-muted-foreground">
                  {running()
                    ? `正在扫描表数据… 已完成 ${scanProgress().scanned} / ${scanProgress().total} 张表 · 已命中 ${dataHits().length} 张表`
                    : `扫描完成：共检查 ${scanProgress().scanned} / ${scanProgress().total} 张表 · 命中 ${dataHits().length} 张表`}
                </Text>
                <Text class="text-ui-xs font-mono text-muted-foreground">{`${progressPct()}%`}</Text>
              </View>
              <View class="h-1 rounded-full bg-muted overflow-hidden">
                <View class="h-full bg-signal rounded-full" style={{ width: `${progressPct()}%` }} />
              </View>
            </View>
          ) : null}

          {mode() === "structure" && structureHits().length > 0 ? (
            <View class="flex-row flex-wrap items-center gap-1 px-5 py-2 border-b border-border/60">
              {(["all", "table", "view", "column", "index", "constraint"] as const)
                .filter((k) => k === "all" || structureCounts()[k] > 0)
                .map((k) => {
                  const active = () => kindFilter() === k;
                  const label = k === "all" ? `全部 (${structureCounts().all})` : `${KIND_META[k].label} (${structureCounts()[k]})`;
                  return (
                    <BaseButton
                      accessibilityLabel={`筛选结果类型：${label}`}
                      class={`px-2 h-6 justify-center rounded-(--radius) transition-colors duration-100 ${
                        active() ? "bg-signal text-signal-foreground" : "bg-muted/70 hover:bg-accent"
                      }`}
                      onPress={() => kindFilter.set(k)}
                    >
                      <Text class={active() ? "text-ui-xs font-medium text-signal-foreground" : "text-ui-xs text-muted-foreground"}>
                        {label}
                      </Text>
                    </BaseButton>
                  );
                })}
            </View>
          ) : null}

          <View class="flex-1">
            {mode() === "structure" ? (
              running() ? (
                <Empty icon="search" tone="signal" title="正在查询数据库结构目录…" detail="正在检索表、视图、字段、注释、索引与约束" />
              ) : !searchedOnce() ? (
                <Empty
                  icon="search"
                  title="跨表检索结构与注释"
                  detail="例如输入字段名 ASSET_CODE、中文业务注释「盘点 / 资产」或索引前缀，一键定位到目标表"
                />
              ) : visibleStructureHits().length === 0 ? (
                <Empty icon="search" title={`未找到匹配「${keyword().trim()}」的结构对象`} detail="可尝试更换关键词，或切换上方「搜索模式范围」" />
              ) : (
                <Scroll class="flex-1">
                  <View class="px-5 py-2.5 gap-1.5">
                    {visibleStructureHits().map((hit) => {
                      const meta = KIND_META[hit.kind];
                      const targetPath = hit.item ? `${hit.schema}.${hit.table}.${hit.item}` : `${hit.schema}.${hit.table}`;
                      return (
                        <View class="flex-row items-center gap-2.5 px-3 py-2 rounded-(--radius) border border-border/80 bg-card hover:border-signal/50 hover:bg-accent/35 transition-colors duration-100">
                          <Badge tone={meta.tone} label={meta.label} />
                          <BaseButton
                            class="flex-1 min-w-0 items-start gap-0.5"
                            accessibilityLabel={`打开 ${targetPath}`}
                            onPress={() => jumpStructure(hit)}
                          >
                            <View class="flex-row items-center gap-2 max-w-full min-w-0">
                              <Text class="text-ui-sm font-mono font-medium text-foreground line-clamp-1">{targetPath}</Text>
                              {hit.extra ? <Badge tone="neutral" label={hit.extra} mono /> : null}
                            </View>
                            {hit.detail ? (
                              <Text class="text-ui-xs text-muted-foreground line-clamp-1">{hit.detail}</Text>
                            ) : null}
                          </BaseButton>
                          {hit.kind === "table" || hit.kind === "view" ? (
                            <Button
                              label="看结构"
                              accessibilityLabel={`查看 ${hit.table} 的列结构`}
                              variant="ghost"
                              size="sm"
                              onPress={() => jumpStructure(hit, "columns")}
                            />
                          ) : null}
                          <Button
                            label={hit.kind === "table" || hit.kind === "view" ? "看数据" : `打开${meta.label}`}
                            variant="secondary"
                            size="sm"
                            onPress={() => jumpStructure(hit)}
                          />
                        </View>
                      );
                    })}
                  </View>
                </Scroll>
              )
            ) : !searchedOnce() ? (
              <Empty
                icon="search"
                title="跨表反查数据值"
                detail="输入任意单号、ID、姓名或关键词，自动按列类型安全扫描所选模式下的表，找到后点击直接带筛选打开"
              />
            ) : dataHits().length === 0 ? (
              running() ? (
                <Empty icon="search" tone="signal" title="正在扫描表数据…" detail="命中结果会实时出现在这里，可随时点击「停止搜索」" />
              ) : (
                <Empty icon="search" title={`未在数据中找到「${keyword().trim()}」`} detail="可尝试切换到「包含（模糊）」匹配或放宽表名范围" />
              )
            ) : (
              <Scroll class="flex-1">
                <View class="px-5 py-2.5 gap-2">
                  {dataHits().map((hit) => (
                    <BaseButton
                      accessibilityLabel={`打开 ${hit.schema}.${hit.table} 查看命中记录`}
                      class="p-3 rounded-(--radius) border border-border/80 bg-card hover:border-signal/60 hover:bg-accent/35 gap-1.5 items-stretch transition-colors duration-100"
                      onPress={() => jumpData(hit)}
                    >
                      <View class="flex-row items-center gap-2 min-w-0">
                        <Icon name="table" size={14} tone="signal" />
                        <Text class="flex-1 min-w-0 text-ui-sm font-mono font-semibold text-foreground line-clamp-1">{`${hit.schema}.${hit.table}`}</Text>
                        <Badge tone="success" label={hit.capped ? `命中 ${hit.matchedRows}+ 行` : `命中 ${hit.matchedRows} 行`} mono />
                      </View>
                      <View class="flex-row flex-wrap items-center gap-1">
                        <Text class="text-ui-xs text-muted-foreground">命中列：</Text>
                        {hit.matchedColumns.slice(0, 6).map((col) => (
                          <Badge tone="neutral" label={col} mono />
                        ))}
                        {hit.matchedColumns.length > 6 ? (
                          <Text class="text-ui-xs text-muted-foreground">{`等 ${hit.matchedColumns.length} 列`}</Text>
                        ) : null}
                      </View>
                      {hit.sampleValue ? (
                        <View class="px-2 py-1 rounded bg-muted/60 border border-border/50">
                          <Text class="text-ui-xs font-mono text-foreground line-clamp-1">
                            {`${hit.sampleColumn} = ${hit.sampleValue}`}
                          </Text>
                        </View>
                      ) : null}
                    </BaseButton>
                  ))}
                </View>
              </Scroll>
            )}
          </View>
        </View>
      )}
    </Panel>
  );
}
