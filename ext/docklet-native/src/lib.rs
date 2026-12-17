//! Docklet's native bridge: exposes `Database`, `Vault`, `Drivers`, `Files`,
//! and `Updater` modules to TSX over JSON, running all I/O off the UI thread.

mod catalog;
mod drivers;
mod extensions;
mod files;
mod history;
mod http;
mod imports;
#[cfg(test)]
mod integration_tests;
mod registry;
mod results;
mod snippets;
mod tunnel;
mod updater;
mod vault;

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use docklet_driver_api::{ConnectionConfig, ConnectionId, DatabaseError, DatabaseKind, QueryId, QueryRequest, Secret};
use nsh_core::file_dialog::{FileFilter, OpenDialog, SaveDialog};
use nsh_core::prelude::*;
use serde::Serialize;

pub use registry::DriverRegistry;

static REGISTRY: LazyLock<DriverRegistry> = LazyLock::new(|| {
    let registry = DriverRegistry::new();
    if let Ok(installed) = drivers::installed() {
        registry.load(&installed);
    }
    registry
});

fn reload_drivers() -> Result<Vec<drivers::DriverInfo>, DatabaseError> {
    let installed = drivers::installed()?;
    REGISTRY.load(&installed);
    Ok(installed)
}

#[native_module("docklet-native")]
fn native(registry: &mut Registry) {
    registry.module::<Database>();
    registry.module::<Vault>();
    registry.module::<Drivers>();
    registry.module::<Extensions>();
    registry.module::<Files>();
    registry.module::<Updater>();
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    status: &'static str,
    native_version: &'static str,
    driver_api_version: &'static str,
    drivers: Vec<docklet_driver_api::DatabaseKind>,
}

fn health_json() -> String {
    serde_json::to_string(&Health {
        status: "ok",
        native_version: env!("CARGO_PKG_VERSION"),
        driver_api_version: docklet_driver_api::API_VERSION,
        drivers: REGISTRY.kinds(),
    })
    .expect("health serializes")
}

fn error_json(error: DatabaseError) -> String {
    serde_json::to_string(&error).expect("DatabaseError serializes")
}

fn parse<T: serde::de::DeserializeOwned>(what: &str, json: &str) -> Result<T, String> {
    serde_json::from_str(json).map_err(|error| {
        error_json(DatabaseError::InvalidConfig { message: format!("{what}: {error}") })
    })
}

async fn off_thread<F>(work: F) -> Result<String, String>
where
    F: FnOnce() -> Result<String, String> + Send + 'static,
{
    blocking(work).await.map_err(|error| {
        error_json(DatabaseError::Internal { message: format!("background task failed: {error}") })
    })?
}

fn reply<T: Serialize>(result: Result<T, DatabaseError>) -> Result<String, String> {
    result
        .map(|value| serde_json::to_string(&value).expect("driver DTO serializes"))
        .map_err(error_json)
}

fn prepare_tunnel(
    config: ConnectionConfig,
    tunnel_cfg: Option<&vault::SshTunnelConfig>,
    ssh_secret: Option<&Secret>,
) -> Result<(ConnectionConfig, Option<tunnel::ActiveTunnel>), String> {
    let Some(t) = tunnel_cfg.filter(|t| t.enabled) else {
        return Ok((config, None));
    };
    let Some((target_host, target_port, _)) = tunnel::rewrite_config(&config, 0) else {
        return Ok((config, None));
    };
    let active = tunnel::open(t, &target_host, target_port, ssh_secret).map_err(error_json)?;
    let (_, _, rewritten) = tunnel::rewrite_config(&config, active.local_port).expect("network config");
    Ok((rewritten, Some(active)))
}

fn parse_tunnel(tunnel: Option<String>) -> Result<Option<vault::SshTunnelConfig>, String> {
    tunnel.as_deref().filter(|s| !s.is_empty()).map(|s| parse("ssh tunnel", s)).transpose()
}

fn connect_with_tunnel(
    config: ConnectionConfig,
    password: Option<Secret>,
    tunnel_cfg: Option<&vault::SshTunnelConfig>,
    ssh_secret: Option<&Secret>,
) -> Result<String, String> {
    let (effective, active_tunnel) = prepare_tunnel(config, tunnel_cfg, ssh_secret)?;
    match REGISTRY.connect(effective, password) {
        Ok(summary) => {
            if let Some(t) = active_tunnel {
                tunnel::attach(summary.id.clone(), t);
            }
            reply(Ok::<_, DatabaseError>(summary))
        }
        Err(err) => {
            drop(active_tunnel);
            reply::<docklet_driver_api::ConnectionSummary>(Err(err))
        }
    }
}

#[module]
pub struct Database;

fn resolve_test_secrets(
    kind: DatabaseKind,
    password: Option<String>,
    tunnel_enabled: bool,
    ssh_password: Option<String>,
    saved_id: Option<&str>,
) -> Result<(Option<Secret>, Option<Secret>), DatabaseError> {
    let secret = match password {
        Some(p) => Some(Secret::new(p)),
        None => match saved_id {
            Some(id) if kind != DatabaseKind::Sqlite => vault::get_password(id)?,
            _ => None,
        },
    };
    let ssh_secret = match ssh_password {
        Some(p) => Some(Secret::new(p)),
        None => match saved_id {
            Some(id) if tunnel_enabled => vault::get_password(&format!("ssh:{id}"))?,
            _ => None,
        },
    };
    Ok((secret, ssh_secret))
}

#[module]
impl Database {
    pub fn health() -> String {
        health_json()
    }

    pub async fn connect(config: String, password: Option<String>, tunnel: Option<String>, ssh_password: Option<String>) -> Result<String, String> {
        off_thread(move || {
            let config: ConnectionConfig = parse("connection config", &config)?;
            let tunnel_cfg = parse_tunnel(tunnel)?;
            connect_with_tunnel(config, password.map(Secret::new), tunnel_cfg.as_ref(), ssh_password.map(Secret::new).as_ref())
        }).await
    }

    pub async fn connect_saved(config: String, saved_id: String) -> Result<String, String> {
        off_thread(move || {
            let config: ConnectionConfig = parse("connection config", &config)?;
            let stored = vault::get_password(&saved_id).map_err(error_json)?;
            let secret = match stored {
                Some(s) => Some(s),
                None if config.kind() == DatabaseKind::Redis => None,
                None => return Err(error_json(DatabaseError::AuthenticationFailed)),
            };
            let tunnel_cfg = vault::connection_tunnel(&saved_id).unwrap_or(None);
            let ssh_secret = if tunnel_cfg.as_ref().is_some_and(|t| t.enabled) {
                vault::get_password(&format!("ssh:{saved_id}")).map_err(error_json)?
            } else {
                None
            };
            connect_with_tunnel(config, secret, tunnel_cfg.as_ref(), ssh_secret.as_ref())
        }).await
    }

    pub async fn test_connection(
        config: String,
        password: Option<String>,
        tunnel: Option<String>,
        ssh_password: Option<String>,
        saved_id: Option<String>,
    ) -> Result<String, String> {
        off_thread(move || {
            let config: ConnectionConfig = parse("connection config", &config)?;
            let tunnel_cfg = parse_tunnel(tunnel)?;
            let (secret, ssh_secret) = resolve_test_secrets(
                config.kind(),
                password,
                tunnel_cfg.as_ref().is_some_and(|t| t.enabled),
                ssh_password,
                saved_id.as_deref(),
            )
            .map_err(error_json)?;
            let (effective, _active_tunnel) = prepare_tunnel(config, tunnel_cfg.as_ref(), ssh_secret.as_ref())?;
            reply(REGISTRY.test_connection(effective, secret))
        }).await
    }

    pub async fn disconnect(connection: String) -> Result<String, String> {
        off_thread(move || {
            let id = ConnectionId(connection);
            let res = REGISTRY.disconnect(&id);
            tunnel::detach(&id);
            reply(res)
        })
        .await
    }

    pub async fn list_schemas(connection: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.list_schemas(&ConnectionId(connection)))).await
    }

    pub async fn list_tables(connection: String, schema: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.list_tables(&ConnectionId(connection), &schema))).await
    }

    pub async fn list_views(connection: String, schema: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.list_views(&ConnectionId(connection), &schema))).await
    }

    pub async fn describe_table(connection: String, schema: String, table: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.describe_table(&ConnectionId(connection), &schema, &table))).await
    }

    pub async fn describe_details(connection: String, schema: String, table: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.describe_details(&ConnectionId(connection), &schema, &table))).await
    }

    pub async fn object_ddl(connection: String, schema: String, name: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.object_ddl(&ConnectionId(connection), &schema, &name))).await
    }

    pub async fn list_objects(connection: String, schema: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.list_objects(&ConnectionId(connection), &schema))).await
    }

    pub async fn export_ddl(connection: String, schema: String, kind: String, name: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.export_ddl(&ConnectionId(connection), &schema, &kind, &name))).await
    }

    pub async fn execute_query(connection: String, request: String) -> Result<String, String> {
        off_thread(move || {
            let request: QueryRequest = parse("query request", &request)?;
            reply(REGISTRY.execute_query(&ConnectionId(connection), request))
        })
        .await
    }

    pub async fn execute_paged(connection: String, request: String, first_rows: u32) -> Result<String, String> {
        off_thread(move || {
            let request: QueryRequest = parse("query request", &request)?;
            reply(
                REGISTRY
                    .execute_query(&ConnectionId(connection), request)
                    .map(|result| results::page(result, first_rows as usize)),
            )
        })
        .await
    }

    /// Runs off the UI thread and serializes directly from `results` with zero clones.
    pub async fn fetch_rows(query: String, start: u32, end: u32) -> Result<String, String> {
        off_thread(move || {
            results::rows_json(&query, start as usize, end as usize).ok_or_else(|| {
                error_json(DatabaseError::Internal {
                    message: format!("result {query} is no longer kept: run the query again"),
                })
            })
        })
        .await
    }

    pub fn release_result(query: String) {
        results::release(&query);
    }

    pub async fn set_auto_commit(connection: String, on: bool) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.set_auto_commit(&ConnectionId(connection), on))).await
    }

    pub async fn commit(connection: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.commit(&ConnectionId(connection)))).await
    }

    pub async fn rollback(connection: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.rollback(&ConnectionId(connection)))).await
    }

    pub async fn cancel_query(connection: String, query: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.cancel_query(&ConnectionId(connection), &QueryId(query)))).await
    }
}

fn write_backup_file(path: &Path, json: &str, restrict_mode: bool) -> Result<(), DatabaseError> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    if restrict_mode {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    #[cfg(not(unix))]
    let _ = restrict_mode;
    use std::io::Write as _;
    let mut f = opts
        .open(path)
        .map_err(|e| DatabaseError::Internal { message: format!("无法写入备份文件：{e}") })?;
    #[cfg(unix)]
    if restrict_mode {
        use std::os::unix::fs::PermissionsExt;
        f.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(|e| DatabaseError::Internal { message: format!("无法设置备份文件权限：{e}") })?;
    }
    f.write_all(json.as_bytes())
        .map_err(|e| DatabaseError::Internal { message: format!("无法写入备份文件：{e}") })
}

#[module]
pub struct Vault;

#[module]
impl Vault {
    pub async fn list_connections() -> Result<String, String> {
        off_thread(|| reply(vault::load_connections())).await
    }

    pub async fn save_connections(connections: String) -> Result<String, String> {
        off_thread(move || {
            let connections: Vec<vault::SavedConnection> = parse("saved connections", &connections)?;
            reply(vault::save_connections(&connections))
        })
        .await
    }

    pub async fn set_password(id: String, password: String) -> Result<String, String> {
        off_thread(move || reply(vault::set_password(&id, &Secret::new(password)))).await
    }

    pub async fn has_password(id: String) -> Result<String, String> {
        off_thread(move || reply(vault::has_password(&id))).await
    }

    pub async fn delete_password(id: String) -> Result<String, String> {
        off_thread(move || reply(vault::delete_password(&id))).await
    }

    pub async fn add_history(entry: String) -> Result<String, String> {
        off_thread(move || {
            let entry: history::Entry = parse("history entry", &entry)?;
            reply(history::add(&entry))
        })
        .await
    }

    pub async fn list_history(search: String, limit: u32) -> Result<String, String> {
        off_thread(move || reply(history::list(&search, limit))).await
    }

    pub async fn clear_history() -> Result<String, String> {
        off_thread(|| reply(history::clear())).await
    }

    pub async fn list_snippets(search: String) -> Result<String, String> {
        off_thread(move || reply(snippets::list(&search))).await
    }

    pub async fn save_snippet(snippet: String) -> Result<String, String> {
        off_thread(move || {
            let entry: snippets::Snippet = parse("snippet", &snippet)?;
            reply(snippets::save(&entry))
        })
        .await
    }

    pub async fn delete_snippet(id: i64) -> Result<String, String> {
        off_thread(move || reply(snippets::delete(id))).await
    }

    pub async fn get_preference(key: String) -> Result<String, String> {
        off_thread(move || reply(vault::get_preference(&key))).await
    }

    pub async fn set_preference(key: String, value: String) -> Result<String, String> {
        off_thread(move || reply(vault::set_preference(&key, &value))).await
    }

    pub async fn export_backup(include_passwords: bool, passphrase: String) -> Result<String, String> {
        let Some(path) = save_path(
            "docklet-connections.json".into(),
            FileFilter::new("Docklet 连接备份", ["json"]),
        )
        .await?
        else {
            return Ok("null".into());
        };
        off_thread(move || {
            let (json, count) = vault::export_backup_json(include_passwords, &passphrase).map_err(error_json)?;
            write_backup_file(&path, &json, include_passwords).map_err(error_json)?;
            reply(Ok::<_, DatabaseError>(serde_json::json!({
                "path": path.to_string_lossy(),
                "name": file_name(&path),
                "count": count,
                "encrypted": include_passwords,
            })))
        })
        .await
    }

    pub async fn pick_backup() -> Result<String, String> {
        let Some(path) = pick_one(OpenDialog::files().filter(FileFilter::new("Docklet 连接备份", ["json"]))).await? else {
            return Ok("null".into());
        };
        off_thread(move || reply(vault::inspect_backup(&path))).await
    }

    pub async fn import_backup(path: String, passphrase: String, mode: String) -> Result<String, String> {
        off_thread(move || reply(vault::import_backup_file(Path::new(&path), &passphrase, &mode))).await
    }
}

#[module]
pub struct Files;

fn sql_filter() -> FileFilter {
    FileFilter::new("SQL 脚本", ["sql"])
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn path_json(path: &Path) -> serde_json::Value {
    serde_json::json!({ "path": path.to_string_lossy(), "name": file_name(path) })
}

async fn pick_one(dialog: OpenDialog) -> Result<Option<PathBuf>, String> {
    nsh_core::element::pick_paths(dialog)
        .await
        .map(|p| p.and_then(|paths| paths.into_iter().next()))
        .map_err(|e| error_json(DatabaseError::Internal { message: format!("无法打开文件对话框：{e}") }))
}

async fn save_path(name: String, filter: FileFilter) -> Result<Option<PathBuf>, String> {
    let dialog = SaveDialog::new().file_name(name).filter(filter);
    nsh_core::element::pick_save_path(dialog)
        .await
        .map_err(|e| error_json(DatabaseError::Internal { message: format!("无法打开保存对话框：{e}") }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedFile {
    path: String,
    name: String,
    text: String,
}

#[module]
impl Files {
    pub async fn open_sql() -> Result<String, String> {
        let Some(path) = pick_one(OpenDialog::files().filter(sql_filter())).await? else {
            return Ok("null".into());
        };
        off_thread(move || {
            reply(files::read_text(&path).map(|text| OpenedFile {
                name: file_name(&path),
                path: path.to_string_lossy().into_owned(),
                text,
            }))
        })
        .await
    }

    pub async fn save_sql(path: String, name: String, text: String) -> Result<String, String> {
        let path = if path.is_empty() {
            match save_path(name, sql_filter()).await? {
                Some(path) => path,
                None => return Ok("null".into()),
            }
        } else {
            PathBuf::from(path)
        };
        off_thread(move || reply(files::write_text(&path, &text).map(|()| path_json(&path)))).await
    }

    pub async fn begin_export(format: String, name: String, folder: bool) -> Result<String, String> {
        let path = if folder {
            pick_one(OpenDialog::folders().button_label("导出到这里")).await?
        } else {
            let filter = match format.as_str() {
                "sql" => sql_filter(),
                "xlsx" => FileFilter::new("Excel 工作簿", ["xlsx"]),
                _ => FileFilter::new("CSV 文件", ["csv"]),
            };
            save_path(name, filter).await?
        };
        let Some(path) = path else { return Ok("null".into()) };
        off_thread(move || {
            reply(files::begin(&format, path.clone(), folder).map(|id| {
                serde_json::json!({ "id": id, "path": path.to_string_lossy(), "name": file_name(&path) })
            }))
        })
        .await
    }

    pub async fn write_part(id: String, name: String, columns: String) -> Result<String, String> {
        off_thread(move || {
            let columns: Vec<String> = parse("columns", &columns)?;
            reply(files::part(&id, &name, &columns))
        })
        .await
    }

    pub async fn write_rows(id: String, rows: String) -> Result<String, String> {
        off_thread(move || {
            let rows: Vec<Vec<serde_json::Value>> = parse("rows", &rows)?;
            reply(files::rows(&id, &rows))
        })
        .await
    }

    pub async fn write_text(id: String, text: String) -> Result<String, String> {
        off_thread(move || reply(files::text(&id, &text))).await
    }

    pub async fn finish_export(id: String) -> Result<String, String> {
        off_thread(move || reply(files::finish(&id))).await
    }

    pub async fn abort_export(id: String) -> Result<String, String> {
        off_thread(move || {
            files::abort(&id);
            reply(Ok::<_, DatabaseError>(()))
        })
        .await
    }

    pub async fn open_import() -> Result<String, String> {
        let filter = FileFilter::new("CSV 或 Excel 文件", ["csv", "tsv", "txt", "xlsx", "xlsm", "xls", "ods"]);
        let Some(path) = pick_one(OpenDialog::files().filter(filter)).await? else {
            return Ok("null".into());
        };
        off_thread(move || reply(imports::open(&path, ""))).await
    }

    pub async fn read_import(path: String, sheet: String) -> Result<String, String> {
        off_thread(move || reply(imports::open(Path::new(&path), &sheet))).await
    }

    pub async fn import_rows(id: String, from: u32, count: u32) -> Result<String, String> {
        off_thread(move || imports::rows_json(&id, from as usize, count as usize).map_err(error_json)).await
    }

    pub async fn close_import(id: String) -> Result<String, String> {
        off_thread(move || {
            imports::close(&id);
            reply(Ok::<_, DatabaseError>(()))
        })
        .await
    }

    pub async fn export_rows(format: String, name: String, data: String) -> Result<String, String> {
        let filter = match format.as_str() {
            "xlsx" => FileFilter::new("Excel 工作簿", ["xlsx"]),
            _ => FileFilter::new("CSV 文件", ["csv"]),
        };
        let Some(path) = save_path(name, filter).await? else { return Ok("null".into()) };
        off_thread(move || {
            let export: files::Export = parse("export", &data)?;
            let fmt = if format == "xlsx" { "xlsx" } else { "csv" };
            reply(files::write_export(fmt, &export, &path).map(|()| path_json(&path)))
        })
        .await
    }

    pub async fn pick_sqlite() -> Result<String, String> {
        let filter = FileFilter::new("SQLite 数据库", ["db", "sqlite", "sqlite3", "s3db"]);
        let Some(path) = pick_one(OpenDialog::files().filter(filter)).await? else {
            return Ok("null".into());
        };
        reply(Ok::<_, DatabaseError>(path_json(&path)))
    }

    pub async fn create_sqlite() -> Result<String, String> {
        let filter = FileFilter::new("SQLite 数据库", ["db", "sqlite", "sqlite3"]);
        let Some(path) = save_path("database.db".into(), filter).await? else { return Ok("null".into()) };
        reply(Ok::<_, DatabaseError>(path_json(&path)))
    }

    pub async fn pick_ssh_key() -> Result<String, String> {
        let Some(path) = pick_one(OpenDialog::files()).await? else { return Ok("null".into()) };
        reply(Ok::<_, DatabaseError>(path_json(&path)))
    }

    pub async fn save_text(name: String, filter_label: String, ext: String, text: String) -> Result<String, String> {
        let Some(path) = save_path(name, FileFilter::new(filter_label, [ext])).await? else {
            return Ok("null".into());
        };
        off_thread(move || reply(files::write_text(&path, &text).map(|()| path_json(&path)))).await
    }

    pub async fn save_binary_base64(name: String, filter_label: String, ext: String, base64_data: String) -> Result<String, String> {
        let Some(path) = save_path(name, FileFilter::new(filter_label, [ext])).await? else {
            return Ok("null".into());
        };
        off_thread(move || {
            let bytes = decode_base64(&base64_data).map_err(|msg| error_json(DatabaseError::Internal { message: msg }))?;
            reply(
                std::fs::write(&path, &bytes)
                    .map_err(|e| DatabaseError::Internal { message: format!("无法写入文件：{e}") })
                    .map(|()| path_json(&path)),
            )
        })
        .await
    }
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let val = |b: u8| match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    };
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 {
        return Err("Base64 数据长度无效".into());
    }
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for chunk in clean.chunks_exact(4) {
        let a = val(chunk[0]).ok_or_else(|| "Base64 数据无效".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "Base64 数据无效".to_string())?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2]).ok_or_else(|| "Base64 数据无效".to_string())?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3]).ok_or_else(|| "Base64 数据无效".to_string())?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

#[module]
pub struct Updater;

#[module]
impl Updater {
    pub async fn check(current_version: String) -> Result<String, String> {
        off_thread(move || reply(updater::check(&current_version))).await
    }

    pub async fn download(url: String, file_name: String, sha256: String) -> Result<String, String> {
        off_thread(move || {
            let sum = if sha256.trim().is_empty() { None } else { Some(sha256.as_str()) };
            reply(updater::download(&url, &file_name, sum))
        })
        .await
    }

    pub fn progress() -> Result<String, String> {
        reply(Ok::<_, DatabaseError>(updater::progress()))
    }

    pub async fn install(path: String) -> Result<String, String> {
        off_thread(move || reply(updater::install_update(&path))).await
    }
}

#[module]
pub struct Drivers;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckResult {
    ok: bool,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CatalogEntry {
    #[serde(flatten)]
    entry: catalog::Entry,
    available: bool,
}

#[module]
impl Drivers {
    pub fn directory() -> Result<String, String> {
        drivers::drivers_dir()
            .map(|dir| dir.to_string_lossy().into_owned())
            .map_err(error_json)
    }

    pub async fn list() -> Result<String, String> {
        off_thread(|| reply(reload_drivers())).await
    }

    pub async fn set_enabled(id: String, enabled: bool) -> Result<String, String> {
        off_thread(move || {
            let mut state = vault::driver_states().map_err(error_json)?.remove(&id).unwrap_or_default();
            state.enabled = enabled;
            vault::set_driver_state(&id, &state).map_err(error_json)?;
            reply(reload_drivers())
        })
        .await
    }

    pub async fn save_settings(id: String, settings: String) -> Result<String, String> {
        off_thread(move || {
            let settings = parse("driver settings", &settings)?;
            let mut state = vault::driver_states().map_err(error_json)?.remove(&id).unwrap_or_default();
            state.settings = settings;
            vault::set_driver_state(&id, &state).map_err(error_json)?;
            reply(reload_drivers())
        })
        .await
    }

    pub async fn check(id: String) -> Result<String, String> {
        off_thread(move || {
            let installed = reload_drivers().map_err(error_json)?;
            let Some(info) = installed.into_iter().find(|d| d.manifest.id == id) else {
                return reply(Ok::<_, DatabaseError>(CheckResult { ok: false, message: "驱动已不存在".into() }));
            };
            let result = if info.status == drivers::Status::Ready {
                REGISTRY.driver(info.manifest.kind).and_then(|driver| futures_executor::block_on(driver.check()))
            } else {
                let kind = info.manifest.kind;
                let probe = docklet_driver_api::protocol::RemoteDriver::process(kind, move || info.command());
                futures_executor::block_on(docklet_driver_api::DatabaseDriver::check(&probe))
            };
            reply(Ok::<_, DatabaseError>(match result {
                Ok(message) => CheckResult { ok: true, message: if message.is_empty() { "驱动可以使用".into() } else { message } },
                Err(error) => CheckResult { ok: false, message: error.to_string() },
            }))
        })
        .await
    }

    pub async fn install(source: String) -> Result<String, String> {
        off_thread(move || {
            let source = PathBuf::from(drivers::expand_home(source.trim()));
            let dir = drivers::drivers_dir().map_err(error_json)?;
            if let Ok(manifest) = drivers::read_manifest(&source) {
                REGISTRY.unload_kind(manifest.kind);
            }
            if let Err(err) = drivers::install_into(&source, &dir) {
                let _ = reload_drivers();
                return reply::<Vec<drivers::DriverInfo>>(Err(err));
            }
            reply(reload_drivers())
        })
        .await
    }

    pub async fn catalog(refresh: bool) -> Result<String, String> {
        off_thread(move || {
            if refresh {
                catalog::refresh();
            }
            let entries: Vec<_> = catalog::entries()
                .into_iter()
                .map(|entry| CatalogEntry { available: entry.package().is_some(), entry })
                .collect();
            reply(Ok::<_, DatabaseError>(entries))
        })
        .await
    }

    pub async fn install_from_catalog(id: String) -> Result<String, String> {
        off_thread(move || {
            let entry = catalog::find(&id)
                .ok_or_else(|| error_json(DatabaseError::Internal { message: format!("驱动目录里没有 {id}") }))?;
            let dir = drivers::drivers_dir().map_err(error_json)?;
            REGISTRY.unload_kind(entry.kind);
            if let Err(err) = catalog::install(&entry, &dir) {
                let _ = reload_drivers();
                return reply::<Vec<drivers::DriverInfo>>(Err(err));
            }
            reply(reload_drivers())
        })
        .await
    }

    pub async fn uninstall(id: String) -> Result<String, String> {
        off_thread(move || {
            let dir = drivers::drivers_dir().map_err(error_json)?;
            if drivers::is_safe_id(&id) {
                if let Ok(manifest) = drivers::read_manifest(&dir.join(&id)) {
                    REGISTRY.unload_kind(manifest.kind);
                }
            }
            if let Err(err) = drivers::uninstall_from(&id, &dir) {
                let _ = reload_drivers();
                return reply::<Vec<drivers::DriverInfo>>(Err(err));
            }
            vault::delete_driver_state(&id).map_err(error_json)?;
            reply(reload_drivers())
        })
        .await
    }
}

#[module]
pub struct Extensions;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExtCatalogEntryOut {
    #[serde(flatten)]
    entry: extensions::ExtCatalogEntry,
    available: bool,
}

#[module]
impl Extensions {
    pub fn directory() -> String {
        extensions::extensions_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    pub async fn list() -> Result<String, String> {
        off_thread(|| reply(extensions::installed())).await
    }

    pub async fn set_enabled(id: String, enabled: bool) -> Result<String, String> {
        off_thread(move || {
            let mut state = vault::extension_states().map_err(error_json)?.remove(&id).unwrap_or_default();
            state.enabled = enabled;
            vault::set_extension_state(&id, &state).map_err(error_json)?;
            reply(extensions::installed())
        })
        .await
    }

    pub async fn save_settings(id: String, settings: String) -> Result<String, String> {
        off_thread(move || {
            let values: std::collections::BTreeMap<String, String> = parse("extension settings", &settings)?;
            let mut state = vault::extension_states().map_err(error_json)?.remove(&id).unwrap_or_default();
            state.settings = values;
            vault::set_extension_state(&id, &state).map_err(error_json)?;
            reply(extensions::installed())
        })
        .await
    }

    pub async fn install(source: String) -> Result<String, String> {
        let picked = if source.trim().is_empty() {
            match pick_one(OpenDialog::folders().button_label("安装此扩展目录")).await? {
                Some(path) => path,
                None => return Ok("null".into()),
            }
        } else {
            PathBuf::from(drivers::expand_home(source.trim()))
        };
        off_thread(move || {
            extensions::install_into(&picked, &extensions::extensions_dir().map_err(error_json)?).map_err(error_json)?;
            reply(extensions::installed())
        })
        .await
    }

    pub async fn catalog(refresh: bool) -> Result<String, String> {
        off_thread(move || {
            if refresh {
                extensions::refresh_catalog();
            }
            let entries: Vec<_> = extensions::catalog_entries()
                .into_iter()
                .map(|entry| ExtCatalogEntryOut { available: entry.package().is_some(), entry })
                .collect();
            reply(Ok::<_, DatabaseError>(entries))
        })
        .await
    }

    pub async fn install_from_catalog(id: String) -> Result<String, String> {
        off_thread(move || {
            extensions::install_from_catalog(&id, &extensions::extensions_dir().map_err(error_json)?).map_err(error_json)?;
            reply(extensions::installed())
        })
        .await
    }

    pub async fn uninstall(id: String) -> Result<String, String> {
        off_thread(move || {
            extensions::uninstall_from(&id, &extensions::extensions_dir().map_err(error_json)?).map_err(error_json)?;
            vault::delete_extension_state(&id).map_err(error_json)?;
            reply(extensions::installed())
        })
        .await
    }

    pub async fn invoke(id: String, request: String) -> Result<String, String> {
        off_thread(move || extensions::invoke(&id, &request).map_err(error_json)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_reports_versions_and_drivers() {
        let health: serde_json::Value = serde_json::from_str(&health_json()).unwrap();
        assert_eq!(health["status"], "ok");
        assert_eq!(health["driverApiVersion"], docklet_driver_api::API_VERSION);
        assert!(health["drivers"].is_array());
    }

    #[test]
    fn bad_config_json_becomes_a_database_error() {
        let error = parse::<ConnectionConfig>("connection config", "{}").unwrap_err();
        let error: DatabaseError = serde_json::from_str(&error).unwrap();
        assert!(matches!(error, DatabaseError::InvalidConfig { .. }));
    }

    #[cfg(unix)]
    #[test]
    fn write_backup_file_tightens_existing_file_permissions_to_0600() {
        use std::os::unix::fs::PermissionsExt;
        let path = std::env::temp_dir().join(format!("docklet-backup-perm-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&path);
        std::fs::write(&path, "old").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();

        write_backup_file(&path, "{\"encrypted\":true}", true).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let _ = std::fs::remove_file(&path);
    }
}

#[cfg(test)]
mod property_tests {
    use super::*;
    use std::collections::HashSet;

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
        fn range(&mut self, max: usize) -> usize {
            (self.next() as usize) % max
        }
        fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
            &items[self.range(items.len())]
        }
    }

    #[test]
    fn prop_csv_export_import_round_trip() {
        let mut rng = Rng(0xDEAD_BEEF_1001);
        let pieces = ["abc", "a,b", "a;b", "a\tb", "a\"b", "line1\nline2", "中文", "", "123.45", "  pad  "];
        let dir = std::env::temp_dir().join(format!("docklet-prop-csv-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);

        for trial in 0..40 {
            let ncols = 2 + rng.range(5);
            let nrows = 1 + rng.range(12);
            let cols: Vec<String> = (0..ncols).map(|c| format!("C{c}")).collect();
            let mut expected: Vec<Vec<Option<String>>> = Vec::with_capacity(nrows);
            let mut export_rows: Vec<Vec<serde_json::Value>> = Vec::with_capacity(nrows);
            for _ in 0..nrows {
                let mut erow = Vec::with_capacity(ncols);
                let mut jrow = Vec::with_capacity(ncols);
                for _ in 0..ncols {
                    if rng.range(5) == 0 {
                        erow.push(None);
                        jrow.push(serde_json::Value::Null);
                    } else {
                        let mut s = String::new();
                        for _ in 0..=rng.range(2) {
                            s.push_str(rng.pick(&pieces));
                        }
                        if s.is_empty() {
                            erow.push(None);
                        } else {
                            erow.push(Some(s.clone()));
                        }
                        jrow.push(serde_json::Value::String(s));
                    }
                }
                // `imports::read_csv` intentionally drops completely blank rows.
                if erow.iter().any(Option::is_some) {
                    expected.push(erow);
                }
                export_rows.push(jrow);
            }

            let path = dir.join(format!("t_{trial}.csv"));
            let exp = files::Export { columns: cols.clone(), rows: export_rows };
            files::write_export("csv", &exp, &path).expect("write csv");
            let opened = imports::open(&path, "").expect("open csv");
            assert_eq!(opened.column_count, ncols, "trial {trial} column count");
            assert_eq!(opened.row_count, expected.len() + 1, "trial {trial} row count");
            let imported_json = imports::rows_json(&opened.id, 1, expected.len()).expect("read rows");
            imports::close(&opened.id);
            let imported: Vec<Vec<Option<String>>> = serde_json::from_str(&imported_json).unwrap();
            assert_eq!(imported, expected, "trial {trial} CSV round-trip mismatch");
            let _ = std::fs::remove_file(&path);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prop_excel_sheet_name_invariants() {
        let mut rng = Rng(0xDEAD_BEEF_2002);
        let frags = ["history", "History", "HISTORY", "'", "a/b", "c\\d", "e?f", "g*h", "[i]", ":j", "超长中文表名", "TBL_"];
        let mut taken = HashSet::new();
        let mut seen_lower = HashSet::new();
        for _ in 0..250 {
            let mut raw = String::new();
            for _ in 0..=rng.range(5) {
                raw.push_str(rng.pick(&frags));
            }
            let out = files::sheet_name(&raw, &mut taken);
            assert!(!out.is_empty() && out.chars().count() <= 31, "invalid len: {out:?}");
            assert!(!out.starts_with('\'') && !out.ends_with('\''), "quote edge: {out:?}");
            assert!(!out.eq_ignore_ascii_case("history"), "reserved History: {out:?}");
            for ch in ['\\', '/', '?', '*', '[', ']', ':'] {
                assert!(!out.contains(ch), "forbidden char {ch} in {out:?}");
            }
            assert!(seen_lower.insert(out.to_ascii_lowercase()), "duplicate sheet: {out:?}");
        }
    }

    #[test]
    fn prop_semver_strict_weak_ordering() {
        let mut rng = Rng(0xDEAD_BEEF_3003);
        let pres = ["", "-alpha.1", "-alpha.2", "-beta.1", "-rc.1", "-rc.10"];
        let builds = ["", "+build.1", "+abc"];
        let make_ver = |r: &mut Rng| -> String {
            let pfx = if r.range(2) == 0 { "v" } else { "" };
            format!("{pfx}{}.{}.{}{}{}", r.range(3), r.range(4), r.range(5), r.pick(&pres), r.pick(&builds))
        };
        for _ in 0..200 {
            let a = make_ver(&mut rng);
            let b = make_ver(&mut rng);
            let c = make_ver(&mut rng);
            // Irreflexivity
            assert!(!vault::semver_newer(&a, &a), "irreflexive failed for {a}");
            // Asymmetry
            if vault::semver_newer(&a, &b) {
                assert!(!vault::semver_newer(&b, &a), "asymmetry failed for {a} vs {b}");
            }
            // Transitivity
            if vault::semver_newer(&a, &b) && vault::semver_newer(&b, &c) {
                assert!(vault::semver_newer(&a, &c), "transitivity failed for {a} > {b} > {c}");
            }
        }
        // Release always beats prerelease of same core; build metadata is ignored
        assert!(vault::semver_newer("1.2.3", "1.2.3-rc.9"));
        assert!(!vault::semver_newer("1.2.3-rc.9", "1.2.3"));
        assert!(!vault::semver_newer("1.2.3+b2", "1.2.3+b1"));
    }

    #[test]
    fn prop_password_redaction_resists_comment_obfuscation() {
        let mut rng = Rng(0xDEAD_BEEF_4004);
        let ws = [" ", "\n", " /*c*/ ", " -- line\n ", "\t/*a*//*b*/"];
        for _ in 0..150 {
            let s1 = rng.pick(&ws);
            let s2 = rng.pick(&ws);
            let cases = [
                format!("ALTER USER bob{s1}IDENTIFIED{s2}BY secret123"),
                format!("ALTER ROLE bob{s1}WITH{s2}PASSWORD 'secret'"),
                format!("CREATE USER bob{s1}ENCRYPTED{s2}PASSWORD 'secret'"),
                format!("SET{s1}PASSWORD{s2}FOR 'bob'@'%' = 'secret'"),
            ];
            for sql in &cases {
                assert!(history::sets_password(sql), "missed password SQL: {sql}");
            }
            let safe = format!("SELECT 'IDENTIFIED BY secret', 'WITH PASSWORD ''x''' FROM dual{s1}WHERE col = 1");
            assert!(!history::sets_password(&safe), "false positive on: {safe}");
        }
    }

    #[test]
    fn prop_tunnel_endpoint_rejects_ssh_option_injection_and_brackets_ipv6() {
        let mut rng = Rng(0xDEAD_BEEF_5005);
        let bad_hosts = ["-oProxyCommand=id", "-Jevil", "host name", "host\n-o", "a@b", "", "   "];
        let bad_users = ["-oPermitLocalCommand=yes", "u s", "u\t", "u@h", ""];
        for _ in 0..100 {
            let bad_h = vault::SshTunnelConfig {
                enabled: true,
                host: (*rng.pick(&bad_hosts)).into(),
                port: 22,
                user: "ubuntu".into(),
                auth: "key".into(),
                ..Default::default()
            };
            assert!(tunnel::validate_tunnel_endpoint(&bad_h).is_err(), "accepted bad host: {}", bad_h.host);
            let bad_u = vault::SshTunnelConfig {
                enabled: true,
                host: "bastion.example.com".into(),
                port: 22,
                user: (*rng.pick(&bad_users)).into(),
                auth: "key".into(),
                ..Default::default()
            };
            assert!(tunnel::validate_tunnel_endpoint(&bad_u).is_err(), "accepted bad user: {}", bad_u.user);
        }
        assert_eq!(tunnel::format_forward_spec(12345, "::1", 5432), "127.0.0.1:12345:[::1]:5432");
        assert_eq!(tunnel::format_forward_spec(12345, "10.0.0.5", 1521), "127.0.0.1:12345:10.0.0.5:1521");
    }

    #[test]
    fn prop_updater_sha256_and_path_containment() {
        let mut rng = Rng(0xDEAD_BEEF_6006);
        let noise = ["", "   ", "# generated checksums", "# another comment", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  other.dmg"];
        let target_hash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        for _ in 0..100 {
            let mut lines: Vec<String> = (0..rng.range(6)).map(|_| (*rng.pick(&noise)).into()).collect();
            let pos = rng.range(lines.len() + 1);
            lines.insert(pos, format!("{target_hash}  Docklet.dmg"));
            let sep = if rng.range(2) == 0 { "\r\n" } else { "\n" };
            let text = lines.join(sep);
            assert_eq!(updater::parse_sha256_sums(&text, "Docklet.dmg").as_deref(), Some(target_hash));
        }

        let dir = std::env::temp_dir().join(format!("docklet-prop-upd-{}", std::process::id()));
        let updates = dir.join("updates");
        let _ = std::fs::create_dir_all(&updates);
        let outside = dir.join("evil.sh");
        let _ = std::fs::write(&outside, "#!/bin/sh\n");
        let traversal = updates.join("../evil.sh");
        assert!(updater::validated_installer_path(outside.to_str().unwrap(), &updates).is_err());
        assert!(updater::validated_installer_path(traversal.to_str().unwrap(), &updates).is_err());
        let inside = updates.join("Docklet.dmg");
        let _ = std::fs::write(&inside, b"dmg");
        assert!(updater::validated_installer_path(inside.to_str().unwrap(), &updates).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prop_results_slice_bounds_never_panic() {
        let _g = results::TEST_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let mut rng = Rng(0xDEAD_BEEF_7007);
        let qid = "prop-q-bounds";
        let rows: Vec<docklet_driver_api::QueryRow> = (0..25)
            .map(|i| docklet_driver_api::QueryRow(vec![docklet_driver_api::Value::Int(i)]))
            .collect();
        let qr = docklet_driver_api::QueryResult {
            query_id: docklet_driver_api::QueryId(qid.into()),
            columns: vec![docklet_driver_api::QueryColumn { name: "N".into(), data_type: "INT".into() }],
            rows,
            rows_affected: None,
            truncated: false,
            elapsed_ms: 1,
            in_transaction: false,
        };
        let _ = results::page(qr, 5);
        for _ in 0..200 {
            let s = if rng.range(8) == 0 { usize::MAX } else { rng.range(60) };
            let e = if rng.range(8) == 0 { usize::MAX } else { rng.range(60) };
            let json = results::rows_json(qid, s, e).expect("query kept");
            let parsed: Vec<Vec<serde_json::Value>> = serde_json::from_str(&json).unwrap();
            let cs = s.min(25);
            let ce = e.min(25).max(cs);
            assert_eq!(parsed.len(), ce - cs);
        }
        results::release(qid);
    }

    #[test]
    fn test_connection_reuses_saved_db_and_ssh_passwords_when_omitted() {
        let _g = vault::TEST_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("docklet-test-conn-secrets-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // SAFETY: serialized by `vault::TEST_GUARD`.
        unsafe { std::env::set_var("DOCKLET_DATA_DIR", &dir) };

        vault::set_password("conn-1", &Secret::new("saved-db-pw")).unwrap();
        vault::set_password("ssh:conn-1", &Secret::new("saved-ssh-pw")).unwrap();

        // Blank password while editing reuses saved DB & SSH secrets.
        let (db, ssh) = resolve_test_secrets(DatabaseKind::Mysql, None, true, None, Some("conn-1")).unwrap();
        assert_eq!(db.as_ref().map(Secret::expose), Some("saved-db-pw"));
        assert_eq!(ssh.as_ref().map(Secret::expose), Some("saved-ssh-pw"));

        // Explicit typed password overrides saved secret.
        let (db, ssh) = resolve_test_secrets(
            DatabaseKind::Mysql,
            Some("typed-db-pw".into()),
            true,
            Some("typed-ssh-pw".into()),
            Some("conn-1"),
        )
        .unwrap();
        assert_eq!(db.as_ref().map(Secret::expose), Some("typed-db-pw"));
        assert_eq!(ssh.as_ref().map(Secret::expose), Some("typed-ssh-pw"));

        // SQLite never loads DB password; disabled tunnel never loads SSH password.
        let (db, ssh) = resolve_test_secrets(DatabaseKind::Sqlite, None, false, None, Some("conn-1")).unwrap();
        assert!(db.is_none());
        assert!(ssh.is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
