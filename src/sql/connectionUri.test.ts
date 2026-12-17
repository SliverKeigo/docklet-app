import { expect, test } from "nsh/test";
import { parseConnectionUri } from "./connectionUri";

test("parseConnectionUri parses PostgreSQL, MySQL, Oracle, JDBC, and SQLite URIs", () => {
  const pg = parseConnectionUri("postgresql://alice:p%40ss%3A1@db.example.com:5433/analytics?sslmode=require");
  expect(pg).toEqual({
    ok: true,
    value: {
      kind: "postgres",
      host: "db.example.com",
      port: 5433,
      user: "alice",
      password: "p@ss:1",
      database: "analytics",
      sslMode: "require",
    },
  });

  const mysql = parseConnectionUri("mysql://root:sec@ret@10.0.0.5/shop?ssl-mode=PREFERRED");
  expect(mysql).toEqual({
    ok: true,
    value: {
      kind: "mysql",
      host: "10.0.0.5",
      port: 3306,
      user: "root",
      password: "sec@ret",
      database: "shop",
      sslMode: "prefer",
    },
  });

  const oracle = parseConnectionUri("oracle://ihm_sysdba:secret@192.168.31.223:1521/orcl?connect_by=sid");
  expect(oracle).toEqual({
    ok: true,
    value: {
      kind: "oracle",
      host: "192.168.31.223",
      port: 1521,
      user: "ihm_sysdba",
      password: "secret",
      connectBy: "sid",
      serviceName: "orcl",
      sslMode: undefined,
    },
  });

  const jdbcOracle = parseConnectionUri("jdbc:oracle:thin:hr/welcome@//10.1.2.3:1522/FREEPDB1");
  expect(jdbcOracle).toEqual({
    ok: true,
    value: {
      kind: "oracle",
      host: "10.1.2.3",
      port: 1522,
      user: "hr",
      password: "welcome",
      connectBy: "serviceName",
      serviceName: "FREEPDB1",
      sslMode: undefined,
    },
  });

  const jdbcSid = parseConnectionUri("jdbc:oracle:thin:@192.168.31.223:1521:orcl");
  expect(jdbcSid).toEqual({
    ok: true,
    value: {
      kind: "oracle",
      host: "192.168.31.223",
      port: 1521,
      user: undefined,
      password: undefined,
      connectBy: "sid",
      serviceName: "orcl",
      sslMode: undefined,
    },
  });

  const sqlite = parseConnectionUri("sqlite:///Users/keigo/demo.db?mode=ro");
  expect(sqlite).toEqual({
    ok: true,
    value: { kind: "sqlite", filePath: "/Users/keigo/demo.db", readOnly: true },
  });

  const mem = parseConnectionUri("sqlite:///:memory:");
  expect(mem).toEqual({
    ok: true,
    value: { kind: "sqlite", filePath: ":memory:" },
  });

  const ipv6 = parseConnectionUri("postgres://admin@[::1]:5432/app");
  expect(ipv6.ok && ipv6.value.host).toBe("::1");

  const mssqlUri = parseConnectionUri("sqlserver://sa:P%40ss@sql.internal:1433/erp?encrypt=true");
  expect(mssqlUri).toEqual({
    ok: true,
    value: {
      kind: "mssql",
      host: "sql.internal",
      port: 1433,
      user: "sa",
      password: "P@ss",
      database: "erp",
      sslMode: "require",
    },
  });

  const jdbcMssql = parseConnectionUri("jdbc:sqlserver://10.0.0.5:1433;databaseName=sales;user=sa;password=secret;encrypt=false");
  expect(jdbcMssql).toEqual({
    ok: true,
    value: {
      kind: "mssql",
      host: "10.0.0.5",
      port: 1433,
      user: "sa",
      password: "secret",
      database: "sales",
      sslMode: "disable",
    },
  });

  const redisPassOnly = parseConnectionUri("redis://:s3cr3t@127.0.0.1:6379/2");
  expect(redisPassOnly).toEqual({
    ok: true,
    value: {
      kind: "redis",
      host: "127.0.0.1",
      port: 6379,
      user: undefined,
      password: "s3cr3t",
      database: "2",
      sslMode: undefined,
    },
  });

  const redissAcl = parseConnectionUri("rediss://ops:p%40ss@cache.internal:6380/5");
  expect(redissAcl).toEqual({
    ok: true,
    value: {
      kind: "redis",
      host: "cache.internal",
      port: 6380,
      user: "ops",
      password: "p@ss",
      database: "5",
      sslMode: "require",
    },
  });

  expect(parseConnectionUri("redis://localhost/bad").ok).toBe(false);

  const mongoStd = parseConnectionUri("mongodb://dev:p%40ss@127.0.0.1:27017/shop?authSource=admin&directConnection=true");
  expect(mongoStd).toEqual({
    ok: true,
    value: {
      kind: "mongodb",
      host: "127.0.0.1",
      port: 27017,
      user: "dev",
      password: "p@ss",
      database: "shop",
      authSource: "admin",
      srv: false,
      directConnection: true,
      sslMode: undefined,
    },
  });

  const mongoSrv = parseConnectionUri("mongodb+srv://ops:sec@cluster0.example.net/prod?authSource=admin");
  expect(mongoSrv).toEqual({
    ok: true,
    value: {
      kind: "mongodb",
      host: "cluster0.example.net",
      port: 27017,
      user: "ops",
      password: "sec",
      database: "prod",
      authSource: "admin",
      srv: true,
      directConnection: undefined,
      sslMode: "require",
    },
  });
});

test("parseConnectionUri rejects unsupported schemes and invalid ports with clear errors", () => {
  expect(parseConnectionUri("").ok).toBe(false);
  expect(parseConnectionUri("ftp://localhost:21/app").ok).toBe(false);
  expect(parseConnectionUri("postgres://user@localhost:99999/db").ok).toBe(false);
});
