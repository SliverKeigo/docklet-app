// Dedicated Redis Key Browser & Visual Value Editor tab:
// - Left pane: SCAN incremental key list / `:` prefix tree with pattern & type filters
// - Right pane: inspector & CRUD editor for String (with JSON formatting & KEEPTTL),
//   Hash, List, Set, ZSet, and Stream, plus TTL / Rename / Delete & read-only/prod guards.
import { cleanup, computed, effect, keymap, Scroll, signal, Text, untracked, View } from "nsh";
import { AlertDialog, Button as BaseButton, Editor, ResizablePanel, ResizablePanelGroup, type EditorRef } from "nsh/base";
import {
  buildBatchDeleteCommand,
  buildPrefixTree,
  chunkKeys,
  formatBytes,
  formatDurationUs,
  formatHitRate,
  formatTtl,
  parseInspectRows,
  parseRedisInfoRows,
  parseRedisIntReply,
  parseRedisSlowlogRows,
  parseScanRows,
  quoteRedisArg,
  REDIS_TYPE_META,
  type RedisKeyDetail,
  type RedisKeyMeta,
  type RedisPrefixNode,
  type RedisServerInfo,
  type RedisSlowlogEntry,
} from "../redis/commands";
import { appearance, editorLineHeightPx } from "../state/appearance";
import { confirmMutation, copyText } from "../state/commands";
import { errorText, execute, loadRedisKeyspace, openNativeId, redisKeyspaces, redisRefreshRevision } from "../state/live";
import { connectionOf, isProdConnection, isReadOnlyConnection, newQueryTab, status, tabs, updateTab } from "../state/store";
import { ENVIRONMENT_META } from "../types/app";
import { Button, IconButton } from "../ui/Button";
import { Row, SearchField, Segmented, SelectField, TextField } from "../ui/form";
import { Icon } from "../ui/Icon";
import { Badge, Empty, Notice, Panel, ToolbarSeparator } from "../ui/surface";
import { inspectJson } from "./ValueViewer";

type KeyTypeFilter = "all" | "string" | "hash" | "list" | "set" | "zset" | "stream";
type NewKeyType = "string" | "hash" | "list" | "set" | "zset";
type KeyViewMode = "flat" | "tree";

const SCAN_COUNT = 100;
const INSPECT_LIMIT = 500;
const UNLINK_BATCH_SIZE = 200;
const MAX_BATCH_SCAN_KEYS = 20_000;
const BATCH_PREVIEW_LIMIT = 50;

function typeBadge(type: string, fixedWidth = false) {
  const meta = REDIS_TYPE_META[type] ?? { short: type.slice(0, 4).toUpperCase() || "KEY", label: type, tone: "neutral" as const };
  return <Badge tone={meta.tone} mono label={meta.short} class={fixedWidth ? "w-11 items-center" : undefined} />;
}

/** Modal for creating a new Redis key (String / Hash / List / Set / ZSet) with optional TTL. */
function NewKeyModal(props: {
  db: number;
  connectionName: string;
  onCreate: (args: { key: string; type: NewKeyType; value: string; field: string; score: string; ttl: string }) => Promise<string | null>;
  onClose: () => void;
}) {
  const key = signal("");
  const type = signal<NewKeyType>("string");
  const value = signal("");
  const field = signal("");
  const score = signal("0");
  const ttl = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);

  async function submit() {
    if (busy()) return;
    if (!key().trim()) {
      error.set("请输入键名");
      return;
    }
    if (type() === "hash" && !field().trim()) {
      error.set("请输入 Hash 的初始字段名");
      return;
    }
    if (type() === "zset" && (!Number.isFinite(Number(score().trim() || "NaN")))) {
      error.set("ZSet 分数必须是有效数字");
      return;
    }
    if (ttl().trim()) {
      const n = Number(ttl().trim());
      if (!Number.isInteger(n) || n <= 0) {
        error.set("过期时间（秒）必须是正整数，留空表示永不过期");
        return;
      }
    }
    busy.set(true);
    error.set(null);
    const err = await props.onCreate({
      key: key().trim(),
      type: type(),
      value: value(),
      field: field().trim(),
      score: score().trim() || "0",
      ttl: ttl().trim(),
    });
    busy.set(false);
    if (err) error.set(err);
    else props.onClose();
  }

  keymap.bind({ escape: props.onClose, "mod+enter": () => void submit() }, { when: "always" });

  return (
    <Panel
      label="新建 Redis 键"
      icon="plus"
      title="新建 Redis 键"
      subtitle={`${props.connectionName} · db${props.db} · 创建后立即写入 Redis`}
      width="md"
      onClose={props.onClose}
      footer={
        <>
          <Button label="取消" onPress={props.onClose} />
          <Button label={busy() ? "写入中…" : "创建并写入"} variant="primary" loading={busy()} onPress={() => void submit()} />
        </>
      }
    >
      <View class="gap-3 px-5 py-3">
        <Row label="键名">
          <TextField label="新键名" mono autoFocus placeholder="例如 user:1001 或 config:feature" value={key()} onChange={(v) => key.set(v)} />
        </Row>
        <Row label="数据类型">
          <Segmented<NewKeyType>
            label="新键数据类型"
            bareLabels
            value={type()}
            options={[
              { value: "string", label: "String" },
              { value: "hash", label: "Hash" },
              { value: "list", label: "List" },
              { value: "set", label: "Set" },
              { value: "zset", label: "ZSet" },
            ]}
            onChange={(v) => type.set(v)}
          />
        </Row>
        {type() === "hash" ? (
          <Row label="初始字段">
            <TextField label="初始字段名" mono placeholder="field" value={field()} onChange={(v) => field.set(v)} />
          </Row>
        ) : null}
        {type() === "zset" ? (
          <Row label="初始分数">
            <TextField label="初始分数" mono placeholder="0" value={score()} onChange={(v) => score.set(v)} />
          </Row>
        ) : null}
        <Row label={type() === "set" || type() === "zset" ? "初始成员" : "初始值"}>
          <TextField label="初始值" mono placeholder="输入初始值" value={value()} onChange={(v) => value.set(v)} onSubmit={() => void submit()} />
        </Row>
        <Row label="过期时间" hint="单位：秒；留空表示永不过期">
          <TextField label="过期秒数" mono placeholder="可选，如 3600" value={ttl()} onChange={(v) => ttl.set(v)} />
        </Row>
        {error() ? <Notice tone="danger" text={error()!} /> : null}
      </View>
    </Panel>
  );
}

/** Modal for updating key TTL or renaming a key. */
function KeyMetaModal(props: {
  mode: "ttl" | "rename";
  keyName: string;
  currentTtlSec: number;
  onSaveTtl: (seconds: number | null) => Promise<string | null>;
  onRename: (nextKey: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const draft = signal(
    props.mode === "ttl"
      ? (props.currentTtlSec > 0 ? String(props.currentTtlSec) : "")
      : props.keyName,
  );
  const busy = signal(false);
  const error = signal<string | null>(null);

  async function submit(persist = false) {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    let err: string | null = null;
    if (props.mode === "ttl") {
      if (persist || !draft().trim()) {
        err = await props.onSaveTtl(null);
      } else {
        const sec = Number(draft().trim());
        if (!Number.isInteger(sec) || sec <= 0) {
          busy.set(false);
          error.set("请输入正整数秒数，或点击「设为永不过期」");
          return;
        }
        err = await props.onSaveTtl(sec);
      }
    } else {
      const next = draft().trim();
      if (!next) {
        busy.set(false);
        error.set("新键名不能为空");
        return;
      }
      if (next === props.keyName) {
        busy.set(false);
        props.onClose();
        return;
      }
      err = await props.onRename(next);
    }
    busy.set(false);
    if (err) error.set(err);
    else props.onClose();
  }

  keymap.bind({ escape: props.onClose, enter: () => void submit(false) }, { when: "always" });

  return (
    <Panel
      label={props.mode === "ttl" ? "修改过期时间" : "重命名键"}
      icon="pencil"
      title={props.mode === "ttl" ? "修改键的过期时间（TTL）" : "重命名 Redis 键"}
      subtitle={props.keyName}
      width="sm"
      onClose={props.onClose}
      footerStart={
        props.mode === "ttl" ? (
          <Button label="设为永不过期" variant="ghost" disabled={busy()} onPress={() => void submit(true)} />
        ) : undefined
      }
      footer={
        <>
          <Button label="取消" onPress={props.onClose} />
          <Button label={busy() ? "保存中…" : "确认写入"} variant="primary" loading={busy()} onPress={() => void submit(false)} />
        </>
      }
    >
      <View class="gap-3 px-5 py-3">
        <Row
          label={props.mode === "ttl" ? "过期秒数" : "新键名"}
          hint={props.mode === "ttl" ? "输入正整数秒数（如 3600），留空则移除过期时间" : "若目标键已存在将被覆盖（RENAME）"}
        >
          <TextField
            label={props.mode === "ttl" ? "新 TTL 秒数" : "重命名目标键名"}
            mono
            autoFocus
            value={draft()}
            onChange={(v) => draft.set(v)}
            onSubmit={() => void submit(false)}
          />
        </Row>
        {error() ? <Notice tone="danger" text={error()!} /> : null}
      </View>
    </Panel>
  );
}

/** Modal for scanning & previewing keys by glob pattern, then deleting them in non-blocking UNLINK batches. */
function BatchDeleteModal(props: {
  db: number;
  connectionId: string;
  connectionName: string;
  isProd: boolean;
  initialPattern: string;
  onDeleteKeys: (
    targetKeys: string[],
    onProgress: (done: number, total: number) => void,
    isCancelled: () => boolean,
  ) => Promise<{ deleted: number; cancelled: boolean; error: string | null }>;
  onClose: () => void;
}) {
  const pat = signal(props.initialPattern.trim() || "*");
  const scanning = signal(false);
  const deleting = signal(false);
  const scanned = signal(false);
  const scannedPattern = signal("");
  const scanStopped = signal(false);
  const matched = signal<RedisKeyMeta[]>([]);
  const capped = signal(false);
  const progress = signal({ done: 0, total: 0 });
  const error = signal<string | null>(null);

  let alive = true;
  let scanSeq = 0;
  let cancelScan = false;
  let cancelDelete = false;
  cleanup(() => {
    alive = false;
    cancelScan = true;
    cancelDelete = true;
  });

  async function scanPreview() {
    if (deleting()) return;
    const p = pat().trim();
    if (!p) {
      error.set("请输入匹配模式，例如 user:* 或 rq:job:*");
      return;
    }
    const seq = ++scanSeq;
    cancelScan = false;
    scanning.set(true);
    scanned.set(false);
    scanStopped.set(false);
    capped.set(false);
    error.set(null);
    matched.set([]);

    const seen = new Set<string>();
    const collected: RedisKeyMeta[] = [];
    let cur = "0";
    try {
      while (alive && seq === scanSeq && !cancelScan) {
        const res = await execute(
          props.connectionId,
          `@SCAN ${props.db} ${quoteRedisArg(cur)} ${quoteRedisArg(p)} 500`,
          { maxRows: 2000 },
        );
        if (!alive || seq !== scanSeq) return;
        const parsed = parseScanRows(res);
        for (const item of parsed.keys) {
          if (!seen.has(item.key)) {
            seen.add(item.key);
            collected.push(item);
            if (collected.length >= MAX_BATCH_SCAN_KEYS) {
              capped.set(true);
              break;
            }
          }
        }
        matched.set([...collected]);
        cur = parsed.cursor;
        if (cur === "0" || collected.length >= MAX_BATCH_SCAN_KEYS) break;
      }
      if (alive && seq === scanSeq) {
        scannedPattern.set(p);
        scanStopped.set(cancelScan);
        scanned.set(true);
      }
    } catch (err) {
      if (alive && seq === scanSeq) error.set(`扫描失败：${errorText(err)}`);
    } finally {
      if (alive && seq === scanSeq) scanning.set(false);
    }
  }

  async function confirmDelete() {
    if (scanning() || deleting()) return;
    const p = pat().trim();
    const list = matched();
    if (!scanned() || scannedPattern() !== p || !list.length) return;

    if (props.isProd || p === "*") {
      const { action } = await AlertDialog.show({
        title: props.isProd ? `【生产环境】确认永久删除 ${list.length} 个键？` : `确认删除 db${props.db} 中的全部 ${list.length} 个键？`,
        description: `${props.isProd ? "注意：这是标记为「生产」的 Redis 连接。\n" : ""}连接「${props.connectionName}」· db${props.db}\n匹配模式：${p}\n\n将使用 UNLINK 异步永久删除这 ${list.length} 个键，删除后无法恢复。`,
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "ok", label: props.isProd ? `确认在生产环境删除 ${list.length} 个键` : `确认永久删除 ${list.length} 个键`, role: "destructive" },
        ],
        closeOnEscape: true,
      });
      if (action !== "ok" || !alive) return;
    }

    cancelDelete = false;
    deleting.set(true);
    error.set(null);
    progress.set({ done: 0, total: list.length });
    const res = await props.onDeleteKeys(
      list.map((m) => m.key),
      (done, total) => {
        if (alive) progress.set({ done, total });
      },
      () => cancelDelete || !alive,
    );
    if (!alive) return;
    deleting.set(false);
    if (res.error) {
      error.set(res.error);
    } else {
      props.onClose();
    }
  }

  // Run initial dry-run preview right when opened so the user immediately sees matched keys.
  void scanPreview();

  const close = () => {
    if (deleting()) {
      cancelDelete = true;
      return;
    }
    cancelScan = true;
    props.onClose();
  };

  keymap.bind({ escape: close }, { when: "always" });

  const patternStale = computed(() => scanned() && scannedPattern() !== pat().trim());
  const canDelete = computed(
    () => !scanning() && !deleting() && scanned() && !patternStale() && matched().length > 0,
  );
  const previewRows = computed(() => matched().slice(0, BATCH_PREVIEW_LIMIT));

  return (
    <Panel
      label="按模式批量删除键"
      icon="trash"
      title="按模式批量删除 Redis 键"
      subtitle={`${props.connectionName} · db${props.db} · 先 SCAN 预览，再按批 UNLINK 异步删除`}
      width="md"
      onClose={close}
      footerStart={
        deleting() ? (
          <Button label="停止删除" variant="ghost" onPress={() => { cancelDelete = true; }} />
        ) : undefined
      }
      footer={
        <>
          <Button label="取消" disabled={deleting()} onPress={close} />
          <Button
            label={
              deleting()
                ? `删除中 (${progress().done}/${progress().total})…`
                : props.isProd
                  ? `在生产环境永久删除 ${matched().length} 个键`
                  : `永久删除 ${matched().length} 个键`
            }
            icon="trash"
            variant="danger"
            loading={deleting()}
            disabled={!canDelete()}
            onPress={() => void confirmDelete()}
          />
        </>
      }
    >
      <View class="gap-3 px-5 py-3">
        <Row label="匹配模式" hint="支持通配符 *、?、[abc]；修改模式后需点「扫描匹配键」重新预览">
          <View class="flex-row items-center gap-1.5">
            <View class="flex-1 min-w-0">
              <SearchField
                label="批量删除匹配模式"
                size="sm"
                autoFocus
                clearLabel="清除匹配模式"
                placeholder="例如 rq:job:* 或 session:*"
                value={pat()}
                onChange={(v) => pat.set(v)}
                onSubmit={() => void scanPreview()}
              />
            </View>
            {scanning() ? (
              <Button label="停止扫描" variant="secondary" size="sm" onPress={() => { cancelScan = true; }} />
            ) : (
              <Button label="扫描匹配键" icon="search" variant="secondary" size="sm" disabled={deleting()} onPress={() => void scanPreview()} />
            )}
          </View>
        </Row>

        {props.isProd ? (
          <Notice tone="danger" text="当前连接标记为「生产」环境，批量删除后无法恢复，请仔细核对下方匹配列表。" />
        ) : null}
        {pat().trim() === "*" ? (
          <Notice tone="danger" text={`警告：模式「*」将匹配 db${props.db} 中的全部键，请确认这不是误操作。`} />
        ) : null}

        <View class="rounded-(--radius) border border-border bg-muted/20 overflow-hidden">
          <View class="flex-row items-center justify-between gap-2 px-3 h-7 border-b border-border bg-muted/35">
            <Text class="text-ui-xs font-medium text-muted-foreground line-clamp-1">
              {scanning()
                ? `正在全库扫描… 已找到 ${matched().length} 个键`
                : patternStale()
                  ? "匹配模式已修改，请点击「扫描匹配键」刷新预览"
                  : !scanned()
                    ? "点击「扫描匹配键」预览待删除的键"
                    : matched().length === 0
                      ? `db${props.db} 中没有匹配「${scannedPattern()}」的键`
                      : scanStopped()
                        ? `已停止扫描：当前已找到 ${matched().length} 个键（仅包含已扫描部分）`
                        : `共匹配 ${matched().length} 个键${capped() ? `（单次上限 ${MAX_BATCH_SCAN_KEYS}，删完后可再扫描剩余键）` : ""}`}
            </Text>
            {matched().length > BATCH_PREVIEW_LIMIT ? (
              <Text class="shrink-0 text-ui-xs text-muted-foreground">{`仅预览前 ${BATCH_PREVIEW_LIMIT} 个`}</Text>
            ) : null}
          </View>
          <Scroll class="max-h-52">
            <View class="p-1.5 gap-0.5">
              {previewRows().length === 0 ? (
                <Text class="px-2 py-4 text-center text-ui-sm text-muted-foreground">
                  {scanning() ? "正在扫描匹配的键…" : "暂无可删除的匹配键"}
                </Text>
              ) : (
                previewRows().map((item) => (
                  <View class="flex-row items-center gap-2 px-2 h-6 rounded">
                    {typeBadge(item.type, true)}
                    <Text class="flex-1 min-w-0 text-ui-sm font-mono text-foreground line-clamp-1">{item.key}</Text>
                    <Text class="shrink-0 text-ui-xs font-mono text-muted-foreground">
                      {item.pttl === -1 ? "∞" : formatTtl(item.pttl)}
                    </Text>
                  </View>
                ))
              )}
            </View>
          </Scroll>
        </View>

        {deleting() ? (
          <Notice tone="warning" text={`正在使用 UNLINK 异步批量删除… ${progress().done} / ${progress().total}`} />
        ) : null}
        {error() ? <Notice tone="danger" text={error()!} /> : null}
      </View>
    </Panel>
  );
}

/** Modal for inspecting and editing a full multi-line / JSON value inside a Hash, List, Set, ZSet, or Stream item. */
function CollectionItemModal(props: {
  keyName: string;
  keyType: string;
  item: { field: string; value: string; score: string; binary: boolean };
  readOnly: boolean;
  onSave?: (nextValue: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const editable = Boolean(props.onSave) && !props.readOnly && !props.item.binary;
  const draft = signal(props.item.value);
  const saving = signal(false);
  const error = signal<string | null>(null);
  let editorRef: EditorRef | undefined;

  const jsonInfo = computed(() => inspectJson(draft()));
  const dirty = computed(() => draft() !== props.item.value);

  async function submit() {
    if (!editable || !props.onSave || saving() || !dirty()) return;
    saving.set(true);
    error.set(null);
    const err = await props.onSave(draft());
    saving.set(false);
    if (err) error.set(err);
    else props.onClose();
  }

  keymap.bind({ escape: props.onClose, "mod+enter": () => void submit() }, { when: "always" });

  const itemSubtitle =
    props.keyType === "hash"
      ? `${props.keyName} · 字段 ${props.item.field}`
      : props.keyType === "list"
        ? `${props.keyName} · 索引 [${props.item.field}]`
        : props.keyType === "zset"
          ? `${props.keyName} · 分数 ${props.item.score}`
          : props.keyType === "stream"
            ? `${props.keyName} · 消息 ${props.item.field}`
            : props.keyName;

  return (
    <Panel
      label="查看集合项完整值"
      icon="view"
      title={editable ? "查看并编辑完整值" : "查看完整值"}
      subtitle={`${itemSubtitle} · ${draft().length} 个字符`}
      width="lg"
      height="h-[480px]"
      onClose={props.onClose}
      footerStart={
        <View class="flex-row items-center gap-1.5">
          {jsonInfo().looksJson ? (
            <Badge tone={jsonInfo().valid ? "success" : "danger"} label={jsonInfo().valid ? "JSON 有效" : "JSON 语法有误"} />
          ) : null}
          {!editable ? <Text class="text-ui-xs text-muted-foreground">只读预览</Text> : null}
        </View>
      }
      footer={
        <>
          {jsonInfo().valid ? (
            <>
              <Button
                label="格式化 JSON"
                variant="ghost"
                onPress={() => {
                  const pretty = jsonInfo().pretty;
                  if (pretty) {
                    draft.set(pretty);
                    editorRef?.setValue(pretty);
                  }
                }}
              />
              <Button
                label="压缩 JSON"
                variant="ghost"
                onPress={() => {
                  const compact = jsonInfo().compact;
                  if (compact) {
                    draft.set(compact);
                    editorRef?.setValue(compact);
                  }
                }}
              />
            </>
          ) : null}
          <Button label="复制值" icon="copy" onPress={() => void copyText(draft(), "值")} />
          {editable ? (
            <>
              <Button label="取消" onPress={props.onClose} />
              <Button
                label={saving() ? "写入中…" : "保存修改"}
                variant="primary"
                loading={saving()}
                disabled={!dirty()}
                onPress={() => void submit()}
              />
            </>
          ) : (
            <Button label="关闭" variant="primary" onPress={props.onClose} />
          )}
        </>
      }
    >
      <View class="flex-1 min-h-0">
        {error() ? (
          <View class="px-4 py-2 border-t border-border">
            <Notice tone="danger" text={error()!} />
          </View>
        ) : null}
        <Editor
          ref={(ref) => (editorRef = ref)}
          class="flex-1 bg-background border-t border-border"
          accessibilityLabel="集合项完整值编辑器"
          softWrap
          readOnly={!editable}
          highlighting={false}
          fontFamily={appearance().editorFont}
          fontSize={appearance().editorFontSize}
          lineHeight={editorLineHeightPx()}
          classes={{ content: "px-4 pt-2.5 font-mono", selection: "bg-signal/25" }}
          defaultValue={untracked(draft)}
          onChange={({ value }) => draft.set(value)}
        />
      </View>
    </Panel>
  );
}

/** Modal for setting EXPIRE or PERSIST across a batch of selected Redis keys. */
function BatchTtlModal(props: {
  db: number;
  connectionName: string;
  isProd: boolean;
  keys: string[];
  onApply: (
    seconds: number | null,
    onProgress: (done: number, total: number) => void,
    isCancelled: () => boolean,
  ) => Promise<{ updated: number; cancelled: boolean; error: string | null }>;
  onClose: () => void;
}) {
  const draft = signal("");
  const busy = signal(false);
  const progress = signal({ done: 0, total: props.keys.length });
  const error = signal<string | null>(null);
  let alive = true;
  let cancelFlag = false;
  cleanup(() => {
    alive = false;
    cancelFlag = true;
  });

  async function apply(persist: boolean) {
    if (busy()) return;
    let seconds: number | null = null;
    if (!persist) {
      const trimmed = draft().trim();
      if (!trimmed) {
        error.set("请输入正整数秒数，或点击「全部设为永不过期」");
        return;
      }
      const n = Number(trimmed);
      if (!Number.isInteger(n) || n <= 0) {
        error.set("过期时间（秒）必须是大于 0 的整数");
        return;
      }
      seconds = n;
    }

    if (props.isProd) {
      const actionDesc = seconds == null ? "移除过期时间（PERSIST）" : `设置过期时间为 ${seconds} 秒（EXPIRE）`;
      const { action } = await AlertDialog.show({
        title: `【生产环境】批量修改 ${props.keys.length} 个键的过期时间？`,
        description: `连接「${props.connectionName}」· db${props.db}\n将对已选的 ${props.keys.length} 个键执行：${actionDesc}`,
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "ok", label: "确认在生产环境执行", role: "destructive" },
        ],
        closeOnEscape: true,
      });
      if (action !== "ok" || !alive) return;
    }

    cancelFlag = false;
    busy.set(true);
    error.set(null);
    progress.set({ done: 0, total: props.keys.length });
    const res = await props.onApply(
      seconds,
      (done, total) => {
        if (alive) progress.set({ done, total });
      },
      () => cancelFlag || !alive,
    );
    if (!alive) return;
    busy.set(false);
    if (res.error) error.set(res.error);
    else props.onClose();
  }

  const close = () => {
    if (busy()) {
      cancelFlag = true;
      return;
    }
    props.onClose();
  };

  keymap.bind({ escape: close }, { when: "always" });

  return (
    <Panel
      label="批量修改键过期时间"
      icon="pencil"
      title={`批量修改 ${props.keys.length} 个键的过期时间（TTL）`}
      subtitle={`${props.connectionName} · db${props.db} · 立即写入 Redis`}
      width="sm"
      onClose={close}
      footerStart={
        busy() ? (
          <Button label="停止" variant="ghost" onPress={() => { cancelFlag = true; }} />
        ) : (
          <Button label="全部设为永不过期" variant="ghost" disabled={busy()} onPress={() => void apply(true)} />
        )
      }
      footer={
        <>
          <Button label="取消" disabled={busy()} onPress={close} />
          <Button
            label={busy() ? `更新中 (${progress().done}/${progress().total})…` : "确认写入"}
            variant="primary"
            loading={busy()}
            onPress={() => void apply(false)}
          />
        </>
      }
    >
      <View class="gap-3 px-5 py-3">
        <Row label="过期秒数" hint="对已选全部键统一执行 EXPIRE（例如 3600 = 1 小时）">
          <TextField
            label="批量 TTL 秒数"
            mono
            autoFocus
            placeholder="例如 3600"
            value={draft()}
            onChange={(v) => draft.set(v)}
            onSubmit={() => void apply(false)}
          />
        </Row>
        {props.isProd ? (
          <Notice tone="warning" text="当前连接标记为「生产」环境，确认写入前会再次弹出确认框。" />
        ) : null}
        {error() ? <Notice tone="danger" text={error()!} /> : null}
      </View>
    </Panel>
  );
}

/** Modal displaying live Redis server INFO metrics and SLOWLOG GET 20 diagnostics. */
function RedisServerInfoModal(props: {
  connectionId: string;
  connectionName: string;
  onClose: () => void;
}) {
  type InfoTab = "overview" | "slowlog" | "raw";
  const tab = signal<InfoTab>("overview");
  const loading = signal(false);
  const error = signal<string | null>(null);
  const info = signal<RedisServerInfo>({ entries: [], flat: {} });
  const slowlog = signal<RedisSlowlogEntry[]>([]);
  const slowlogError = signal<string | null>(null);
  const filterText = signal("");

  let alive = true;
  cleanup(() => {
    alive = false;
  });

  async function refresh() {
    if (loading()) return;
    loading.set(true);
    error.set(null);
    slowlogError.set(null);
    try {
      const [infoRes, slowRes] = await Promise.all([
        execute(props.connectionId, "@DB 0 INFO", { maxRows: 1000 }),
        execute(props.connectionId, "@DB 0 SLOWLOG GET 20", { maxRows: 50 }).catch((e) => {
          if (alive) slowlogError.set(errorText(e));
          return null;
        }),
      ]);
      if (!alive) return;
      info.set(parseRedisInfoRows(infoRes));
      if (slowRes) slowlog.set(parseRedisSlowlogRows(slowRes));
    } catch (err) {
      if (alive) error.set(`读取服务状态失败：${errorText(err)}`);
    } finally {
      if (alive) loading.set(false);
    }
  }

  void refresh();
  keymap.bind({ escape: props.onClose }, { when: "always" });

  const filteredEntries = computed(() => {
    const q = filterText().trim().toLowerCase();
    const list = info().entries;
    if (!q) return list;
    return list.filter(
      (e) => e.section.toLowerCase().includes(q) || e.key.toLowerCase().includes(q) || e.value.toLowerCase().includes(q),
    );
  });

  const statCard = (label: string, value: string, hint?: string) => (
    <View class="flex-1 min-w-[140px] p-2.5 rounded-(--radius) border border-border bg-muted/25 gap-0.5">
      <Text class="text-ui-xs text-muted-foreground">{label}</Text>
      <Text class="text-title font-mono font-semibold text-foreground line-clamp-1">{value || "—"}</Text>
      {hint ? <Text class="text-ui-xs text-muted-foreground line-clamp-1">{hint}</Text> : null}
    </View>
  );

  const flat = () => info().flat;

  return (
    <Panel
      label="Redis 服务状态与慢日志"
      icon="history"
      title="Redis 服务状态与慢日志"
      subtitle={`${props.connectionName}${flat().redis_version ? ` · Redis ${flat().redis_version}` : ""}`}
      width="xl"
      height="h-[520px]"
      onClose={props.onClose}
      footerStart={
        <Button label="刷新状态" icon="refresh" variant="ghost" loading={loading()} onPress={() => void refresh()} />
      }
      footer={<Button label="关闭" variant="primary" onPress={props.onClose} />}
    >
      <View class="flex-1 min-h-0">
        <View class="flex-row items-center justify-between gap-2 px-5 py-2 border-y border-border bg-muted/25">
          <Segmented<InfoTab>
            label="服务状态页签"
            bareLabels
            size="sm"
            inline
            value={tab()}
            options={[
              { value: "overview", label: "服务概览" },
              { value: "slowlog", label: `慢日志 (${slowlog().length})` },
              { value: "raw", label: `全部 INFO (${info().entries.length})` },
            ]}
            onChange={(v) => tab.set(v)}
          />
          {tab() === "raw" ? (
            <View class="w-56">
              <SearchField
                label="筛选 INFO 指标"
                size="sm"
                placeholder="搜索分组或指标名…"
                clearLabel="清除 INFO 筛选"
                value={filterText()}
                onChange={(v) => filterText.set(v)}
              />
            </View>
          ) : null}
        </View>

        {error() ? (
          <View class="p-4">
            <Notice tone="danger" text={error()!} />
          </View>
        ) : tab() === "overview" ? (
          <Scroll class="flex-1">
            <View class="p-4 gap-3">
              <View class="flex-row flex-wrap gap-2">
                {statCard("已用内存", flat().used_memory_human || "—", flat().used_memory_peak_human ? `峰值 ${flat().used_memory_peak_human}` : undefined)}
                {statCard("实时 QPS", flat().instantaneous_ops_per_sec || "0", flat().total_commands_processed ? `累计命令 ${flat().total_commands_processed}` : undefined)}
                {statCard("缓存命中率", formatHitRate(flat().keyspace_hits, flat().keyspace_misses), `命中 ${flat().keyspace_hits ?? 0} / 未命中 ${flat().keyspace_misses ?? 0}`)}
                {statCard("当前连接数", flat().connected_clients || "—", flat().blocked_clients ? `阻塞连接 ${flat().blocked_clients}` : undefined)}
              </View>
              <View class="flex-row flex-wrap gap-2">
                {statCard("运行模式", flat().redis_mode || "standalone", flat().role ? `角色：${flat().role}` : undefined)}
                {statCard("运行时长", flat().uptime_in_days ? `${flat().uptime_in_days} 天` : flat().uptime_in_seconds ? `${flat().uptime_in_seconds} 秒` : "—", flat().os)}
                {statCard("内存碎片率", flat().mem_fragmentation_ratio || "—", flat().maxmemory_policy ? `淘汰策略：${flat().maxmemory_policy}` : undefined)}
                {statCard("过期 / 驱逐键", flat().expired_keys || "0", `已驱逐 ${flat().evicted_keys ?? 0}`)}
              </View>
            </View>
          </Scroll>
        ) : tab() === "slowlog" ? (
          <View class="flex-1 min-h-0">
            {slowlogError() ? (
              <View class="p-4">
                <Notice tone="warning" text={`无法读取慢日志（可能受 ACL 限制）：${slowlogError()!}`} />
              </View>
            ) : slowlog().length === 0 ? (
              <Empty icon="history" title="暂无慢查询记录" detail="当前 SLOWLOG 为空，说明最近没有超过 slowlog-log-slower-than 阈值的慢命令" />
            ) : (
              <Scroll class="flex-1">
                <View class="p-3 gap-1.5">
                  {slowlog().map((entry) => (
                    <View class="p-2.5 rounded-(--radius) border border-border bg-muted/20 gap-1">
                      <View class="flex-row items-center gap-2">
                        <Badge tone="warning" mono label={formatDurationUs(entry.durationUs)} />
                        <Text class="text-ui-xs font-mono text-muted-foreground">{`#${entry.id}`}</Text>
                        <Text class="text-ui-xs font-mono text-muted-foreground">
                          {entry.timestampSec > 0 ? new Date(entry.timestampSec * 1000).toLocaleString() : ""}
                        </Text>
                        <View class="flex-1" />
                        {entry.client ? <Text class="text-ui-xs font-mono text-muted-foreground">{entry.client}</Text> : null}
                        <IconButton label="复制慢命令" icon="copy" size="sm" onPress={() => void copyText(entry.command, "慢命令")} />
                      </View>
                      <Text class="text-ui-sm font-mono text-foreground">{entry.command}</Text>
                    </View>
                  ))}
                </View>
              </Scroll>
            )}
          </View>
        ) : (
          <Scroll class="flex-1">
            <View class="p-3 gap-0.5">
              {filteredEntries().map((item) => (
                <View class="flex-row items-center gap-2 px-2 py-1 rounded hover:bg-muted/35 border-b border-border/35">
                  <Text class="w-28 shrink-0 text-ui-xs text-muted-foreground line-clamp-1">{item.section}</Text>
                  <Text class="w-56 shrink-0 text-ui-sm font-mono text-signal line-clamp-1">{item.key}</Text>
                  <Text class="flex-1 min-w-0 text-ui-sm font-mono text-foreground line-clamp-1">{item.value}</Text>
                </View>
              ))}
              {filteredEntries().length === 0 ? (
                <Empty icon="search" title="没有匹配的 INFO 指标" detail="可清空右侧筛选条件查看全部服务指标" />
              ) : null}
            </View>
          </Scroll>
        )}
      </View>
    </Panel>
  );
}

export function RedisBrowser(props: { tabId: string }) {
  const tab = computed(() => tabs().find((t) => t.id === props.tabId) ?? null);
  const connectionId = computed(() => tab()?.connectionId ?? null);
  const connection = computed(() => connectionOf(connectionId()));
  const db = computed(() => tab()?.redis?.db ?? 0);
  const readOnly = computed(() => isReadOnlyConnection(connectionId()));
  const isProd = computed(() => isProdConnection(connectionId()));

  const pattern = signal("*");
  const typeFilter = signal<KeyTypeFilter>("all");
  const viewMode = signal<KeyViewMode>("flat");
  const keys = signal<RedisKeyMeta[]>([]);
  const cursor = signal("0");
  const scanning = signal(false);
  const scanError = signal<string | null>(null);
  const openFolders = signal<Record<string, boolean>>({});

  const selectedKey = signal<string | null>(null);
  const detail = signal<RedisKeyDetail | null>(null);
  const inspecting = signal(false);
  const inspectError = signal<string | null>(null);

  // String editor state
  const stringDraft = signal("");
  let strEditorRef: EditorRef | undefined;
  const saving = signal(false);

  // Collection item filter & inline add/edit form
  const itemFilter = signal("");
  const addField = signal("");
  const addValue = signal("");
  const addScore = signal("0");
  const editListIndex = signal<number | null>(null);
  const actionError = signal<string | null>(null);

  // Multi-select & batch delete state
  const selectMode = signal(false);
  const checkedKeys = signal<string[]>([]);
  const checkedSet = computed(() => new Set(checkedKeys()));
  const batchDeletePattern = signal<string | null>(null);
  const batchDeleting = signal(false);

  // Sub-modals
  const newKeyOpen = signal(false);
  const metaModal = signal<"ttl" | "rename" | null>(null);
  const batchTtlOpen = signal(false);
  const serverInfoOpen = signal(false);
  const viewingItem = signal<{ field: string; value: string; score: string; binary: boolean } | null>(null);

  const dbStats = computed(() => {
    const cid = connectionId();
    if (!cid) return [];
    const loaded = redisKeyspaces()[cid];
    if (loaded?.state === "ready" && loaded.value.length) return loaded.value;
    return Array.from({ length: 16 }, (_, i) => ({ db: i, name: `db${i}`, keys: 0, expires: 0, avgTtl: 0 }));
  });

  const dbItems = computed(() =>
    dbStats().map((s) => ({
      value: String(s.db),
      title: s.keys > 0 ? `${s.name} (${s.keys} 键)` : s.name,
    })),
  );

  const visibleKeys = computed(() => {
    const tf = typeFilter();
    const list = keys();
    return tf === "all" ? list : list.filter((k) => k.type === tf);
  });

  const prefixNodes = computed<RedisPrefixNode[]>(() => buildPrefixTree(visibleKeys()));

  const stringJsonInfo = computed(() => {
    const d = detail();
    if (!d || d.type !== "string" || d.binaryBytes) return { looksJson: false, valid: false };
    return inspectJson(stringDraft());
  });

  const stringDirty = computed(() => {
    const d = detail();
    return !!d && d.type === "string" && !d.binaryBytes && stringDraft() !== d.stringValue;
  });

  const filteredItems = computed(() => {
    const d = detail();
    if (!d) return [];
    const q = itemFilter().trim().toLowerCase();
    if (!q) return d.items;
    return d.items.filter(
      (it) => it.field.toLowerCase().includes(q) || it.value.toLowerCase().includes(q) || it.score.toLowerCase().includes(q),
    );
  });

  /** Runs a mutating Redis command against the current DB after enforcing read-only & confirmation rules. */
  async function runWrite(redisCmd: string, confirmTitle?: string): Promise<boolean> {
    const cid = connectionId();
    if (!cid || !openNativeId(cid)) {
      actionError.set("Redis 尚未连接");
      return false;
    }
    if (readOnly()) {
      actionError.set("当前连接已开启「只读保护」，禁止修改或删除数据");
      return false;
    }
    if (isProd() || confirmTitle) {
      if (confirmTitle) {
        const { action } = await AlertDialog.show({
          title: isProd() ? `【生产环境】${confirmTitle}` : confirmTitle,
          description: `${isProd() ? "注意：这是标记为「生产」的 Redis 连接，请谨慎确认。\n" : ""}连接「${connection()?.name ?? ""}」· db${db()}\n\n将执行命令：${redisCmd}`,
          actions: [
            { id: "cancel", label: "取消", role: "cancel" },
            { id: "ok", label: isProd() ? "确认在生产环境执行" : "确认执行", role: "destructive" },
          ],
          closeOnEscape: true,
        });
        if (action !== "ok") return false;
      } else if (!(await confirmMutation(cid, redisCmd))) {
        return false;
      }
    }
    saving.set(true);
    actionError.set(null);
    try {
      await execute(cid, `@DB ${db()} ${redisCmd}`, { allowMutation: true, maxRows: 10 });
      return true;
    } catch (err) {
      actionError.set(errorText(err));
      return false;
    } finally {
      saving.set(false);
    }
  }

  let scanToken = 0;
  async function scanKeys(reset: boolean) {
    const cid = connectionId();
    if (!cid || !openNativeId(cid)) return;
    const token = ++scanToken;
    const startCursor = reset ? "0" : cursor();
    const pat = pattern().trim() || "*";
    scanning.set(true);
    scanError.set(null);
    try {
      const res = await execute(cid, `@SCAN ${db()} ${quoteRedisArg(startCursor)} ${quoteRedisArg(pat)} ${SCAN_COUNT}`, {
        maxRows: 1000,
      });
      if (token !== scanToken) return;
      const parsed = parseScanRows(res);
      cursor.set(parsed.cursor);
      if (reset) {
        keys.set(parsed.keys);
        // Auto-select the first key if nothing is selected or the previous key disappeared.
        const cur = selectedKey();
        if (cur && parsed.keys.some((k) => k.key === cur)) {
          void inspectKey(cur);
        } else if (parsed.keys.length > 0 && !cur) {
          void inspectKey(parsed.keys[0].key);
        }
      } else {
        const seen = new Set(keys().map((k) => k.key));
        const merged = [...keys(), ...parsed.keys.filter((k) => !seen.has(k.key))];
        keys.set(merged);
      }
    } catch (err) {
      if (token !== scanToken) return;
      scanError.set(errorText(err));
    } finally {
      if (token === scanToken) scanning.set(false);
    }
  }

  let inspectToken = 0;
  async function inspectKey(keyName: string) {
    const cid = connectionId();
    if (!cid || !openNativeId(cid)) return;
    const token = ++inspectToken;
    const switchedKey = selectedKey() !== keyName;
    selectedKey.set(keyName);
    inspecting.set(true);
    inspectError.set(null);
    actionError.set(null);
    editListIndex.set(null);
    addField.set("");
    addValue.set("");
    if (switchedKey) itemFilter.set("");
    try {
      const res = await execute(cid, `@INSPECT ${db()} ${quoteRedisArg(keyName)} ${INSPECT_LIMIT}`, {
        maxRows: INSPECT_LIMIT + 5,
      });
      if (token !== inspectToken) return;
      const parsed = parseInspectRows(res);
      if (parsed && (parsed.type === "string" || !["hash", "list", "set", "zset", "stream"].includes(parsed.type))) {
        stringDraft.set(parsed.stringValue);
        strEditorRef?.setValue(parsed.stringValue);
      }
      detail.set(parsed);
      // Keep sidebar key list metadata synced with latest inspected TTL/type.
      if (parsed) {
        keys.set(keys().map((k) => (k.key === keyName ? { ...k, type: parsed.type, pttl: parsed.pttl } : k)));
      }
    } catch (err) {
      if (token !== inspectToken) return;
      inspectError.set(errorText(err));
      detail.set(null);
    } finally {
      if (token === inspectToken) inspecting.set(false);
    }
  }

  // Trigger initial scan when connection opens, DB switches, or sidebar Refresh fires.
  effect(() => {
    const cid = connectionId();
    const currentDb = db();
    redisRefreshRevision();
    if (!cid || !openNativeId(cid)) return;
    void currentDb;
    selectMode.set(false);
    checkedKeys.set([]);
    selectedKey.set(null);
    detail.set(null);
    void scanKeys(true);
  });

  function switchDb(nextDbStr: string) {
    const nextDb = Number(nextDbStr);
    if (!Number.isInteger(nextDb) || nextDb < 0 || nextDb === db()) return;
    updateTab(props.tabId, { redis: { db: nextDb }, title: `db${nextDb}` });
  }

  async function saveString() {
    const keyName = selectedKey();
    const d = detail();
    if (!keyName || !d || d.type !== "string" || d.binaryBytes) return;
    const keepTtl = d.pttl > 0 ? " KEEPTTL" : "";
    const ok = await runWrite(`SET ${quoteRedisArg(keyName)} ${quoteRedisArg(stringDraft())}${keepTtl}`);
    if (ok) {
      status.set(`已保存键「${keyName}」`);
      await inspectKey(keyName);
    }
  }

  async function deleteCurrentKey() {
    const keyName = selectedKey();
    if (!keyName) return;
    const ok = await runWrite(`DEL ${quoteRedisArg(keyName)}`, `删除键「${keyName}」？`);
    if (!ok) return;
    const cid = connectionId();
    keys.set(keys().filter((k) => k.key !== keyName));
    checkedKeys.set(checkedKeys().filter((k) => k !== keyName));
    selectedKey.set(null);
    detail.set(null);
    status.set(`已删除键「${keyName}」`);
    if (cid) void loadRedisKeyspace(cid, true);
  }

  /**
   * Deletes `targetKeys` in non-blocking `UNLINK` chunks (falling back to `DEL` on Redis < 4.0).
   * Caller must have already confirmed the operation with the user.
   */
  async function deleteKeysBatch(
    targetKeys: string[],
    onProgress?: (done: number, total: number) => void,
    isCancelled?: () => boolean,
  ): Promise<{ deleted: number; cancelled: boolean; error: string | null }> {
    const cid = connectionId();
    if (!cid || !openNativeId(cid)) return { deleted: 0, cancelled: false, error: "Redis 尚未连接" };
    if (readOnly()) return { deleted: 0, cancelled: false, error: "当前连接已开启「只读保护」，禁止删除数据" };
    if (!targetKeys.length) return { deleted: 0, cancelled: false, error: null };

    const chunks = chunkKeys(targetKeys, UNLINK_BATCH_SIZE);
    const removed = new Set<string>();
    let op: "UNLINK" | "DEL" = "UNLINK";
    let serverDeleted = 0;
    let processed = 0;
    let cancelled = false;
    let errMsg: string | null = null;

    batchDeleting.set(true);
    actionError.set(null);
    try {
      for (let i = 0; i < chunks.length; i++) {
        if (isCancelled?.()) {
          cancelled = true;
          break;
        }
        const chunk = chunks[i];
        let cmd = buildBatchDeleteCommand(chunk, op);
        try {
          const res = await execute(cid, `@DB ${db()} ${cmd}`, { allowMutation: true, maxRows: 10 });
          serverDeleted += parseRedisIntReply(res, chunk.length);
        } catch (err) {
          const msg = errorText(err);
          // Graceful fallback for Redis < 4.0 that predates UNLINK.
          if (op === "UNLINK" && /unknown command/i.test(msg)) {
            op = "DEL";
            cmd = buildBatchDeleteCommand(chunk, op);
            const res = await execute(cid, `@DB ${db()} ${cmd}`, { allowMutation: true, maxRows: 10 });
            serverDeleted += parseRedisIntReply(res, chunk.length);
          } else {
            errMsg = `批量删除中断（已删除 ${serverDeleted} 个）：${msg}`;
            break;
          }
        }
        for (const k of chunk) removed.add(k);
        processed += chunk.length;
        onProgress?.(processed, targetKeys.length);
      }
    } catch (err) {
      errMsg = `批量删除失败（已删除 ${serverDeleted} 个）：${errorText(err)}`;
    } finally {
      batchDeleting.set(false);
    }

    if (removed.size > 0) {
      keys.set(keys().filter((k) => !removed.has(k.key)));
      checkedKeys.set(checkedKeys().filter((k) => !removed.has(k)));
      const cur = selectedKey();
      if (cur && removed.has(cur)) {
        selectedKey.set(null);
        detail.set(null);
      }
      void loadRedisKeyspace(cid, true);
      status.set(
        cancelled
          ? `已中止批量删除：已删除 ${serverDeleted} / ${targetKeys.length} 个键（${op}）`
          : `已批量删除 ${serverDeleted} 个键（${op}）`,
      );
    }
    if (errMsg) actionError.set(errMsg);
    return { deleted: serverDeleted, cancelled, error: errMsg };
  }

  async function deleteCheckedKeys() {
    const selected = checkedKeys();
    if (!selected.length || readOnly() || batchDeleting()) return;
    const preview = selected.slice(0, 5).join("\n");
    const extra = selected.length > 5 ? `\n…等共 ${selected.length} 个键` : "";
    const { action } = await AlertDialog.show({
      title: isProd() ? `【生产环境】永久删除已选的 ${selected.length} 个键？` : `永久删除已选的 ${selected.length} 个键？`,
      description: `${isProd() ? "注意：这是标记为「生产」的 Redis 连接，请谨慎确认。\n" : ""}连接「${connection()?.name ?? ""}」· db${db()}\n\n${preview}${extra}\n\n将使用 UNLINK 异步永久删除这些键，操作不可撤销。`,
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "ok", label: isProd() ? `确认在生产环境永久删除 ${selected.length} 个键` : `永久删除 ${selected.length} 个键`, role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action !== "ok") return;
    const res = await deleteKeysBatch(selected);
    if (!res.error) {
      selectMode.set(false);
      checkedKeys.set([]);
    }
  }

  async function applyBatchTtl(
    seconds: number | null,
    onProgress: (done: number, total: number) => void,
    isCancelled: () => boolean,
  ): Promise<{ updated: number; cancelled: boolean; error: string | null }> {
    const cid = connectionId();
    const targetKeys = checkedKeys();
    if (!cid || !openNativeId(cid)) return { updated: 0, cancelled: false, error: "Redis 尚未连接" };
    if (readOnly()) return { updated: 0, cancelled: false, error: "当前连接已开启「只读保护」，禁止修改数据" };
    if (!targetKeys.length) return { updated: 0, cancelled: false, error: null };

    batchDeleting.set(true);
    actionError.set(null);
    let updated = 0;
    let cancelled = false;
    let errMsg: string | null = null;
    const updatedSet = new Set<string>();
    try {
      for (let i = 0; i < targetKeys.length; i++) {
        if (isCancelled()) {
          cancelled = true;
          break;
        }
        const k = targetKeys[i];
        const cmd = seconds == null ? `PERSIST ${quoteRedisArg(k)}` : `EXPIRE ${quoteRedisArg(k)} ${seconds}`;
        await execute(cid, `@DB ${db()} ${cmd}`, { allowMutation: true, maxRows: 5 });
        updatedSet.add(k);
        updated++;
        onProgress(updated, targetKeys.length);
      }
    } catch (err) {
      errMsg = `批量修改 TTL 中断（已更新 ${updated} 个）：${errorText(err)}`;
    } finally {
      batchDeleting.set(false);
    }

    if (updatedSet.size > 0) {
      const nextPttl = seconds == null ? -1 : seconds * 1000;
      keys.set(keys().map((k) => (updatedSet.has(k.key) ? { ...k, pttl: nextPttl } : k)));
      const cur = selectedKey();
      if (cur && updatedSet.has(cur)) void inspectKey(cur);
      status.set(
        seconds == null
          ? `已将 ${updated} 个键设为永不过期`
          : `已将 ${updated} 个键过期时间设为 ${seconds} 秒`,
      );
      if (!errMsg) {
        selectMode.set(false);
        checkedKeys.set([]);
      }
    }
    if (errMsg) actionError.set(errMsg);
    return { updated, cancelled, error: errMsg };
  }

  async function saveViewedCollectionItem(item: { field: string; value: string; score: string; binary: boolean }, nextValue: string): Promise<string | null> {
    const keyName = selectedKey();
    const d = detail();
    if (!keyName || !d) return "未选中键";
    const qk = quoteRedisArg(keyName);
    let cmd = "";
    if (d.type === "hash") cmd = `HSET ${qk} ${quoteRedisArg(item.field)} ${quoteRedisArg(nextValue)}`;
    else if (d.type === "list") cmd = `LSET ${qk} ${Number(item.field)} ${quoteRedisArg(nextValue)}`;
    else return "该类型暂不支持原地编辑";
    const ok = await runWrite(cmd);
    if (!ok) return actionError() ?? "保存失败";
    status.set(`已更新键「${keyName}」`);
    await inspectKey(keyName);
    return null;
  }

  function toggleKeyChecked(keyName: string) {
    const cur = checkedKeys();
    checkedKeys.set(cur.includes(keyName) ? cur.filter((k) => k !== keyName) : [...cur, keyName]);
  }

  function toggleFolderChecked(folderKeys: string[]) {
    const set = checkedSet();
    const allIn = folderKeys.length > 0 && folderKeys.every((k) => set.has(k));
    if (allIn) {
      const remove = new Set(folderKeys);
      checkedKeys.set(checkedKeys().filter((k) => !remove.has(k)));
    } else {
      const merged = new Set([...checkedKeys(), ...folderKeys]);
      checkedKeys.set([...merged]);
    }
  }

  async function handleSaveTtl(seconds: number | null): Promise<string | null> {
    const keyName = selectedKey();
    if (!keyName) return "未选中键";
    const cmd = seconds == null ? `PERSIST ${quoteRedisArg(keyName)}` : `EXPIRE ${quoteRedisArg(keyName)} ${seconds}`;
    const ok = await runWrite(cmd);
    if (!ok) return actionError() ?? "修改 TTL 失败";
    status.set(seconds == null ? `已移除「${keyName}」的过期时间` : `已将「${keyName}」过期时间设为 ${seconds} 秒`);
    await inspectKey(keyName);
    return null;
  }

  async function handleRename(nextKey: string): Promise<string | null> {
    const keyName = selectedKey();
    if (!keyName) return "未选中键";
    const ok = await runWrite(`RENAME ${quoteRedisArg(keyName)} ${quoteRedisArg(nextKey)}`);
    if (!ok) return actionError() ?? "重命名失败";
    keys.set(keys().map((k) => (k.key === keyName ? { ...k, key: nextKey } : k)));
    status.set(`已将键重命名为「${nextKey}」`);
    await inspectKey(nextKey);
    return null;
  }

  async function handleCreateKey(args: { key: string; type: NewKeyType; value: string; field: string; score: string; ttl: string }): Promise<string | null> {
    const qk = quoteRedisArg(args.key);
    let cmd = "";
    if (args.type === "string") cmd = `SET ${qk} ${quoteRedisArg(args.value)}`;
    else if (args.type === "hash") cmd = `HSET ${qk} ${quoteRedisArg(args.field)} ${quoteRedisArg(args.value)}`;
    else if (args.type === "list") cmd = `RPUSH ${qk} ${quoteRedisArg(args.value)}`;
    else if (args.type === "set") cmd = `SADD ${qk} ${quoteRedisArg(args.value)}`;
    else cmd = `ZADD ${qk} ${args.score} ${quoteRedisArg(args.value)}`;

    const ok = await runWrite(cmd);
    if (!ok) return actionError() ?? "创建键失败";
    if (args.ttl) {
      await runWrite(`EXPIRE ${qk} ${Number(args.ttl)}`);
    }
    const cid = connectionId();
    if (cid) void loadRedisKeyspace(cid, true);
    await scanKeys(true);
    await inspectKey(args.key);
    status.set(`已创建键「${args.key}」`);
    return null;
  }

  async function addOrUpdateCollectionItem(pushMode: "head" | "tail" = "tail") {
    const keyName = selectedKey();
    const d = detail();
    if (!keyName || !d) return;
    const qk = quoteRedisArg(keyName);
    let cmd = "";
    if (d.type === "hash") {
      if (!addField().trim()) {
        actionError.set("请输入 Hash 字段名");
        return;
      }
      cmd = `HSET ${qk} ${quoteRedisArg(addField().trim())} ${quoteRedisArg(addValue())}`;
    } else if (d.type === "list") {
      const idx = editListIndex();
      if (idx !== null) {
        cmd = `LSET ${qk} ${idx} ${quoteRedisArg(addValue())}`;
      } else {
        cmd = `${pushMode === "head" ? "LPUSH" : "RPUSH"} ${qk} ${quoteRedisArg(addValue())}`;
      }
    } else if (d.type === "set") {
      if (!addValue()) {
        actionError.set("请输入要添加的成员");
        return;
      }
      cmd = `SADD ${qk} ${quoteRedisArg(addValue())}`;
    } else if (d.type === "zset") {
      const score = addScore().trim();
      if (!score || !Number.isFinite(Number(score))) {
        actionError.set("请输入有效的数字分数");
        return;
      }
      if (!addValue()) {
        actionError.set("请输入成员名");
        return;
      }
      cmd = `ZADD ${qk} ${score} ${quoteRedisArg(addValue())}`;
    } else if (d.type === "stream") {
      if (!addField().trim()) {
        actionError.set("请输入 Stream 字段名");
        return;
      }
      cmd = `XADD ${qk} * ${quoteRedisArg(addField().trim())} ${quoteRedisArg(addValue())}`;
    }
    if (!cmd) return;
    const ok = await runWrite(cmd);
    if (ok) {
      addField.set("");
      addValue.set("");
      editListIndex.set(null);
      status.set(`已更新键「${keyName}」`);
      await inspectKey(keyName);
    }
  }

  async function removeCollectionItem(item: { field: string; value: string; score: string }) {
    const keyName = selectedKey();
    const d = detail();
    if (!keyName || !d) return;
    const qk = quoteRedisArg(keyName);
    let cmd = "";
    if (d.type === "hash") cmd = `HDEL ${qk} ${quoteRedisArg(item.field)}`;
    else if (d.type === "list") cmd = `LREM ${qk} 1 ${quoteRedisArg(item.value)}`;
    else if (d.type === "set") cmd = `SREM ${qk} ${quoteRedisArg(item.value)}`;
    else if (d.type === "zset") cmd = `ZREM ${qk} ${quoteRedisArg(item.value)}`;
    else if (d.type === "stream") cmd = `XDEL ${qk} ${quoteRedisArg(item.field)}`;
    if (!cmd) return;
    const ok = await runWrite(cmd, `从「${keyName}」移除该项？`);
    if (ok) {
      status.set(`已更新键「${keyName}」`);
      await inspectKey(keyName);
    }
  }

  const allVisibleChecked = computed(() => {
    const vis = visibleKeys();
    if (!vis.length) return false;
    const set = checkedSet();
    return vis.every((k) => set.has(k.key));
  });

  function renderKeyRow(meta: RedisKeyMeta, indent = false) {
    const selecting = selectMode();
    const isChecked = selecting && checkedSet().has(meta.key);
    const isSelected = !selecting && selectedKey() === meta.key;
    return (
      <BaseButton
        class={`flex-row items-center gap-2 h-8 ${indent ? "pl-6 pr-2" : "px-2"} rounded-(--radius) transition-colors duration-100 ${
          isChecked || isSelected ? "bg-signal/15 border border-signal/35" : "border border-transparent hover:bg-accent"
        }`}
        accessibilityLabel={selecting ? `选择键 ${meta.key}` : `Redis 键 ${meta.key}`}
        selected={isChecked || isSelected}
        onPress={() => (selecting ? toggleKeyChecked(meta.key) : void inspectKey(meta.key))}
      >
        {selecting ? (
          <View
            class={`w-3.5 h-3.5 shrink-0 items-center justify-center rounded-[3px] border ${
              isChecked ? "bg-signal border-signal" : "border-input bg-card"
            }`}
          >
            {isChecked ? <Icon name="check" size={9} tone="signal-foreground" /> : null}
          </View>
        ) : null}
        <View class="shrink-0">{typeBadge(meta.type, true)}</View>
        <Text class={`flex-1 min-w-0 text-ui-sm font-mono line-clamp-1 ${isChecked || isSelected ? "text-foreground font-medium" : "text-foreground"}`}>
          {meta.key}
        </Text>
        <Text class={`shrink-0 text-ui-xs font-mono ${meta.pttl === -1 ? "text-muted-foreground/55" : "text-warning"}`}>
          {meta.pttl === -1 ? "∞" : formatTtl(meta.pttl)}
        </Text>
      </BaseButton>
    );
  }

  const isCollectionType = (type: string) =>
    type === "hash" || type === "list" || type === "set" || type === "zset" || type === "stream";

  const envMeta = () => {
    const env = connection()?.environment;
    return env ? ENVIRONMENT_META[env] : null;
  };

  return (
    <View class="flex-1 bg-background min-w-0">
      {/* Top bar: uniform h-6 (24px) compact controls aligned on a single horizontal baseline */}
      <View
        class={`flex-row items-center gap-1 px-2.5 h-9 border-b min-w-0 overflow-hidden ${
          isProd() ? "border-destructive/40 bg-destructive/8" : "border-border bg-muted/25"
        }`}
      >
        <View class="w-[116px] shrink-0">
          <SelectField label="选择 Redis 库" compact items={dbItems()} value={String(db())} onChange={switchDb} />
        </View>
        <View class="flex-1 min-w-[84px] max-w-52">
          <SearchField
            label="键名匹配模式"
            size="sm"
            placeholder="模式匹配，如 user:*"
            clearLabel="清除键名匹配"
            value={pattern()}
            onChange={(v) => pattern.set(v)}
            onSubmit={() => void scanKeys(true)}
          />
        </View>
        <Button label="扫描" icon="search" variant="secondary" size="sm" loading={scanning()} onPress={() => void scanKeys(true)} />
        <ToolbarSeparator />
        <View class="w-[92px] shrink-0">
          <SelectField
            label="按类型筛选"
            compact
            items={[
              { value: "all", title: "全部类型" },
              { value: "string", title: "String" },
              { value: "hash", title: "Hash" },
              { value: "list", title: "List" },
              { value: "set", title: "Set" },
              { value: "zset", title: "ZSet" },
              { value: "stream", title: "Stream" },
            ]}
            value={typeFilter()}
            onChange={(v) => typeFilter.set(v as KeyTypeFilter)}
          />
        </View>
        <Segmented<KeyViewMode>
          label="键列表视图"
          bareLabels
          size="sm"
          inline
          value={viewMode()}
          options={[
            { value: "flat", label: "平铺" },
            { value: "tree", label: "分层" },
          ]}
          onChange={(v) => viewMode.set(v)}
        />
        <View class="flex-1 min-w-0" />
        {envMeta() ? <Badge tone={envMeta()!.tone} label={envMeta()!.label} /> : null}
        {readOnly() ? <Badge tone="warning" label="只读" /> : null}
        <Button
          label="新建键"
          icon="plus"
          variant="primary"
          size="sm"
          disabled={readOnly() || !openNativeId(connectionId() ?? "")}
          onPress={() => newKeyOpen.set(true)}
        />
        <Button
          label="命令终端"
          icon="query"
          variant="ghost"
          size="sm"
          onPress={() => newQueryTab("", `Redis db${db()}`, connectionId(), db())}
        />
        <IconButton
          label="服务状态与慢日志"
          icon="history"
          size="sm"
          disabled={!openNativeId(connectionId() ?? "")}
          onPress={() => serverInfoOpen.set(true)}
        />
        <IconButton
          label="刷新键列表与库统计"
          icon="refresh"
          size="sm"
          onPress={() => {
            const cid = connectionId();
            if (cid) void loadRedisKeyspace(cid, true);
            void scanKeys(true);
          }}
        />
      </View>

      {/* Main split: key list on left, key inspector/editor on right */}
      <ResizablePanelGroup class="flex-1 min-h-0" axis="horizontal" handleClass="w-px bg-border hover:bg-signal/60 active:bg-signal transition-colors duration-100">
        <ResizablePanel size={284} minSize={200} maxSize={460}>
          <View class="flex-1 bg-card/40">
            {/* Batch selection / pattern-delete sub-bar */}
            {selectMode() ? (
              <View class="px-2 py-1.5 gap-1.5 border-b border-signal/30 bg-signal/8">
                <View class="flex-row items-center gap-1">
                  <Button
                    label={allVisibleChecked() ? "取消全选" : "全选"}
                    variant="ghost"
                    size="sm"
                    disabled={batchDeleting() || visibleKeys().length === 0}
                    onPress={() => {
                      if (allVisibleChecked()) checkedKeys.set([]);
                      else checkedKeys.set(visibleKeys().map((k) => k.key));
                    }}
                  />
                  <Text class="flex-1 text-center text-ui-xs font-mono text-muted-foreground">{`已选 ${checkedKeys().length} 个`}</Text>
                  <Button
                    label="完成"
                    accessibilityLabel="退出多选模式"
                    variant="ghost"
                    size="sm"
                    disabled={batchDeleting()}
                    onPress={() => {
                      selectMode.set(false);
                      checkedKeys.set([]);
                    }}
                  />
                </View>
                <View class="flex-row items-center gap-1.5">
                  <Button
                    label="批量改 TTL"
                    accessibilityLabel="批量修改已选键的 TTL"
                    variant="secondary"
                    size="sm"
                    class="flex-1"
                    disabled={readOnly() || checkedKeys().length === 0 || batchDeleting()}
                    onPress={() => batchTtlOpen.set(true)}
                  />
                  <Button
                    label={batchDeleting() ? "删除中…" : `删除已选 (${checkedKeys().length})`}
                    icon="trash"
                    variant="danger"
                    size="sm"
                    class="flex-1"
                    loading={batchDeleting()}
                    disabled={readOnly() || checkedKeys().length === 0 || batchDeleting()}
                    onPress={() => void deleteCheckedKeys()}
                  />
                </View>
              </View>
            ) : (
              <View class="flex-row items-center justify-between gap-1 px-2 h-8 border-b border-border bg-muted/20">
                <Button
                  label="多选"
                  accessibilityLabel="开启多选批量删除"
                  variant="ghost"
                  size="sm"
                  hint="勾选列表中的多个键后一次性异步删除（UNLINK）"
                  disabled={readOnly() || visibleKeys().length === 0 || batchDeleting()}
                  onPress={() => {
                    checkedKeys.set([]);
                    selectMode.set(true);
                  }}
                />
                <Button
                  label="按模式删除…"
                  accessibilityLabel="按模式批量删除键"
                  icon="trash"
                  variant="ghost"
                  size="sm"
                  hint="按通配模式（如 user:*）全库扫描预览后分批异步删除（UNLINK）"
                  disabled={readOnly() || !openNativeId(connectionId() ?? "") || batchDeleting()}
                  onPress={() => batchDeletePattern.set(pattern().trim() || "*")}
                />
              </View>
            )}
            {scanError() ? (
              <View class="p-3">
                <Notice tone="danger" text={scanError()!} />
              </View>
            ) : null}
            <Scroll class="flex-1">
              <View class="p-1.5 gap-0.5">
                {visibleKeys().length === 0 && !scanning() ? (
                  <Empty
                    icon="search"
                    title={keys().length === 0 ? `db${db()} 暂无匹配的键` : "当前类型下没有键"}
                    detail={
                      cursor() !== "0"
                        ? "当前 SCAN 游标尚未结束，可点下方「继续扫描更多」继续查找"
                        : "可调整上方匹配模式（如 * 或 user:*），或点击「新建键」"
                    }
                  />
                ) : viewMode() === "flat" ? (
                  visibleKeys().map((meta) => renderKeyRow(meta))
                ) : (
                  prefixNodes().map((node) => {
                    if (node.kind === "key" && node.keyMeta) return renderKeyRow(node.keyMeta);
                    const folderKeys = (node.children ?? []).map((c) => c.keyMeta?.key).filter((k): k is string => !!k);
                    const folderAllChecked = folderKeys.length > 0 && folderKeys.every((k) => checkedSet().has(k));
                    return (
                      <View class="gap-0.5">
                        <View class="flex-row items-center gap-1 pr-1 rounded-(--radius) hover:bg-accent">
                          <BaseButton
                            class="flex-1 min-w-0 flex-row items-center gap-1.5 h-8 pl-2 pr-1"
                            accessibilityLabel={`键前缀分组 ${node.label}`}
                            onPress={() => {
                              const cur = openFolders();
                              openFolders.set({ ...cur, [node.id]: !(cur[node.id] ?? true) });
                            }}
                          >
                            <Icon name={(openFolders()[node.id] ?? true) ? "chevron-down" : "chevron-right"} size={12} tone="muted-foreground" />
                            <Icon name="folder" size={13} tone="signal" />
                            <Text class="flex-1 min-w-0 text-ui-sm font-mono font-medium text-foreground line-clamp-1">{node.label}</Text>
                            <Badge tone="neutral" label={`${node.count}`} />
                          </BaseButton>
                          {selectMode() ? (
                            <Button
                              label={folderAllChecked ? "取消" : "选组"}
                              accessibilityLabel={folderAllChecked ? `取消选择分组 ${node.label}` : `全选分组 ${node.label}`}
                              variant="ghost"
                              size="sm"
                              onPress={() => toggleFolderChecked(folderKeys)}
                            />
                          ) : !readOnly() ? (
                            <IconButton
                              label={`按前缀批量删除 ${node.label}`}
                              icon="trash"
                              size="sm"
                              tone="muted-foreground"
                              onPress={() => batchDeletePattern.set(node.label)}
                            />
                          ) : null}
                        </View>
                        {(openFolders()[node.id] ?? true)
                          ? (node.children ?? []).map((child) => (child.keyMeta ? renderKeyRow(child.keyMeta, true) : null))
                          : null}
                      </View>
                    );
                  })
                )}
              </View>
            </Scroll>
            <View class="flex-row items-center justify-between gap-2 px-2.5 h-8 border-t border-border bg-muted/20">
              <Text class="text-ui-xs text-muted-foreground font-mono">
                {scanning() ? "正在扫描…" : `已加载 ${visibleKeys().length} 个键`}
              </Text>
              {cursor() !== "0" ? (
                <Button label="继续扫描更多" variant="ghost" size="sm" disabled={scanning()} onPress={() => void scanKeys(false)} />
              ) : null}
            </View>
          </View>
        </ResizablePanel>

        <ResizablePanel minSize={320}>
          <View class="flex-1 bg-background min-w-0">
            {!selectedKey() ? (
              <Empty
                icon="database"
                title="选择一个键查看或编辑内容"
                detail="左侧支持按模式 SCAN 扫描、按「:」分层浏览，支持 String / Hash / List / Set / ZSet / Stream 全部数据结构"
              />
            ) : inspecting() && !detail() ? (
              <Empty icon="database" title="正在读取键值…" detail={selectedKey()!} />
            ) : inspectError() ? (
              <View class="p-4">
                <Notice tone="danger" text={`读取键失败：${inspectError()!}`} />
              </View>
            ) : !detail() ? (
              <Empty icon="database" title="键不存在或已过期" detail={selectedKey()!} />
            ) : (
              <View class="flex-1 min-w-0">
                {/* Key header */}
                <View class="px-4 py-2.5 gap-2 border-b border-border bg-muted/15">
                  <View class="flex-row items-center gap-1.5 min-w-0">
                    {typeBadge(detail()!.type)}
                    <Text class="flex-1 min-w-0 text-ui font-mono font-semibold text-foreground line-clamp-1">
                      {selectedKey()!}
                    </Text>
                    <IconButton label="复制键名" icon="copy" size="sm" onPress={() => void copyText(selectedKey()!, "键名")} />
                    <IconButton label="重新读取当前键" icon="refresh" size="sm" onPress={() => selectedKey() && void inspectKey(selectedKey()!)} />
                    <ToolbarSeparator />
                    <Button label="修改 TTL" variant="secondary" size="sm" disabled={readOnly()} onPress={() => metaModal.set("ttl")} />
                    <Button label="重命名" variant="secondary" size="sm" disabled={readOnly()} onPress={() => metaModal.set("rename")} />
                    <Button label="删除键" icon="trash" variant="danger" size="sm" disabled={readOnly() || saving()} onPress={() => void deleteCurrentKey()} />
                  </View>
                  <View class="flex-row items-center gap-1.5 flex-wrap">
                    <Badge tone={detail()!.pttl === -1 ? "neutral" : "warning"} label={`TTL: ${formatTtl(detail()!.pttl)}`} />
                    <Badge tone="neutral" label={detail()!.type === "string" ? `长度: ${detail()!.length} B` : `元素数: ${detail()!.length}`} />
                    {detail()!.memoryBytes != null ? <Badge tone="neutral" label={`内存: ${formatBytes(detail()!.memoryBytes)}`} /> : null}
                    {detail()!.truncated ? <Badge tone="warning" label={`仅展示前 ${INSPECT_LIMIT} 项`} /> : null}
                  </View>
                </View>

                {readOnly() ? (
                  <View class="px-4 pt-2.5">
                    <Notice tone="neutral" text="只读保护已开启：当前仅可浏览键值，禁止修改、重命名与删除。" />
                  </View>
                ) : null}
                {actionError() ? (
                  <View class="px-4 pt-2.5">
                    <Notice tone="danger" text={actionError()!} />
                  </View>
                ) : null}

                {/* String / non-collection value editor */}
                {!isCollectionType(detail()!.type) ? (
                  <View class="flex-1 min-h-0">
                    {detail()!.binaryBytes ? (
                      <View class="p-4 gap-2">
                        <Notice tone="neutral" text={`该字符串包含非 UTF-8 二进制字节（共 ${detail()!.binaryBytes!.length} 字节），以十六进制只读预览展示以防损坏原始数据。`} />
                        <View class="p-3 rounded-(--radius) border border-border bg-muted/30">
                          <Text class="text-ui-sm font-mono text-foreground">{detail()!.stringValue}</Text>
                        </View>
                      </View>
                    ) : (
                      <View class="flex-1 min-h-0">
                        <View class="flex-row items-center gap-2 px-4 h-9 border-b border-border bg-muted/25">
                          {stringJsonInfo().looksJson ? (
                            <Badge tone={stringJsonInfo().valid ? "success" : "danger"} label={stringJsonInfo().valid ? "JSON 有效" : "JSON 语法有误"} />
                          ) : (
                            <Text class="text-ui-xs text-muted-foreground">
                              {detail()!.type === "string" ? "纯文本 / JSON 编辑器" : `${detail()!.type} 只读预览`}
                            </Text>
                          )}
                          <View class="flex-1" />
                          {stringJsonInfo().valid ? (
                            <>
                              <Button
                                label="格式化 JSON"
                                variant="ghost"
                                size="sm"
                                onPress={() => {
                                  const pretty = stringJsonInfo().pretty;
                                  if (pretty) {
                                    stringDraft.set(pretty);
                                    strEditorRef?.setValue(pretty);
                                  }
                                }}
                              />
                              <Button
                                label="压缩 JSON"
                                variant="ghost"
                                size="sm"
                                onPress={() => {
                                  const compact = stringJsonInfo().compact;
                                  if (compact) {
                                    stringDraft.set(compact);
                                    strEditorRef?.setValue(compact);
                                  }
                                }}
                              />
                            </>
                          ) : null}
                          <Button
                            label="复制值"
                            icon="copy"
                            variant="ghost"
                            size="sm"
                            onPress={() => void copyText(stringDraft(), "键值")}
                          />
                          {detail()!.type === "string" ? (
                            <Button
                              label={saving() ? "保存中…" : "保存修改"}
                              variant="primary"
                              size="sm"
                              loading={saving()}
                              disabled={readOnly() || !stringDirty()}
                              onPress={() => void saveString()}
                            />
                          ) : null}
                        </View>
                        <Editor
                          ref={(ref) => (strEditorRef = ref)}
                          class="flex-1 bg-background"
                          accessibilityLabel="Redis 字符串值"
                          softWrap
                          readOnly={readOnly() || detail()!.type !== "string"}
                          highlighting={false}
                          fontFamily={appearance().editorFont}
                          fontSize={appearance().editorFontSize}
                          lineHeight={editorLineHeightPx()}
                          classes={{ content: "px-4 pt-2.5 font-mono", selection: "bg-signal/25" }}
                          defaultValue={untracked(stringDraft)}
                          onChange={({ value }) => stringDraft.set(value)}
                        />
                      </View>
                    )}
                  </View>
                ) : (
                  /* Collection inspector & editor (Hash / List / Set / ZSet / Stream) */
                  <View class="flex-1 min-h-0">
                    <View class="px-4 py-2 gap-2 border-b border-border bg-muted/20">
                      <View class="flex-row items-center gap-2">
                        <View class="flex-1 min-w-0">
                          <SearchField
                            label="筛选当前键内部项"
                            size="sm"
                            placeholder="在当前键已加载项中筛选…"
                            clearLabel="清除项筛选"
                            value={itemFilter()}
                            onChange={(v) => itemFilter.set(v)}
                          />
                        </View>
                        <Text class="shrink-0 text-ui-xs text-muted-foreground font-mono">
                          {`共 ${filteredItems().length} 项`}
                        </Text>
                      </View>

                      {!readOnly() ? (
                        <View class="flex-row items-center gap-1.5 min-w-0">
                          {detail()!.type === "hash" || detail()!.type === "stream" ? (
                            <View class="w-36 shrink-0">
                              <TextField
                                label="字段名"
                                mono
                                size="sm"
                                placeholder="字段名 (field)"
                                value={addField()}
                                onChange={(v) => addField.set(v)}
                              />
                            </View>
                          ) : null}
                          {detail()!.type === "zset" ? (
                            <View class="w-24 shrink-0">
                              <TextField
                                label="分数"
                                mono
                                size="sm"
                                placeholder="分数"
                                value={addScore()}
                                onChange={(v) => addScore.set(v)}
                              />
                            </View>
                          ) : null}
                          <View class="flex-1 min-w-0">
                            <TextField
                              label="新值或成员"
                              mono
                              size="sm"
                              placeholder={
                                detail()!.type === "list" && editListIndex() !== null
                                  ? `修改索引 [${editListIndex()}] 的值`
                                  : detail()!.type === "set" || detail()!.type === "zset"
                                    ? "成员名 (member)"
                                    : "值 (value)"
                              }
                              value={addValue()}
                              onChange={(v) => addValue.set(v)}
                              onSubmit={() => void addOrUpdateCollectionItem("tail")}
                            />
                          </View>
                          {detail()!.type === "list" && editListIndex() === null ? (
                            <>
                              <Button label="头部追加" variant="secondary" size="sm" disabled={saving()} onPress={() => void addOrUpdateCollectionItem("head")} />
                              <Button label="尾部追加" variant="primary" size="sm" disabled={saving()} onPress={() => void addOrUpdateCollectionItem("tail")} />
                            </>
                          ) : (
                            <>
                              {editListIndex() !== null ? (
                                <Button label="取消编辑" variant="ghost" size="sm" onPress={() => { editListIndex.set(null); addValue.set(""); }} />
                              ) : null}
                              <Button
                                label={
                                  detail()!.type === "hash"
                                    ? "写入字段"
                                    : detail()!.type === "list"
                                      ? "更新索引"
                                      : detail()!.type === "stream"
                                        ? "写入消息"
                                        : "添加成员"
                                }
                                variant="primary"
                                size="sm"
                                disabled={saving()}
                                onPress={() => void addOrUpdateCollectionItem("tail")}
                              />
                            </>
                          )}
                        </View>
                      ) : null}
                    </View>

                    {/* Column header */}
                    <View class="flex-row items-center gap-2 px-4 h-7 border-b border-border bg-muted/35">
                      {detail()!.type === "hash" ? (
                        <Text class="w-40 shrink-0 text-ui-xs font-medium text-muted-foreground">字段 (Field)</Text>
                      ) : detail()!.type === "list" ? (
                        <Text class="w-16 shrink-0 text-ui-xs font-medium text-muted-foreground">索引</Text>
                      ) : detail()!.type === "stream" ? (
                        <Text class="w-44 shrink-0 text-ui-xs font-medium text-muted-foreground">消息 ID</Text>
                      ) : null}
                      {detail()!.type === "zset" ? (
                        <Text class="w-24 shrink-0 text-ui-xs font-medium text-muted-foreground">分数 (Score)</Text>
                      ) : null}
                      <Text class="flex-1 min-w-0 text-ui-xs font-medium text-muted-foreground">
                        {detail()!.type === "set" || detail()!.type === "zset" ? "成员 (Member)" : detail()!.type === "stream" ? "字段内容 (JSON)" : "值 (Value)"}
                      </Text>
                      <Text class="w-28 pr-1 shrink-0 text-right text-ui-xs font-medium text-muted-foreground">操作</Text>
                    </View>

                    <Scroll class="flex-1">
                      <View class="px-2 py-1 gap-0.5">
                        {filteredItems().length === 0 ? (
                          <Empty icon="search" title="没有可显示的项" detail="可清空筛选条件或使用上方表单添加新项" />
                        ) : (
                          filteredItems().map((item) => (
                            <View class="flex-row items-center gap-2 px-2 py-1.5 rounded-(--radius) hover:bg-muted/35 border-b border-border/40">
                              {detail()!.type === "hash" ? (
                                <Text class="w-40 shrink-0 text-ui-sm font-mono text-signal line-clamp-1">{item.field}</Text>
                              ) : detail()!.type === "list" ? (
                                <Text class="w-16 shrink-0 text-ui-sm font-mono text-muted-foreground line-clamp-1">{item.field}</Text>
                              ) : detail()!.type === "stream" ? (
                                <Text class="w-44 shrink-0 text-ui-sm font-mono text-signal line-clamp-1">{item.field}</Text>
                              ) : null}
                              {detail()!.type === "zset" ? (
                                <Text class="w-24 shrink-0 text-ui-sm font-mono text-warning line-clamp-1">{item.score}</Text>
                              ) : null}
                              {item.value ? (
                                <Text class="flex-1 min-w-0 text-ui-sm font-mono text-foreground line-clamp-2">{item.value}</Text>
                              ) : (
                                <Text class="flex-1 min-w-0 text-ui-sm italic text-muted-foreground/60">（空）</Text>
                              )}
                              <View class="flex-row items-center justify-end gap-0.5 w-28 shrink-0">
                                <IconButton label="查看完整值" icon="view" size="sm" onPress={() => viewingItem.set(item)} />
                                <IconButton label="复制该项值" icon="copy" size="sm" onPress={() => void copyText(item.value, "值")} />
                                {!readOnly() && (detail()!.type === "hash" || detail()!.type === "list" || detail()!.type === "zset") ? (
                                  <IconButton
                                    label="编辑该项"
                                    icon="pencil"
                                    size="sm"
                                    onPress={() => {
                                      if (detail()!.type === "hash") {
                                        addField.set(item.field);
                                        addValue.set(item.value);
                                      } else if (detail()!.type === "list") {
                                        editListIndex.set(Number(item.field));
                                        addValue.set(item.value);
                                      } else if (detail()!.type === "zset") {
                                        addScore.set(item.score);
                                        addValue.set(item.value);
                                      }
                                    }}
                                  />
                                ) : null}
                                {!readOnly() ? (
                                  <IconButton label="删除该项" icon="trash" size="sm" onPress={() => void removeCollectionItem(item)} />
                                ) : null}
                              </View>
                            </View>
                          ))
                        )}
                      </View>
                    </Scroll>
                  </View>
                )}
              </View>
            )}
          </View>
        </ResizablePanel>
      </ResizablePanelGroup>

      {newKeyOpen() ? (
        <NewKeyModal
          db={db()}
          connectionName={connection()?.name ?? ""}
          onCreate={handleCreateKey}
          onClose={() => newKeyOpen.set(false)}
        />
      ) : null}

      {metaModal() && selectedKey() && detail() ? (
        <KeyMetaModal
          mode={metaModal()!}
          keyName={selectedKey()!}
          currentTtlSec={detail()!.pttl > 0 ? Math.ceil(detail()!.pttl / 1000) : -1}
          onSaveTtl={handleSaveTtl}
          onRename={handleRename}
          onClose={() => metaModal.set(null)}
        />
      ) : null}

      {batchDeletePattern() !== null && connectionId() ? (
        <BatchDeleteModal
          db={db()}
          connectionId={connectionId()!}
          connectionName={connection()?.name ?? ""}
          isProd={isProd()}
          initialPattern={batchDeletePattern()!}
          onDeleteKeys={(targetKeys, onProgress, isCancelled) => deleteKeysBatch(targetKeys, onProgress, isCancelled)}
          onClose={() => batchDeletePattern.set(null)}
        />
      ) : null}

      {batchTtlOpen() && checkedKeys().length > 0 ? (
        <BatchTtlModal
          db={db()}
          connectionName={connection()?.name ?? ""}
          isProd={isProd()}
          keys={checkedKeys()}
          onApply={applyBatchTtl}
          onClose={() => batchTtlOpen.set(false)}
        />
      ) : null}

      {serverInfoOpen() && connectionId() ? (
        <RedisServerInfoModal
          connectionId={connectionId()!}
          connectionName={connection()?.name ?? ""}
          onClose={() => serverInfoOpen.set(false)}
        />
      ) : null}

      {viewingItem() && selectedKey() && detail() ? (
        <CollectionItemModal
          keyName={selectedKey()!}
          keyType={detail()!.type}
          item={viewingItem()!}
          readOnly={readOnly()}
          onSave={
            detail()!.type === "hash" || detail()!.type === "list"
              ? (nextValue) => saveViewedCollectionItem(viewingItem()!, nextValue)
              : undefined
          }
          onClose={() => viewingItem.set(null)}
        />
      ) : null}
    </View>
  );
}
