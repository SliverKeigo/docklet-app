// What the toolbar, keyboard shortcuts and context menus do, in one place so
// each action behaves the same wherever it starts.
import { Clipboard } from "nsh";
import { AlertDialog } from "nsh/base";
import {
  activeTab,
  activeTabId,
  closeTab,
  connectionDialog,
  connections,
  connectionKindOf,
  connectionOf,
  deleteConnection,
  isProdConnection,
  isReadOnlyConnection,
  newQueryTab,
  openTableStructure,
  selectedNodeId,
  passwordPrompt,
  statementsToRun,
  resultPane,
  resultCollapsed,
  tableDataRevision,
  tableColumns,
  setDataEdits,
  unsavedCount,
  fileChanged,
  resultPageSize,
  sqlParamsPrompt,
  status,
  tabs,
  unstageChange,
  updateTab,
} from "./store";
import { isRedisMutation, scopeRedisCommand, splitRedisCommands } from "../redis/commands";
import { isMutatingMongoCommand } from "../mongo/commands";
import { changeSql, orderedChanges, structureSql } from "../sql/ddl";
import { explainSteps } from "../sql/explain";
import { detectSqlParams } from "../sql/params";
import { countSql, pageable, pageSql } from "../sql/paging";
import { closeSession, endTransaction, ensureColumns, ensureDdl, ensureDetails, errorText, execute, hasPending, loadSchemaObjects, loadSchemas, newQueryId, openNativeId, openSession, cancel, setAutoCommit, transactionOf } from "./live";
import { isDdl, isModifyingStatement, splitStatements } from "../sql/statements";
import { editStatements, missingValues, type DataEdits } from "../sql/edits";
import { native, NativeError } from "./native";
import { recordHistory } from "./history";
import { saveFileAsking, saveFilesAsking } from "./sqlFiles";
import { saveWorkspaceNow } from "./session";
import type { QueryResult } from "../types/database";
import type { ScriptStep } from "../types/app";

export function openNewConnection() {
  connectionDialog.set({ editing: null });
}

export function openEditConnection(connectionId: string) {
  const connection = connections().find((c) => c.id === connectionId);
  if (connection) connectionDialog.set({ editing: connection });
}

/** Asks before removing a saved connection; nothing happens on cancel. */
export async function confirmDeleteConnection(connectionId: string) {
  const connection = connections().find((c) => c.id === connectionId);
  if (!connection) return;
  const { action } = await AlertDialog.show({
    title: `删除连接「${connection.name}」？`,
    description: "只删除 Docklet 中保存的连接配置和密码，不会影响数据库本身。",
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "delete", label: "删除", role: "destructive" },
    ],
    closeOnEscape: true,
  });
  if (action === "delete" && (await endTransactionAsking([connection.id], "删除连接"))) await deleteConnection(connection.id);
}

/**
 * Before what ends sessions (disconnecting, quitting, deleting): asks what
 * becomes of the uncommitted changes of `connectionIds`, then commits or
 * rolls them back. False when the user cancelled (or a commit failed).
 */
export async function endTransactionAsking(connectionIds: string[], what: string): Promise<boolean> {
  const pending = connections().filter((c) => connectionIds.includes(c.id) && hasPending(c.id));
  if (!pending.length) return true;
  const names = pending.map((c) => `「${c.name}」`).join("、");
  const { action } = await AlertDialog.show({
    title: `${names}有未提交的改动`,
    description: `${what}前要提交还是回滚这些改动？`,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "rollback", label: "回滚", role: "destructive" },
      { id: "commit", label: "提交" },
    ],
    closeOnEscape: true,
  });
  if (action !== "commit" && action !== "rollback") return false;
  try {
    for (const c of pending) await endTransaction(c.id, action === "commit");
    return true;
  } catch (error) {
    status.set(`${action === "commit" ? "提交" : "回滚"}失败：${errorText(error)}`);
    return false;
  }
}

/** The connection the toolbar's 提交 / 回滚 act on: the active tab's. */
const activeConnectionId = () => activeTab()?.connectionId ?? null;

/** Commits (or rolls back) the active connection's open transaction. */
export async function endActiveTransaction(commit: boolean) {
  const connectionId = activeConnectionId();
  if (!connectionId || !hasPending(connectionId)) return;
  try {
    await endTransaction(connectionId, commit);
    status.set(commit ? "已提交" : "已回滚");
    // What the open tables show may have changed back.
    if (!commit) tableDataRevision.set(tableDataRevision() + 1);
  } catch (error) {
    status.set(`${commit ? "提交" : "回滚"}失败：${errorText(error)}`);
  }
}

/** Switches the active connection between auto-commit and manual commit. */
export async function toggleAutoCommit() {
  const connectionId = activeConnectionId();
  const state = transactionOf(connectionId);
  if (!connectionId || !state?.transactions) return;
  if (!state.autoCommit && state.pending) {
    const { action } = await AlertDialog.show({
      title: "切换到自动提交？",
      description: "当前有未提交的改动，切换时会一并提交。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "switch", label: "提交并切换" },
      ],
      closeOnEscape: true,
    });
    if (action !== "switch") return;
  }
  try {
    await setAutoCommit(connectionId, !state.autoCommit);
    status.set(state.autoCommit ? "已切换到手动提交：改动要点「提交」才生效" : "已切换到自动提交：每条语句执行后立即提交");
  } catch (error) {
    status.set(`切换提交模式失败：${errorText(error)}`);
  }
}

/**
 * Ensures `connectionId` has an open session (using the saved password, or prompting).
 * Resolves false when the user cancelled or connection failed.
 */
export async function connect(connectionId: string): Promise<boolean> {
  const connection = connections().find((c) => c.id === connectionId);
  if (!connection) return false;
  if (openNativeId(connectionId)) return true;
  const outcome = await openSession(connection);
  if (outcome === "open") {
    status.set(`已连接「${connection.name}」`);
    return true;
  }
  if (outcome === "error") return false;
  return new Promise<boolean>((done) => passwordPrompt.set({ connection, message: null, done }));
}

export async function disconnect(connectionId: string) {
  if (!(await endTransactionAsking([connectionId], "断开连接"))) return;
  await closeSession(connectionId);
  for (const tab of tabs()) if (tab.connectionId === connectionId && tab.running) updateTab(tab.id, { running: null });
  status.set("已断开连接");
}

/** Reads a connection's schemas again, or one schema's tables and views. */
export async function refresh(connectionId: string, schema?: string) {
  const connection = connections().find((c) => c.id === connectionId);
  if (!connection) return;
  if (schema) await loadSchemaObjects(connectionId, schema, true);
  else await loadSchemas(connection, true);
}

/**
 * Whether a change on `connectionId` can run without asking: in manual commit
 * it waits in the transaction for 提交 or 回滚. DDL auto-commits on engines like
 * Oracle/MySQL, and production connections always confirm before any mutation.
 */
function heldBack(connectionId: string, sql: string): boolean {
  if (isProdConnection(connectionId) || isReadOnlyConnection(connectionId)) return false;
  const state = transactionOf(connectionId);
  return !!state && !state.autoCommit && !isDdl(sql);
}

const READ_ONLY_BLOCK_MSG = "当前连接已开启「只读保护」，已拦截写入或结构修改操作";

/** Asks before a statement that modifies data/structure. Always blocks read-only connections. */
export async function confirmMutation(connectionId: string, sql: string): Promise<boolean> {
  if (isReadOnlyConnection(connectionId)) {
    status.set(READ_ONLY_BLOCK_MSG);
    return false;
  }
  const connection = connectionOf(connectionId);
  const connectionName = connection?.name ?? "";
  const isProd = connection?.environment === "prod";
  const isRedis = connection?.config.kind === "redis";
  const isMongo = connection?.config.kind === "mongodb";
  const isNoSql = isRedis || isMongo;
  const shown = sql.length > 400 ? `${sql.slice(0, 400)}…` : sql;
  const pending = !isNoSql && hasPending(connectionId) ? "当前未提交的改动也会一并提交。" : "";
  const state = transactionOf(connectionId);
  const commitNote = isNoSql
    ? "命令执行后立即生效，无法撤销。"
    : !state || state.autoCommit || isDdl(sql)
      ? "语句执行后立即提交，无法撤销。"
      : "语句将在当前事务中执行，稍后需点击「提交」才生效。";
  const { action } = await AlertDialog.show({
    title: isProd
      ? (isRedis ? "【生产环境】确认执行 Redis 写入命令？" : isMongo ? "【生产环境】确认执行 MongoDB 写入命令？" : "【生产环境】确认执行修改语句？")
      : (isRedis ? "执行会修改 Redis 数据的命令？" : isMongo ? "执行会修改 MongoDB 数据的命令？" : "执行会修改数据库的语句？"),
    description: `${isProd ? "注意：这是标记为「生产」的连接，请仔细核对后再执行。\n" : ""}连接「${connectionName}」。${commitNote}${pending}\n\n${shown}`,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "run", label: isProd ? "确认在生产环境执行" : "执行", role: "destructive" },
    ],
    closeOnEscape: true,
  });
  return action === "run";
}

/** Rows a query hands JS at first; the grid fetches the others as it scrolls to them. */
const FIRST_ROWS = 200;

/** Drops the native rows of a tab's last result(s), preserving any queryId still pinned on the tab. */
function releaseRun(tabId: string) {
  const tab = tabs().find((t) => t.id === tabId);
  const run = tab?.run;
  if (!tab || !run) return;
  const pinnedIds = new Set(tab.pinnedResults.map((p) => p.result.queryId));
  const seen = new Set<string>();
  const drop = (result: QueryResult | null | undefined) => {
    if (!result || seen.has(result.queryId) || pinnedIds.has(result.queryId)) return;
    seen.add(result.queryId);
    if (result.totalRows != null && result.totalRows > result.rows.length) native.releaseResult(result.queryId);
  };
  drop(run.result);
  if (run.results) for (const item of run.results) drop(item.result);
}

/** True only while `tabId` still exists and `queryId` is still its active in-flight query. */
function isStillRunning(tabId: string, queryId: string): boolean {
  return tabs().find((t) => t.id === tabId)?.running === queryId;
}

/** Drops native rows of a freshly returned result when its owning tab was closed or superseded. */
function releaseOrphan(result: QueryResult | null | undefined) {
  if (result && result.totalRows != null && result.totalRows > result.rows.length) {
    native.releaseResult(result.queryId);
  }
}

/**
 * Page `index` of a SELECT, `size` rows. The first page also counts the whole
 * result in the background; a later one keeps the count it had.
 */
async function runPage(tabId: string, connectionId: string, sql: string, index: number, size: number): Promise<boolean> {
  const queryId = newQueryId();
  updateTab(tabId, { running: queryId });
  status.set(index ? `正在读取第 ${index + 1} 页…` : "正在执行…");
  try {
    const result = await execute(connectionId, pageSql(sql, index, size, connectionKindOf(connectionId)), { queryId, maxRows: size + 1 });
    if (!isStillRunning(tabId, queryId)) {
      releaseOrphan(result);
      return true;
    }
    const hasMore = result.rows.length > size;
    const rows = result.rows.slice(0, size);
    const previous = tabs().find((t) => t.id === tabId)?.run;
    const known = index > 0 && previous?.sql === sql ? (previous.total ?? null) : null;
    const total = index === 0 && !hasMore ? rows.length : known;
    releaseRun(tabId);
    updateTab(tabId, { running: null, run: { sql, result: { ...result, rows, truncated: false }, error: null, page: { index, size, hasMore }, total } });
    status.set(`第 ${index + 1} 页 · ${rows.length} 行`);
    if (index === 0 && hasMore) void countTotal(tabId, connectionId, sql);
    return true;
  } catch (error) {
    if (!isStillRunning(tabId, queryId)) return true;
    updateTab(tabId, { running: null });
    if (error instanceof NativeError && error.error.code === "cancelled") {
      status.set("查询已取消");
      return true;
    }
    // The first page falls back to running the statement as written: the
    // clause appended to it may be what failed, and then its own error shows.
    if (index === 0) return false;
    status.set(`读取第 ${index + 1} 页失败：${errorText(error)}`);
    return true;
  }
}

/** SELECT COUNT(*) over a paged statement, into its run when it is still shown. */
async function countTotal(tabId: string, connectionId: string, sql: string) {
  try {
    const counted = await execute(connectionId, countSql(sql, connectionKindOf(connectionId)), { maxRows: 1 });
    const value = counted.rows[0]?.[0];
    const total = value && value.type !== "null" && value.type !== "bytes" ? Number(value.value) : NaN;
    const run = tabs().find((t) => t.id === tabId)?.run;
    if (run?.sql === sql && run.page && Number.isFinite(total)) updateTab(tabId, { run: { ...run, total } });
  } catch {
    // The pager then shows pages without a total.
  }
}

/** The pager's ‹ ›: page `index` of the tab's paged result. */
export async function goToPage(tabId: string, index: number) {
  const tab = tabs().find((t) => t.id === tabId);
  const run = tab?.run;
  if (!tab?.connectionId || tab.running || !run?.page || index < 0) return;
  if (!(await connect(tab.connectionId))) return;
  await runPage(tab.id, tab.connectionId, run.sql, index, run.page.size);
}

/** Changes the rows per page (0: all) and runs the active query tab's statement again with it. */
export async function setResultPageSize(size: number) {
  resultPageSize.set(size);
  const tab = activeTab();
  const sql = tab?.run?.sql;
  if (!tab?.connectionId || tab.running || !sql || !tab.run?.result) return;
  if (!(await connect(tab.connectionId))) return;
  await runLive(tab.id, tab.connectionId, sql, false);
}

/** Keeps what the tab's run of `sql` came to in the history. */
function recordRun(tabId: string, connectionId: string, sql: string, started: number) {
  const run = tabs().find((t) => t.id === tabId)?.run;
  if (!run || run.sql !== sql) return;
  const result = run.result;
  const rows = result ? (result.columns.length ? (run.total ?? result.totalRows ?? result.rows.length) : (result.rowsAffected ?? null)) : null;
  void recordHistory(connectionId, sql, { ms: Date.now() - started, rows, error: run.error });
}

async function runLive(tabId: string, connectionId: string, sql: string, allowMutation: boolean) {
  const kind = connectionKindOf(connectionId);
  const isRedis = kind === "redis";
  const isNoSql = isRedis || kind === "mongodb";
  const tab = tabs().find((t) => t.id === tabId);
  const wireSql = isRedis ? scopeRedisCommand(sql, tab?.redisDb) : sql;
  const confirmed = allowMutation;
  allowMutation ||= !isNoSql && heldBack(connectionId, sql);
  const size = resultPageSize();
  const started = Date.now();
  if (!isNoSql && !confirmed && size > 0 && pageable(sql) && (await runPage(tabId, connectionId, sql, 0, size))) {
    recordRun(tabId, connectionId, sql, started);
    return;
  }
  const queryId = newQueryId();
  updateTab(tabId, { running: queryId });
  status.set("正在执行…");
  try {
    const result = await execute(connectionId, wireSql, { queryId, allowMutation, firstRows: FIRST_ROWS });
    if (!isStillRunning(tabId, queryId)) {
      releaseOrphan(result);
      return;
    }
    releaseRun(tabId);
    updateTab(tabId, { running: null, run: { sql, result, error: null, total: result.totalRows ?? result.rows.length } });
    status.set(result.columns.length === 0 && result.rowsAffected != null ? `已执行，影响 ${result.rowsAffected} 行` : `${result.totalRows ?? result.rows.length} 行`);
    recordRun(tabId, connectionId, sql, started);
  } catch (error) {
    if (!isStillRunning(tabId, queryId)) return;
    updateTab(tabId, { running: null });
    if (!allowMutation && error instanceof NativeError && error.error.code === "mutationNotConfirmed") {
      if (isReadOnlyConnection(connectionId)) {
        updateTab(tabId, { run: { sql, result: null, error: READ_ONLY_BLOCK_MSG } });
        status.set(READ_ONLY_BLOCK_MSG);
        return;
      }
      if (await confirmMutation(connectionId, sql)) await runLive(tabId, connectionId, sql, true);
      else status.set("已取消执行");
      return;
    }
    updateTab(tabId, { run: { sql, result: null, error: errorText(error) } });
    status.set("执行失败");
    recordRun(tabId, connectionId, sql, started);
  }
}

/** ⌘↵: the selection, else the statement at the caret, on the tab's connection. */
export async function runActiveQuery() {
  const tab = activeTab();
  if (!tab || tab.kind !== "query" || tab.running) return;
  await runStatements(tab.id, statementsToRun(tab));
}

/** ⌘⇧↵: every statement (or Redis command) in the editor, in order. */
export async function runActiveScript() {
  const tab = activeTab();
  if (!tab || tab.kind !== "query" || tab.running) return;
  const list = connectionKindOf(tab.connectionId) === "redis"
    ? splitRedisCommands(tab.sql).map((s) => s.text)
    : splitStatements(tab.sql).map((s) => s.text);
  await runStatements(tab.id, list);
}

/** Prompts for values if any statement contains `:name`, `$1`, or `?` bind placeholders. */
async function resolveSqlParams(statements: string[], connectionId: string, actionLabel: string): Promise<string[] | null> {
  const dialect = connectionKindOf(connectionId);
  const detected = detectSqlParams(statements, dialect);
  if (!detected.params.length) return statements;
  return new Promise<string[] | null>((resolve) => {
    sqlParamsPrompt.set({
      statements,
      detected,
      dialect,
      actionLabel,
      done: (resolved) => {
        sqlParamsPrompt.set(null);
        resolve(resolved);
      },
    });
  });
}

async function runStatements(tabId: string, statements: string[]) {
  const tab = tabs().find((t) => t.id === tabId);
  if (!tab) return;
  if (!statements.length) {
    status.set("没有可执行的语句");
    return;
  }
  // A folded result panel opens: the run is what the user wants to see.
  resultCollapsed.set(false);
  if (!tab.connectionId) {
    updateTab(tab.id, { run: { sql: statements[0], result: null, error: "这个查询没有连接：先在编辑器上方选择一个连接。" } });
    return;
  }
  const kind = connectionKindOf(tab.connectionId);
  const isNoSql = kind === "redis" || kind === "mongodb";
  const resolved = isNoSql ? statements : await resolveSqlParams(statements, tab.connectionId, "代入参数并执行");
  if (!resolved) {
    status.set("已取消执行");
    return;
  }
  if (!(await connect(tab.connectionId))) return;
  if (resolved.length === 1) await runLive(tab.id, tab.connectionId, resolved[0], false);
  else await runScript(tab.id, tab.connectionId, resolved);
}

async function runScript(tabId: string, connectionId: string, statements: string[]) {
  const kind = connectionKindOf(connectionId);
  const isRedis = kind === "redis";
  const isMongo = kind === "mongodb";
  const isNoSql = isRedis || isMongo;
  const tab = tabs().find((t) => t.id === tabId);
  const readOnly = isReadOnlyConnection(connectionId);
  const mutations = statements.filter((sql) =>
    isRedis ? isRedisMutation(sql) : isMongo ? isMutatingMongoCommand(sql) : isModifyingStatement(sql),
  );
  if (mutations.length && readOnly) {
    updateTab(tabId, { run: { sql: mutations[0], result: null, error: READ_ONLY_BLOCK_MSG } });
    status.set(READ_ONLY_BLOCK_MSG);
    return;
  }
  const committing = isNoSql ? mutations : mutations.filter((sql) => !heldBack(connectionId, sql));
  if (committing.length && !(await confirmMutation(connectionId, committing.map((s) => (isNoSql ? s : `${s};`)).join("\n")))) {
    status.set("已取消执行");
    return;
  }
  const steps: ScriptStep[] = statements.map((sql) => ({ sql, status: "skipped", message: "未执行" }));
  let shown: { sql: string; result: QueryResult } | null = null;
  const tabularResults: { sql: string; result: QueryResult }[] = [];
  let failed: number | null = null;
  const kept: QueryResult[] = [];
  let aborted = false;
  for (const [index, sql] of statements.entries()) {
    const queryId = newQueryId();
    updateTab(tabId, { running: queryId });
    status.set(`正在执行第 ${index + 1} / ${statements.length} 条…`);
    const started = Date.now();
    try {
      const wireSql = isRedis ? scopeRedisCommand(sql, tab?.redisDb) : sql;
      const result = await execute(connectionId, wireSql, { queryId, allowMutation: !readOnly, firstRows: FIRST_ROWS });
      if (!isStillRunning(tabId, queryId)) {
        releaseOrphan(result);
        aborted = true;
        break;
      }
      const ms = Date.now() - started;
      if (result.totalRows != null && result.totalRows > result.rows.length) kept.push(result);
      const rows = result.totalRows ?? result.rows.length;
      const message = result.columns.length ? `返回 ${rows} 行` : result.rowsAffected != null ? `影响 ${result.rowsAffected} 行` : "执行成功";
      let resultIndex: number | undefined;
      if (result.columns.length) {
        resultIndex = tabularResults.length;
        tabularResults.push({ sql, result });
        shown = { sql, result };
      } else if (!shown?.result.columns.length) {
        shown = { sql, result };
      }
      steps[index] = { sql, status: "done", message, ms, ...(resultIndex != null ? { resultIndex } : {}) };
      void recordHistory(connectionId, sql, { ms, rows: result.columns.length ? rows : result.rowsAffected ?? null });
    } catch (error) {
      if (!isStillRunning(tabId, queryId)) {
        aborted = true;
        break;
      }
      const ms = Date.now() - started;
      const cancelled = error instanceof NativeError && error.error.code === "cancelled";
      steps[index] = { sql, status: "failed", message: cancelled ? "已取消" : errorText(error), ms };
      if (!cancelled) void recordHistory(connectionId, sql, { ms, error: errorText(error) });
      failed = index;
      break;
    }
  }
  if (aborted) {
    for (const result of kept) releaseOrphan(result);
    return;
  }
  if (failed != null) for (let i = failed + 1; i < steps.length; i++) steps[i].message = `未执行：第 ${failed + 1} 条失败后停止`;
  // Keep rows in native memory for all retained tabular results; release any others.
  const retainedIds = new Set<string>(
    [shown?.result.queryId ?? "", ...tabularResults.map((r) => r.result.queryId)].filter(Boolean),
  );
  for (const result of kept) if (!retainedIds.has(result.queryId)) native.releaseResult(result.queryId);
  releaseRun(tabId);
  const ok = steps.filter((s) => s.status === "done").length;
  const error = failed != null ? `第 ${failed + 1} 条语句${steps[failed].message === "已取消" ? "已取消" : `执行失败：${steps[failed].message}`}` : null;
  updateTab(tabId, {
    running: null,
    run: {
      sql: failed != null ? statements[failed] : (shown?.sql ?? statements.at(-1)!),
      steps,
      ...(tabularResults.length > 1 ? { results: tabularResults } : {}),
      result: shown?.result ?? null,
      error,
      total: shown ? (shown.result.totalRows ?? shown.result.rows.length) : null,
    },
  });
  if (failed != null) resultPane.set("message");
  status.set(failed != null ? `脚本在第 ${failed + 1} 条停止：${ok} 条成功，${statements.length - ok - 1} 条未执行` : `脚本执行完毕：${ok} 条语句全部成功`);
}

/** Runs EXPLAIN (or EXPLAIN ANALYZE on PostgreSQL/MySQL) for the active query statement. */
export async function explainActiveQuery(analyze = false) {
  const tab = activeTab();
  if (!tab || tab.kind !== "query" || tab.running) return;
  const statements = statementsToRun(tab);
  if (!statements.length) {
    status.set("没有可分析的语句");
    return;
  }
  const rawSql = statements[0];
  resultCollapsed.set(false);
  if (!tab.connectionId) {
    updateTab(tab.id, { run: { sql: rawSql, result: null, error: "这个查询没有连接：先在编辑器上方选择一个连接。" } });
    return;
  }
  const resolved = await resolveSqlParams([rawSql], tab.connectionId, analyze ? "代入参数并分析" : "代入参数并查看计划");
  if (!resolved) {
    status.set("已取消执行计划");
    return;
  }
  const sql = resolved[0];
  const readOnly = isReadOnlyConnection(tab.connectionId);
  if (analyze && isModifyingStatement(sql)) {
    if (readOnly) {
      updateTab(tab.id, { run: { sql, result: null, error: READ_ONLY_BLOCK_MSG } });
      status.set(READ_ONLY_BLOCK_MSG);
      return;
    }
    if (!(await confirmMutation(tab.connectionId, `EXPLAIN ANALYZE 会实际执行以下修改语句：\n${sql}`))) {
      status.set("已取消执行计划");
      return;
    }
  }
  if (!(await connect(tab.connectionId))) return;
  const connectionId = tab.connectionId;
  const dialect = connectionKindOf(connectionId);
  const steps = explainSteps(sql, dialect, analyze);
  const queryId = newQueryId();
  updateTab(tab.id, { running: queryId });
  status.set(analyze ? "正在运行并分析执行计划…" : "正在生成执行计划…");
  const started = Date.now();
  try {
    let last: QueryResult | null = null;
    for (const step of steps) {
      last = await execute(connectionId, step.sql, {
        queryId,
        allowMutation: step.allowMutation && (!readOnly || dialect === "oracle"),
        maxRows: 5000,
      });
      if (!isStillRunning(tab.id, queryId)) {
        releaseOrphan(last);
        return;
      }
    }
    releaseRun(tab.id);
    const ms = Date.now() - started;
    updateTab(tab.id, {
      running: null,
      run: { sql: steps.map((s) => s.sql).join(";\n"), result: last, error: null, total: last?.rows.length ?? 0 },
    });
    resultPane.set("result");
    status.set(`${analyze ? "执行计划分析" : "执行计划"}完成 · ${ms} ms`);
  } catch (error) {
    if (!isStillRunning(tab.id, queryId)) return;
    releaseRun(tab.id);
    updateTab(tab.id, { running: null, run: { sql, result: null, error: errorText(error) } });
    status.set("生成执行计划失败");
  }
}

/** ⌘J: folds the result panel to its tab bar, or opens it again. */
export function toggleResults() {
  resultCollapsed.set(!resultCollapsed());
}

/** Asks the active tab's running query to stop; it ends with 查询已取消. */
export async function stopActiveQuery() {
  const tab = activeTab();
  if (!tab?.running || !tab.connectionId) return;
  try {
    await cancel(tab.connectionId, tab.running);
    status.set("已请求停止");
  } catch (error) {
    status.set(`停止失败：${errorText(error)}`);
  }
}

/**
 * Runs the staged structure changes one statement at a time. Since engines like
 * Oracle and MySQL auto-commit each DDL statement, a failure stops there:
 * earlier statements stay applied while the failing one and later ones stay staged.
 */
export async function applyStructureChanges(tabId: string) {
  const tab = tabs().find((t) => t.id === tabId);
  if (!tab?.object || !tab.connectionId || !tab.changes.length) return;
  if (!(await connect(tab.connectionId))) return;
  const { schema, name: table } = tab.object;
  const dialect = connectionKindOf(tab.connectionId);
  const statements = structureSql(schema, table, tab.changes, dialect);
  if (!(await confirmMutation(tab.connectionId, statements.join("\n")))) return;
  // Change by change, in the order `structureSql` runs them; a change whose
  // statements all ran leaves the staged list, so applying again never repeats it.
  let done = 0;
  try {
    for (const change of orderedChanges(tab.changes)) {
      for (const sql of changeSql(schema, table, change, dialect)) {
        await execute(tab.connectionId, sql, { allowMutation: true });
        done++;
      }
      unstageChange(tabId, change);
    }
    status.set(`已应用 ${done} 条结构修改`);
  } catch (error) {
    status.set(`第 ${done + 1} 条语句失败${done ? `（前 ${done} 条已生效）` : ""}：${errorText(error)}`);
  } finally {
    await ensureColumns(tab.connectionId, schema, table, true);
    void ensureDdl(tab.connectionId, schema, table, true);
  }
}

/**
 * Saves a table tab's row edits, a statement each: in manual commit they
 * wait in the transaction for 提交; in auto-commit they commit as they run,
 * after a confirmation. A failure stops there; what ran leaves the staged
 * edits, the rest stays staged.
 */
export async function saveDataEdits(tabId: string) {
  const tab = tabs().find((t) => t.id === tabId);
  if (!tab?.object || !tab.connectionId) return;
  if (isReadOnlyConnection(tab.connectionId)) {
    status.set(READ_ONLY_BLOCK_MSG);
    return;
  }
  const columns = tableColumns(tab);
  const missing = tab.dataEdits.inserts.map((values) => missingValues(values, columns)).find((m) => m.length);
  if (missing) {
    status.set(`无法写入：新增的行有必填项未填（${missing.join("、")}）`);
    return;
  }
  const statements = editStatements(tab.object.schema, tab.object.name, columns, tab.dataEdits, connectionKindOf(tab.connectionId));
  if (!statements.length) return;
  if (!(await connect(tab.connectionId))) return;
  const connectionId = tab.connectionId;
  const held = statements.every((s) => heldBack(connectionId, s.sql));
  if (!held && !(await confirmMutation(connectionId, statements.map((s) => `${s.sql};`).join("\n")))) return;
  const edits = structuredEdits(tab.dataEdits);
  let ran = 0;
  const missed: number[] = [];
  const inserted = new Set<number>();
  try {
    for (const statement of statements) {
      const result = await execute(connectionId, statement.sql, { allowMutation: true });
      ran++;
      if (statement.change.kind !== "insert" && result.rowsAffected === 0) missed.push(ran);
      const change = statement.change;
      if (change.kind === "insert") inserted.add(change.index);
      else {
        delete edits.updates[change.id];
        if (change.kind === "delete") delete edits.deletes[change.id];
      }
    }
    const pending = transactionOf(connectionId)?.pending;
    status.set(
      `已写入 ${ran} 处修改${pending ? "，尚未提交：点工具栏「提交」生效，「回滚」撤销" : ""}${missed.length ? `；其中 ${missed.length} 处没找到对应的行（可能已被他人修改或删除）` : ""}`,
    );
  } catch (error) {
    status.set(`第 ${ran + 1} 条语句执行失败${ran ? `（前 ${ran} 条已写入）` : ""}，未写入的修改仍保留：${errorText(error)}`);
  }
  edits.inserts = edits.inserts.filter((_, i) => !inserted.has(i));
  setDataEdits(tabId, edits);
  tableDataRevision.set(tableDataRevision() + 1);
}

/** A copy of `edits` to take saved changes out of. */
function structuredEdits(edits: DataEdits): DataEdits {
  return { updates: { ...edits.updates }, inserts: [...edits.inserts], deletes: { ...edits.deletes } };
}
/** What a table tab does once its statements ran. */
export type TableAfter = { renamedTo?: string; dropped?: boolean };

/**
 * Runs DDL on a table tab's table (an index, a constraint, a comment, the
 * table itself), after a confirmation that shows it. Statements run one by
 * one, each committing; the first that fails stops them. The tab's columns,
 * details and DDL are read again. True when all ran.
 */
export async function runTableStatements(tabId: string, statements: string[], done: string, after: TableAfter = {}): Promise<boolean> {
  const tab = tabs().find((t) => t.id === tabId);
  if (!tab?.object || !tab.connectionId || !statements.length) return false;
  if (!(await connect(tab.connectionId))) return false;
  const connectionId = tab.connectionId;
  const { schema, name } = tab.object;
  if (!(await confirmMutation(connectionId, statements.join("\n")))) return false;
  let ran = 0;
  try {
    for (const sql of statements) {
      await execute(connectionId, sql, { allowMutation: true });
      ran++;
    }
    status.set(done);
  } catch (error) {
    status.set(`${statements.length > 1 ? `第 ${ran + 1} 条语句` : "执行"}失败${ran ? `（前 ${ran} 条已生效）` : ""}：${errorText(error)}`);
  }
  const allRan = ran === statements.length;
  if (allRan && after.dropped) {
    closeTab(tabId);
    await loadSchemaObjects(connectionId, schema, true);
    return true;
  }
  const current = allRan && after.renamedTo ? after.renamedTo : name;
  if (current !== name) {
    updateTab(tabId, { object: { ...tab.object, name: current }, title: current });
    await loadSchemaObjects(connectionId, schema, true);
  }
  await Promise.all([
    ensureColumns(connectionId, schema, current, true),
    ensureDetails(connectionId, schema, current, true),
    ensureDdl(connectionId, schema, current, true),
  ]);
  return allRan;
}

/** The structure of the table or view selected in the tree. */
export function openSelectedStructure() {
  const node = selectedNodeId();
  if (node) openTableStructure(node);
}

export function newQuery() {
  newQueryTab();
}

export function closeActiveTab() {
  const id = activeTabId();
  if (id) void closeTabAsking(id);
}

/** Closes a tab, asking first when it holds columns not yet applied. */
export async function closeTabAsking(id: string) {
  const tab = tabs().find((t) => t.id === id);
  if (!tab) return;
  if (fileChanged(tab)) {
    if (await saveFileAsking(id)) closeTab(id);
    return;
  }
  if (unsavedCount(tab)) {
    const { action } = await AlertDialog.show({
      title: `关闭「${tab.title}」？`,
      description: `有 ${unsavedCount(tab)} 处未保存的修改，关闭后会丢失。`,
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "close", label: "关闭并丢弃", role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action !== "close") return;
  }
  closeTab(id);
}

/** Moves to the next (or previous) tab, around the ends. */
export function cycleTab(step: 1 | -1) {
  const list = tabs();
  const index = list.findIndex((t) => t.id === activeTabId());
  const next = list[(index + step + list.length) % list.length];
  if (next) activeTabId.set(next.id);
}

/** Goes to the tab at `position` (from 1); 9 is the last, as in browsers. */
export function goToTab(position: number) {
  const list = tabs();
  const tab = position === 9 ? list[list.length - 1] : list[position - 1];
  if (tab) activeTabId.set(tab.id);
}

/**
 * Shared safety guard before quitting or restarting for an app update:
 * checks unapplied table/structure edits, in-flight queries, unsaved SQL files,
 * uncommitted DB transactions, and writes the workspace snapshot *after* choices.
 */
export async function confirmSafeQuit(actionLabel: string): Promise<boolean> {
  const dirtyTables = tabs().filter((t) => t.kind === "table" && unsavedCount(t) > 0);
  if (dirtyTables.length > 0) {
    const summary = dirtyTables.map((t) => `「${t.title}」（${unsavedCount(t)} 处）`).join("、");
    const { action } = await AlertDialog.show({
      title: `有 ${dirtyTables.length} 张表尚未写入数据库`,
      description: `${summary}\n\n${actionLabel}后会丢失这些尚未写入数据库的表数据或结构修改。`,
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "discard", label: `放弃修改并${actionLabel}`, role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action !== "discard") return false;
  }

  const runningTabs = tabs().filter((t) => t.running);
  if (runningTabs.length > 0) {
    const { action } = await AlertDialog.show({
      title: `仍有 ${runningTabs.length} 个查询正在执行`,
      description: `${actionLabel}会中断正在执行的 SQL 语句，可能尚未完成写入或事务提交。`,
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "continue", label: `中断并${actionLabel}`, role: "destructive" },
      ],
      closeOnEscape: true,
    });
    if (action !== "continue") return false;
  }

  if (!(await saveFilesAsking(actionLabel))) return false;
  if (!(await endTransactionAsking(connections().map((c) => c.id), actionLabel))) return false;
  await saveWorkspaceNow();
  return true;
}

export async function copyText(text: string, what: string) {
  await Clipboard.writeText(text);
  // Long or multi-line text is not repeated in the status bar.
  status.set(text.length <= 60 && !text.includes("\n") ? `已复制${what}：${text}` : `已复制${what}`);
}
