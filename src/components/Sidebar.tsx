// One tree for everything a database tool browses: connections at the top,
// then schema, the table and view folders, and the objects themselves.
import { computed, effect, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, ContextMenu, MenuItem, MenuSeparator, Submenu, Tree } from "nsh/base";
import type { TreeEntry } from "nsh/base";
import { buildTableSqlTemplate, SQL_TEMPLATE_LABELS, type SqlTemplateKind } from "../sql/templates";
import { type ConnectionEnvironment, ENVIRONMENT_META, KIND_LABELS } from "../types/app";
import { confirmDeleteConnection, connect, copyText, disconnect, openEditConnection, openNewConnection, refresh } from "../state/commands";
import { cachedColumns, defaultSchemaOf, ensureColumns, loadSchemaObjects, schemaLists, schemaObjects, sessions } from "../state/live";
import { extensionCommandsFor } from "../state/extensions";
import {
  activeTab,
  connectionGroups,
  connectionKindOf,
  connectionNodeId,
  connectionOfNode,
  connections,
  createTableDialog,
  duplicateConnection,
  envFilter,
  filter,
  globalSearchDialog,
  groupFilter,
  isHiddenSchemasNode,
  isHintNode,
  isPinnedTable,
  schemaPicker,
  newQueryTab,
  objectOfNode,
  openExtension,
  openObject,
  openRedisDb,
  openRoutine,
  openTable,
  openTableOf,
  pinnedTables,
  redisDbOfNode,
  routineOfNode,
  selectedNodeId,
  schemaOfNode,
  selectNode,
  setVisibleSchemas,
  sidebarTree,
  togglePinTable,
  visibleSchemas,
  exportDialog,
  importDialog,
  schemaOfTablesNode,
} from "../state/store";
import { Icon, type IconName } from "../ui/Icon";
import { Button, IconButton } from "../ui/Button";
import { SearchField } from "../ui/form";
import { Badge, Dot, Empty } from "../ui/surface";

function iconOf(entry: TreeEntry): IconName {
  if (entry.depth === 0) return "database";
  if (redisDbOfNode(entry.id) !== null) return "schema";
  if (entry.depth === 1) return "schema";
  if (/\.views$/.test(entry.id)) return "view";
  if (/\.routines\./.test(entry.id)) return "folder";
  if (routineOfNode(entry.id)) return "file-code";
  // An empty folder is a leaf of the tree, but still a folder.
  if (entry.folder || /\.tables$/.test(entry.id)) return "folder";
  return objectOfNode(entry.id)?.view ? "view" : "table";
}

function Item(props: { label: string; destructive?: boolean; onSelect: () => void }) {
  return (
    <MenuItem
      class="px-2.5 h-7 justify-center rounded-(--radius) hover:bg-accent focus:bg-accent"
      accessibilityLabel={props.label}
      destructive={props.destructive}
      onSelect={props.onSelect}
    >
      <Text class={`line-clamp-1 ${props.destructive ? "text-ui text-destructive" : "text-ui text-foreground"}`}>{props.label}</Text>
    </MenuItem>
  );
}

function Separator() {
  return <MenuSeparator class="h-px my-1 mx-1 bg-border" />;
}

/** Opens a new query tab pre-filled with a column-aware dialect SQL template for `object`. */
async function openSqlTemplate(connectionId: string | null, schema: string, table: string, kind: SqlTemplateKind) {
  const dialect = connectionKindOf(connectionId);
  const cached = cachedColumns(connectionId, schema, table);
  let columns = cached?.state === "ready" ? cached.value : [];
  if (connectionId && columns.length === 0 && kind !== "count") {
    try {
      await ensureColumns(connectionId, schema, table);
      const after = cachedColumns(connectionId, schema, table);
      columns = after?.state === "ready" ? after.value : [];
    } catch {
      columns = [];
    }
  }
  const sql = buildTableSqlTemplate(kind, schema, table, columns, dialect);
  const titleMap: Record<SqlTemplateKind, string> = {
    select: `${table} SELECT`,
    count: `${table} COUNT`,
    insert: `${table} INSERT`,
    update: `${table} UPDATE`,
    delete: `${table} DELETE`,
  };
  newQueryTab(sql, titleMap[kind], connectionId);
}

/** Takes `schema` out of the schemas the tree shows. */
function hideSchema(connectionId: string, schema: string) {
  const connection = connections().find((c) => c.id === connectionId);
  const loaded = schemaLists()[connectionId];
  if (!connection || loaded?.state !== "ready") return;
  return setVisibleSchemas(connectionId, visibleSchemas(connection, loaded.value).filter((s) => s !== schema));
}

/** What a right click on a row offers, by what the row is. */
function RowMenu(props: { entry: TreeEntry }) {
  const { entry } = props;
  const connectionId = connectionOfNode(entry.id);
  const object = objectOfNode(entry.id);
  const label = entry.label.replace(/ \(\d+\)$/, "");

  if (entry.depth === 0 && connectionId) {
    const open = () => sessions()[connectionId]?.state === "open";
    const kind = connectionKindOf(connectionId);
    const isRedis = kind === "redis";
    const isMongo = kind === "mongodb";
    const defaultDb = (() => {
      const cfg = connections().find((c) => c.id === connectionId)?.config;
      return cfg?.kind === "redis" ? (cfg.database ?? 0) : 0;
    })();
    const connExt = () => (open() && !isRedis && !isMongo ? extensionCommandsFor("connection") : []);
    return (
      <>
        {open() ? (
          <>
            {isRedis ? (
              <Item label={`打开键浏览器 (db${defaultDb})`} onSelect={() => openRedisDb(connectionId, defaultDb)} />
            ) : !isMongo ? (
              <Item label="在此连接中全局搜索…" onSelect={() => globalSearchDialog.set({ connectionId })} />
            ) : null}
            {connExt().map(({ extension, command }) => (
              <Item
                label={command.label}
                onSelect={() => openExtension({ extension, command, connectionId })}
              />
            ))}
            <Item label={isRedis || isMongo ? "选择显示的库…" : "选择显示的模式…"} onSelect={() => schemaPicker.set(connectionId)} />
            <Item label={isRedis ? "刷新键数量" : "刷新"} onSelect={() => void refresh(connectionId)} />
            <Item label="断开连接" onSelect={() => void disconnect(connectionId)} />
          </>
        ) : (
          <Item label="连接" onSelect={() => void connect(connectionId)} />
        )}
        <Separator />
        <Item
          label={isRedis ? "打开 Redis 命令终端" : isMongo ? "打开 MongoDB 命令终端" : "新建查询"}
          onSelect={() => newQueryTab(undefined, undefined, connectionId)}
        />
        <Separator />
        <Item label="编辑连接…" onSelect={() => openEditConnection(connectionId)} />
        <Item label="复制连接" onSelect={() => void duplicateConnection(connectionId)} />
        <Item label="删除连接…" destructive onSelect={() => confirmDeleteConnection(connectionId)} />
      </>
    );
  }
  const redisDb = redisDbOfNode(entry.id);
  if (redisDb !== null && connectionId) {
    return (
      <>
        <Item label={`打开键浏览器 (db${redisDb})`} onSelect={() => openRedisDb(connectionId, redisDb)} />
        <Item label={`在 db${redisDb} 打开命令终端`} onSelect={() => newQueryTab("", `Redis db${redisDb}`, connectionId, redisDb)} />
        <Separator />
        <Item label="刷新键数量" onSelect={() => void refresh(connectionId)} />
      </>
    );
  }
  if (object) {
    const qualified = `${object.schema}.${object.name}`;
    const isMongo = connectionKindOf(connectionId) === "mongodb";
    const pinned = () => isPinnedTable(connectionId, object.schema, object.name);
    if (isMongo) {
      return (
        <>
          <Item label={object.view ? "打开视图文档" : "打开集合文档"} onSelect={() => openTable(entry.id, "data")} />
          <Item label="在 MongoDB 命令终端中查询" onSelect={() => openObject(entry.id)} />
          {connectionId ? (
            <Item
              label={pinned() ? "取消置顶收藏" : "置顶收藏"}
              onSelect={() => void togglePinTable({ connectionId, schema: object.schema, name: object.name, view: object.view })}
            />
          ) : null}
          <Separator />
          <Item label="复制名称" onSelect={() => copyText(object.name, "名称")} />
          <Item label="复制完整名称" onSelect={() => copyText(qualified, "完整名称")} />
        </>
      );
    }
    const tableExt = () => (!object.view && connectionId ? extensionCommandsFor("table") : []);
    return (
      <>
        <Item label={object.view ? "打开视图" : "打开表"} onSelect={() => openTable(entry.id, "data")} />
        <Item label="查看结构" onSelect={() => openTable(entry.id, "columns")} />
        <Item label="在查询中打开" onSelect={() => openObject(entry.id)} />
        <Submenu
          trigger={
            <View class="flex-row items-center justify-between gap-2 px-2.5 h-7 rounded-(--radius) hover:bg-accent focus:bg-accent">
              <Text class="text-ui text-foreground">生成 SQL 模板</Text>
              <Icon name="chevron-right" size={11} tone="muted-foreground" />
            </View>
          }
        >
          <Item label={SQL_TEMPLATE_LABELS.select} onSelect={() => void openSqlTemplate(connectionId, object.schema, object.name, "select")} />
          <Item label={SQL_TEMPLATE_LABELS.count} onSelect={() => void openSqlTemplate(connectionId, object.schema, object.name, "count")} />
          {!object.view ? (
            <>
              <Separator />
              <Item label={SQL_TEMPLATE_LABELS.insert} onSelect={() => void openSqlTemplate(connectionId, object.schema, object.name, "insert")} />
              <Item label={SQL_TEMPLATE_LABELS.update} onSelect={() => void openSqlTemplate(connectionId, object.schema, object.name, "update")} />
              <Item label={SQL_TEMPLATE_LABELS.delete} onSelect={() => void openSqlTemplate(connectionId, object.schema, object.name, "delete")} />
            </>
          ) : null}
        </Submenu>
        {connectionId ? (
          <Item
            label={pinned() ? "取消置顶收藏" : "置顶收藏"}
            onSelect={() => void togglePinTable({ connectionId, schema: object.schema, name: object.name, view: object.view })}
          />
        ) : null}
        <Item label="新建查询" onSelect={() => newQueryTab(undefined, undefined, connectionId)} />
        <Separator />
        <Item label="复制名称" onSelect={() => copyText(object.name, "名称")} />
        <Item label="复制完整名称" onSelect={() => copyText(qualified, "完整名称")} />
        {!object.view && connectionId ? (
          <>
            <Separator />
            {tableExt().map(({ extension, command }) => (
              <Item
                label={command.label}
                onSelect={() => openExtension({ extension, command, connectionId, schema: object.schema, table: object.name })}
              />
            ))}
            <Item label="导入数据…" onSelect={() => importDialog.set({ connectionId, schema: object.schema, table: object.name })} />
            <Item label="导出表…" onSelect={() => exportDialog.set({ connectionId, schema: object.schema, tables: [object.name] })} />
          </>
        ) : null}
      </>
    );
  }
  const routine = routineOfNode(entry.id);
  if (routine) {
    const qualified = `${routine.schema}.${routine.name}`;
    return (
      <>
        <Item label="查看源码 / DDL" onSelect={() => openRoutine(entry.id)} />
        <Item label="新建查询" onSelect={() => newQueryTab(undefined, undefined, connectionId)} />
        <Separator />
        <Item label="复制名称" onSelect={() => copyText(routine.name, "名称")} />
        <Item label="复制完整名称" onSelect={() => copyText(qualified, "完整名称")} />
      </>
    );
  }
  const schema = schemaOfNode(entry.id);
  const tablesOf = schemaOfTablesNode(entry.id);
  const schemaExt = () => (connectionId ? extensionCommandsFor("schema") : []);
  if (tablesOf && connectionId) {
    return (
      <>
        <Item label="新建表…" onSelect={() => createTableDialog.set({ connectionId, schema: tablesOf })} />
        {schemaExt().map(({ extension, command }) => (
          <Item
            label={command.label}
            onSelect={() => openExtension({ extension, command, connectionId, schema: tablesOf })}
          />
        ))}
        <Separator />
        <Item label="导出模式…" onSelect={() => exportDialog.set({ connectionId, schema: tablesOf })} />
        <Item label="刷新" onSelect={() => void refresh(connectionId, tablesOf)} />
      </>
    );
  }
  return (
    <>
      {schema && connectionId ? (
        <>
          <Item label="新建表…" onSelect={() => createTableDialog.set({ connectionId, schema })} />
          <Item label="在此模式中全局搜索…" onSelect={() => globalSearchDialog.set({ connectionId, schema })} />
          {schemaExt().map(({ extension, command }) => (
            <Item
              label={command.label}
              onSelect={() => openExtension({ extension, command, connectionId, schema })}
            />
          ))}
          <Separator />
          <Item label="刷新" onSelect={() => void refresh(connectionId, schema)} />
          <Item label="隐藏此模式" onSelect={() => void hideSchema(connectionId, schema)} />
          <Item label="选择显示的模式…" onSelect={() => schemaPicker.set(connectionId)} />
          <Separator />
          <Item label="导出模式…" onSelect={() => exportDialog.set({ connectionId, schema })} />
          <Separator />
        </>
      ) : null}
      <Item label="新建查询" onSelect={() => newQueryTab(undefined, undefined, connectionId)} />
      <Item label="复制名称" onSelect={() => copyText(label, "名称")} />
    </>
  );
}

export function Sidebar() {
  // Controlled. A folder opens by itself the first time it shows (a
  // connection once connected, the user's own schema, table folders), and every folder while filtering; after that it is the user's.
  const expanded = signal<string[]>([]);
  const expandedSet = computed(() => new Set(expanded()));
  const connectionByNode = computed(() => new Map(connections().map((c) => [connectionNodeId(c.id), c])));
  const seen = new Set<string>();
  effect(() => {
    const filtering = !!filter().trim();
    const add: string[] = [];
    for (const connectionNode of sidebarTree()) {
      const connectionId = connectionOfNode(connectionNode.id)!;
      const open = sessions()[connectionId]?.state === "open";
      const own = defaultSchemaOf(connections().find((c) => c.id === connectionId)!);
      const visit = (key: string, id: string, byDefault: boolean) => {
        if (filtering) add.push(id);
        else if (!seen.has(key)) {
          seen.add(key);
          if (byDefault) add.push(id);
        }
      };
      visit(`${connectionNode.id}:${open}`, connectionNode.id, open);
      for (const schema of connectionNode.children ?? []) {
        if (!schema.children) continue;
        visit(schema.id, schema.id, schemaOfNode(schema.id) === own);
        for (const folder of schema.children) {
          if (folder.children) visit(folder.id, folder.id, folder.id.endsWith(".tables"));
        }
      }
    }
    if (add.length) expanded.set([...new Set([...untracked(expanded), ...add])]);
  });

  /** Opening a connection connects it; opening a schema reads its tables and views. */
  function onExpand(ids: string[]) {
    const prev = expandedSet();
    const opened = ids.filter((id) => !prev.has(id));
    expanded.set(ids);
    for (const id of opened) {
      const connectionId = connectionOfNode(id);
      if (!connectionId) continue;
      const schema = schemaOfNode(id);
      if (id === connectionNodeId(connectionId) && !sessions()[connectionId]) void connectFrom(id, connectionId);
      else if (schema && schemaObjects()[`${connectionId}/${schema}`]?.state !== "ready") void loadSchemaObjects(connectionId, schema);
    }
  }

  /**
   * Connects for a connection row being opened. Cancelling the password
   * folds it again, so opening it next time asks again; a failure stays open
   * to show its message.
   */
  async function connectFrom(id: string, connectionId: string) {
    const ok = await connect(connectionId);
    if (ok) expanded.set([...new Set([...expanded(), id])]);
    else if (!sessions()[connectionId]) expanded.set(expanded().filter((x) => x !== id));
  }

  /** A double click (or Return): opens a table, connects a connection (or its 未连接 row). */
  function onAction(id: string) {
    const connectionId = connectionOfNode(id);
    if (connectionId && isHiddenSchemasNode(id)) {
      schemaPicker.set(connectionId);
      return;
    }
    if (connectionId && isHintNode(id)) {
      const st = sessions()[connectionId]?.state;
      if (st !== "open" && st !== "connecting") void connectFrom(connectionNodeId(connectionId), connectionId);
      return;
    }
    if (connectionId && id === connectionNodeId(connectionId)) {
      const st = sessions()[connectionId]?.state;
      if (st === "connecting") return;
      if (st !== "open") void connectFrom(id, connectionId);
      else {
        const list = expanded();
        expanded.set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
      }
      return;
    }
    const redisDb = redisDbOfNode(id);
    if (redisDb !== null && connectionId) {
      openRedisDb(connectionId, redisDb);
      return;
    }
    if (routineOfNode(id)) {
      openRoutine(id);
      return;
    }
    openTable(id, "data");
  }

  // The open table's or Redis DB's row is the selected one, so the tree shows where a tab comes from.
  effect(() => {
    const tab = activeTab();
    if (!tab?.connectionId) return;
    if (tab.kind === "table" && tab.object) {
      const { schema, name, view } = tab.object;
      selectNode(`${connectionNodeId(tab.connectionId)}/${schema}.${view ? "view" : "table"}.${name}`);
    } else if (tab.kind === "redis" && tab.redis) {
      selectNode(`${connectionNodeId(tab.connectionId)}/redis.db.${tab.redis.db}`);
    } else if (tab.kind === "mongo" && tab.mongo) {
      selectNode(`${connectionNodeId(tab.connectionId)}/${tab.mongo.db}.${tab.mongo.view ? "view" : "table"}.${tab.mongo.collection}`);
    }
  });

  const renderRow = (entry: TreeEntry) => {
    const connection = entry.depth === 0 ? connectionByNode().get(entry.id) ?? null : null;
    return (
      <ContextMenu
        popupClass="min-w-44 p-1 rounded-(--radius-panel) bg-popover border border-border shadow-lg"
        onOpenChange={({ open }) => {
          if (open && selectedNodeId() !== entry.id) queueMicrotask(() => selectNode(entry.id));
        }}
        trigger={
          <View class="flex-row items-center gap-1.5 h-7 pr-2 min-w-0" style={{ paddingLeft: 4 + entry.depth * 14 }}>
            <View class="w-3 shrink-0 items-center">
              {entry.folder ? (
                // Read inside JSX so the chevron follows `expanded` as it changes.
                <Icon name={expandedSet().has(entry.id) ? "chevron-down" : "chevron-right"} size={11} />
              ) : null}
            </View>
            {isHintNode(entry.id) ? (
              <Text
                class={
                  entry.label.startsWith("连接失败")
                    ? "flex-1 min-w-0 text-ui-sm text-destructive line-clamp-1"
                    : "flex-1 min-w-0 text-ui-sm italic text-muted-foreground line-clamp-1"
                }
              >
                {entry.label.startsWith("连接失败") ? `${entry.label}（双击重试）` : entry.label}
              </Text>
            ) : (
              <>
                <Icon name={iconOf(entry)} size={14} tone={entry.depth === 0 ? "primary" : "muted-foreground"} />
                <Text
                  class={
                    entry.depth === 0
                      ? "flex-1 min-w-0 text-ui font-medium text-sidebar-foreground line-clamp-1"
                      : "flex-1 min-w-0 text-ui text-sidebar-foreground line-clamp-1"
                  }
                >
                  {entry.label}
                </Text>
              </>
            )}
            {connection ? (
              <View class="flex-row items-center gap-1 shrink-0">
                {sessions()[connection.id]?.state === "connecting" ? (
                  <Badge tone="warning" label="连接中…" />
                ) : null}
                {connection.group?.trim() ? <Badge tone="neutral" class="max-w-14" label={connection.group.trim()} /> : null}
                {connection.environment ? (
                  <Badge tone={ENVIRONMENT_META[connection.environment].tone} label={ENVIRONMENT_META[connection.environment].label} />
                ) : null}
                {connection.readOnly || (connection.config.kind === "sqlite" && connection.config.readOnly) ? (
                  <Badge tone="warning" label="只读" />
                ) : null}
                <Dot
                  tone={
                    ({ open: "success", error: "danger", connecting: "warning" } as const)[sessions()[connection.id]?.state as "open"] ?? "neutral"
                  }
                />
                <View class="px-1.5 h-[18px] shrink-0 justify-center rounded bg-muted border border-border/60">
                  <Text class="text-ui-xs text-muted-foreground line-clamp-1">{KIND_LABELS[connection.config.kind]}</Text>
                </View>
              </View>
            ) : null}
          </View>
        }
      >
        <RowMenu entry={entry} />
      </ContextMenu>
    );
  };

  const openConnectionIds = () => connections().filter((c) => sessions()[c.id]?.state === "open").map((c) => c.id);
  const usedEnvironments = computed<ConnectionEnvironment[]>(() => {
    const order: ConnectionEnvironment[] = ["dev", "test", "staging", "prod"];
    return order.filter((e) => connections().some((c) => c.environment === e));
  });
  const hasUngrouped = computed(() => connections().some((c) => !c.group?.trim()));
  const visiblePinned = computed(() => {
    const q = filter().trim().toLowerCase();
    const connMap = new Map(connections().map((c) => [c.id, c]));
    return pinnedTables()
      .filter((p) => connMap.has(p.connectionId) && (!q || p.name.toLowerCase().includes(q) || p.schema.toLowerCase().includes(q)))
      .map((p) => ({ ...p, connName: connMap.get(p.connectionId)!.name }));
  });
  async function openPinned(item: { connectionId: string; schema: string; name: string; view: boolean }) {
    if (sessions()[item.connectionId]?.state !== "open") {
      const ok = await connect(item.connectionId);
      if (!ok) return;
    }
    openTableOf(item.connectionId, { schema: item.schema, name: item.name, view: item.view }, "data");
  }

  return (
    <View class="flex-1 bg-sidebar">
      <View class="flex-row items-center gap-1 px-2.5 pt-2 pb-1">
        <Text class="flex-1 text-ui-xs font-medium text-muted-foreground">
          {connections().length ? `连接 (${connections().length})` : "连接"}
        </Text>
        {openConnectionIds().length ? (
          <>
            <IconButton
              icon="search"
              label="全局搜索（字段 / 注释 / 数据）"
              accessibilityLabel="侧边栏全局搜索"
              size="sm"
              tone="muted-foreground"
              onPress={() => globalSearchDialog.set({})}
            />
            <IconButton
              icon="refresh"
              label="刷新已连接的数据库"
              size="sm"
              tone="muted-foreground"
              onPress={() => openConnectionIds().forEach((id) => void refresh(id))}
            />
          </>
        ) : null}
        <IconButton
          icon="plus"
          label="新建连接"
          accessibilityLabel="侧边栏新建连接"
          size="sm"
          tone="muted-foreground"
          onPress={openNewConnection}
        />
      </View>
      <View class="px-2 pb-1">
        <SearchField label="筛选对象" placeholder="筛选表和视图" clearLabel="清除筛选" value={filter()} onChange={(v) => filter.set(v)} />
      </View>
      {usedEnvironments().length > 0 ? (
        <View class="flex-row flex-wrap items-center gap-1 px-2 pb-1.5">
          {(["all", ...usedEnvironments()] as const).map((env) => {
            const active = () => envFilter() === env;
            const label = env === "all" ? "全部" : ENVIRONMENT_META[env].label;
            return (
              <BaseButton
                accessibilityLabel={`按环境筛选：${label}`}
                class={`px-1.5 h-5 justify-center rounded text-ui-xs transition-colors duration-100 ${
                  active()
                    ? "bg-signal text-signal-foreground"
                    : "bg-background/70 border border-border/70 hover:bg-accent"
                }`}
                onPress={() => envFilter.set(env)}
              >
                <Text class={active() ? "text-ui-xs font-medium text-signal-foreground" : "text-ui-xs text-muted-foreground"}>{label}</Text>
              </BaseButton>
            );
          })}
        </View>
      ) : null}
      {connectionGroups().length > 0 ? (
        <View class="flex-row flex-wrap items-center gap-1 px-2 pb-1.5">
          {[
            { id: "all", label: "全部分组" },
            ...connectionGroups().map((g) => ({ id: g, label: g })),
            ...(hasUngrouped() ? [{ id: "__ungrouped__", label: "未分组" }] : []),
          ].map((item) => {
            const active = () => groupFilter() === item.id;
            return (
              <BaseButton
                accessibilityLabel={`按分组筛选：${item.label}`}
                class={`max-w-full overflow-hidden px-1.5 h-5 justify-center rounded text-ui-xs transition-colors duration-100 ${
                  active()
                    ? "bg-signal text-signal-foreground"
                    : "bg-background/70 border border-border/70 hover:bg-accent"
                }`}
                onPress={() => groupFilter.set(item.id)}
              >
                <Text class={`line-clamp-1 ${active() ? "text-ui-xs font-medium text-signal-foreground" : "text-ui-xs text-muted-foreground"}`}>{item.label}</Text>
              </BaseButton>
            );
          })}
        </View>
      ) : null}
      {visiblePinned().length > 0 ? (
        <View class="mx-2 mb-1.5 rounded-(--radius) border border-border/80 bg-background/60 overflow-hidden">
          <View class="flex-row items-center justify-between px-2 py-1 border-b border-border/60 bg-muted/40">
            <Text class="text-ui-xs font-medium text-muted-foreground">{`常用收藏 (${visiblePinned().length})`}</Text>
          </View>
          <View class="py-0.5">
            {visiblePinned().map((item) => (
              <View class="flex-row items-center gap-1 px-1.5 h-6 hover:bg-sidebar-accent/60">
                <BaseButton
                  accessibilityLabel={`打开收藏 ${item.name}`}
                  class="flex-1 min-w-0 flex-row items-center gap-1.5"
                  onPress={() => void openPinned(item)}
                >
                  <Icon name={item.view ? "view" : "table"} size={12} tone="signal" />
                  <Text class="flex-1 min-w-0 text-ui-xs font-medium text-sidebar-foreground line-clamp-1">{item.name}</Text>
                  <Text class="max-w-20 shrink-0 text-ui-xs text-muted-foreground line-clamp-1">{item.connName}</Text>
                </BaseButton>
                <IconButton
                  label={`取消收藏 ${item.name}`}
                  icon="close"
                  size="sm"
                  tone="muted-foreground"
                  onPress={() => void togglePinTable(item)}
                />
              </View>
            ))}
          </View>
        </View>
      ) : null}
      {connections().length === 0 ? (
        <Empty icon="database" title="还没有数据库连接" detail="添加一个连接，开始浏览表和数据">
          <Button label="新建连接" accessibilityLabel="添加第一个连接" icon="plus" variant="primary" onPress={openNewConnection} />
        </Empty>
      ) : (
        <Tree
          class="flex-1"
          listClass="px-1 py-1"
          itemClass="rounded-(--radius) transition-colors duration-100 hover:bg-sidebar-accent/50 selected:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring/40"
          accessibilityLabel="数据库对象"
          items={sidebarTree()}
          expanded={expanded()}
          onExpandedChange={({ expanded: ids }) => onExpand(ids)}
          selected={selectedNodeId()}
          onSelectedChange={({ selected }) => {
            // The 另有 N 个模式未显示 row is an action, not a place.
            if (isHiddenSchemasNode(selected)) {
              schemaPicker.set(connectionOfNode(selected));
              return;
            }
            selectNode(selected);
            const cid = connectionOfNode(selected);
            const rdb = redisDbOfNode(selected);
            if (cid && rdb !== null) openRedisDb(cid, rdb);
          }}
          onAction={({ id }) => onAction(id)}
          renderItem={renderRow}
          empty={<Text class="text-ui-sm text-muted-foreground p-3">{`没有匹配「${filter()}」的对象`}</Text>}
        />
      )}
    </View>
  );
}
