// Generic runner & renderer for ANY out-of-process Docklet Tool Extension.
// Handles option controls, optional target-table picker, metadata gathering,
// and rendering `report`, `sql`, `markdown`, `code`, and `graph` outputs.
import { cleanup, computed, effect, keymap, Scroll, signal, Text, untracked, View } from "nsh";
import { Button as BaseButton, Editor } from "nsh/base";
import { Menu } from "nsh/desktop";
import { qualifyTable, quoteIdentifier } from "../sql/ddl";
import { appearance, editorLineHeightPx } from "../state/appearance";
import { copyText } from "../state/commands";
import type { ExtensionInvocation } from "../state/extensions";
import { cachedColumns, cachedDetails, cancel, ensureColumns, ensureDetails, errorText, execute, loadSchemaObjects, newQueryId, schemaLists, schemaObjects, sessions } from "../state/live";
import { extensions as nativeExtensions, files } from "../state/native";
import { activeQuerySql, connectionKindOf, connections, newQueryTab, openTableOf, queryTab, status } from "../state/store";
import type { ExtensionCommandOption, ExtensionExport, ExtensionResponse, ExtensionView as ExtOutputView } from "../types/database";
import { Button } from "../ui/Button";
import { CheckField, Segmented, SelectField, TextField } from "../ui/form";
import { Badge, Empty, Notice, Panel, SqlCodeView } from "../ui/surface";
import { ChartCanvas } from "./ChartCanvas";
import { GraphCanvas } from "./GraphCanvas";

function defaultOptions(specs: ExtensionCommandOption[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const opt of specs) {
    if (opt.default !== undefined) out[opt.key] = opt.default;
    else if (opt.type === "boolean") out[opt.key] = false;
    else if (opt.type === "select") out[opt.key] = opt.choices?.[0]?.value ?? "";
    else out[opt.key] = "";
  }
  return out;
}

/** Shared body used in both full-screen Extension Tabs (`display: "tab"`) and Extension Dialogs (`display: "dialog"`). */
function ExtensionRunnerBody(props: { invocation: ExtensionInvocation; onDone?: () => void }) {
  const { extension, command, connectionId, schema, table } = props.invocation;
  const needsTargetTable = command.inputs.includes("targetTable");
  const needsSchemaMeta = command.inputs.includes("schemaMetadata");
  const needsTableMeta = command.inputs.includes("tableMetadata");
  const needsTableRows = command.inputs.includes("tableRows");
  const needsQueryContext = command.inputs.includes("queryContext");
  const needsSessionSnapshot = command.inputs.includes("sessionSnapshot");

  const options = signal<Record<string, unknown>>(defaultOptions(command.options));
  const setOpt = (key: string, val: unknown) => options.set({ ...options(), [key]: val });

  // Target table selector (only active when command declares `inputs: ["targetTable"]`).
  const openConnections = computed(() => connections().filter((c) => sessions()[c.id]?.state === "open"));
  const targetConnId = signal<string>(connectionId ?? openConnections()[0]?.id ?? "");
  const targetSchemas = computed(() => {
    const loaded = schemaLists()[targetConnId()];
    return loaded?.state === "ready" ? loaded.value : [];
  });
  const targetSchema = signal<string>(schema ?? "");
  const targetTables = computed(() => {
    const loaded = schemaObjects()[`${targetConnId()}/${targetSchema()}`];
    return loaded?.state === "ready" ? loaded.value.tables : [];
  });
  const targetTable = signal<string>("");

  if (needsTargetTable) {
    effect(() => {
      const list = targetSchemas();
      if (!list.length) {
        if (untracked(targetSchema)) targetSchema.set("");
        return;
      }
      const cur = untracked(targetSchema);
      if (!list.includes(cur)) targetSchema.set(list.includes(schema ?? "") ? (schema ?? list[0]) : list[0]);
    });
    effect(() => {
      const cid = targetConnId();
      const s = targetSchema();
      if (cid && s) void loadSchemaObjects(cid, s);
    });
    effect(() => {
      const list = targetTables();
      if (!list.length) {
        if (untracked(targetTable)) targetTable.set("");
        return;
      }
      const cur = untracked(targetTable);
      if (cur && list.includes(cur)) return;
      const sameScope = targetConnId() === connectionId && targetSchema() === schema;
      if (!sameScope && table && list.includes(table)) targetTable.set(table);
      else targetTable.set(list.find((t) => !sameScope || t !== table) ?? list[0]);
    });
  }

  const loading = signal(false);
  const progress = signal<string | null>(null);
  const error = signal<string | null>(null);
  const response = signal<ExtensionResponse | null>(null);
  const activeViewIdx = signal(0);

  let runTicket = 0;
  let disposed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const activeQueries: { cid: string; qid: string }[] = [];
  let cachedInputKey = "";
  let cachedInputData: Record<string, unknown> | null = null;

  function cancelInFlightQueries() {
    for (const q of activeQueries.splice(0)) void cancel(q.cid, q.qid).catch(() => null);
  }

  cleanup(() => {
    disposed = true;
    runTicket++;
    if (debounceTimer) clearTimeout(debounceTimer);
    cancelInFlightQueries();
  });

  async function gatherAndRun() {
    cancelInFlightQueries();
    const ticket = ++runTicket;
    if (needsTargetTable && (!targetConnId() || !targetSchema() || !targetTable())) {
      loading.set(false);
      progress.set(null);
      return;
    }
    loading.set(true);
    error.set(null);
    progress.set("正在准备元数据…");

    try {
      const maxRows = Math.min(5000, Math.max(10, Number(options().maxRows ?? 1000) || 1000));
      const rawKeyCols = options().keyColumns;
      const keyColsOpt = typeof rawKeyCols === "string" ? rawKeyCols.trim() : "";
      const inputKey = JSON.stringify({
        cid: connectionId,
        schema,
        table,
        tCid: needsTargetTable ? targetConnId() : null,
        tSchema: needsTargetTable ? targetSchema() : null,
        tTable: needsTargetTable ? targetTable() : null,
        maxRows: needsTableRows ? maxRows : null,
        keyCols: needsTableRows ? keyColsOpt : null,
        qSql: needsQueryContext ? props.invocation.queryContext?.sql ?? untracked(activeQuerySql) : null,
        qId: needsQueryContext ? props.invocation.queryContext?.result?.queryId ?? untracked(queryTab)?.run?.result?.queryId ?? null : null,
      });

      let data: Record<string, unknown>;
      if (cachedInputData && cachedInputKey === inputKey) {
        data = cachedInputData;
      } else {
        data = {};

        if (needsTableMeta && connectionId && schema && table) {
          await Promise.all([ensureColumns(connectionId, schema, table), ensureDetails(connectionId, schema, table)]);
          if (disposed || ticket !== runTicket) return;
          const cols = cachedColumns(connectionId, schema, table);
          const det = cachedDetails(connectionId, schema, table);
          data.sourceTable = {
            schema,
            table,
            dialect: connectionKindOf(connectionId),
            columns: cols?.state === "ready" ? cols.value : [],
            details: det?.state === "ready" ? det.value : null,
          };
        }

        if (needsTargetTable) {
          const tCid = targetConnId(), tSchema = targetSchema(), tTable = targetTable();
          await Promise.all([ensureColumns(tCid, tSchema, tTable), ensureDetails(tCid, tSchema, tTable)]);
          if (disposed || ticket !== runTicket) return;
          const cols = cachedColumns(tCid, tSchema, tTable);
          const det = cachedDetails(tCid, tSchema, tTable);
          data.targetTable = {
            schema: tSchema,
            table: tTable,
            dialect: connectionKindOf(tCid),
            columns: cols?.state === "ready" ? cols.value : [],
            details: det?.state === "ready" ? det.value : null,
          };
        }

        if (needsTableRows) {
          const readRows = async (cid: string, sc: string, tbl: string) => {
            const kind = connectionKindOf(cid);
            const target = qualifyTable(sc, tbl, kind);
            const colMeta = cachedColumns(cid, sc, tbl);
            const cols = colMeta?.state === "ready" ? colMeta.value : [];
            const customKeys = keyColsOpt
              ? keyColsOpt.split(",").map((s) => s.trim()).filter(Boolean)
              : [];
            const validCustom = customKeys
              .map((want) => cols.find((c) => c.name.toUpperCase() === want.toUpperCase())?.name)
              .filter((n): n is string => !!n);
            const pkCols = validCustom.length ? validCustom : cols.filter((c) => c.primaryKey).map((c) => c.name);
            const orderBy = pkCols.length ? ` ORDER BY ${pkCols.map((n) => quoteIdentifier(n, kind)).join(", ")}` : "";
            const fetchCap = maxRows + 1;
            const sql =
              kind === "mssql"
                ? `SELECT TOP (${fetchCap}) * FROM ${target}${orderBy}`
                : kind === "oracle"
                  ? `SELECT * FROM ${target}${orderBy} FETCH FIRST ${fetchCap} ROWS ONLY`
                  : `SELECT * FROM ${target}${orderBy} LIMIT ${fetchCap}`;
            const qid = newQueryId();
            activeQueries.push({ cid, qid });
            const res = await execute(cid, sql, { queryId: qid, maxRows: fetchCap, allowMutation: false });
            const truncated = res.truncated || res.rows.length > maxRows;
            return { columns: res.columns, rows: truncated ? res.rows.slice(0, maxRows) : res.rows, truncated };
          };
          progress.set(`正在读取最多 ${maxRows} 行表数据进行比对…`);
          const jobs: Promise<void>[] = [];
          if (connectionId && schema && table) {
            jobs.push(readRows(connectionId, schema, table).then((r) => { data.sourceRows = r; }));
          }
          if (needsTargetTable) {
            const tCid = targetConnId(), tSchema = targetSchema(), tTable = targetTable();
            jobs.push(readRows(tCid, tSchema, tTable).then((r) => { data.targetRows = r; }));
          }
          await Promise.all(jobs);
          if (disposed || ticket !== runTicket) return;
        }

        if (needsSchemaMeta && connectionId && schema) {
          await loadSchemaObjects(connectionId, schema);
          if (disposed || ticket !== runTicket) return;
          const objs = schemaObjects()[`${connectionId}/${schema}`];
          const names = objs?.state === "ready" ? objs.value.tables : [];
          const tablesOut: { schema: string; name: string; columns: unknown[]; details: unknown }[] = [];
          let done = 0;
          const CONCURRENCY = 6;
          let idx = 0;
          const worker = async () => {
            while (!disposed && ticket === runTicket) {
              const i = idx++;
              if (i >= names.length) break;
              const name = names[i];
              await Promise.all([ensureColumns(connectionId, schema, name), ensureDetails(connectionId, schema, name)]);
              done++;
              if (!disposed && ticket === runTicket) progress.set(`正在读取表结构 ${done} / ${names.length}…`);
              const cols = cachedColumns(connectionId, schema, name);
              const det = cachedDetails(connectionId, schema, name);
              tablesOut[i] = {
                schema,
                name,
                columns: cols?.state === "ready" ? cols.value : [],
                details: det?.state === "ready" ? det.value : null,
              };
            }
          };
          await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, names.length)) }, () => worker()));
          if (disposed || ticket !== runTicket) return;
          data.tables = tablesOut.filter(Boolean);
        }

        if (needsQueryContext) {
          const snap = props.invocation.queryContext;
          const qt = untracked(queryTab);
          const rawSql = snap?.sql ?? props.invocation.sql ?? (qt ? untracked(activeQuerySql) || qt.run?.sql || "" : "");
          const rawDialect = snap?.dialect ?? connectionKindOf(connectionId ?? qt?.connectionId ?? null);
          const rawResult = snap !== undefined ? snap?.result ?? null : qt?.run?.result ?? null;
          data.queryContext = {
            sql: rawSql,
            dialect: rawDialect,
            result: rawResult
              ? {
                  columns: rawResult.columns,
                  rows: rawResult.rows.slice(0, 2000),
                  totalRows: rawResult.totalRows ?? rawResult.rows.length,
                  rowsAffected: rawResult.rowsAffected,
                  elapsedMs: rawResult.elapsedMs,
                }
              : null,
          };
        }

        if (needsSessionSnapshot && connectionId) {
          const kind = connectionKindOf(connectionId);
          const runRead = async (sql: string) => {
            const qid = newQueryId();
            activeQueries.push({ cid: connectionId, qid });
            const res = await execute(connectionId, sql, { queryId: qid, maxRows: 300, allowMutation: false });
            return { columns: res.columns, rows: res.rows, truncated: res.truncated };
          };
          progress.set("正在读取当前活跃会话与阻塞锁状态…");
          let sessionsRes: unknown = null;
          let locksRes: unknown = null;
          let snapError: string | null = null;
          try {
            if (kind === "postgres") {
              sessionsRes = await runRead(
                "SELECT pid, usename, datname, state, wait_event_type, wait_event, " +
                  "COALESCE(array_to_string(pg_blocking_pids(pid), ','), '') AS blocking_pids, " +
                  "ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - COALESCE(query_start, xact_start, backend_start)))::numeric, 2) AS duration_sec, " +
                  "COALESCE(client_addr::text, 'local') AS client_addr, COALESCE(application_name, '') AS app_name, query " +
                  "FROM pg_stat_activity WHERE pid <> pg_backend_pid() ORDER BY (state = 'active') DESC, duration_sec DESC NULLS LAST LIMIT 200",
              );
            } else if (kind === "mysql") {
              sessionsRes = await runRead(
                "SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE, INFO FROM information_schema.PROCESSLIST ORDER BY TIME DESC LIMIT 200",
              );
              locksRes = await runRead(
                "SELECT waiting_pid, blocking_pid, locked_table, wait_age FROM sys.innodb_lock_waits LIMIT 100",
              ).catch(() => null);
            } else if (kind === "oracle") {
              sessionsRes = await runRead(
                "SELECT s.SID, s.SERIAL#, s.USERNAME, s.STATUS, s.MACHINE, s.PROGRAM, s.BLOCKING_SESSION, s.EVENT, s.WAIT_CLASS, s.LAST_CALL_ET AS DURATION_SEC, q.SQL_TEXT " +
                  "FROM V$SESSION s LEFT JOIN V$SQL q ON s.SQL_ID = q.SQL_ID AND s.SQL_CHILD_NUMBER = q.CHILD_NUMBER " +
                  "WHERE s.TYPE = 'USER' AND s.SID <> SYS_CONTEXT('USERENV','SID') ORDER BY s.LAST_CALL_ET DESC FETCH FIRST 200 ROWS ONLY",
              );
            } else if (kind === "mssql") {
              sessionsRes = await runRead(
                "SELECT TOP (200) s.session_id, s.login_name, DB_NAME(COALESCE(r.database_id, s.database_id)) AS db_name, " +
                  "COALESCE(r.status, s.status) AS status, r.blocking_session_id, r.wait_type, " +
                  "COALESCE(r.total_elapsed_time / 1000, 0) AS duration_sec, s.host_name, s.program_name, SUBSTRING(t.text, 1, 2000) AS sql_text " +
                  "FROM sys.dm_exec_sessions s LEFT JOIN sys.dm_exec_requests r ON s.session_id = r.session_id " +
                  "OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t WHERE s.is_user_process = 1 AND s.session_id <> @@SPID ORDER BY duration_sec DESC",
              );
            } else if (kind === "redis") {
              sessionsRes = await runRead("@DB 0 CLIENT LIST");
            }
          } catch (err) {
            snapError = errorText(err);
          }
          if (disposed || ticket !== runTicket) return;
          data.sessionSnapshot = { dialect: kind, sessions: sessionsRes, locks: locksRes, error: snapError };
        }

        cachedInputKey = needsSessionSnapshot ? "" : inputKey;
        cachedInputData = needsSessionSnapshot ? null : data;
      }

      progress.set(`正在运行扩展「${extension.name}」…`);
      const conn = connectionId ? connections().find((c) => c.id === connectionId) : null;
      const res = await nativeExtensions.invoke(extension.id, {
        apiVersion: "0.1.0",
        command: command.id,
        dialect: connectionKindOf(connectionId),
        connection: conn ? { id: conn.id, name: conn.name, kind: conn.config.kind } : null,
        schema: schema ?? null,
        table: table ?? null,
        options: options(),
        data,
      });
      if (disposed || ticket !== runTicket) return;
      if (!res.ok) {
        error.set(res.error || "扩展执行失败");
        response.set(null);
      } else {
        response.set(res);
        if (activeViewIdx() >= res.views.length) activeViewIdx.set(0);
      }
    } catch (err) {
      if (!disposed && ticket === runTicket) {
        error.set(errorText(err));
        response.set(null);
      }
    } finally {
      if (!disposed && ticket === runTicket) {
        loading.set(false);
        progress.set(null);
      }
    }
  }

  // Re-run automatically when options or target table change (debounce rapid text typing, run first mount immediately).
  let mounted = false;
  effect(() => {
    options();
    if (needsTargetTable) {
      targetConnId();
      targetSchema();
      targetTable();
    }
    untracked(() => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (!mounted) {
        mounted = true;
        void gatherAndRun();
      } else {
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          if (!disposed) void gatherAndRun();
        }, 250);
      }
    });
  });

  async function saveExport(exp: ExtensionExport) {
    try {
      const saved = await files.saveText(exp.fileName, `${exp.ext.toUpperCase()} 文件`, exp.ext, exp.content);
      if (saved) status.set(`已导出到「${saved.name}」`);
    } catch (err) {
      status.set(`导出失败：${errorText(err)}`);
    }
  }

  const currentView = computed<ExtOutputView | null>(() => {
    const res = response();
    if (!res?.views.length) return null;
    return res.views[Math.min(activeViewIdx(), res.views.length - 1)] ?? res.views[0];
  });

  return (
    <View class="flex-1 bg-background">
      {/* Controls bar: target table picker + declarative extension options + exports */}
      <View class="px-4 py-2 gap-2 border-b border-border bg-muted/25">
        {needsTargetTable ? (
          <View class="flex-row items-center gap-2 min-w-0">
            <Text class="shrink-0 text-ui-xs text-muted-foreground">对比目标</Text>
            <View class="w-40 shrink-0">
              <SelectField
                label="目标连接"
                compact
                items={openConnections().map((c) => ({ value: c.id, title: c.name }))}
                value={targetConnId()}
                onChange={(v) => targetConnId.set(v)}
              />
            </View>
            <View class="w-36 shrink-0">
              <SelectField
                label="目标模式"
                compact
                searchable
                items={targetSchemas().map((s) => ({ value: s, title: s }))}
                value={targetSchema()}
                onChange={(v) => targetSchema.set(v)}
              />
            </View>
            <View class="flex-1 min-w-0">
              <SelectField
                label="目标表"
                compact
                searchable
                items={targetTables().map((t) => ({ value: t, title: t }))}
                value={targetTable()}
                onChange={(v) => targetTable.set(v)}
              />
            </View>
          </View>
        ) : null}

        {command.options.length > 0 || Boolean(response()?.subtitle) || (response()?.exports?.length ?? 0) > 0 || (response()?.views.length ?? 0) > 1 ? (
          <View class="flex-row flex-wrap items-center gap-2">
            {command.options.map((opt) => {
              const val = () => options()[opt.key];
              if (opt.type === "boolean") {
                return <CheckField label={opt.label} checked={Boolean(val())} onChange={(v) => setOpt(opt.key, v)} />;
              }
              if (opt.type === "select" && opt.choices?.length) {
                return opt.choices.length <= 3 ? (
                  <Segmented
                    label={opt.label}
                    bareLabels
                    size="sm"
                    inline
                    value={String(val() ?? "")}
                    options={opt.choices}
                    onChange={(v) => setOpt(opt.key, v)}
                  />
                ) : (
                  <View class="w-36">
                    <SelectField
                      label={opt.label}
                      compact
                      items={opt.choices.map((c) => ({ value: c.value, title: c.label }))}
                      value={String(val() ?? "")}
                      onChange={(v) => setOpt(opt.key, v)}
                    />
                  </View>
                );
              }
              return (
                <View class="w-44">
                  <TextField label={opt.label} size="sm" placeholder={opt.label} value={String(val() ?? "")} onChange={(v) => setOpt(opt.key, v)} />
                </View>
              );
            })}
            <View class="flex-1" />
            {response()?.subtitle ? <Text class="text-ui-xs text-muted-foreground">{response()!.subtitle!}</Text> : null}
            {response()?.exports?.length ? (
              <Button
                label="导出"
                icon="download"
                variant="secondary"
                size="sm"
                onPress={() =>
                  void Menu.popup(
                    response()!.exports!.map((exp) => ({
                      label: exp.label,
                      onSelect: () => void saveExport(exp),
                    })),
                  )
                }
              />
            ) : null}
            <Button
              label="重新运行"
              icon="refresh"
              variant="ghost"
              size="sm"
              disabled={loading()}
              onPress={() => {
                cachedInputKey = "";
                cachedInputData = null;
                void gatherAndRun();
              }}
            />
          </View>
        ) : null}

        {(response()?.views.length ?? 0) > 1 ? (
          <View class="flex-row flex-wrap items-center gap-1 pt-0.5">
            {response()!.views.map((v, idx) => {
              const active = () => activeViewIdx() === idx;
              return (
                <BaseButton
                  accessibilityLabel={v.label}
                  class={`px-2.5 h-6 shrink-0 justify-center rounded-(--radius) transition-colors duration-100 ${
                    active() ? "bg-signal text-signal-foreground" : "bg-background border border-border/70 hover:bg-accent"
                  }`}
                  onPress={() => activeViewIdx.set(idx)}
                >
                  <Text class={`line-clamp-1 ${active() ? "text-ui-xs font-medium text-signal-foreground" : "text-ui-xs text-muted-foreground"}`}>
                    {v.label}
                  </Text>
                </BaseButton>
              );
            })}
          </View>
        ) : null}
      </View>

      {/* Output area */}
      <View class="flex-1">
        {loading() ? (
          <Empty icon="refresh" tone="signal" title={progress() ?? "正在运行扩展…"} detail={`${extension.name} · ${command.label}`} />
        ) : error() ? (
          <View class="p-4 gap-3">
            <Notice tone="danger" text={error()!} />
            <View class="flex-row">
              <Button label="重试" icon="refresh" size="sm" onPress={() => void gatherAndRun()} />
            </View>
          </View>
        ) : !currentView() ? (
          <Empty icon="settings" title="没有输出内容" detail="请调整上方参数后点击「重新运行」" />
        ) : currentView()!.kind === "chart" ? (
          <ChartCanvas
            chart={() => (currentView() as Extract<ExtOutputView, { kind: "chart" }>).chart}
            exportBaseName={`docklet-chart-${command.id}`}
          />
        ) : currentView()!.kind === "graph" ? (
          <GraphCanvas
            graph={() => (currentView() as Extract<ExtOutputView, { kind: "graph" }>).graph}
            exportBaseName={`${schema ?? "docklet"}-${command.id}`}
            onNodeDoublePress={(node) => {
              if (connectionId && (node.schema ?? schema)) {
                openTableOf(connectionId, { schema: node.schema ?? schema!, name: node.name, view: false }, "data");
              }
            }}
          />
        ) : currentView()!.kind === "sql" ? (
          <View class="flex-1">
            <View class="flex-row items-center gap-2 px-4 py-1.5 border-b border-border bg-muted/35">
              <Text class="flex-1 text-ui-xs text-muted-foreground">
                {(currentView() as Extract<ExtOutputView, { kind: "sql" }>).hint ?? "生成的 SQL 尚未执行，可先审阅后在查询中运行"}
              </Text>
              <Button
                label="复制 SQL"
                icon="copy"
                variant="ghost"
                size="sm"
                onPress={() => void copyText((currentView() as Extract<ExtOutputView, { kind: "sql" }>).sql, " SQL")}
              />
              <Button
                label="在新建查询中打开"
                icon="query"
                variant="primary"
                size="sm"
                onPress={() => {
                  const targetConn = needsTargetTable ? targetConnId() : connectionId;
                  newQueryTab((currentView() as Extract<ExtOutputView, { kind: "sql" }>).sql, `${command.label} SQL`, targetConn ?? undefined);
                  props.onDone?.();
                }}
              />
            </View>
            <SqlCodeView class="flex-1 bg-background" label="扩展生成的 SQL" value={(currentView() as Extract<ExtOutputView, { kind: "sql" }>).sql} />
          </View>
        ) : currentView()!.kind === "report" ? (
          <Scroll class="flex-1">
            <View class="p-4 gap-3">
              {(currentView() as Extract<ExtOutputView, { kind: "report" }>).summary ? (
                <Notice tone="signal" text={(currentView() as Extract<ExtOutputView, { kind: "report" }>).summary!} />
              ) : null}
              {(currentView() as Extract<ExtOutputView, { kind: "report" }>).sections.map((sec) => (
                <View class="gap-1.5">
                  <Text class="text-ui-xs font-semibold text-muted-foreground">{sec.title}</Text>
                  {sec.items.length === 0 ? (
                    <Text class="text-ui-sm text-muted-foreground px-2 py-1">暂无内容</Text>
                  ) : (
                    sec.items.map((item) => (
                      <View class="p-2.5 rounded-(--radius) border border-border/80 bg-card gap-1">
                        <View class="flex-row items-center gap-2">
                          {item.badge ? <Badge tone={item.tone ?? "neutral"} label={item.badge} /> : null}
                          <Text class="flex-1 text-ui-sm font-mono font-medium text-foreground">{item.title}</Text>
                          {item.meta ? <Text class="text-ui-xs font-mono text-muted-foreground">{item.meta}</Text> : null}
                        </View>
                        {item.detail ? <Text class="text-ui-xs text-muted-foreground">{item.detail}</Text> : null}
                        {item.share != null && item.share > 0 ? (
                          <View class="h-1.5 rounded-full bg-muted overflow-hidden">
                            <View class="h-full rounded-full bg-signal" style={{ width: `${Math.min(100, Math.round(item.share * 100))}%` }} />
                          </View>
                        ) : null}
                      </View>
                    ))
                  )}
                </View>
              ))}
            </View>
          </Scroll>
        ) : (
          <View class="flex-1">
            <View class="flex-row items-center justify-end gap-2 px-4 py-1.5 border-b border-border bg-muted/35">
              <Button
                label="复制内容"
                icon="copy"
                variant="ghost"
                size="sm"
                onPress={() => void copyText((currentView() as Extract<ExtOutputView, { kind: "markdown" | "code" }>).text, currentView()!.label)}
              />
            </View>
            <Editor
              class="flex-1 bg-background"
              accessibilityLabel={currentView()!.label}
              readOnly
              softWrap
              highlighting={false}
              fontFamily={appearance().editorFont}
              fontSize={appearance().editorFontSize}
              lineHeight={editorLineHeightPx()}
              classes={{ content: "px-4 pt-2 font-mono", selection: "bg-signal/25" }}
              value={(currentView() as Extract<ExtOutputView, { kind: "markdown" | "code" }>).text}
            />
          </View>
        )}
      </View>
    </View>
  );
}

/** Full-screen tab container for `display: "tab"` extensions (e.g. ER Diagram). */
export function ExtensionTabView(props: { invocation: ExtensionInvocation }) {
  return <ExtensionRunnerBody invocation={props.invocation} />;
}

/** Modal dialog container for `display: "dialog"` extensions (e.g. Schema Diff). */
export function ExtensionDialog(props: { invocation: ExtensionInvocation; onClose: () => void }) {
  keymap.bind({ escape: props.onClose }, { when: "always" });
  const { extension, command, schema, table } = props.invocation;
  const sub = [extension.name, schema && table ? `${schema}.${table}` : schema ?? ""].filter(Boolean).join(" · ");
  return (
    <Panel
      label={command.label}
      title={command.label.replace(/…$/, "")}
      subtitle={sub}
      icon="settings"
      width="xl"
      height="h-[540px]"
      onClose={props.onClose}
      footer={<Button label="关闭" onPress={props.onClose} />}
    >
      <ExtensionRunnerBody invocation={props.invocation} onDone={props.onClose} />
    </Panel>
  );
}
