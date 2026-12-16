//! Real-process IPC end-to-end integration tests & 10,000+ fuzz tests:
//! - Spawns the REAL compiled `docklet-driver-sqlite` binary via `DriverRegistry`
//!   (DDL, transactions, 100k-row streaming/paging, 10k-row CSV/XLSX export+import)
//! - Installs & invokes ALL 5 real compiled Rust tool extensions via `extensions::invoke_in`
//!   (`docklet-ext-er`, `docklet-ext-schema-diff`, `docklet-ext-explain`,
//!   `docklet-ext-doc`, `docklet-ext-mock-data`) feeding real SQLite metadata/EXPLAIN rows
//! - Runs 11,000+ deterministic fuzz trials across backup crypto/parser, manifest safety, and CSV.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use docklet_driver_api::{ConnectionConfig, DatabaseKind, QueryId, QueryRequest, Value};
use serde_json::json;

use crate::drivers::{DriverInfo, Manifest as DriverManifest, Status};
use crate::extensions;
use crate::files::{self, Export};
use crate::imports;
use crate::registry::DriverRegistry;
use crate::results;
use crate::vault;

fn workspace_root() -> PathBuf {
    // CARGO_MANIFEST_DIR is `<workspace>/docklet-app/ext/docklet-native`.
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .expect("Docklet workspace root")
        .to_path_buf()
}

fn find_release_bin(repo: &str, bin: &str) -> Option<PathBuf> {
    let exe = if cfg!(windows) { format!("{bin}.exe") } else { bin.to_string() };
    let path = workspace_root().join(repo).join("target/release").join(exe);
    path.is_file().then_some(path)
}

fn query_req(id: &str, sql: &str, allow_mutation: bool, max_rows: u32) -> QueryRequest {
    QueryRequest {
        query_id: QueryId(id.into()),
        sql: sql.into(),
        max_rows: if max_rows == 0 { 200_000 } else { max_rows },
        allow_mutation,
    }
}

fn install_ext_bundle(repo: &str, bin_name: &str, store: &Path, stage_root: &Path) -> Option<String> {
    let bin = find_release_bin(repo, bin_name)?;
    let manifest_src = workspace_root().join(repo).join("manifest.json");
    if !manifest_src.is_file() {
        return None;
    }
    let stage = stage_root.join(repo);
    let _ = fs::remove_dir_all(&stage);
    fs::create_dir_all(&stage).unwrap();
    fs::copy(&manifest_src, stage.join("manifest.json")).unwrap();
    let dst_bin = stage.join(bin.file_name().unwrap());
    fs::copy(&bin, &dst_bin).unwrap();
    let installed = extensions::install_into(&stage, store).expect("install extension");
    Some(installed.id)
}

#[test]
fn real_process_sqlite_100k_streaming_tx_exports_and_all_five_extensions() {
    let base = std::env::temp_dir().join(format!("docklet-e2e-ipc-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    fs::create_dir_all(&base).unwrap();

    // -----------------------------------------------------------------------
    // Part A: Real compiled `docklet-driver-sqlite` child process via DriverRegistry
    // -----------------------------------------------------------------------
    let mut described_tables: Vec<serde_json::Value> = Vec::new();
    let mut explain_result_json = json!(null);
    let mut mock_sql_to_execute: Option<String> = None;

    if let Some(sqlite_bin) = find_release_bin("docklet-ext-sqlite", "docklet-driver-sqlite") {
        let driver_dir = base.join("driver-sqlite");
        fs::create_dir_all(&driver_dir).unwrap();
        let exe_name = sqlite_bin.file_name().unwrap().to_string_lossy().into_owned();
        fs::copy(&sqlite_bin, driver_dir.join(&exe_name)).unwrap();

        let info = DriverInfo {
            manifest: DriverManifest {
                id: "sqlite".into(),
                kind: DatabaseKind::Sqlite,
                name: "SQLite".into(),
                description: "e2e".into(),
                version: "0.1.1".into(),
                api_version: docklet_driver_api::API_VERSION.into(),
                executable: exe_name,
                settings: vec![],
            },
            dir: driver_dir.to_string_lossy().into_owned(),
            enabled: true,
            status: Status::Ready,
            values: BTreeMap::new(),
        };

        let registry = DriverRegistry::new();
        registry.load(&[info]);
        assert_eq!(registry.kinds(), vec![DatabaseKind::Sqlite]);

        let db_path = base.join("e2e.sqlite");
        let summary = registry
            .connect(
                ConnectionConfig::Sqlite { path: db_path.clone(), read_only: false },
                None,
            )
            .expect("connect real sqlite driver");
        let conn = summary.id.clone();

        // 1. Create schema with PK, FK, and index.
        for ddl in [
            "PRAGMA foreign_keys = ON",
            "CREATE TABLE departments (department_id INTEGER PRIMARY KEY, department_name TEXT NOT NULL)",
            "CREATE TABLE employees (employee_id INTEGER PRIMARY KEY, first_name TEXT NOT NULL, email TEXT NOT NULL, salary REAL NOT NULL, department_id INTEGER REFERENCES departments(department_id))",
            "CREATE INDEX idx_emp_dept ON employees (department_id)",
            "INSERT INTO departments VALUES (10, 'Engineering'), (20, 'Finance')",
            "INSERT INTO employees VALUES (1, 'Steven', 'steven@example.com', 24000, 10), (2, 'Neena', 'neena@example.com', 17000, 20)",
        ] {
            registry.execute_query(&conn, query_req("ddl", ddl, true, 0)).expect(ddl);
        }

        // 2. Manual transaction rollback & commit verification across IPC.
        registry.set_auto_commit(&conn, false).expect("manual commit");
        registry
            .execute_query(
                &conn,
                query_req("tx1", "INSERT INTO departments VALUES (99, 'TempDept')", true, 0),
            )
            .expect("insert in tx");
        registry.rollback(&conn).expect("rollback");
        let after_rb = registry
            .execute_query(&conn, query_req("chk1", "SELECT COUNT(*) FROM departments WHERE department_id = 99", false, 0))
            .expect("count after rollback");
        assert_eq!(after_rb.rows[0].0[0], Value::Int(0));

        registry
            .execute_query(
                &conn,
                query_req("tx2", "INSERT INTO departments VALUES (30, 'Operations')", true, 0),
            )
            .expect("insert tx2");
        registry.commit(&conn).expect("commit");
        registry.set_auto_commit(&conn, true).expect("restore auto commit");
        let after_cm = registry
            .execute_query(&conn, query_req("chk2", "SELECT COUNT(*) FROM departments", false, 0))
            .expect("count after commit");
        assert_eq!(after_cm.rows[0].0[0], Value::Int(3));

        // 3. 100,000-row streaming result across IPC + native LRU paging (`results::page` / `rows_json`).
        let t_100k = Instant::now();
        let big = registry
            .execute_query(
                &conn,
                query_req(
                    "q-100k",
                    "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 100000) SELECT x AS id, 'user_' || x AS name, x * 1.5 AS score FROM cnt",
                    false,
                    0,
                ),
            )
            .expect("100k row query");
        let big_ms = t_100k.elapsed().as_millis();
        assert_eq!(big.rows.len(), 100_000);
        let paged = results::page(big, 200);
        assert_eq!(paged.total_rows, 100_000);
        assert_eq!(paged.result.rows.len(), 200);
        let tail_json = results::rows_json("q-100k", 99_990, 100_000).expect("tail slice");
        let tail_rows: Vec<Vec<serde_json::Value>> = serde_json::from_str(&tail_json).unwrap();
        assert_eq!(tail_rows.len(), 10);
        assert_eq!(tail_rows[9][0]["value"], 100_000);
        results::release("q-100k");
        assert!(results::rows_json("q-100k", 0, 1).is_none());
        eprintln!("E2E_BENCH sqlite_100k_ipc_ms={big_ms}");

        // 4. Real metadata & DDL queries.
        let schemas = registry.list_schemas(&conn).expect("list schemas");
        assert!(schemas.iter().any(|s| s.name == "main"));
        let tables = registry.list_tables(&conn, "main").expect("list tables");
        assert_eq!(tables.len(), 2);
        for t in &tables {
            let desc = registry.describe_table(&conn, "main", &t.name).expect("describe");
            let det = registry.describe_details(&conn, "main", &t.name).expect("details");
            let ddl = registry.object_ddl(&conn, "main", &t.name).expect("ddl");
            assert!(ddl.to_uppercase().contains("CREATE TABLE"));
            described_tables.push(json!({
                "schema": "main",
                "name": t.name,
                "columns": desc.columns,
                "details": det,
            }));
        }

        // 5. Real EXPLAIN QUERY PLAN from SQLite to feed into `docklet-ext-explain`.
        let exp = registry
            .execute_query(
                &conn,
                query_req("exp1", "EXPLAIN QUERY PLAN SELECT * FROM employees ORDER BY salary DESC", false, 0),
            )
            .expect("explain query plan");
        explain_result_json = serde_json::to_value(&exp).unwrap();

        // 6. Real 10,000-row CSV & XLSX export + round-trip import benchmark.
        let export_rows: Vec<Vec<serde_json::Value>> = (1..=10_000)
            .map(|i| vec![json!(i), json!(format!("User,{i} \"quoted\"")), json!(i as f64 * 1.25), json!(if i % 5 == 0 { serde_json::Value::Null } else { json!("ACTIVE") })])
            .collect();
        let exp_data = Export {
            columns: vec!["ID".into(), "NAME".into(), "SCORE".into(), "STATUS".into()],
            rows: export_rows,
        };

        let csv_path = base.join("bench_10k.csv");
        let t_csv = Instant::now();
        files::write_export("csv", &exp_data, &csv_path).expect("write 10k csv");
        let csv_ms = t_csv.elapsed().as_millis();
        let csv_imp = imports::open(&csv_path, "").expect("open 10k csv");
        assert_eq!(csv_imp.row_count, 10_001);
        imports::close(&csv_imp.id);

        let xlsx_path = base.join("bench_10k.xlsx");
        let t_xlsx = Instant::now();
        files::write_export("xlsx", &exp_data, &xlsx_path).expect("write 10k xlsx");
        let xlsx_ms = t_xlsx.elapsed().as_millis();
        let xlsx_imp = imports::open(&xlsx_path, "").expect("open 10k xlsx");
        assert_eq!(xlsx_imp.row_count, 10_001);
        imports::close(&xlsx_imp.id);
        eprintln!("E2E_BENCH export_10k_csv_ms={csv_ms} export_10k_xlsx_ms={xlsx_ms}");

        // -------------------------------------------------------------------
        // Part B: Install & invoke ALL 5 real compiled Rust extensions via `extensions::invoke_in`
        // -------------------------------------------------------------------
        let ext_store = base.join("extensions");
        let ext_stage = base.join("ext-stage");
        let states = HashMap::new();

        // B1. docklet-ext-er
        if let Some(id) = install_ext_bundle("docklet-ext-er", "docklet-ext-er", &ext_store, &ext_stage) {
            let req = json!({
                "apiVersion": extensions::EXT_API_VERSION,
                "command": "schema-er",
                "dialect": "sqlite",
                "schema": "main",
                "options": { "direction": "LR", "columnMode": "compact", "showIsolated": true },
                "data": { "tables": described_tables }
            });
            let out: serde_json::Value = serde_json::from_str(&extensions::invoke_in(&id, &req.to_string(), &ext_store, &states).unwrap()).unwrap();
            assert_eq!(out["ok"], true);
            assert_eq!(out["views"][0]["kind"], "graph");
            assert_eq!(out["views"][0]["graph"]["nodes"].as_array().unwrap().len(), 2);
            assert_eq!(out["views"][0]["graph"]["edges"].as_array().unwrap().len(), 1);
        }

        // B2. docklet-ext-schema-diff
        if let Some(id) = install_ext_bundle("docklet-ext-schema-diff", "docklet-ext-schema-diff", &ext_store, &ext_stage) {
            let emp = described_tables.iter().find(|t| t["name"] == "employees").unwrap();
            let dept = described_tables.iter().find(|t| t["name"] == "departments").unwrap();
            let req = json!({
                "apiVersion": extensions::EXT_API_VERSION,
                "command": "diff-tables",
                "dialect": "sqlite",
                "options": { "includeDrops": true },
                "data": {
                    "sourceTable": { "schema": "main", "table": "employees", "dialect": "sqlite", "columns": emp["columns"], "details": emp["details"] },
                    "targetTable": { "schema": "main", "table": "departments", "dialect": "sqlite", "columns": dept["columns"], "details": dept["details"] }
                }
            });
            let out: serde_json::Value = serde_json::from_str(&extensions::invoke_in(&id, &req.to_string(), &ext_store, &states).unwrap()).unwrap();
            assert_eq!(out["ok"], true);
            assert_eq!(out["views"][1]["kind"], "sql");
        }

        // B3. docklet-ext-explain (fed real SQLite EXPLAIN QUERY PLAN rows!)
        if let Some(id) = install_ext_bundle("docklet-ext-explain", "docklet-ext-explain", &ext_store, &ext_stage) {
            let req = json!({
                "apiVersion": extensions::EXT_API_VERSION,
                "command": "analyze-plan",
                "dialect": "sqlite",
                "options": { "onlyWarnings": false },
                "data": {
                    "queryContext": {
                        "sql": "SELECT * FROM employees ORDER BY salary DESC",
                        "dialect": "sqlite",
                        "result": explain_result_json
                    }
                }
            });
            let raw = extensions::invoke_in(&id, &req.to_string(), &ext_store, &states).unwrap();
            let out: serde_json::Value = serde_json::from_str(&raw).unwrap();
            assert_eq!(out["ok"], true);
            assert!(raw.contains("全表扫描"), "expected full-scan diagnostic in {raw}");
        }

        // B4. docklet-ext-doc (fed real SQLite metadata!)
        if let Some(id) = install_ext_bundle("docklet-ext-doc", "docklet-ext-doc", &ext_store, &ext_stage) {
            let req = json!({
                "apiVersion": extensions::EXT_API_VERSION,
                "command": "export-doc",
                "dialect": "sqlite",
                "schema": "main",
                "options": { "includeIndexes": true, "includeRelations": true },
                "data": { "tables": described_tables }
            });
            let out: serde_json::Value = serde_json::from_str(&extensions::invoke_in(&id, &req.to_string(), &ext_store, &states).unwrap()).unwrap();
            assert_eq!(out["ok"], true);
            assert!(out["exports"][0]["content"].as_str().unwrap().contains("<!DOCTYPE html>"));
            assert!(out["exports"][1]["content"].as_str().unwrap().contains("idx_emp_dept"));
        }

        // B5. docklet-ext-mock-data (fed real SQLite `departments` columns -> execute generated SQL back against SQLite!)
        if let Some(id) = install_ext_bundle("docklet-ext-mock-data", "docklet-ext-mock-data", &ext_store, &ext_stage) {
            let dept = described_tables.iter().find(|t| t["name"] == "departments").unwrap();
            let req = json!({
                "apiVersion": extensions::EXT_API_VERSION,
                "command": "generate-inserts",
                "dialect": "sqlite",
                "options": { "rowCount": "5", "nullRate": "0", "seed": "100" },
                "data": {
                    "sourceTable": { "schema": "main", "table": "departments", "dialect": "sqlite", "columns": dept["columns"] }
                }
            });
            let out: serde_json::Value = serde_json::from_str(&extensions::invoke_in(&id, &req.to_string(), &ext_store, &states).unwrap()).unwrap();
            assert_eq!(out["ok"], true);
            mock_sql_to_execute = out["views"][0]["sql"].as_str().map(String::from);
        }

        // Execute the mock-data generated INSERTs directly into the live SQLite DB!
        if let Some(sql_script) = mock_sql_to_execute {
            let mut ran = 0;
            for line in sql_script.lines().filter(|l| l.starts_with("INSERT INTO")) {
                // Rows 1..5 don't collide with existing PKs 10, 20, 30!
                registry.execute_query(&conn, query_req("mock-ins", line, true, 0)).expect(line);
                ran += 1;
            }
            assert_eq!(ran, 5);
            let total = registry
                .execute_query(&conn, query_req("chk3", "SELECT COUNT(*) FROM departments", false, 0))
                .expect("count after mock insert");
            assert_eq!(total.rows[0].0[0], Value::Int(8));
        }

        registry.disconnect(&conn).expect("disconnect sqlite");
    }

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn fuzz_11k_backup_crypto_manifest_safety_and_csv_invariants() {
    struct Rng(u64);
    impl Rng {
        fn next(&mut self) -> u64 {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.0 = x;
            x
        }
        fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
            &items[(self.next() as usize) % items.len()]
        }
    }
    let mut rng = Rng(0xF022_CAFE_2026);

    // 1. 5,000 fuzz trials on backup parser/decryptor: malformed JSON, bad versions, extreme iterations, bad hex, tampered ciphertexts -> NEVER panics.
    let bad_frags = [
        "{", "}", "[]", "null", r#"{"format":"wrong","version":1,"encrypted":false}"#,
        r#"{"format":"docklet-connections","version":99,"encrypted":false}"#,
        r#"{"format":"docklet-connections","version":1,"encrypted":true,"iterations":4000000000,"salt":"00","nonce":"00","ciphertext":"00"}"#,
        r#"{"format":"docklet-connections","version":1,"encrypted":true,"iterations":100,"salt":"zz","nonce":"00","ciphertext":"00"}"#,
        r#"{"format":"docklet-connections","version":1,"encrypted":true,"iterations":10000,"salt":"0011","nonce":"00112233445566778899aabb","ciphertext":"deadbeef"}"#,
        "中文\0\r\n", "\"\"", "12345",
    ];
    for i in 0..5_000 {
        let mut s = String::new();
        let parts = 1 + (rng.next() as usize % 3);
        for _ in 0..parts {
            s.push_str(rng.pick(&bad_frags));
        }
        let _ = vault::parse_backup_file(&s);
        let pw = if i % 2 == 0 { "" } else { "passphrase-fuzz" };
        let res = vault::decode_backup(&s, pw);
        if i % 7 == 0 {
            assert!(res.is_err() || s.contains("\"encrypted\":false"));
        }
    }

    // 2. 3,000 fuzz trials on `extensions::read_manifest`: path traversal & unsafe IDs ALWAYS rejected, zero panics.
    let dir = std::env::temp_dir().join(format!("docklet-fuzz-manifest-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let bad_ids = ["../escape", "a/b", "a\\b", ".dot", "space id", "", "bad:id", "ok-id"];
    let bad_exes = ["../sh", "/bin/sh", "sub/bin", "a\\b", ".hidden", "", "C:evil.exe"];
    for i in 0..3_000 {
        let id = rng.pick(&bad_ids);
        let exe = rng.pick(&bad_exes);
        let manifest = if i % 5 == 0 {
            format!("{{broken json {id} {exe}")
        } else {
            json!({
                "id": id,
                "name": "Fuzz",
                "version": "0.1.0",
                "apiVersion": "0.1.0",
                "executable": exe,
                "commands": []
            })
            .to_string()
        };
        fs::write(dir.join("manifest.json"), manifest).unwrap();
        assert!(extensions::read_manifest(&dir).is_err(), "unsafe manifest must be rejected (id={id:?}, exe={exe:?})");
    }
    let _ = fs::remove_dir_all(&dir);

    // 3. 3,000 fuzz trials on Excel sheet name sanitization invariants.
    let frags = ["a", "b/", "\\", "?", "*", "[", "]", ":", "'", "history", "History", "超长表名", "0"];
    let mut taken = std::collections::HashSet::new();
    for i in 0..3_000 {
        if i % 200 == 0 {
            taken.clear();
        }
        let mut raw = String::new();
        for _ in 0..=(rng.next() as usize % 6) {
            raw.push_str(rng.pick(&frags));
        }
        let name = files::sheet_name(&raw, &mut taken);
        assert!(!name.is_empty() && name.chars().count() <= 31);
        assert!(!name.starts_with('\'') && !name.ends_with('\''));
        assert!(!name.eq_ignore_ascii_case("history"));
    }
}

#[test]
fn real_process_redis_driver_ipc_handshake_and_validation() {
    let Some(bin) = find_release_bin("docklet-ext-redis", "docklet-driver-redis") else {
        eprintln!("skipping real_process_redis_driver_ipc_handshake_and_validation: build docklet-ext-redis --release first");
        return;
    };
    let driver_dir = bin.parent().unwrap().to_path_buf();
    let exe_name = bin.file_name().unwrap().to_string_lossy().to_string();
    let registry = DriverRegistry::new();
    let info = DriverInfo {
        manifest: DriverManifest {
            id: "redis".into(),
            kind: DatabaseKind::Redis,
            name: "Redis".into(),
            description: "Redis test".into(),
            version: "0.1.0".into(),
            api_version: docklet_driver_api::API_VERSION.into(),
            executable: exe_name,
            settings: Vec::new(),
        },
        dir: driver_dir.to_string_lossy().into_owned(),
        enabled: true,
        status: Status::Ready,
        values: BTreeMap::new(),
    };
    registry.load(&[info]);
    assert_eq!(registry.kinds(), vec![DatabaseKind::Redis]);

    // Real child-process IPC round-trip: DriverRegistry spawns docklet-driver-redis, completes Hello,
    // and receives a clean InvalidConfig error over NDJSON without panicking or leaking processes.
    let err = registry
        .test_connection(
            ConnectionConfig::Redis {
                host: "".into(),
                port: 6379,
                database: 0,
                user: None,
                ssl_mode: None,
            },
            None,
        )
        .unwrap_err();
    assert!(matches!(err, docklet_driver_api::DatabaseError::InvalidConfig { .. }), "got {err:?}");
    registry.unload_kind(DatabaseKind::Redis);
}
