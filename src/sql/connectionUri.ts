// Parses standard & JDBC database connection URIs for PostgreSQL, MySQL/MariaDB,
// Oracle, and SQLite into structured fields for ConnectionDialog quick-fill.
import type { DatabaseKind, OracleConnectBy, SslMode } from "../types/database";

export interface ParsedConnectionUri {
  kind: DatabaseKind;
  name?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  authSource?: string;
  srv?: boolean;
  directConnection?: boolean;
  serviceName?: string;
  connectBy?: OracleConnectBy;
  filePath?: string;
  sslMode?: SslMode;
  readOnly?: boolean;
}

export type ParseUriResult = { ok: true; value: ParsedConnectionUri } | { ok: false; error: string };

const DEFAULT_PORT: Record<Exclude<DatabaseKind, "sqlite">, number> = {
  oracle: 1521,
  postgres: 5432,
  mysql: 3306,
  mssql: 1433,
  redis: 6379,
  mongodb: 27017,
};

function decode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseQuery(qs: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!qs) return out;
  for (const part of qs.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const k = decode(eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
    const v = eq === -1 ? "" : decode(part.slice(eq + 1)).trim();
    if (k) out[k] = v;
  }
  return out;
}

function parseSslMode(params: Record<string, string>, fallback?: SslMode): SslMode | undefined {
  const mode = (params["sslmode"] ?? params["ssl-mode"] ?? params["tls"] ?? "").toLowerCase();
  if (mode === "disable" || mode === "disabled" || mode === "false" || mode === "off") return "disable";
  if (mode === "prefer" || mode === "preferred" || mode === "allow") return "prefer";
  if (mode === "require" || mode === "required" || mode === "verify-ca" || mode === "verify-full" || mode === "verify_ca" || mode === "verify_identity" || mode === "true" || mode === "skip-verify") {
    return "require";
  }
  const flag = (params["ssl"] ?? params["usessl"] ?? params["encrypt"] ?? "").toLowerCase();
  if (flag === "true" || flag === "1" || flag === "yes" || flag === "strict" || flag === "mandatory") return "require";
  if (flag === "false" || flag === "0" || flag === "no" || flag === "disable" || flag === "optional") return "disable";
  return fallback;
}

function parseAuthority(authority: string): { user?: string; password?: string; host: string; port?: number } | { error: string } {
  // Split at the LAST `@` so unencoded `@` inside passwords still parses cleanly.
  const at = authority.lastIndexOf("@");
  let user: string | undefined;
  let password: string | undefined;
  let hostPort = authority;
  if (at !== -1) {
    const userInfo = authority.slice(0, at);
    hostPort = authority.slice(at + 1);
    const colon = userInfo.indexOf(":");
    if (colon === -1) {
      user = decode(userInfo);
    } else {
      user = decode(userInfo.slice(0, colon));
      password = decode(userInfo.slice(colon + 1));
    }
  }

  let host = "";
  let portStr = "";
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1) return { error: "IPv6 主机地址缺少右括号 ]" };
    host = hostPort.slice(1, close);
    const rest = hostPort.slice(close + 1);
    if (rest.startsWith(":")) portStr = rest.slice(1);
    else if (rest.length > 0) return { error: `无法识别主机端口片段「${rest}」` };
  } else {
    const colon = hostPort.lastIndexOf(":");
    if (colon !== -1) {
      host = decode(hostPort.slice(0, colon));
      portStr = hostPort.slice(colon + 1);
    } else {
      host = decode(hostPort);
    }
  }

  if (!host.trim()) return { error: "连接 URI 中缺少主机地址" };
  let port: number | undefined;
  if (portStr !== "") {
    const n = Number(portStr);
    if (!Number.isInteger(n) || n <= 0 || n >= 65536) return { error: `端口「${portStr}」无效，应为 1–65535` };
    port = n;
  }
  return { user, password, host: host.trim(), port };
}

function parseJdbcOracle(raw: string): ParseUriResult {
  // Forms:
  //   jdbc:oracle:thin:@//host:1521/ORCLPDB1
  //   jdbc:oracle:thin:@host:1521:orcl
  //   jdbc:oracle:thin:user/pass@//host:1521/ORCLPDB1
  //   jdbc:oracle:thin:user/pass@host:1521:orcl
  const body = raw.replace(/^jdbc:oracle:(?:thin|oci|oci8):/i, "");
  const qIdx = body.indexOf("?");
  const main = qIdx === -1 ? body : body.slice(0, qIdx);
  const params = parseQuery(qIdx === -1 ? "" : body.slice(qIdx + 1));
  const at = main.lastIndexOf("@");
  if (at === -1) return { ok: false, error: "Oracle JDBC URI 缺少 @ 后的主机与服务信息" };

  let user: string | undefined;
  let password: string | undefined;
  const cred = main.slice(0, at);
  if (cred) {
    const slash = cred.indexOf("/");
    if (slash === -1) user = decode(cred);
    else {
      user = decode(cred.slice(0, slash));
      password = decode(cred.slice(slash + 1));
    }
  }

  let target = main.slice(at + 1).trim();
  const sslFallback: SslMode | undefined = /^tcps:\/\//i.test(target) ? "require" : undefined;
  target = target.replace(/^(?:tcps?|ldap):\/\//i, "");

  if (target.startsWith("//")) {
    const rest = target.slice(2);
    const slash = rest.indexOf("/");
    const hostPort = slash === -1 ? rest : rest.slice(0, slash);
    const service = slash === -1 ? "" : decode(rest.slice(slash + 1));
    const auth = parseAuthority(hostPort);
    if ("error" in auth) return { ok: false, error: auth.error };
    return {
      ok: true,
      value: {
        kind: "oracle",
        host: auth.host,
        port: auth.port ?? DEFAULT_PORT.oracle,
        user: user ?? params["user"],
        password: password ?? params["password"],
        connectBy: "serviceName",
        serviceName: service || params["service_name"] || "",
        sslMode: parseSslMode(params, sslFallback),
      },
    };
  }

  // Legacy SID format: host:port:sid
  const parts = target.split(":");
  if (parts.length === 3 && parts[0].trim()) {
    const port = Number(parts[1]);
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) return { ok: false, error: `端口「${parts[1]}」无效` };
    return {
      ok: true,
      value: {
        kind: "oracle",
        host: decode(parts[0]).trim(),
        port,
        user: user ?? params["user"],
        password: password ?? params["password"],
        connectBy: "sid",
        serviceName: decode(parts[2]).trim(),
        sslMode: parseSslMode(params, sslFallback),
      },
    };
  }
  return { ok: false, error: "暂不支持此 Oracle JDBC 格式，请使用 @//host:1521/service 或 @host:1521:sid" };
}

function parseJdbcSqlServer(raw: string): ParseUriResult {
  // Forms: jdbc:sqlserver://host:1433;databaseName=app;user=sa;password=secret;encrypt=true
  const body = raw.replace(/^jdbc:sqlserver:\/\//i, "");
  const parts = body.split(";");
  const hostSpec = (parts[0] ?? "").trim();
  const params: Record<string, string> = {};
  for (const part of parts.slice(1)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const k = decode(trimmed.slice(0, eq)).trim().toLowerCase();
    const v = decode(trimmed.slice(eq + 1)).trim();
    if (k) params[k] = v;
  }
  const auth = parseAuthority(hostSpec);
  if ("error" in auth) return { ok: false, error: auth.error };
  const instance = params["instancename"];
  const host = instance && !auth.host.includes("\\") ? `${auth.host}\\${instance}` : auth.host;
  return {
    ok: true,
    value: {
      kind: "mssql",
      host,
      port: auth.port ?? DEFAULT_PORT.mssql,
      user: auth.user || params["user"] || params["username"] || undefined,
      password: auth.password !== undefined ? auth.password : params["password"],
      database: params["databasename"] || params["database"] || "master",
      sslMode: parseSslMode(params),
    },
  };
}

/** Parses a database connection URI (`postgres://`, `mysql://`, `oracle://`, `mssql://`, `sqlserver://`, `sqlite://`, or `jdbc:...`). */
export function parseConnectionUri(input: string): ParseUriResult {
  const raw = input.trim();
  if (!raw) return { ok: false, error: "请粘贴连接 URI" };

  if (/^jdbc:oracle:/i.test(raw)) return parseJdbcOracle(raw);
  if (/^jdbc:sqlserver:\/\//i.test(raw)) return parseJdbcSqlServer(raw);

  // Normalize JDBC prefix for sqlite / postgres / mysql.
  if (/^jdbc:sqlite:/i.test(raw)) {
    const rest = raw.slice("jdbc:sqlite:".length);
    const [pathPart, qs = ""] = rest.split("?", 2);
    const params = parseQuery(qs);
    const filePath = decode(pathPart).trim();
    if (!filePath) return { ok: false, error: "SQLite URI 缺少数据库文件路径" };
    const ro = params["mode"]?.toLowerCase() === "ro" || params["readonly"]?.toLowerCase() === "true" || params["readonly"] === "1";
    return { ok: true, value: { kind: "sqlite", filePath, ...(ro ? { readOnly: true } : {}) } };
  }

  const normalized = raw.replace(/^jdbc:/i, "");
  const schemeMatch = normalized.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (!schemeMatch) {
    return { ok: false, error: "缺少协议前缀，支持 postgres://、mysql://、oracle://、mssql://、sqlite://、redis://、mongodb://、mongodb+srv:// 或 jdbc:..." };
  }

  const scheme = schemeMatch[1].toLowerCase();
  const restAll = normalized.slice(schemeMatch[0].length);
  const hashIdx = restAll.indexOf("#");
  const withoutHash = hashIdx === -1 ? restAll : restAll.slice(0, hashIdx);
  const qIdx = withoutHash.indexOf("?");
  const authorityAndPath = qIdx === -1 ? withoutHash : withoutHash.slice(0, qIdx);
  const params = parseQuery(qIdx === -1 ? "" : withoutHash.slice(qIdx + 1));

  if (scheme === "sqlite" || scheme === "sqlite3" || scheme === "file") {
    let filePath = decode(authorityAndPath).trim();
    // `sqlite:///:memory:` -> `:memory:`, `sqlite:///Users/a/b.db` -> `/Users/a/b.db`
    if (filePath === "/:memory:") filePath = ":memory:";
    if (!filePath) return { ok: false, error: "SQLite URI 缺少数据库文件路径" };
    const ro = params["mode"]?.toLowerCase() === "ro" || params["readonly"]?.toLowerCase() === "true" || params["readonly"] === "1";
    return { ok: true, value: { kind: "sqlite", filePath, ...(ro ? { readOnly: true } : {}) } };
  }

  let kind: Exclude<DatabaseKind, "sqlite">;
  let sslFallback: SslMode | undefined;
  let mongoSrv = false;
  if (scheme === "postgres" || scheme === "postgresql" || scheme === "pg") kind = "postgres";
  else if (scheme === "mysql" || scheme === "mysql2" || scheme === "mariadb") kind = "mysql";
  else if (scheme === "oracle" || scheme === "oracle+thin" || scheme === "oracledb") kind = "oracle";
  else if (scheme === "mssql" || scheme === "sqlserver") kind = "mssql";
  else if (scheme === "redis" || scheme === "valkey") kind = "redis";
  else if (scheme === "rediss" || scheme === "valkeys") {
    kind = "redis";
    sslFallback = "require";
  } else if (scheme === "mongodb") {
    kind = "mongodb";
  } else if (scheme === "mongodb+srv") {
    kind = "mongodb";
    mongoSrv = true;
    sslFallback = "require";
  } else return { ok: false, error: `不支持的数据库协议「${scheme}://」，支持 postgres、mysql、oracle、mssql、sqlite、redis、mongodb` };

  const slashIdx = authorityAndPath.indexOf("/");
  const authority = slashIdx === -1 ? authorityAndPath : authorityAndPath.slice(0, slashIdx);
  const pathRaw = slashIdx === -1 ? "" : decode(authorityAndPath.slice(slashIdx + 1)).trim();

  const auth = parseAuthority(authority);
  if ("error" in auth) return { ok: false, error: auth.error };

  const user = auth.user || params["user"] || params["username"] || undefined;
  const password = auth.password !== undefined ? auth.password : params["password"];
  const sslMode = parseSslMode(params, sslFallback);

  if (kind === "redis") {
    const rawDb = pathRaw || params["db"] || params["database"] || "0";
    const dbNum = Number(rawDb.replace(/^db/i, ""));
    if (!Number.isInteger(dbNum) || dbNum < 0 || dbNum > 65535) {
      return { ok: false, error: `Redis 数据库编号「${rawDb}」无效，应为 0–65535 的整数` };
    }
    return {
      ok: true,
      value: {
        kind: "redis",
        host: auth.host,
        port: auth.port ?? DEFAULT_PORT.redis,
        user,
        password,
        database: String(dbNum),
        sslMode,
      },
    };
  }

  if (kind === "mongodb") {
    const authSource = params["authsource"] || undefined;
    const dcParam = (params["directconnection"] ?? "").toLowerCase();
    const directConnection = dcParam === "true" || dcParam === "1";
    return {
      ok: true,
      value: {
        kind: "mongodb",
        host: auth.host,
        port: auth.port ?? DEFAULT_PORT.mongodb,
        user,
        password,
        database: pathRaw || params["database"] || "",
        authSource,
        srv: mongoSrv,
        directConnection: directConnection || undefined,
        sslMode,
      },
    };
  }

  if (kind === "oracle") {
    const sidParam = params["sid"];
    const connectBy: OracleConnectBy = sidParam || params["connect_by"]?.toLowerCase() === "sid" || params["connectby"]?.toLowerCase() === "sid" ? "sid" : "serviceName";
    const serviceName = sidParam || pathRaw || params["service_name"] || params["servicename"] || "";
    return {
      ok: true,
      value: {
        kind,
        host: auth.host,
        port: auth.port ?? DEFAULT_PORT.oracle,
        user,
        password,
        connectBy,
        serviceName,
        sslMode,
      },
    };
  }

  const database = pathRaw || params["database"] || params["databasename"] || (kind === "postgres" ? "postgres" : kind === "mssql" ? "master" : "");
  return {
    ok: true,
    value: {
      kind,
      host: auth.host,
      port: auth.port ?? DEFAULT_PORT[kind],
      user,
      password,
      database,
      sslMode,
    },
  };
}
