// Dedicated MongoDB collection browser tab:
// Document browsing (JSON filter/sort/paging), full Extended JSON viewer/editor
// with lossless canonical `_id` replacement/deletion, multi-select batch delete,
// Aggregation pipeline runner, Index manager, and Server Status modal.
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { AlertDialog, Button as BaseButton, Editor, ResizablePanel, ResizablePanelGroup, type EditorRef } from "nsh/base";
import {
  buildAggregateCmd,
  buildCountCmd,
  buildCreateIndexCmd,
  buildDeleteOneCmd,
  buildDropIndexCmd,
  buildFindCmd,
  buildIndexesCmd,
  buildInsertCmd,
  buildReplaceCmd,
  formatJsonText,
  isMutatingMongoCommand,
  parseJsonArrayInput,
  parseJsonObjectInput,
  parseMongoCount,
  parseMongoDocumentRows,
  parseMongoIndexes,
  parseMongoServerInfo,
  type MongoDocumentRow,
  type MongoIndexRow,
  type MongoServerInfoRow,
} from "../mongo/commands";
import { appearance } from "../state/appearance";
import { copyText } from "../state/commands";
import { errorText, execute, openNativeId } from "../state/live";
import { connectionOf, isReadOnlyConnection, newQueryTab, status, tabs } from "../state/store";
import { Button, IconButton } from "../ui/Button";
import { CheckField, Row, Segmented, TextField } from "../ui/form";
import { Icon } from "../ui/Icon";
import { Badge, Empty, Notice, Panel, ToolbarSeparator } from "../ui/surface";

type MongoSubMode = "documents" | "aggregate" | "indexes";

const PAGE_SIZE = 50;

function MongoServerInfoModal(props: { connectionId: string; onClose: () => void }) {
  const rows = signal<MongoServerInfoRow[]>([]);
  const loading = signal(true);
  const error = signal<string | null>(null);

  async function load() {
    loading.set(true);
    error.set(null);
    try {
      const res = await execute(props.connectionId, "@SERVER_INFO", { maxRows: 200 });
      rows.set(parseMongoServerInfo(res));
    } catch (err) {
      error.set(errorText(err));
    } finally {
      loading.set(false);
    }
  }
  void load();

  const grouped = computed(() => {
    const map = new Map<string, MongoServerInfoRow[]>();
    for (const r of rows()) {
      const list = map.get(r.section) ?? [];
      list.push(r);
      map.set(r.section, list);
    }
    return Array.from(map.entries());
  });

  return (
    <Panel
      label="MongoDB 服务状态"
      icon="database"
      title="MongoDB 服务状态"
      subtitle="来自 buildInfo / serverStatus 实时只读快照"
      width="lg"
      onClose={props.onClose}
      footer={
        <>
          <Button label="刷新" icon="refresh" variant="ghost" onPress={() => void load()} />
          <Button label="关闭" variant="primary" onPress={props.onClose} />
        </>
      }
    >
      <Scroll class="max-h-96 px-5 pb-4">
        <View class="gap-3">
          {error() ? <Notice tone="danger" text={error()!} /> : null}
          {loading() ? (
            <Text class="text-ui-sm text-muted-foreground py-6">正在读取 MongoDB 服务状态…</Text>
          ) : grouped().length === 0 ? (
            <Text class="text-ui-sm text-muted-foreground py-6">暂无状态信息</Text>
          ) : (
            grouped().map(([section, items]) => (
              <View class="gap-1.5">
                <Text class="text-ui-xs font-semibold text-muted-foreground uppercase">{section}</Text>
                <View class="rounded-(--radius) border border-border bg-muted/20 overflow-hidden">
                  {items.map((item, idx) => (
                    <View class={`flex-row items-center justify-between gap-3 px-3 py-1.5 ${idx > 0 ? "border-t border-border/60" : ""}`}>
                      <Text class="text-ui-sm font-mono text-muted-foreground">{item.key}</Text>
                      <Text class="text-ui-sm font-mono text-foreground">{item.value}</Text>
                    </View>
                  ))}
                </View>
              </View>
            ))
          )}
        </View>
      </Scroll>
    </Panel>
  );
}

function NewDocumentModal(props: {
  db: string;
  collection: string;
  isProd: boolean;
  onInsert: (doc: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}) {
  const draft = signal("{\n  \n}");
  const saving = signal(false);
  const errText = signal<string | null>(null);
  let editorRef: EditorRef | undefined;

  function formatDraft() {
    const parsed = parseJsonObjectInput(draft(), "新文档");
    if (!parsed.ok) {
      errText.set(parsed.error);
      return;
    }
    const pretty = JSON.stringify(parsed.value, null, 2);
    draft.set(pretty);
    editorRef?.setValue(pretty);
    errText.set(null);
  }

  async function submit() {
    const parsed = parseJsonObjectInput(draft(), "新文档");
    if (!parsed.ok) {
      errText.set(parsed.error);
      return;
    }
    if (props.isProd) {
      const { action } = await AlertDialog.show({
        title: "【生产环境】确认写入新文档？",
        description: `将在生产集合「${props.db}.${props.collection}」中插入 1 条文档，写入后立即生效。`,
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "confirm", label: "确认写入生产库", role: "destructive" },
        ],
        closeOnEscape: true,
      });
      if (action !== "confirm") return;
    }
    saving.set(true);
    errText.set(null);
    try {
      await props.onInsert(parsed.value);
      props.onClose();
    } catch (err) {
      errText.set(errorText(err));
    } finally {
      saving.set(false);
    }
  }

  return (
    <Panel
      label="新增 MongoDB 文档"
      icon="plus"
      title={`新增文档 · ${props.db}.${props.collection}`}
      subtitle="输入标准 JSON 或 MongoDB Extended JSON（留空 _id 将自动生成 ObjectId）"
      width="lg"
      onClose={props.onClose}
      footer={
        <>
          <Button label="格式化 JSON" variant="ghost" onPress={formatDraft} />
          <View class="flex-1" />
          <Button label="取消" onPress={props.onClose} />
          <Button label={saving() ? "正在写入…" : "写入文档"} variant="primary" loading={saving()} onPress={() => void submit()} />
        </>
      }
    >
      <View class="px-5 pb-4 gap-2">
        {errText() ? <Notice tone="danger" text={errText()!} /> : null}
        <View class="h-64 rounded-(--radius) border border-border overflow-hidden">
          <Editor
            class="flex-1 bg-background"
            accessibilityLabel="新文档 JSON 编辑器"
            language="json"
            highlighting={false}
            fontFamily={appearance().editorFont}
            fontSize={appearance().editorFontSize}
            lineNumbers
            softWrap
            defaultValue={draft()}
            ref={(r) => {
              editorRef = r;
            }}
            onChange={({ value }) => {
              draft.set(value);
              if (errText()) errText.set(null);
            }}
          />
        </View>
      </View>
    </Panel>
  );
}

export function MongoBrowser(props: { tabId: string }) {
  const tab = computed(() => tabs().find((t) => t.id === props.tabId) ?? null);
  const connectionId = computed(() => tab()?.connectionId ?? null);
  const connection = computed(() => connectionOf(connectionId()));
  const dbName = computed(() => tab()?.mongo?.db ?? "admin");
  const collName = computed(() => tab()?.mongo?.collection ?? "");
  const isView = computed(() => Boolean(tab()?.mongo?.view));
  const readOnly = computed(() => isReadOnlyConnection(connectionId()) || isView());
  const isProd = computed(() => connection()?.environment === "prod");

  const subMode = signal<MongoSubMode>("documents");
  const filterText = signal("{}");
  const sortText = signal('{"_id": -1}');
  const pageIndex = signal(0);
  const docs = signal<MongoDocumentRow[]>([]);
  const totalCount = signal<number | null>(null);
  const hasMore = signal(false);
  const loading = signal(false);
  const loadError = signal<string | null>(null);

  const selectedIdx = signal<number>(0);
  const selectedDoc = computed(() => docs()[selectedIdx()] ?? null);
  const editDraft = signal("");
  const editDirty = signal(false);
  const editError = signal<string | null>(null);
  const savingEdit = signal(false);
  let docEditorRef: EditorRef | undefined;

  const multiSelect = signal(false);
  const checkedFilters = signal<string[]>([]);
  const newDocOpen = signal(false);
  const serverInfoOpen = signal(false);

  // Aggregation state
  const aggText = signal('[\n  { "$match": {} },\n  { "$limit": 20 }\n]');
  const aggDocs = signal<MongoDocumentRow[]>([]);
  const aggElapsedMs = signal<number | null>(null);
  const aggRunning = signal(false);
  const aggError = signal<string | null>(null);
  let aggEditorRef: EditorRef | undefined;

  // Indexes state
  const indexes = signal<MongoIndexRow[]>([]);
  const idxLoading = signal(false);
  const idxError = signal<string | null>(null);
  const newIdxKeys = signal('{"field": 1}');
  const newIdxName = signal("");
  const newIdxUnique = signal(false);
  const idxCreating = signal(false);

  function syncEditorToSelection(doc: MongoDocumentRow | null) {
    const next = doc ? doc.prettyJson : "";
    editDraft.set(next);
    editDirty.set(false);
    editError.set(null);
    docEditorRef?.setValue(next);
  }

  async function loadDocuments(resetPage = false) {
    const cid = connectionId();
    const db = dbName();
    const coll = collName();
    if (!cid || !coll) return;
    if (!openNativeId(cid)) {
      loadError.set("当前连接已断开，请重新连接后再查询");
      return;
    }

    const parsedFilter = parseJsonObjectInput(filterText(), "筛选条件");
    if (!parsedFilter.ok) {
      loadError.set(parsedFilter.error);
      return;
    }
    const parsedSort = parseJsonObjectInput(sortText(), "排序条件");
    if (!parsedSort.ok) {
      loadError.set(parsedSort.error);
      return;
    }

    const nextPage = resetPage ? 0 : pageIndex();
    if (resetPage) pageIndex.set(0);
    loading.set(true);
    loadError.set(null);
    checkedFilters.set([]);

    try {
      const findCmd = buildFindCmd({
        db,
        collection: coll,
        filter: parsedFilter.value,
        sort: parsedSort.value,
        skip: nextPage * PAGE_SIZE,
        limit: PAGE_SIZE,
      });
      const countCmd = buildCountCmd(db, coll, parsedFilter.value);
      const [findRes, countRes] = await Promise.all([
        execute(cid, findCmd, { maxRows: PAGE_SIZE }),
        execute(cid, countCmd, { maxRows: 1 }).catch(() => null),
      ]);
      const parsedDocs = parseMongoDocumentRows(findRes);
      docs.set(parsedDocs);
      hasMore.set(Boolean(findRes.truncated));
      totalCount.set(countRes ? parseMongoCount(countRes) : null);
      selectedIdx.set(0);
      syncEditorToSelection(parsedDocs[0] ?? null);
    } catch (err) {
      loadError.set(errorText(err));
    } finally {
      loading.set(false);
    }
  }

  async function loadIndexes() {
    const cid = connectionId();
    const db = dbName();
    const coll = collName();
    if (!cid || !coll || !openNativeId(cid)) return;
    idxLoading.set(true);
    idxError.set(null);
    try {
      const res = await execute(cid, buildIndexesCmd(db, coll), { maxRows: 200 });
      indexes.set(parseMongoIndexes(res));
    } catch (err) {
      idxError.set(errorText(err));
    } finally {
      idxLoading.set(false);
    }
  }

  // Initial load on mount
  let loadedOnce = false;
  effect(() => {
    const cid = connectionId();
    const coll = collName();
    if (!loadedOnce && cid && coll && openNativeId(cid)) {
      loadedOnce = true;
      void loadDocuments(true);
    }
  });

  function selectDocument(idx: number) {
    selectedIdx.set(idx);
    syncEditorToSelection(docs()[idx] ?? null);
  }

  function formatCurrentDraft() {
    const parsed = parseJsonObjectInput(editDraft(), "文档内容");
    if (!parsed.ok) {
      editError.set(parsed.error);
      return;
    }
    const pretty = JSON.stringify(parsed.value, null, 2);
    editDraft.set(pretty);
    docEditorRef?.setValue(pretty);
    editError.set(null);
  }

  async function saveEditedDocument() {
    const cid = connectionId();
    const doc = selectedDoc();
    if (!cid || !doc || readOnly()) return;
    if (!doc.idFilter) {
      editError.set("该文档缺少 _id 字段，无法按主键替换保存");
      return;
    }
    const parsed = parseJsonObjectInput(editDraft(), "文档内容");
    if (!parsed.ok) {
      editError.set(parsed.error);
      return;
    }
    if (isProd()) {
      const { action } = await AlertDialog.show({
        title: "【生产环境】确认覆盖保存文档？",
        description: `将覆盖更新生产集合「${dbName()}.${collName()}」中 _id = ${doc.idPreview} 的文档，修改立即生效且无法撤销。`,
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "save", label: "确认写入生产库", role: "destructive" },
        ],
        closeOnEscape: true,
      });
      if (action !== "save") return;
    }
    savingEdit.set(true);
    editError.set(null);
    try {
      const cmd = buildReplaceCmd(dbName(), collName(), doc.idFilter, parsed.value);
      await execute(cid, cmd, { maxRows: 1, allowMutation: true });
      status.set(`已保存文档 ${doc.idPreview}`);
      await loadDocuments(false);
    } catch (err) {
      editError.set(errorText(err));
    } finally {
      savingEdit.set(false);
    }
  }

  async function deleteSingleDocument(doc: MongoDocumentRow) {
    const cid = connectionId();
    if (!cid || readOnly() || !doc.idFilter) return;
    const { action } = await AlertDialog.show({
      title: isProd() ? "【生产环境】确认永久删除此文档？" : "确认删除此文档？",
      description: `集合「${dbName()}.${collName()}」\n_id: ${doc.idPreview}\n\n删除后立即生效，无法撤销。`,
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "delete", label: isProd() ? "确认在生产环境删除" : "删除文档", role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action !== "delete") return;
    try {
      await execute(cid, buildDeleteOneCmd(dbName(), collName(), doc.idFilter), {
        maxRows: 1,
        allowMutation: true,
      });
      status.set(`已删除文档 ${doc.idPreview}`);
      await loadDocuments(false);
    } catch (err) {
      loadError.set(errorText(err));
    }
  }

  async function deleteSelectedBatch() {
    const cid = connectionId();
    const list = checkedFilters();
    if (!cid || readOnly() || !list.length) return;
    const { action } = await AlertDialog.show({
      title: isProd() ? `【生产环境】确认批量删除 ${list.length} 条文档？` : `确认批量删除 ${list.length} 条文档？`,
      description: `将从集合「${dbName()}.${collName()}」永久删除已勾选的 ${list.length} 条文档，删除后无法撤销。`,
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "delete", label: isProd() ? "确认在生产环境删除" : `删除 ${list.length} 条文档`, role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action !== "delete") return;
    let deleted = 0;
    try {
      for (const idFilter of list) {
        await execute(cid, buildDeleteOneCmd(dbName(), collName(), idFilter), {
          maxRows: 1,
          allowMutation: true,
        });
        deleted++;
      }
      checkedFilters.set([]);
      multiSelect.set(false);
      status.set(`已批量删除 ${deleted} 条文档`);
      await loadDocuments(false);
    } catch (err) {
      loadError.set(`已删除 ${deleted} 条，后续失败：${errorText(err)}`);
      await loadDocuments(false);
    }
  }

  async function insertNewDocument(doc: Record<string, unknown>) {
    const cid = connectionId();
    if (!cid || readOnly()) return;
    await execute(cid, buildInsertCmd(dbName(), collName(), doc), {
      maxRows: 1,
      allowMutation: true,
    });
    status.set(`已在「${dbName()}.${collName()}」中写入 1 条新文档`);
    await loadDocuments(true);
  }

  async function runAggregation() {
    const cid = connectionId();
    if (!cid) return;
    const parsed = parseJsonArrayInput(aggText(), "聚合管道");
    if (!parsed.ok) {
      aggError.set(parsed.error);
      return;
    }
    const cmd = buildAggregateCmd(dbName(), collName(), parsed.value, 200);
    const mutates = isMutatingMongoCommand(cmd);
    if (mutates) {
      if (readOnly()) {
        aggError.set("当前连接处于只读保护模式，禁止执行包含 $out / $merge 的写入聚合管道");
        return;
      }
      const { action } = await AlertDialog.show({
        title: isProd() ? "【生产环境】确认执行写入型聚合管道？" : "确认执行写入型聚合管道？",
        description: "该聚合管道包含 $out 或 $merge 阶段，会向目标集合写入或覆盖数据。",
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "run", label: "确认执行", role: "destructive" },
        ],
        closeOnEscape: true,
      });
      if (action !== "run") return;
    }
    aggRunning.set(true);
    aggError.set(null);
    try {
      const res = await execute(cid, cmd, { maxRows: 200, allowMutation: mutates });
      aggDocs.set(parseMongoDocumentRows(res));
      aggElapsedMs.set(res.elapsedMs);
    } catch (err) {
      aggError.set(errorText(err));
    } finally {
      aggRunning.set(false);
    }
  }

  async function createIndex() {
    const cid = connectionId();
    if (!cid || readOnly()) return;
    const parsed = parseJsonObjectInput(newIdxKeys(), "索引字段");
    if (!parsed.ok || Object.keys(parsed.value).length === 0) {
      idxError.set(parsed.ok ? "请至少指定一个索引字段，如 {\"email\": 1}" : parsed.error);
      return;
    }
    if (isProd()) {
      const { action } = await AlertDialog.show({
        title: "【生产环境】确认创建索引？",
        description: `将在生产集合「${dbName()}.${collName()}」上创建索引 ${JSON.stringify(parsed.value)}。`,
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "create", label: "确认创建", role: "destructive" },
        ],
        closeOnEscape: true,
      });
      if (action !== "create") return;
    }
    idxCreating.set(true);
    idxError.set(null);
    try {
      await execute(cid, buildCreateIndexCmd(dbName(), collName(), parsed.value, newIdxName().trim(), newIdxUnique()), {
        maxRows: 1,
        allowMutation: true,
      });
      newIdxName.set("");
      newIdxUnique.set(false);
      status.set("索引已创建");
      await loadIndexes();
    } catch (err) {
      idxError.set(errorText(err));
    } finally {
      idxCreating.set(false);
    }
  }

  async function dropIndex(name: string) {
    const cid = connectionId();
    if (!cid || readOnly() || name === "_id_") return;
    const { action } = await AlertDialog.show({
      title: isProd() ? `【生产环境】确认删除索引「${name}」？` : `确认删除索引「${name}」？`,
      description: `将从集合「${dbName()}.${collName()}」删除索引「${name}」，操作立即生效。`,
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "drop", label: "删除索引", role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action !== "drop") return;
    try {
      await execute(cid, buildDropIndexCmd(dbName(), collName(), name), {
        maxRows: 1,
        allowMutation: true,
      });
      status.set(`已删除索引 ${name}`);
      await loadIndexes();
    } catch (err) {
      idxError.set(errorText(err));
    }
  }

  function openConsole() {
    const cid = connectionId();
    if (!cid) return;
    newQueryTab(
      `use ${dbName()};\ndb.${collName()}.find(${filterText().trim() || "{}"})`,
      `MongoDB ${dbName()}.${collName()}`,
      cid,
    );
  }

  function toggleChecked(idFilter: string) {
    const cur = checkedFilters();
    checkedFilters.set(cur.includes(idFilter) ? cur.filter((x) => x !== idFilter) : [...cur, idFilter]);
  }

  const pageRangeText = computed(() => {
    const count = docs().length;
    const start = pageIndex() * PAGE_SIZE + 1;
    const end = start + count - 1;
    const total = totalCount();
    if (count === 0) return total != null ? `共 ${total} 条文档` : "0 条文档";
    return total != null ? `第 ${start}–${end} 条 / 共 ${total} 条` : `第 ${start}–${end} 条`;
  });

  return (
    <View class="flex-1 bg-background">
      {/* Top toolbar */}
      <View class="flex-row items-center gap-1.5 px-3 h-10 border-b border-border bg-muted/20 min-w-0 overflow-hidden">
        <View class="flex-row items-center gap-1.5 min-w-0 shrink">
          <Icon name="table" size={14} tone="signal" />
          <Text class="text-ui-sm font-mono font-medium text-foreground line-clamp-1">{`${dbName()}.${collName()}`}</Text>
          {totalCount() != null ? <Badge label={`${totalCount()} 条`} /> : null}
          {readOnly() ? <Badge tone="warning" label={isView() ? "只读视图" : "只读保护"} /> : null}
        </View>
        <ToolbarSeparator />
        <Segmented
          label="MongoDB 视图模式"
          inline
          size="sm"
          value={subMode()}
          options={[
            { value: "documents", label: "文档" },
            { value: "aggregate", label: "聚合" },
            { value: "indexes", label: "索引" },
          ]}
          onChange={(v) => {
            subMode.set(v);
            if (v === "indexes") void loadIndexes();
          }}
        />
        <View class="flex-1 min-w-2" />
        <View class="flex-row items-center gap-1 shrink-0">
          {subMode() === "documents" && !readOnly() ? (
            <>
              <Button
                label="新增文档"
                icon="plus"
                variant="primary"
                size="sm"
                onPress={() => newDocOpen.set(true)}
              />
              <Button
                label={multiSelect() ? "退出多选" : "批量删除"}
                variant={multiSelect() ? "secondary" : "ghost"}
                size="sm"
                onPress={() => {
                  const next = !multiSelect();
                  multiSelect.set(next);
                  if (!next) checkedFilters.set([]);
                }}
              />
            </>
          ) : null}
          <IconButton
            label="MongoDB 服务状态"
            icon="database"
            size="sm"
            tone="muted-foreground"
            onPress={() => serverInfoOpen.set(true)}
          />
          <Button label="命令终端" icon="query" variant="ghost" size="sm" onPress={openConsole} />
          <IconButton
            label="刷新当前集合"
            icon="refresh"
            size="sm"
            tone="muted-foreground"
            onPress={() => (subMode() === "indexes" ? void loadIndexes() : void loadDocuments(false))}
          />
        </View>
      </View>

      {subMode() === "documents" ? (
        <View class="flex-1 min-h-0">
          {/* Filter + Sort bar */}
          <View class="flex-row items-center gap-1.5 px-3 py-1.5 border-b border-border/70 bg-background min-w-0">
            <Text class="text-ui-xs text-muted-foreground shrink-0">筛选</Text>
            <View class="flex-1 min-w-36">
              <TextField
                label="文档筛选条件 JSON"
                mono
                value={filterText()}
                placeholder='{ "status": "active" }'
                onChange={(v) => filterText.set(v)}
                onSubmit={() => void loadDocuments(true)}
              />
            </View>
            <Text class="text-ui-xs text-muted-foreground shrink-0">排序</Text>
            <View class="w-40 shrink-0">
              <TextField
                label="文档排序条件 JSON"
                mono
                value={sortText()}
                placeholder='{ "_id": -1 }'
                onChange={(v) => sortText.set(v)}
                onSubmit={() => void loadDocuments(true)}
              />
            </View>
            <Button label="查询" icon="search" variant="secondary" size="sm" loading={loading()} onPress={() => void loadDocuments(true)} />
            <Button
              label="重置"
              variant="ghost"
              size="sm"
              onPress={() => {
                filterText.set("{}");
                sortText.set('{"_id": -1}');
                void loadDocuments(true);
              }}
            />
          </View>

          {loadError() ? (
            <View class="px-3 pt-2">
              <Notice tone="danger" text={loadError()!} />
            </View>
          ) : null}

          {multiSelect() && !readOnly() ? (
            <View class="flex-row items-center gap-2 px-3 py-1.5 border-b border-border bg-muted/40">
              <Text class="text-ui-xs font-medium text-foreground">{`已选 ${checkedFilters().length} 条文档`}</Text>
              <Button
                label="全选本页"
                variant="ghost"
                size="sm"
                onPress={() => checkedFilters.set(docs().map((d) => d.idFilter).filter(Boolean))}
              />
              <Button label="清空勾选" variant="ghost" size="sm" onPress={() => checkedFilters.set([])} />
              <View class="flex-1" />
              <Button
                label={`删除已选 (${checkedFilters().length})`}
                variant="danger"
                size="sm"
                disabled={checkedFilters().length === 0}
                onPress={() => void deleteSelectedBatch()}
              />
            </View>
          ) : null}

          {!loading() && docs().length === 0 ? (
            <Empty
              icon="table"
              title="没有匹配的文档"
              detail={filterText().trim() && filterText().trim() !== "{}" ? "可尝试放宽 JSON 筛选条件或点击「重置」" : "该集合当前为空，点击右上角「新增文档」写入第一条记录"}
            />
          ) : (
            <ResizablePanelGroup class="flex-1 min-h-0" axis="horizontal" handleClass="w-px bg-border hover:bg-signal/60 active:bg-signal transition-colors duration-100">
              {/* Left: Document List */}
              <ResizablePanel size={380} minSize={240} maxSize={620}>
                <View class="flex-1 min-h-0">
                  <Scroll class="flex-1">
                    <View class="p-1.5 gap-1">
                      {docs().map((doc, idx) => {
                        const active = () => selectedIdx() === idx;
                        const checked = () => Boolean(doc.idFilter && checkedFilters().includes(doc.idFilter));
                        return (
                          <View
                            class={`flex-row items-start gap-1.5 px-2.5 py-2 rounded-(--radius) border transition-colors duration-100 ${
                              active()
                                ? "bg-signal/10 border-signal/50"
                                : "bg-background border-border/50 hover:bg-accent/50"
                            }`}
                          >
                            {multiSelect() && !readOnly() && doc.idFilter ? (
                              <View class="pt-0.5 shrink-0">
                                <CheckField
                                  label={`选择文档 ${doc.idPreview}`}
                                  checked={checked()}
                                  onChange={() => toggleChecked(doc.idFilter)}
                                />
                              </View>
                            ) : null}
                            <BaseButton
                              class="flex-1 min-w-0 gap-1"
                              accessibilityLabel={`文档 ${doc.idPreview}`}
                              onPress={() => selectDocument(idx)}
                            >
                              <View class="flex-row items-center justify-between gap-2">
                                <Text class="text-ui-xs font-mono font-semibold text-signal line-clamp-1">{doc.idPreview}</Text>
                                <Text class="text-ui-xs text-muted-foreground shrink-0">{`${doc.fields} 字段`}</Text>
                              </View>
                              <Text class="text-ui-xs font-mono text-muted-foreground line-clamp-2">{doc.summary}</Text>
                            </BaseButton>
                          </View>
                        );
                      })}
                    </View>
                  </Scroll>
                  {/* Pager footer */}
                  <View class="flex-row items-center justify-between px-3 h-8 border-t border-border bg-muted/40">
                    <Text class="text-ui-xs text-muted-foreground">{pageRangeText()}</Text>
                    <View class="flex-row items-center gap-1">
                      <Button
                        label="上一页"
                        variant="ghost"
                        size="sm"
                        disabled={pageIndex() === 0 || loading()}
                        onPress={() => {
                          pageIndex.set(Math.max(0, pageIndex() - 1));
                          void loadDocuments(false);
                        }}
                      />
                      <Button
                        label="下一页"
                        variant="ghost"
                        size="sm"
                        disabled={!hasMore() || loading()}
                        onPress={() => {
                          pageIndex.set(pageIndex() + 1);
                          void loadDocuments(false);
                        }}
                      />
                    </View>
                  </View>
                </View>
              </ResizablePanel>

              {/* Right: Full JSON Document Inspector / Editor */}
              <ResizablePanel minSize={300}>
                {selectedDoc() ? (
                  <View class="flex-1 min-h-0">
                    <View class="flex-row items-center gap-1.5 px-3 h-9 border-b border-border bg-muted/20 min-w-0">
                      <Text class="text-ui-xs font-mono text-muted-foreground shrink-0">_id</Text>
                      <Text class="flex-1 min-w-0 text-ui-xs font-mono text-foreground line-clamp-1">{selectedDoc()!.idPreview}</Text>
                      {editDirty() ? <Badge tone="warning" label="未保存" /> : null}
                      <Button
                        label="复制 JSON"
                        icon="copy"
                        variant="ghost"
                        size="sm"
                        onPress={() => void copyText(editDraft(), "文档 JSON")}
                      />
                      {!readOnly() ? (
                        <>
                          <Button label="格式化" variant="ghost" size="sm" onPress={formatCurrentDraft} />
                          <Button
                            label={savingEdit() ? "保存中…" : "保存修改"}
                            variant="primary"
                            size="sm"
                            loading={savingEdit()}
                            disabled={!editDirty()}
                            onPress={() => void saveEditedDocument()}
                          />
                          <Button
                            label="删除文档"
                            variant="danger"
                            size="sm"
                            onPress={() => void deleteSingleDocument(selectedDoc()!)}
                          />
                        </>
                      ) : null}
                    </View>
                    {editError() ? (
                      <View class="px-3 pt-2">
                        <Notice tone="danger" text={editError()!} />
                      </View>
                    ) : null}
                    <Editor
                      class="flex-1 bg-background"
                      accessibilityLabel="MongoDB 文档 JSON 编辑器"
                      language="json"
                      highlighting={false}
                      readOnly={readOnly()}
                      fontFamily={appearance().editorFont}
                      fontSize={appearance().editorFontSize}
                      lineNumbers
                      softWrap
                      defaultValue={editDraft()}
                      ref={(r) => {
                        docEditorRef = r;
                      }}
                      onChange={({ value }) => {
                        editDraft.set(value);
                        editDirty.set(value !== (selectedDoc()?.prettyJson ?? ""));
                        if (editError()) editError.set(null);
                      }}
                    />
                  </View>
                ) : (
                  <Empty icon="file-code" title="选择左侧文档查看或编辑完整 JSON" />
                )}
              </ResizablePanel>
            </ResizablePanelGroup>
          )}
        </View>
      ) : subMode() === "aggregate" ? (
        <View class="flex-1 min-h-0 p-3 gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-ui-xs text-muted-foreground">输入标准聚合管道 JSON 数组（如 $match / $group / $sort / $project / $limit）</Text>
            <View class="flex-row items-center gap-1.5">
              <Button
                label="格式化管道"
                variant="ghost"
                size="sm"
                onPress={() => {
                  const formatted = formatJsonText(aggText());
                  aggText.set(formatted);
                  aggEditorRef?.setValue(formatted);
                }}
              />
              {aggDocs().length > 0 ? (
                <Button
                  label="复制结果 JSON"
                  icon="copy"
                  variant="ghost"
                  size="sm"
                  onPress={() => void copyText(`[\n${aggDocs().map((d) => d.prettyJson).join(",\n")}\n]`, "聚合结果")}
                />
              ) : null}
              <Button
                label={aggRunning() ? "运行中…" : "运行聚合"}
                icon="play"
                variant="primary"
                size="sm"
                loading={aggRunning()}
                onPress={() => void runAggregation()}
              />
            </View>
          </View>
          {aggError() ? <Notice tone="danger" text={aggError()!} /> : null}
          <ResizablePanelGroup class="flex-1 min-h-0" axis="vertical" handleClass="h-px bg-border hover:bg-signal/60 active:bg-signal transition-colors duration-100">
            <ResizablePanel size={180} minSize={100}>
              <View class="flex-1 rounded-(--radius) border border-border overflow-hidden">
                <Editor
                  class="flex-1 bg-background"
                  accessibilityLabel="MongoDB 聚合管道编辑器"
                  language="json"
                  highlighting={false}
                  fontFamily={appearance().editorFont}
                  fontSize={appearance().editorFontSize}
                  lineNumbers
                  softWrap
                  defaultValue={aggText()}
                  ref={(r) => {
                    aggEditorRef = r;
                  }}
                  onChange={({ value }) => {
                    aggText.set(value);
                    if (aggError()) aggError.set(null);
                  }}
                />
              </View>
            </ResizablePanel>
            <ResizablePanel minSize={120}>
              <View class="flex-1 pt-2 gap-1.5">
                <Text class="text-ui-xs text-muted-foreground">
                  {aggElapsedMs() != null
                    ? `聚合结果：返回 ${aggDocs().length} 条文档 · ${aggElapsedMs()} ms`
                    : "点击「运行聚合」查看结果"}
                </Text>
                <Scroll class="flex-1 rounded-(--radius) border border-border bg-muted/15">
                  <View class="p-2 gap-2">
                    {aggDocs().map((doc, idx) => (
                      <View class="p-2.5 rounded-(--radius) border border-border/70 bg-background gap-1">
                        <Text class="text-ui-xs font-mono text-muted-foreground">{`#${idx + 1} · ${doc.idPreview}`}</Text>
                        <Text class="text-ui-xs font-mono text-foreground">{doc.prettyJson}</Text>
                      </View>
                    ))}
                  </View>
                </Scroll>
              </View>
            </ResizablePanel>
          </ResizablePanelGroup>
        </View>
      ) : (
        <Scroll class="flex-1 p-4">
          <View class="gap-4 max-w-3xl">
            {idxError() ? <Notice tone="danger" text={idxError()!} /> : null}
            <View class="gap-2">
              <Text class="text-ui-sm font-semibold text-foreground">{`当前索引 (${indexes().length})`}</Text>
              {idxLoading() ? (
                <Text class="text-ui-sm text-muted-foreground">正在读取索引…</Text>
              ) : (
                <View class="rounded-(--radius) border border-border bg-background overflow-hidden">
                  {indexes().map((idx, i) => (
                    <View class={`flex-row items-center gap-3 px-3 py-2 ${i > 0 ? "border-t border-border/70" : ""}`}>
                      <View class="flex-1 min-w-0 gap-0.5">
                        <View class="flex-row items-center gap-1.5">
                          <Text class="text-ui-sm font-mono font-medium text-foreground">{idx.name}</Text>
                          {idx.unique ? <Badge tone="signal" label="唯一" /> : null}
                          {idx.sparse ? <Badge label="稀疏" /> : null}
                          {idx.ttlSeconds != null ? <Badge tone="warning" label={`TTL ${idx.ttlSeconds}s`} /> : null}
                        </View>
                        <Text class="text-ui-xs font-mono text-muted-foreground">{idx.keys}</Text>
                      </View>
                      {!readOnly() && idx.name !== "_id_" ? (
                        <Button label="删除索引" variant="danger" size="sm" onPress={() => void dropIndex(idx.name)} />
                      ) : null}
                    </View>
                  ))}
                </View>
              )}
            </View>

            {!readOnly() ? (
              <View class="p-3.5 rounded-(--radius) border border-border bg-muted/20 gap-3">
                <Text class="text-ui-sm font-semibold text-foreground">新建索引</Text>
                <Row label="索引字段 JSON" hint='如 {"email": 1} 或复合索引 {"tenantId": 1, "createdAt": -1}'>
                  <TextField label="索引字段 JSON" mono value={newIdxKeys()} onChange={(v) => newIdxKeys.set(v)} />
                </Row>
                <Row label="索引名称" hint="可选；留空由 MongoDB 自动命名">
                  <TextField label="索引名称" value={newIdxName()} placeholder="可留空" onChange={(v) => newIdxName.set(v)} />
                </Row>
                <Row label="">
                  <CheckField label="唯一索引（Unique）" checked={newIdxUnique()} onChange={(v) => newIdxUnique.set(v)} />
                </Row>
                <View class="flex-row justify-end">
                  <Button label={idxCreating() ? "创建中…" : "创建索引"} variant="primary" size="sm" loading={idxCreating()} onPress={() => void createIndex()} />
                </View>
              </View>
            ) : null}
          </View>
        </Scroll>
      )}

      {newDocOpen() ? (
        <NewDocumentModal
          db={dbName()}
          collection={collName()}
          isProd={isProd()}
          onInsert={insertNewDocument}
          onClose={() => newDocOpen.set(false)}
        />
      ) : null}
      {serverInfoOpen() && connectionId() ? (
        <MongoServerInfoModal connectionId={connectionId()!} onClose={() => serverInfoOpen.set(false)} />
      ) : null}
    </View>
  );
}
