//! Docklet's native bridge: the one nshm `App.tsx` talks to for databases.
//!
//! TSX sees a single `Database` module whatever the engine; the database kind
//! travels inside the connection config. Arguments and results cross the
//! boundary as JSON in the shapes `docklet-driver-api` defines (mirrored by
//! `src/types` in the app), and errors reject with a JSON `DatabaseError`.
//! All driver work runs off the UI thread through `blocking`.

mod catalog;
mod drivers;
mod files;
mod history;
mod imports;
mod registry;
mod results;
mod snippets;
mod tunnel;
mod updater;
mod vault;

use std::sync::LazyLock;

use docklet_driver_api::{
    ConnectionConfig, ConnectionId, DatabaseError, QueryId, QueryRequest, Secret,
};
use nsh_core::prelude::*;
use serde::Serialize;

pub use registry::DriverRegistry;

/// Serving the drivers installed and turned on at launch; `Drivers` changes them.
static REGISTRY: LazyLock<DriverRegistry> = LazyLock::new(|| {
    let registry = DriverRegistry::new();
    if let Ok(installed) = drivers::installed() {
        registry.load(&installed);
    }
    registry
});

/// Reads the installed drivers again and serves them as they are now set.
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
        error_json(DatabaseError::InvalidConfig {
            message: format!("{what}: {error}"),
        })
    })
}

/// Runs driver work on a background thread so the UI never waits on the network.
async fn off_thread<F>(work: F) -> Result<String, String>
where
    F: FnOnce() -> Result<String, String> + Send + 'static,
{
    blocking(work).await.map_err(|error| {
        error_json(DatabaseError::Internal {
            message: format!("background task failed: {error}"),
        })
    })?
}

fn reply<T: Serialize>(result: Result<T, DatabaseError>) -> Result<String, String> {
    result
        .map(|value| serde_json::to_string(&value).expect("driver DTO serializes"))
        .map_err(error_json)
}

/// Database access for every engine this build includes. Arguments and results
/// are JSON strings; failures reject with a JSON `DatabaseError` (`{ code, ... }`).
#[module]
pub struct Database;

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

#[module]
impl Database {
    /// `{ status, nativeVersion, driverApiVersion, drivers }` of the native layer.
    pub fn health() -> String {
        health_json()
    }

    /// Opens a connection; `password` is used once and never stored by the bridge.
    /// Optional `tunnel` JSON (`SshTunnelConfig`) and `ssh_password` route through an SSH bastion.
    pub async fn connect(
        config: String,
        password: Option<String>,
        tunnel: Option<String>,
        ssh_password: Option<String>,
    ) -> Result<String, String> {
        off_thread(move || {
            let config: ConnectionConfig = parse("connection config", &config)?;
            let tunnel_cfg: Option<vault::SshTunnelConfig> = tunnel
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|s| parse("ssh tunnel", s))
                .transpose()?;
            let (effective, active_tunnel) = prepare_tunnel(config, tunnel_cfg.as_ref(), ssh_password.map(Secret::new).as_ref())?;
            let result = REGISTRY.connect(effective, password.map(Secret::new));
            match result {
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
        })
        .await
    }

    /// Opens a connection with the password saved for the saved
    /// connection `saved_id`; rejects with `authenticationFailed` when none is saved.
    /// If the saved connection enables an SSH tunnel, it opens automatically using saved credentials.
    pub async fn connect_saved(config: String, saved_id: String) -> Result<String, String> {
        off_thread(move || {
            let config: ConnectionConfig = parse("connection config", &config)?;
            let secret = vault::get_password(&saved_id)
                .map_err(error_json)?
                .ok_or_else(|| error_json(DatabaseError::AuthenticationFailed))?;
            let tunnel_cfg = vault::load_connections()
                .ok()
                .and_then(|list| list.into_iter().find(|c| c.id == saved_id))
                .and_then(|c| c.tunnel);
            let ssh_secret = if tunnel_cfg.as_ref().is_some_and(|t| t.enabled) {
                vault::get_password(&format!("ssh:{saved_id}")).map_err(error_json)?
            } else {
                None
            };
            let (effective, active_tunnel) = prepare_tunnel(config, tunnel_cfg.as_ref(), ssh_secret.as_ref())?;
            let result = REGISTRY.connect(effective, Some(secret));
            match result {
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
        })
        .await
    }

    /// Opens and closes a connection to check the config and credentials.
    pub async fn test_connection(
        config: String,
        password: Option<String>,
        tunnel: Option<String>,
        ssh_password: Option<String>,
    ) -> Result<String, String> {
        off_thread(move || {
            let config: ConnectionConfig = parse("connection config", &config)?;
            let tunnel_cfg: Option<vault::SshTunnelConfig> = tunnel
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|s| parse("ssh tunnel", s))
                .transpose()?;
            let (effective, _active_tunnel) = prepare_tunnel(config, tunnel_cfg.as_ref(), ssh_password.map(Secret::new).as_ref())?;
            reply(REGISTRY.test_connection(effective, password.map(Secret::new)))
        })
        .await
    }

    /// Closes a connection opened by `connect`.
    pub async fn disconnect(connection: String) -> Result<String, String> {
        off_thread(move || {
            let id = ConnectionId(connection);
            let res = REGISTRY.disconnect(&id);
            tunnel::detach(&id);
            reply(res)
        })
        .await
    }

    /// The schemas (Oracle: users owning objects) visible to the connection.
    pub async fn list_schemas(connection: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.list_schemas(&ConnectionId(connection)))).await
    }

    /// The tables of `schema`.
    pub async fn list_tables(connection: String, schema: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.list_tables(&ConnectionId(connection), &schema))).await
    }

    /// The views of `schema`.
    pub async fn list_views(connection: String, schema: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.list_views(&ConnectionId(connection), &schema))).await
    }

    /// The columns of `schema.table`.
    pub async fn describe_table(
        connection: String,
        schema: String,
        table: String,
    ) -> Result<String, String> {
        off_thread(move || {
            reply(REGISTRY.describe_table(&ConnectionId(connection), &schema, &table))
        })
        .await
    }

    /// A table's or view's indexes, constraints, foreign keys both ways,
    /// triggers, comment and statistics (a JSON `TableDetails`).
    pub async fn describe_details(connection: String, schema: String, table: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.describe_details(&ConnectionId(connection), &schema, &table))).await
    }

    /// The database's own DDL of a table or view (a JSON string).
    pub async fn object_ddl(connection: String, schema: String, name: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.object_ddl(&ConnectionId(connection), &schema, &name))).await
    }

    /// The objects of `schema` an export can write (a JSON array of `{ kind, name, references }`).
    pub async fn list_objects(connection: String, schema: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.list_objects(&ConnectionId(connection), &schema))).await
    }

    /// One object's DDL for an export script: `{ ddl, foreignKeys }`.
    pub async fn export_ddl(connection: String, schema: String, kind: String, name: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.export_ddl(&ConnectionId(connection), &schema, &kind, &name))).await
    }

    /// Runs `request` (a JSON `QueryRequest`) on a background thread.
    pub async fn execute_query(connection: String, request: String) -> Result<String, String> {
        off_thread(move || {
            let request: QueryRequest = parse("query request", &request)?;
            reply(REGISTRY.execute_query(&ConnectionId(connection), request))
        })
        .await
    }

    /// Runs `request` like `execute_query`, but hands back only the first
    /// `first_rows` rows and `totalRows`: the rest stay here for `fetch_rows`.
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

    /// Rows `start..end` of a result `execute_paged` kept (a JSON array of rows).
    pub fn fetch_rows(query: String, start: u32, end: u32) -> Result<String, String> {
        match results::rows(&query, start as usize, end as usize) {
            Some(rows) => reply(Ok::<_, DatabaseError>(rows)),
            None => Err(error_json(DatabaseError::Internal {
                message: format!("result {query} is no longer kept: run the query again"),
            })),
        }
    }

    /// Drops a kept result.
    pub fn release_result(query: String) {
        results::release(&query);
    }

    /// Auto-commit on or off for an open connection (off: changes wait for
    /// `commit` or `rollback`). A driver without transactions rejects with
    /// `unsupported`.
    pub async fn set_auto_commit(connection: String, on: bool) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.set_auto_commit(&ConnectionId(connection), on))).await
    }

    /// Commits the connection's open transaction.
    pub async fn commit(connection: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.commit(&ConnectionId(connection)))).await
    }

    /// Rolls back the connection's open transaction.
    pub async fn rollback(connection: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.rollback(&ConnectionId(connection)))).await
    }

    /// Asks the running query `query` to stop.
    pub async fn cancel_query(connection: String, query: String) -> Result<String, String> {
        off_thread(move || reply(REGISTRY.cancel_query(&ConnectionId(connection), &QueryId(query))))
            .await
    }
}

/// The saved connections and their passwords, both in the SQLite file
/// `docklet.db`. Passwords go in and are deleted here; they never come back out.
#[module]
pub struct Vault;

#[module]
impl Vault {
    /// The saved connections, a JSON array of `{ id, name, config }`.
    pub async fn list_connections() -> Result<String, String> {
        off_thread(|| reply(vault::load_connections())).await
    }

    /// Replaces the saved connections with `connections` (the same JSON shape).
    pub async fn save_connections(connections: String) -> Result<String, String> {
        off_thread(move || {
            let connections: Vec<vault::SavedConnection> =
                parse("saved connections", &connections)?;
            reply(vault::save_connections(&connections))
        })
        .await
    }

    /// Saves `password` for the saved connection `id`, replacing any.
    pub async fn set_password(id: String, password: String) -> Result<String, String> {
        off_thread(move || reply(vault::set_password(&id, &Secret::new(password)))).await
    }

    /// Whether a password is saved for `id` (the password itself is not returned).
    pub async fn has_password(id: String) -> Result<String, String> {
        off_thread(move || reply(vault::has_password(&id))).await
    }

    /// Deletes the password saved for `id`; nothing happens when there is none.
    pub async fn delete_password(id: String) -> Result<String, String> {
        off_thread(move || reply(vault::delete_password(&id))).await
    }

    /// Adds a statement run (a JSON `{ connectionId, sql, ranAt, ms, rows?, error? }`) to the history.
    pub async fn add_history(entry: String) -> Result<String, String> {
        off_thread(move || {
            let entry: history::Entry = parse("history entry", &entry)?;
            reply(history::add(&entry))
        })
        .await
    }

    /// The newest `limit` statements run whose SQL contains `search`, newest first.
    pub async fn list_history(search: String, limit: u32) -> Result<String, String> {
        off_thread(move || reply(history::list(&search, limit))).await
    }

    /// Forgets every statement run.
    pub async fn clear_history() -> Result<String, String> {
        off_thread(|| reply(history::clear())).await
    }

    /// Reusable SQL snippets whose title or SQL contains `search`.
    pub async fn list_snippets(search: String) -> Result<String, String> {
        off_thread(move || reply(snippets::list(&search))).await
    }

    /// Creates or updates a SQL snippet (`{ id, title, dialect, sql, updatedAt }`).
    pub async fn save_snippet(snippet: String) -> Result<String, String> {
        off_thread(move || {
            let entry: snippets::Snippet = parse("snippet", &snippet)?;
            reply(snippets::save(&entry))
        })
        .await
    }

    /// Deletes a saved SQL snippet by `id`.
    pub async fn delete_snippet(id: i64) -> Result<String, String> {
        off_thread(move || reply(snippets::delete(id))).await
    }

    /// Reads a saved app preference JSON string by `key`, or `null`.
    pub async fn get_preference(key: String) -> Result<String, String> {
        off_thread(move || reply(vault::get_preference(&key))).await
    }

    /// Saves an app preference JSON string under `key`.
    pub async fn set_preference(key: String, value: String) -> Result<String, String> {
        off_thread(move || reply(vault::set_preference(&key, &value))).await
    }
}

/// Files picked with the system's open and save dialogs. Each call answers
/// `null` when the user cancels the dialog.
#[module]
pub struct Files;

fn sql_filter() -> nsh_core::file_dialog::FileFilter {
    nsh_core::file_dialog::FileFilter::new("SQL 脚本", ["sql"])
}

/// The path the user chose to save to, `None` when cancelled.
async fn save_path(name: String, filter: nsh_core::file_dialog::FileFilter) -> Result<Option<std::path::PathBuf>, String> {
    let dialog = nsh_core::file_dialog::SaveDialog::new().file_name(name).filter(filter);
    nsh_core::element::pick_save_path(dialog)
        .await
        .map_err(|error| error_json(DatabaseError::Internal { message: format!("无法打开保存对话框：{error}") }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedFile {
    path: String,
    name: String,
    text: String,
}

fn file_name(path: &std::path::Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

#[module]
impl Files {
    /// Asks for a SQL script and reads it: `{ path, name, text }`.
    pub async fn open_sql() -> Result<String, String> {
        let dialog = nsh_core::file_dialog::OpenDialog::files().filter(sql_filter());
        let picked = nsh_core::element::pick_paths(dialog)
            .await
            .map_err(|error| error_json(DatabaseError::Internal { message: format!("无法打开文件对话框：{error}") }))?;
        let Some(path) = picked.and_then(|paths| paths.into_iter().next()) else {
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

    /// Reads the script at `path` again: `{ path, name, text }`.
    pub async fn read_sql(path: String) -> Result<String, String> {
        off_thread(move || {
            let path = std::path::PathBuf::from(path);
            reply(files::read_text(&path).map(|text| OpenedFile {
                name: file_name(&path),
                path: path.to_string_lossy().into_owned(),
                text,
            }))
        })
        .await
    }

    /// Writes `text` to `path`, or (with `path` empty) to where the user
    /// chooses, `name` suggested: `{ path, name }`.
    pub async fn save_sql(path: String, name: String, text: String) -> Result<String, String> {
        let path = if path.is_empty() {
            match save_path(name, sql_filter()).await? {
                Some(path) => path,
                None => return Ok("null".into()),
            }
        } else {
            std::path::PathBuf::from(path)
        };
        off_thread(move || {
            reply(files::write_text(&path, &text).map(|()| {
                serde_json::json!({ "path": path.to_string_lossy(), "name": file_name(&path) })
            }))
        })
        .await
    }

    /// Starts an export written as it is read: asks where (`format` `sql`,
    /// `csv`, `xlsx`, `name` suggested; with `folder`, a folder for one CSV
    /// file per table) and gives `{ id, path, name }`, or `null` when cancelled.
    pub async fn begin_export(format: String, name: String, folder: bool) -> Result<String, String> {
        let path = if folder {
            let dialog = nsh_core::file_dialog::OpenDialog::folders().button_label("导出到这里");
            let picked = nsh_core::element::pick_paths(dialog)
                .await
                .map_err(|error| error_json(DatabaseError::Internal { message: format!("无法打开文件对话框：{error}") }))?;
            picked.and_then(|paths| paths.into_iter().next())
        } else {
            let filter = match format.as_str() {
                "sql" => sql_filter(),
                "xlsx" => nsh_core::file_dialog::FileFilter::new("Excel 工作簿", ["xlsx"]),
                _ => nsh_core::file_dialog::FileFilter::new("CSV 文件", ["csv"]),
            };
            save_path(name, filter).await?
        };
        let Some(path) = path else {
            return Ok("null".into());
        };
        off_thread(move || {
            reply(files::begin(&format, path.clone(), folder).map(|id| {
                serde_json::json!({ "id": id, "path": path.to_string_lossy(), "name": file_name(&path) })
            }))
        })
        .await
    }

    /// The next table of an export: `columns` a JSON array of names.
    pub async fn write_part(id: String, name: String, columns: String) -> Result<String, String> {
        off_thread(move || {
            let columns: Vec<String> = parse("columns", &columns)?;
            reply(files::part(&id, &name, &columns))
        })
        .await
    }

    /// Rows of the current table (a JSON array of arrays of text, numbers, `null`).
    pub async fn write_rows(id: String, rows: String) -> Result<String, String> {
        off_thread(move || {
            let rows: Vec<Vec<serde_json::Value>> = parse("rows", &rows)?;
            reply(files::rows(&id, &rows))
        })
        .await
    }

    /// Text of a SQL script export.
    pub async fn write_text(id: String, text: String) -> Result<String, String> {
        off_thread(move || reply(files::text(&id, &text))).await
    }

    /// Completes an export: `{ path, name, files }`.
    pub async fn finish_export(id: String) -> Result<String, String> {
        off_thread(move || reply(files::finish(&id))).await
    }

    /// Stops an export, removing what it wrote.
    pub async fn abort_export(id: String) -> Result<String, String> {
        off_thread(move || {
            files::abort(&id);
            reply(Ok::<_, DatabaseError>(()))
        })
        .await
    }

    /// Asks for a CSV or Excel file to import and reads it (a workbook's first
    /// sheet): `{ id, path, name, sheets, sheet, rowCount, columnCount, preview }`.
    pub async fn open_import() -> Result<String, String> {
        let filter = nsh_core::file_dialog::FileFilter::new("CSV 或 Excel 文件", ["csv", "tsv", "txt", "xlsx", "xlsm", "xls", "ods"]);
        let dialog = nsh_core::file_dialog::OpenDialog::files().filter(filter);
        let picked = nsh_core::element::pick_paths(dialog)
            .await
            .map_err(|error| error_json(DatabaseError::Internal { message: format!("无法打开文件对话框：{error}") }))?;
        let Some(path) = picked.and_then(|paths| paths.into_iter().next()) else {
            return Ok("null".into());
        };
        off_thread(move || reply(imports::open(&path, ""))).await
    }

    /// Reads another sheet of a workbook already picked, as `open_import`.
    pub async fn read_import(path: String, sheet: String) -> Result<String, String> {
        off_thread(move || reply(imports::open(std::path::Path::new(&path), &sheet))).await
    }

    /// Rows `from..from + count` of an opened import file: arrays of text or `null`.
    pub async fn import_rows(id: String, from: u32, count: u32) -> Result<String, String> {
        off_thread(move || reply(imports::rows(&id, from as usize, count as usize))).await
    }

    /// Forgets an opened import file.
    pub async fn close_import(id: String) -> Result<String, String> {
        off_thread(move || {
            imports::close(&id);
            reply(Ok::<_, DatabaseError>(()))
        })
        .await
    }

    /// Writes rows (`{ columns, rows }`) as `format` (`csv` or `xlsx`) to
    /// where the user chooses, `name` suggested: `{ path, name }`.
    pub async fn export_rows(format: String, name: String, data: String) -> Result<String, String> {
        let filter = match format.as_str() {
            "xlsx" => nsh_core::file_dialog::FileFilter::new("Excel 工作簿", ["xlsx"]),
            _ => nsh_core::file_dialog::FileFilter::new("CSV 文件", ["csv"]),
        };
        let Some(path) = save_path(name, filter).await? else {
            return Ok("null".into());
        };
        off_thread(move || {
            let export: files::Export = parse("export", &data)?;
            let written = match format.as_str() {
                "xlsx" => files::xlsx(&export, &path),
                _ => files::write_text(&path, &files::csv(&export)),
            };
            reply(written.map(|()| serde_json::json!({ "path": path.to_string_lossy(), "name": file_name(&path) })))
        })
        .await
    }

    /// Asks for an existing SQLite database file: `{ path, name }`, or `null` when cancelled.
    pub async fn pick_sqlite() -> Result<String, String> {
        let filter = nsh_core::file_dialog::FileFilter::new("SQLite 数据库", ["db", "sqlite", "sqlite3", "s3db"]);
        let dialog = nsh_core::file_dialog::OpenDialog::files().filter(filter);
        let picked = nsh_core::element::pick_paths(dialog)
            .await
            .map_err(|error| error_json(DatabaseError::Internal { message: format!("无法打开文件对话框：{error}") }))?;
        let Some(path) = picked.and_then(|paths| paths.into_iter().next()) else {
            return Ok("null".into());
        };
        reply(Ok::<_, DatabaseError>(serde_json::json!({
            "path": path.to_string_lossy(),
            "name": file_name(&path),
        })))
    }

    /// Asks where to create a new SQLite database file: `{ path, name }`, or `null` when cancelled.
    pub async fn create_sqlite() -> Result<String, String> {
        let filter = nsh_core::file_dialog::FileFilter::new("SQLite 数据库", ["db", "sqlite", "sqlite3"]);
        let Some(path) = save_path("database.db".into(), filter).await? else {
            return Ok("null".into());
        };
        reply(Ok::<_, DatabaseError>(serde_json::json!({
            "path": path.to_string_lossy(),
            "name": file_name(&path),
        })))
    }

    /// Asks for an SSH private key file: `{ path, name }`, or `null` when cancelled.
    pub async fn pick_ssh_key() -> Result<String, String> {
        let dialog = nsh_core::file_dialog::OpenDialog::files();
        let picked = nsh_core::element::pick_paths(dialog)
            .await
            .map_err(|error| error_json(DatabaseError::Internal { message: format!("无法打开文件对话框：{error}") }))?;
        let Some(path) = picked.and_then(|paths| paths.into_iter().next()) else {
            return Ok("null".into());
        };
        reply(Ok::<_, DatabaseError>(serde_json::json!({
            "path": path.to_string_lossy(),
            "name": file_name(&path),
        })))
    }

    /// Saves UTF-8 `text` to a user-chosen path with `filter_label` and `ext` (e.g. `md`, `svg`, `json`).
    pub async fn save_text(name: String, filter_label: String, ext: String, text: String) -> Result<String, String> {
        let filter = nsh_core::file_dialog::FileFilter::new(filter_label, [ext]);
        let Some(path) = save_path(name, filter).await? else {
            return Ok("null".into());
        };
        off_thread(move || {
            reply(files::write_text(&path, &text).map(|()| {
                serde_json::json!({ "path": path.to_string_lossy(), "name": file_name(&path) })
            }))
        })
        .await
    }

    /// Saves raw binary bytes (encoded as base64) to a user-chosen path (e.g. `.png` ER diagram export).
    pub async fn save_binary_base64(name: String, filter_label: String, ext: String, base64_data: String) -> Result<String, String> {
        let filter = nsh_core::file_dialog::FileFilter::new(filter_label, [ext]);
        let Some(path) = save_path(name, filter).await? else {
            return Ok("null".into());
        };
        off_thread(move || {
            let bytes = decode_base64(&base64_data).map_err(|msg| error_json(DatabaseError::Internal { message: msg }))?;
            reply(std::fs::write(&path, &bytes)
                .map_err(|e| DatabaseError::Internal { message: format!("无法写入文件：{e}") })
                .map(|()| serde_json::json!({ "path": path.to_string_lossy(), "name": file_name(&path) })))
        })
        .await
    }
}

/// Minimal dependency-free standard Base64 decoder (avoids adding another crate to binary size).
fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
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

/// Manual in-app updater backed by GitHub Releases.
#[module]
pub struct Updater;

#[module]
impl Updater {
    /// Checks GitHub Releases for a version newer than `current_version`.
    pub async fn check(current_version: String) -> Result<String, String> {
        off_thread(move || reply(updater::check(&current_version))).await
    }

    /// Downloads the release asset and verifies SHA-256 when provided.
    pub async fn download(url: String, file_name: String, sha256: String) -> Result<String, String> {
        off_thread(move || {
            let sum = if sha256.trim().is_empty() { None } else { Some(sha256.as_str()) };
            reply(updater::download(&url, &file_name, sum))
        })
        .await
    }

    /// Current download progress `{ active, received, total }`.
    pub fn progress() -> Result<String, String> {
        reply(Ok::<_, DatabaseError>(updater::progress()))
    }

    /// Opens the downloaded installer (`.dmg` on macOS, reveals `.zip` on Windows).
    pub async fn install(path: String) -> Result<String, String> {
        off_thread(move || reply(updater::open_installer(&path))).await
    }
}

/// The installed drivers: listed, turned on and off, set up, checked,
/// installed from a directory and removed. Every change applies at once.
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
    /// It has a package this machine and this Docklet can run.
    available: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Updated {
    id: String,
    name: String,
    version: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct UpdateReport {
    updated: Vec<Updated>,
    /// Names of drivers with a later release left alone: connections are open.
    busy: Vec<String>,
    failed: Vec<String>,
}

#[module]
impl Drivers {
    /// Where drivers are installed (a directory per driver).
    pub fn directory() -> Result<String, String> {
        drivers::drivers_dir()
            .map(|dir| dir.to_string_lossy().into_owned())
            .map_err(error_json)
    }

    /// The installed drivers, a JSON array of `DriverInfo`.
    pub async fn list() -> Result<String, String> {
        off_thread(|| reply(reload_drivers())).await
    }

    /// Turns the driver `id` on or off; the list after.
    pub async fn set_enabled(id: String, enabled: bool) -> Result<String, String> {
        off_thread(move || {
            let mut state = vault::driver_states().map_err(error_json)?.remove(&id).unwrap_or_default();
            state.enabled = enabled;
            vault::set_driver_state(&id, &state).map_err(error_json)?;
            reply(reload_drivers())
        })
        .await
    }

    /// Replaces the driver's settings (a JSON object of strings by key); its
    /// process restarts with them. The list after.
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

    /// Starts the driver (as it is set now) and asks whether it can work here.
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

    /// Installs the driver in the directory `source` (its `manifest.json` and
    /// executable); the list after.
    pub async fn install(source: String) -> Result<String, String> {
        off_thread(move || {
            let source = std::path::PathBuf::from(drivers::expand_home(source.trim()));
            drivers::install_into(&source, &drivers::drivers_dir().map_err(error_json)?).map_err(error_json)?;
            reply(reload_drivers())
        })
        .await
    }

    /// The drivers Docklet can download, a JSON array of `CatalogEntry`.
    /// Read from GitHub once per launch, and again when `refresh`.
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

    /// Downloads the driver `id` from the catalog and installs it (replacing
    /// an installed one); the list after.
    pub async fn install_from_catalog(id: String) -> Result<String, String> {
        off_thread(move || {
            let entry = catalog::find(&id).ok_or_else(|| error_json(DatabaseError::Internal { message: format!("驱动目录里没有 {id}") }))?;
            catalog::install(&entry, &drivers::drivers_dir().map_err(error_json)?).map_err(error_json)?;
            reply(reload_drivers())
        })
        .await
    }

    /// When no usable driver serves `kind` (and none of it is turned off),
    /// downloads and installs one from the catalog. The installed manifest,
    /// or `null` when nothing was needed or none is available.
    pub async fn ensure(kind: String) -> Result<String, String> {
        off_thread(move || {
            let kind: docklet_driver_api::DatabaseKind = parse("database kind", &format!("\"{kind}\""))?;
            let installed = reload_drivers().map_err(error_json)?;
            if !catalog::needs_driver(kind, &installed) {
                return Ok("null".into());
            }
            let Some(entry) = catalog::for_kind(kind) else { return Ok("null".into()) };
            let manifest = catalog::install(&entry, &drivers::drivers_dir().map_err(error_json)?).map_err(error_json)?;
            reload_drivers().map_err(error_json)?;
            reply(Ok::<_, DatabaseError>(manifest))
        })
        .await
    }

    /// Downloads and installs every later release of an installed, turned-on
    /// driver, asking GitHub anew. A driver with open connections is left for
    /// later (`busy`): replacing its process would drop them.
    pub async fn update_all() -> Result<String, String> {
        off_thread(|| {
            catalog::refresh();
            let installed = reload_drivers().map_err(error_json)?;
            let dir = drivers::drivers_dir().map_err(error_json)?;
            let mut report = UpdateReport::default();
            for entry in catalog::updates(&installed) {
                if REGISTRY.has_connections(entry.kind) {
                    report.busy.push(entry.name);
                    continue;
                }
                match catalog::install(&entry, &dir) {
                    Ok(manifest) => report.updated.push(Updated { id: manifest.id, name: manifest.name, version: manifest.version }),
                    Err(error) => report.failed.push(format!("{}：{error}", entry.name)),
                }
            }
            if !report.updated.is_empty() {
                reload_drivers().map_err(error_json)?;
            }
            reply(Ok::<_, DatabaseError>(report))
        })
        .await
    }

    /// Removes the driver `id` and its settings; the list after.
    pub async fn uninstall(id: String) -> Result<String, String> {
        off_thread(move || {
            drivers::uninstall_from(&id, &drivers::drivers_dir().map_err(error_json)?).map_err(error_json)?;
            vault::delete_driver_state(&id).map_err(error_json)?;
            reply(reload_drivers())
        })
        .await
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
}
