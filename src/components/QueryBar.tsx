// Above the SQL editor: SQL execution & file actions on the left, target
// connection / schema / statement scope on the right.
import { Text, View } from "nsh";
import { Menu } from "nsh/desktop";
import { supportsExplainAnalyze } from "../sql/explain";
import { connect, explainActiveQuery, runActiveQuery, runActiveScript, stopActiveQuery } from "../state/commands";
import { redisKeyspaces, sessions } from "../state/live";
import { openSqlFile, saveSqlFile } from "../state/sqlFiles";
import {
  activeCatalog,
  activeStatementIndex,
  connectionKindOf,
  connectionOf,
  connections,
  editorSelection,
  fileChanged,
  hasActiveQuerySql,
  isReadOnlyConnection,
  openRedisDb,
  queryStatements,
  queryTab,
  schemaPicker,
  setTabConnection,
  updateTab,
} from "../state/store";
import { ENVIRONMENT_META } from "../types/app";
import { Button, IconButton } from "../ui/Button";
import { SelectField } from "../ui/form";
import { Badge, Dot, ToolbarSeparator } from "../ui/surface";
import { SHORTCUTS } from "./MainToolbar";
import { formatActiveSql, openSqlFind } from "./SqlEditor";

export function QueryBar() {
  const tab = queryTab;
  const connectionId = () => tab()?.connectionId ?? null;
  const connection = () => connectionOf(connectionId());
  const isRedis = () => connection()?.config.kind === "redis";
  const isMongo = () => connection()?.config.kind === "mongodb";
  const isNoSql = () => isRedis() || isMongo();
  const currentRedisDb = () => {
    const t = tab();
    if (t?.redisDb != null) return t.redisDb;
    const c = connection();
    return c?.config.kind === "redis" ? (c.config.database ?? 0) : 0;
  };
  const redisDbItems = () => {
    const cid = connectionId();
    const ks = cid ? redisKeyspaces()[cid] : undefined;
    const stats = ks?.state === "ready" && ks.value.length ? ks.value : Array.from({ length: 16 }, (_, i) => ({ db: i, name: `db${i}`, keys: 0 }));
    return stats.map((s) => ({ value: String(s.db), title: s.keys > 0 ? `${s.name} (${s.keys})` : s.name }));
  };
  const session = () => (connectionId() ? sessions()[connectionId()!] : undefined);
  const dotTone = () =>
    ({ open: "success", connecting: "warning", error: "danger" } as const)[session()?.state as "open"] ?? "neutral";
  const statements = queryStatements;
  const scopeText = () =>
    editorSelection()
      ? (isNoSql() ? "将运行选中的命令" : "将运行选中的 SQL")
      : statements().length > 1
        ? `共 ${statements().length} 条${isNoSql() ? "命令" : "语句"}，将运行第 ${activeStatementIndex() + 1} 条`
        : "";

  return (
    <View
      class={`flex-row items-center gap-1.5 px-2.5 h-9 border-b min-w-0 overflow-hidden ${
        connection()?.environment === "prod" ? "border-destructive/40 bg-destructive/8" : "border-border bg-muted/25"
      }`}
    >
      {/* Left: SQL execution, formatting & .sql file actions right above the editor */}
      <View class="flex-row items-center gap-1 shrink-0">
        {tab()?.running ? (
          <Button
            icon="stop"
            label="停止"
            variant="danger"
            size="sm"
            hint="停止正在运行的查询"
            keys={SHORTCUTS.stop}
            onPress={() => void stopActiveQuery()}
          />
        ) : (
          <View class="flex-row items-center gap-0.5">
            <Button
              icon="play"
              label={editorSelection() ? "运行选中" : "运行"}
              variant="primary"
              size="sm"
              hint={editorSelection() ? (isNoSql() ? "运行选中的命令" : "运行选中的 SQL") : (isNoSql() ? "运行光标所在的命令" : "运行光标所在的语句")}
              keys={SHORTCUTS.run}
              disabled={!tab() || !hasActiveQuerySql()}
              onPress={() => void runActiveQuery()}
            />
            <Button
              label="运行全部"
              variant="ghost"
              size="sm"
              hint="按顺序运行编辑器中的全部语句，遇到错误就停止"
              keys={SHORTCUTS.runScript}
              disabled={!tab() || !hasActiveQuerySql()}
              onPress={() => void runActiveScript()}
            />
            {!isNoSql() ? (
              <Button
                label="执行计划"
                accessibilityLabel="查看执行计划"
                variant="ghost"
                size="sm"
                hint="查看当前 SQL 的执行计划（EXPLAIN）；PostgreSQL/MySQL 可选 EXPLAIN ANALYZE"
                disabled={!tab() || !hasActiveQuerySql()}
                onPress={() => {
                  const dialect = connectionKindOf(connectionId());
                  if (supportsExplainAnalyze(dialect)) {
                    void Menu.popup([
                      { label: "仅查看执行计划（EXPLAIN）", onSelect: () => void explainActiveQuery(false) },
                      { label: "实际运行并分析耗时（EXPLAIN ANALYZE）", onSelect: () => void explainActiveQuery(true) },
                    ]);
                  } else {
                    void explainActiveQuery(false);
                  }
                }}
              />
            ) : isRedis() ? (
              <Button
                label="键浏览器"
                icon="database"
                variant="ghost"
                size="sm"
                hint="打开当前 Redis 逻辑库的可视化键浏览器"
                disabled={!connectionId() || session()?.state !== "open"}
                onPress={() => connectionId() && openRedisDb(connectionId()!, currentRedisDb())}
              />
            ) : null}
          </View>
        )}
        <ToolbarSeparator />
        {!isNoSql() ? (
          <Button
            icon="format"
            label="格式化"
            accessibilityLabel="格式化 SQL"
            variant="ghost"
            size="sm"
            keys={SHORTCUTS.format}
            disabled={!tab() || !hasActiveQuerySql()}
            onPress={formatActiveSql}
          />
        ) : null}
        <Button
          icon="folder"
          label="打开"
          accessibilityLabel="打开 SQL 文件"
          variant="ghost"
          size="sm"
          hint="打开本地 .sql 查询文件"
          keys={SHORTCUTS.openFile}
          onPress={() => void openSqlFile()}
        />
        <Button
          icon="save"
          label="保存"
          accessibilityLabel={tab()?.file ? `保存到「${tab()!.file!.name}」` : "保存为 SQL 文件"}
          variant="ghost"
          size="sm"
          hint={tab()?.file ? `保存到「${tab()!.file!.name}」` : "将当前 SQL 保存为本地 .sql 文件"}
          keys={SHORTCUTS.saveFile}
          disabled={!tab() || (tab()?.file != null && !fileChanged(tab()!))}
          onPress={() => tab() && void saveSqlFile(tab()!.id)}
        />
        <IconButton
          label="在 SQL 中查找和替换"
          icon="search"
          size="sm"
          tone="muted-foreground"
          keys="mod+alt+f"
          onPress={() => openSqlFind(true)}
        />
      </View>

      <View class="flex-1 min-w-2" />

      {/* Right: target connection, environment / read-only guard, default schema & scope */}
      <View class="flex-row items-center gap-1.5 min-w-0 shrink">
        {scopeText() ? (
          <View class="px-2 h-5 max-w-44 justify-center rounded bg-muted border border-border min-w-0 shrink">
            <Text class="text-ui-xs text-muted-foreground line-clamp-1">{scopeText()}</Text>
          </View>
        ) : null}
        <Dot tone={dotTone()} />
        <Text class="text-ui-xs text-muted-foreground shrink-0">连接</Text>
        <View class="w-36 shrink-0">
          {connections().length ? (
            <SelectField
              label="查询的连接"
              compact
              items={connections().map((c) => ({ value: c.id, title: c.name }))}
              value={connectionId() ?? ""}
              onChange={(id) => tab() && setTabConnection(tab()!.id, id)}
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
        {isRedis() ? (
          <View class="w-28 shrink-0">
            <SelectField
              label="Redis 逻辑库"
              compact
              items={redisDbItems()}
              value={String(currentRedisDb())}
              onChange={(v) => tab() && updateTab(tab()!.id, { redisDb: Number(v) })}
            />
          </View>
        ) : activeCatalog().defaultSchema ? (
          <Button
            label={`默认模式 ${activeCatalog().defaultSchema}`}
            accessibilityLabel="选择显示的模式"
            variant="ghost"
            size="sm"
            class="max-w-36"
            hint="点击切换或选择侧边栏显示的模式"
            onPress={() => connectionId() && schemaPicker.set(connectionId()!)}
          />
        ) : null}
      </View>
    </View>
  );
}
