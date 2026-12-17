//! Persistent encrypted local store (`docklet.db` + `docklet.key`) shared across
//! macOS, Windows and Linux (no platform-specific keychain).
//!
//! Uses a single persistent SQLite connection (WAL + `secure_delete = ON`),
//! reopening automatically if `$DOCKLET_DATA_DIR` changes (e.g. in tests).

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use docklet_driver_api::{ConnectionConfig, DatabaseError, Secret};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

struct VaultConn {
    dir: PathBuf,
    db: Connection,
}

static VAULT: LazyLock<Mutex<Option<VaultConn>>> = LazyLock::new(|| Mutex::new(None));

#[cfg(test)]
pub(crate) static TEST_GUARD: Mutex<()> = Mutex::new(());

/// Optional network tunnel config (SSH bastion or Cloudflare Access TCP).
/// Secrets (SSH password/passphrase or Cloudflare Service Token secret) are stored under `ssh:<id>`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshTunnelConfig {
    #[serde(default)]
    pub enabled: bool,
    /// `"ssh"` (default for backward compatibility) or `"cloudflared"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub user: String,
    /// `"key"` or `"password"` (for SSH).
    #[serde(default)]
    pub auth: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_path: Option<String>,
    /// Cloudflare Access TCP hostname (e.g. `redis.sliverkeigo.fun`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cf_hostname: Option<String>,
    /// Optional Cloudflare Access Service Token ID (`CF-Access-Client-Id`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cf_service_token_id: Option<String>,
    /// Optional custom path to the `cloudflared` executable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cf_bin_path: Option<String>,
}

impl SshTunnelConfig {
    pub fn is_cloudflared(&self) -> bool {
        self.kind.as_deref().is_some_and(|k| k.eq_ignore_ascii_case("cloudflared"))
    }
}

/// A saved connection as TSX sees it: never with its password.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavedConnection {
    pub id: String,
    pub name: String,
    pub config: ConnectionConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schemas: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tunnel: Option<SshTunnelConfig>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    environment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    read_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tunnel: Option<SshTunnelConfig>,
}

fn zeroize_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        // SAFETY: `b` is a valid, aligned, exclusively borrowed byte.
        unsafe { std::ptr::write_volatile(b, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

fn zeroize_string(s: &mut String) {
    // SAFETY: writing ASCII NUL bytes (`0x00`) preserves valid UTF-8.
    unsafe { zeroize_bytes(s.as_bytes_mut()) };
    s.clear();
}

struct KeyMaterial([u8; 32]);

impl Drop for KeyMaterial {
    fn drop(&mut self) {
        zeroize_bytes(&mut self.0);
    }
}

pub(crate) fn internal(message: impl Into<String>) -> DatabaseError {
    DatabaseError::Internal { message: message.into() }
}

pub(crate) fn storage(error: rusqlite::Error) -> DatabaseError {
    internal(format!("docklet.db: {error}"))
}

pub(crate) fn hex_sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Semver comparison (`1.0.0 > 1.0.0-beta.1`, strips leading `v` and `+build` metadata).
pub(crate) fn semver_newer(a: &str, b: &str) -> bool {
    fn parse(raw: &str) -> (Vec<u64>, Option<&str>) {
        let s = raw.trim().trim_start_matches(['v', 'V']);
        let s = s.split('+').next().unwrap_or(s);
        let (core, pre) = match s.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (s, None),
        };
        let nums = core
            .split('.')
            .map(|p| p.trim().parse::<u64>().unwrap_or(0))
            .collect();
        (nums, pre)
    }
    let (an, ap) = parse(a);
    let (bn, bp) = parse(b);
    for i in 0..an.len().max(bn.len()) {
        let (x, y) = (an.get(i).copied().unwrap_or(0), bn.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    match (ap, bp) {
        (None, Some(_)) => true,  // Release beats prerelease of same core
        (Some(_), None) | (None, None) => false,
        (Some(pa), Some(pb)) => {
            let (ia, ib): (Vec<_>, Vec<_>) = (pa.split('.').collect(), pb.split('.').collect());
            for i in 0..ia.len().max(ib.len()) {
                match (ia.get(i), ib.get(i)) {
                    (Some(x), Some(y)) if x != y => {
                        return match (x.parse::<u64>(), y.parse::<u64>()) {
                            (Ok(nx), Ok(ny)) => nx > ny,
                            (Ok(_), Err(_)) => false,
                            (Err(_), Ok(_)) => true,
                            (Err(_), Err(_)) => x > y,
                        };
                    }
                    (Some(_), None) => return true,
                    (None, Some(_)) => return false,
                    _ => {}
                }
            }
            false
        }
    }
}

pub(crate) fn data_dir() -> Result<PathBuf, DatabaseError> {
    let var = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    if let Some(dir) = var("DOCKLET_DATA_DIR") {
        return Ok(dir);
    }
    if cfg!(target_os = "macos") {
        Ok(var("HOME").ok_or_else(|| internal("HOME is not set"))?.join("Library/Application Support/Docklet"))
    } else if cfg!(windows) {
        Ok(var("APPDATA").ok_or_else(|| internal("APPDATA is not set"))?.join("Docklet"))
    } else if let Some(xdg) = var("XDG_DATA_HOME") {
        Ok(xdg.join("docklet"))
    } else {
        Ok(var("HOME").ok_or_else(|| internal("HOME is not set"))?.join(".local/share/docklet"))
    }
}

fn open_connection(dir: &Path) -> Result<Connection, DatabaseError> {
    fs::create_dir_all(dir)
        .map_err(|e| internal(format!("cannot create {}: {e}", dir.display())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let path = dir.join("docklet.db");
    if !path.exists() {
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .open(&path)
            .map_err(|e| internal(format!("cannot create {}: {e}", path.display())))?;
    }
    let db = Connection::open(&path).map_err(storage)?;
    db.busy_timeout(std::time::Duration::from_secs(5)).map_err(storage)?;
    db.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA secure_delete = ON;
         CREATE TABLE IF NOT EXISTS connections (
             id TEXT PRIMARY KEY,
             position INTEGER NOT NULL,
             name TEXT NOT NULL,
             config TEXT NOT NULL,
             schemas TEXT
         );
         CREATE TABLE IF NOT EXISTS passwords (
             connection_id TEXT PRIMARY KEY,
             password TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS secrets (
             connection_id TEXT PRIMARY KEY,
             nonce BLOB NOT NULL,
             ciphertext BLOB NOT NULL
         );
         CREATE TABLE IF NOT EXISTS drivers (
             id TEXT PRIMARY KEY,
             enabled INTEGER NOT NULL,
             settings TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS extensions (
             id TEXT PRIMARY KEY,
             enabled INTEGER NOT NULL,
             settings TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS preferences (
             key TEXT PRIMARY KEY,
             value TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS history (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             connection_id TEXT NOT NULL,
             sql TEXT NOT NULL,
             ran_at INTEGER NOT NULL,
             ms INTEGER NOT NULL,
             rows INTEGER,
             error TEXT
         );
         CREATE TABLE IF NOT EXISTS snippets (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             title TEXT NOT NULL,
             dialect TEXT NOT NULL DEFAULT 'all',
             sql TEXT NOT NULL,
             updated_at INTEGER NOT NULL
         );",
    )
    .map_err(storage)?;
    let _ = db.execute("ALTER TABLE connections ADD COLUMN meta TEXT", []);
    import_json(&db, dir)?;
    encrypt_plaintext(&db, dir)?;
    Ok(db)
}

/// Runs `work` against the single persistent vault SQLite connection.
/// Automatically reopens if `$DOCKLET_DATA_DIR` changed or the DB file was removed.
pub(crate) fn with_db<T>(work: impl FnOnce(&Connection, &Path) -> Result<T, DatabaseError>) -> Result<T, DatabaseError> {
    let dir = data_dir()?;
    let mut guard = VAULT.lock().unwrap_or_else(|e| e.into_inner());
    let reuse = guard
        .as_ref()
        .is_some_and(|v| v.dir == dir && dir.join("docklet.db").exists());
    if !reuse {
        *guard = None;
        let db = open_connection(&dir)?;
        *guard = Some(VaultConn { dir: dir.clone(), db });
    }
    let conn = guard.as_ref().expect("vault initialized");
    work(&conn.db, &conn.dir)
}

const KEY_FILE: &str = "docklet.key";

/// Publishes a newly written temp key file at `path` without overwriting a concurrent creator.
/// Returns `true` if this call won the race via `hard_link`.
fn publish_key_file(tmp: &Path, path: &Path) -> bool {
    match fs::hard_link(tmp, path) {
        Ok(()) => {
            let _ = fs::remove_file(tmp);
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(tmp);
            false
        }
        Err(_) => {
            // Fall back to rename only when `hard_link` is unsupported on the filesystem.
            let _ = fs::rename(tmp, path);
            let _ = fs::remove_file(tmp);
            false
        }
    }
}

/// Reads or atomically creates the 32-byte owner-only AES-256-GCM key (race-free).
fn key(dir: &Path) -> Result<KeyMaterial, DatabaseError> {
    let path = dir.join(KEY_FILE);
    match fs::read(&path) {
        Ok(mut bytes) if bytes.len() == 32 => {
            let mut raw = [0u8; 32];
            raw.copy_from_slice(&bytes);
            zeroize_bytes(&mut bytes);
            return Ok(KeyMaterial(raw));
        }
        Ok(mut bytes) => {
            zeroize_bytes(&mut bytes);
            return Err(internal(format!("{} is damaged: the saved passwords cannot be read", path.display())));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(internal(format!("cannot read {}: {e}", path.display()))),
    }
    let mut bytes = KeyMaterial([0u8; 32]);
    let mut suffix = [0u8; 6];
    getrandom::fill(&mut bytes.0).map_err(|e| internal(format!("no randomness for a key: {e}")))?;
    let _ = getrandom::fill(&mut suffix);
    let tmp = dir.join(format!(
        ".{KEY_FILE}.{}",
        suffix.iter().map(|b| format!("{b:02x}")).collect::<String>()
    ));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let write_res = options.open(&tmp).and_then(|mut f| {
        f.write_all(&bytes.0)?;
        f.sync_all()
    });
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(internal(format!("cannot create {}: {e}", path.display())));
    }
    if publish_key_file(&tmp, &path) {
        return Ok(bytes);
    }
    drop(bytes);
    let mut final_bytes = fs::read(&path)
        .map_err(|e| internal(format!("cannot read {}: {e}", path.display())))?;
    if final_bytes.len() != 32 {
        zeroize_bytes(&mut final_bytes);
        return Err(internal(format!("{} is damaged: the saved passwords cannot be read", path.display())));
    }
    let mut raw = [0u8; 32];
    raw.copy_from_slice(&final_bytes);
    zeroize_bytes(&mut final_bytes);
    Ok(KeyMaterial(raw))
}

fn encrypt_with_key(key_mat: &KeyMaterial, password: &str) -> Result<(Vec<u8>, Vec<u8>), DatabaseError> {
    use aes_gcm::aead::{Aead, KeyInit};
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(&key_mat.0).expect("32-byte key");
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|e| internal(format!("no randomness for a nonce: {e}")))?;
    let ciphertext = cipher
        .encrypt(aes_gcm::Nonce::from_slice(&nonce), password.as_bytes())
        .map_err(|_| internal("cannot encrypt the password"))?;
    Ok((nonce.to_vec(), ciphertext))
}

fn encrypt(dir: &Path, password: &str) -> Result<(Vec<u8>, Vec<u8>), DatabaseError> {
    let key_mat = key(dir)?;
    encrypt_with_key(&key_mat, password)
}

fn decrypt(dir: &Path, nonce: &[u8], ciphertext: &[u8]) -> Result<Secret, DatabaseError> {
    use aes_gcm::aead::{Aead, KeyInit};
    let key_mat = key(dir)?;
    let cipher = aes_gcm::Aes256Gcm::new_from_slice(&key_mat.0).expect("32-byte key");
    if nonce.len() != 12 {
        return Err(internal("a saved password is damaged"));
    }
    let plain = cipher
        .decrypt(aes_gcm::Nonce::from_slice(nonce), ciphertext)
        .map_err(|_| internal("a saved password cannot be decrypted (docklet.key was replaced?): enter it again"))?;
    match String::from_utf8(plain) {
        Ok(s) => Ok(Secret::new(s)),
        Err(e) => {
            let mut raw = e.into_bytes();
            zeroize_bytes(&mut raw);
            Err(internal("a saved password is damaged"))
        }
    }
}

fn encrypt_plaintext(db: &Connection, dir: &Path) -> Result<(), DatabaseError> {
    let plain: Vec<(String, String)> = {
        let mut stmt = db.prepare("SELECT connection_id, password FROM passwords").map_err(storage)?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).map_err(storage)?;
        rows.collect::<Result<_, _>>().map_err(storage)?
    };
    if plain.is_empty() {
        return Ok(());
    }
    let tx = db.unchecked_transaction().map_err(storage)?;
    for (id, password) in plain {
        let (nonce, ciphertext) = encrypt(dir, &password)?;
        tx.execute(
            "INSERT INTO secrets (connection_id, nonce, ciphertext) VALUES (?1, ?2, ?3)
             ON CONFLICT(connection_id) DO UPDATE SET nonce = excluded.nonce, ciphertext = excluded.ciphertext",
            params![id, nonce, ciphertext],
        )
        .map_err(storage)?;
    }
    tx.execute("DELETE FROM passwords", []).map_err(storage)?;
    tx.commit().map_err(storage)?;
    // Rewrite file and truncate WAL so migrated plaintext never lingers on disk.
    db.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);").map_err(storage)
}

fn import_json(db: &Connection, dir: &Path) -> Result<(), DatabaseError> {
    let path = dir.join("connections.json");
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(internal(format!("cannot read connections.json: {e}"))),
    };
    let old: Vec<SavedConnection> = serde_json::from_str(&text)
        .map_err(|e| internal(format!("connections.json is unreadable: {e}")))?;
    let empty: i64 = db.query_row("SELECT COUNT(*) FROM connections", [], |r| r.get(0)).map_err(storage)?;
    if empty == 0 {
        write_connections(db, &old)?;
    }
    fs::remove_file(&path).map_err(|e| internal(format!("cannot remove connections.json: {e}")))
}

fn write_connections_in_tx(tx: &rusqlite::Transaction<'_>, connections: &[SavedConnection]) -> Result<(), DatabaseError> {
    tx.execute("DELETE FROM connections", []).map_err(storage)?;
    for (position, connection) in connections.iter().enumerate() {
        let config = serde_json::to_string(&connection.config).expect("config serializes");
        let schemas = connection.schemas.as_ref().map(|s| serde_json::to_string(s).expect("schemas serialize"));
        let meta = if connection.environment.is_some()
            || connection.group.is_some()
            || connection.read_only.is_some()
            || connection.tunnel.is_some()
        {
            Some(
                serde_json::to_string(&ConnectionMeta {
                    environment: connection.environment.clone(),
                    group: connection.group.clone(),
                    read_only: connection.read_only,
                    tunnel: connection.tunnel.clone(),
                })
                .expect("meta serializes"),
            )
        } else {
            None
        };
        tx.execute(
            "INSERT INTO connections (id, position, name, config, schemas, meta) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![connection.id, position as i64, connection.name, config, schemas, meta],
        )
        .map_err(storage)?;
    }
    tx.execute(
        "DELETE FROM secrets WHERE connection_id NOT IN (SELECT id FROM connections) AND connection_id NOT IN (SELECT 'ssh:' || id FROM connections)",
        [],
    )
    .map_err(storage)?;
    Ok(())
}

fn write_connections(db: &Connection, connections: &[SavedConnection]) -> Result<(), DatabaseError> {
    let tx = db.unchecked_transaction().map_err(storage)?;
    write_connections_in_tx(&tx, connections)?;
    tx.commit().map_err(storage)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DriverState {
    pub enabled: bool,
    pub settings: BTreeMap<String, String>,
}

impl Default for DriverState {
    fn default() -> Self {
        Self { enabled: true, settings: Default::default() }
    }
}

pub fn driver_states() -> Result<HashMap<String, DriverState>, DatabaseError> {
    with_db(|db, _| {
        let mut stmt = db.prepare_cached("SELECT id, enabled, settings FROM drivers").map_err(storage)?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?, row.get::<_, String>(2)?)))
            .map_err(storage)?;
        let mut states = HashMap::new();
        for row in rows {
            let (id, enabled, settings) = row.map_err(storage)?;
            states.insert(id, DriverState { enabled, settings: serde_json::from_str(&settings).unwrap_or_default() });
        }
        Ok(states)
    })
}

pub fn set_driver_state(id: &str, state: &DriverState) -> Result<(), DatabaseError> {
    let settings = serde_json::to_string(&state.settings).expect("settings serialize");
    with_db(|db, _| {
        db.prepare_cached(
            "INSERT INTO drivers (id, enabled, settings) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET enabled = ?2, settings = ?3",
        )
        .map_err(storage)?
        .execute(params![id, state.enabled, settings])
        .map(|_| ())
        .map_err(storage)
    })
}

pub fn delete_driver_state(id: &str) -> Result<(), DatabaseError> {
    with_db(|db, _| {
        db.prepare_cached("DELETE FROM drivers WHERE id = ?1")
            .map_err(storage)?
            .execute(params![id])
            .map(|_| ())
            .map_err(storage)
    })
}

pub fn extension_states() -> Result<HashMap<String, DriverState>, DatabaseError> {
    with_db(|db, _| {
        let mut stmt = db.prepare_cached("SELECT id, enabled, settings FROM extensions").map_err(storage)?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?, row.get::<_, String>(2)?)))
            .map_err(storage)?;
        let mut states = HashMap::new();
        for row in rows {
            let (id, enabled, settings) = row.map_err(storage)?;
            states.insert(id, DriverState { enabled, settings: serde_json::from_str(&settings).unwrap_or_default() });
        }
        Ok(states)
    })
}

pub fn set_extension_state(id: &str, state: &DriverState) -> Result<(), DatabaseError> {
    let settings = serde_json::to_string(&state.settings).expect("settings serialize");
    with_db(|db, _| {
        db.prepare_cached(
            "INSERT INTO extensions (id, enabled, settings) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET enabled = ?2, settings = ?3",
        )
        .map_err(storage)?
        .execute(params![id, state.enabled, settings])
        .map(|_| ())
        .map_err(storage)
    })
}

pub fn delete_extension_state(id: &str) -> Result<(), DatabaseError> {
    with_db(|db, _| {
        db.prepare_cached("DELETE FROM extensions WHERE id = ?1")
            .map_err(storage)?
            .execute(params![id])
            .map(|_| ())
            .map_err(storage)
    })
}

/// Point-lookup of a saved connection's SSH tunnel config (avoids loading all connections).
pub fn connection_tunnel(id: &str) -> Result<Option<SshTunnelConfig>, DatabaseError> {
    with_db(|db, _| {
        let meta: Option<Option<String>> = db
            .prepare_cached("SELECT meta FROM connections WHERE id = ?1")
            .map_err(storage)?
            .query_row(params![id], |r| r.get(0))
            .optional()
            .map_err(storage)?;
        Ok(meta
            .flatten()
            .and_then(|s| serde_json::from_str::<ConnectionMeta>(&s).ok())
            .and_then(|m| m.tunnel))
    })
}

fn load_connections_from_db(db: &Connection) -> Result<Vec<SavedConnection>, DatabaseError> {
    let mut stmt = db
        .prepare_cached("SELECT id, name, config, schemas, meta FROM connections ORDER BY position")
        .map_err(storage)?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .map_err(storage)?;
    let mut out = Vec::new();
    for row in rows {
        let (id, name, config, schemas, meta) = row.map_err(storage)?;
        let config = serde_json::from_str(&config)
            .map_err(|e| internal(format!("connection {id} has an unreadable config: {e}")))?;
        let schemas = schemas
            .map(|s| serde_json::from_str(&s))
            .transpose()
            .map_err(|e| internal(format!("connection {id} has unreadable schemas: {e}")))?;
        let meta: ConnectionMeta = meta
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        out.push(SavedConnection {
            id,
            name,
            config,
            schemas,
            environment: meta.environment,
            group: meta.group,
            read_only: meta.read_only,
            tunnel: meta.tunnel,
        });
    }
    Ok(out)
}

pub fn load_connections() -> Result<Vec<SavedConnection>, DatabaseError> {
    with_db(|db, _| load_connections_from_db(db))
}

pub fn save_connections(connections: &[SavedConnection]) -> Result<(), DatabaseError> {
    with_db(|db, _| write_connections(db, connections))
}

pub fn set_password(id: &str, password: &Secret) -> Result<(), DatabaseError> {
    with_db(|db, dir| {
        let (nonce, ciphertext) = encrypt(dir, password.expose())?;
        db.prepare_cached(
            "INSERT INTO secrets (connection_id, nonce, ciphertext) VALUES (?1, ?2, ?3)
             ON CONFLICT(connection_id) DO UPDATE SET nonce = excluded.nonce, ciphertext = excluded.ciphertext",
        )
        .map_err(storage)?
        .execute(params![id, nonce, ciphertext])
        .map(|_| ())
        .map_err(storage)
    })
}

pub fn get_password(id: &str) -> Result<Option<Secret>, DatabaseError> {
    with_db(|db, dir| {
        // Migrate any legacy plaintext entry written by an older version before reading.
        let has_plain: i64 = db
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM passwords LIMIT 1)")
            .map_err(storage)?
            .query_row([], |r| r.get(0))
            .unwrap_or(0);
        if has_plain != 0 {
            encrypt_plaintext(db, dir)?;
        }
        let found = db
            .prepare_cached("SELECT nonce, ciphertext FROM secrets WHERE connection_id = ?1")
            .map_err(storage)?
            .query_row(params![id], |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, Vec<u8>>(1)?)))
            .optional()
            .map_err(storage)?;
        found.map(|(nonce, ciphertext)| decrypt(dir, &nonce, &ciphertext)).transpose()
    })
}

pub fn has_password(id: &str) -> Result<bool, DatabaseError> {
    with_db(|db, _| {
        db.prepare_cached("SELECT EXISTS(SELECT 1 FROM secrets WHERE connection_id = ?1)")
            .map_err(storage)?
            .query_row(params![id], |r| r.get::<_, i64>(0))
            .map(|n| n != 0)
            .map_err(storage)
    })
}

pub fn delete_password(id: &str) -> Result<(), DatabaseError> {
    with_db(|db, _| {
        db.prepare_cached("DELETE FROM secrets WHERE connection_id = ?1")
            .map_err(storage)?
            .execute(params![id])
            .map(|_| ())
            .map_err(storage)
    })
}

pub fn get_preference(key: &str) -> Result<Option<String>, DatabaseError> {
    with_db(|db, _| {
        db.prepare_cached("SELECT value FROM preferences WHERE key = ?1")
            .map_err(storage)?
            .query_row(params![key], |r| r.get(0))
            .optional()
            .map_err(storage)
    })
}

pub fn set_preference(key: &str, value: &str) -> Result<(), DatabaseError> {
    with_db(|db, _| {
        db.prepare_cached(
            "INSERT INTO preferences (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .map_err(storage)?
        .execute(params![key, value])
        .map(|_| ())
        .map_err(storage)
    })
}

const BACKUP_FORMAT: &str = "docklet-connections";
const BACKUP_VERSION: u32 = 1;
const PBKDF2_ITERATIONS: u32 = 210_000;
const MAX_BACKUP_BYTES: u64 = 16 << 20;

fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn decode_hex(s: &str) -> Result<Vec<u8>, DatabaseError> {
    let raw = s.trim();
    if raw.len() % 2 != 0 {
        return Err(internal("备份文件编码格式无效"));
    }
    let bytes = raw.as_bytes();
    let hex_val = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    };
    let mut out = Vec::with_capacity(raw.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let hi = hex_val(pair[0]).ok_or_else(|| internal("备份文件编码格式无效"))?;
        let lo = hex_val(pair[1]).ok_or_else(|| internal("备份文件编码格式无效"))?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

/// Precomputed RFC 2104 HMAC-SHA256 key states (`inner_init` / `outer_init`) so
/// PBKDF2 clones the initial states instead of re-hashing the 64-byte pads each round.
struct HmacSha256Key {
    inner_init: Sha256,
    outer_init: Sha256,
}

impl HmacSha256Key {
    fn new(key: &[u8]) -> Self {
        let mut block = [0u8; 64];
        if key.len() > 64 {
            block[..32].copy_from_slice(&Sha256::digest(key));
        } else {
            block[..key.len()].copy_from_slice(key);
        }
        let mut ipad = [0x36u8; 64];
        let mut opad = [0x5cu8; 64];
        for i in 0..64 {
            ipad[i] ^= block[i];
            opad[i] ^= block[i];
        }
        let inner_init = Sha256::new().chain_update(ipad);
        let outer_init = Sha256::new().chain_update(opad);
        zeroize_bytes(&mut block);
        zeroize_bytes(&mut ipad);
        zeroize_bytes(&mut opad);
        Self { inner_init, outer_init }
    }

    fn mac(&self, data: &[u8]) -> [u8; 32] {
        let mut inner = self.inner_init.clone();
        inner.update(data);
        let inner_hash = inner.finalize();

        let mut outer = self.outer_init.clone();
        outer.update(inner_hash);
        outer.finalize().into()
    }
}

/// RFC 2898 PBKDF2-HMAC-SHA256 deriving a 32-byte AES-256 key (single block, i = 1).
fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let hmac = HmacSha256Key::new(password);
    let mut salt_block = Vec::with_capacity(salt.len() + 4);
    salt_block.extend_from_slice(salt);
    salt_block.extend_from_slice(&1u32.to_be_bytes());
    let mut u = hmac.mac(&salt_block);
    let mut out = u;
    for _ in 1..iterations {
        u = hmac.mac(&u);
        for (o, b) in out.iter_mut().zip(u.iter()) {
            *o ^= *b;
        }
    }
    zeroize_bytes(&mut u);
    out
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupPayload {
    pub(crate) connections: Vec<SavedConnection>,
    #[serde(default)]
    pub(crate) passwords: BTreeMap<String, String>,
}

impl Drop for BackupPayload {
    fn drop(&mut self) {
        for pw in self.passwords.values_mut() {
            zeroize_string(pw);
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackupFile {
    format: String,
    version: u32,
    encrypted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    connections: Option<Vec<SavedConnection>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kdf: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    iterations: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    salt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nonce: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ciphertext: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPreview {
    pub path: String,
    pub name: String,
    pub encrypted: bool,
    pub count: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupImportResult {
    pub imported: usize,
    pub updated: usize,
    pub total: usize,
    pub passwords_restored: usize,
    pub connections: Vec<SavedConnection>,
}

fn encode_backup(
    connections: Vec<SavedConnection>,
    mut passwords: BTreeMap<String, String>,
    include_passwords: bool,
    passphrase: &str,
) -> Result<String, DatabaseError> {
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce, aead::Aead};
    let file = if include_passwords {
        if passphrase.chars().count() < 6 {
            for pw in passwords.values_mut() {
                zeroize_string(pw);
            }
            return Err(internal("加密导出含密码的备份时，口令长度不能少于 6 位"));
        }
        let mut salt = [0u8; 16];
        let mut nonce = [0u8; 12];
        getrandom::fill(&mut salt).map_err(|e| internal(format!("无法生成随机盐：{e}")))?;
        getrandom::fill(&mut nonce).map_err(|e| internal(format!("无法生成随机 Nonce：{e}")))?;
        let key_mat = KeyMaterial(pbkdf2_hmac_sha256(passphrase.as_bytes(), &salt, PBKDF2_ITERATIONS));
        let cipher = Aes256Gcm::new_from_slice(&key_mat.0).expect("32-byte key");
        let payload = BackupPayload { connections, passwords };
        let mut plaintext = serde_json::to_vec(&payload)
            .map_err(|e| internal(format!("序列化备份失败：{e}")))?;
        drop(payload);
        let enc_res = cipher.encrypt(Nonce::from_slice(&nonce), plaintext.as_slice());
        zeroize_bytes(&mut plaintext);
        let ciphertext = enc_res.map_err(|_| internal("加密备份失败"))?;
        BackupFile {
            format: BACKUP_FORMAT.into(),
            version: BACKUP_VERSION,
            encrypted: true,
            connections: None,
            kdf: Some("pbkdf2-hmac-sha256".into()),
            iterations: Some(PBKDF2_ITERATIONS),
            salt: Some(encode_hex(&salt)),
            nonce: Some(encode_hex(&nonce)),
            ciphertext: Some(encode_hex(&ciphertext)),
        }
    } else {
        for pw in passwords.values_mut() {
            zeroize_string(pw);
        }
        BackupFile {
            format: BACKUP_FORMAT.into(),
            version: BACKUP_VERSION,
            encrypted: false,
            connections: Some(connections),
            kdf: None,
            iterations: None,
            salt: None,
            nonce: None,
            ciphertext: None,
        }
    };
    serde_json::to_string_pretty(&file).map_err(|e| internal(format!("序列化备份失败：{e}")))
}

pub(crate) fn parse_backup_file(raw: &str) -> Result<BackupFile, DatabaseError> {
    let file: BackupFile = serde_json::from_str(raw).map_err(|_| internal("所选文件不是有效的 Docklet 连接备份"))?;
    if file.format != BACKUP_FORMAT || file.version != BACKUP_VERSION {
        return Err(internal("不支持的连接备份格式或版本"));
    }
    Ok(file)
}

pub(crate) fn decode_backup(raw: &str, passphrase: &str) -> Result<BackupPayload, DatabaseError> {
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce, aead::Aead};
    let file = parse_backup_file(raw)?;
    if !file.encrypted {
        return Ok(BackupPayload {
            connections: file.connections.unwrap_or_default(),
            passwords: BTreeMap::new(),
        });
    }
    if passphrase.is_empty() {
        return Err(internal("此备份文件已加密，请输入备份口令"));
    }
    if file.kdf.as_deref() != Some("pbkdf2-hmac-sha256") {
        return Err(internal("加密备份使用了不支持的密钥派生算法"));
    }
    let iterations = file.iterations.ok_or_else(|| internal("加密备份缺少迭代次数"))?;
    if !(10_000..=2_000_000).contains(&iterations) {
        return Err(internal("加密备份的密钥派生参数超出安全范围"));
    }
    let salt = decode_hex(file.salt.as_deref().ok_or_else(|| internal("加密备份缺少盐值"))?)?;
    if salt.len() < 16 {
        return Err(internal("加密备份的盐值长度不足"));
    }
    let nonce = decode_hex(file.nonce.as_deref().ok_or_else(|| internal("加密备份缺少 Nonce"))?)?;
    if nonce.len() != 12 {
        return Err(internal("加密备份的 Nonce 长度无效"));
    }
    let ciphertext = decode_hex(file.ciphertext.as_deref().ok_or_else(|| internal("加密备份缺少密文"))?)?;
    let key_mat = KeyMaterial(pbkdf2_hmac_sha256(passphrase.as_bytes(), &salt, iterations));
    let cipher = Aes256Gcm::new_from_slice(&key_mat.0).expect("32-byte key");
    let mut plaintext = cipher
        .decrypt(Nonce::from_slice(&nonce), ciphertext.as_slice())
        .map_err(|_| internal("备份口令不正确或文件已被篡改"))?;
    let decoded = serde_json::from_slice::<BackupPayload>(&plaintext)
        .map_err(|_| internal("解密后的备份内容格式无效"));
    zeroize_bytes(&mut plaintext);
    decoded
}

fn read_backup_text(path: &Path) -> Result<String, DatabaseError> {
    let meta = fs::metadata(path).map_err(|e| internal(format!("无法读取备份文件：{e}")))?;
    if meta.len() > MAX_BACKUP_BYTES {
        return Err(internal("备份文件过大（超过 16 MB 上限）"));
    }
    fs::read_to_string(path).map_err(|e| internal(format!("无法读取备份文件：{e}")))
}

/// Serializes all saved connections (and optionally AES-256-GCM encrypted passwords) as JSON.
pub fn export_backup_json(include_passwords: bool, passphrase: &str) -> Result<(String, usize), DatabaseError> {
    let connections = load_connections()?;
    let count = connections.len();
    let mut passwords = BTreeMap::new();
    if include_passwords {
        for conn in &connections {
            if let Some(secret) = get_password(&conn.id)? {
                passwords.insert(conn.id.clone(), secret.expose().to_owned());
            }
            let ssh_key = format!("ssh:{}", conn.id);
            if let Some(secret) = get_password(&ssh_key)? {
                passwords.insert(ssh_key, secret.expose().to_owned());
            }
        }
    }
    let json = encode_backup(connections, passwords, include_passwords, passphrase)?;
    Ok((json, count))
}

pub fn inspect_backup(path: &Path) -> Result<BackupPreview, DatabaseError> {
    let raw = read_backup_text(path)?;
    let file = parse_backup_file(&raw)?;
    Ok(BackupPreview {
        path: path.to_string_lossy().into_owned(),
        name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        encrypted: file.encrypted,
        count: if file.encrypted { None } else { Some(file.connections.map(|c| c.len()).unwrap_or(0)) },
    })
}

fn import_backup_in_db(
    db: &Connection,
    dir: &Path,
    mut payload: BackupPayload,
    mode: &str,
) -> Result<BackupImportResult, DatabaseError> {
    let incoming = std::mem::take(&mut payload.connections);
    let valid_ids: std::collections::HashSet<&str> = incoming.iter().map(|c| c.id.as_str()).collect();
    let passwords_to_restore: Vec<(&str, &str)> = payload
        .passwords
        .iter()
        .filter_map(|(k, pw)| {
            let base_id = k.strip_prefix("ssh:").unwrap_or(k.as_str());
            valid_ids.contains(base_id).then_some((k.as_str(), pw.as_str()))
        })
        .collect();

    // Load `docklet.key` and encrypt every password upfront so any failure aborts
    // before mutating SQLite; then commit connections + secrets in a single transaction.
    let encrypted_passwords: Vec<(String, Vec<u8>, Vec<u8>)> = if passwords_to_restore.is_empty() {
        Vec::new()
    } else {
        let key_mat = key(dir)?;
        let mut out = Vec::with_capacity(passwords_to_restore.len());
        for (conn_id, pw) in &passwords_to_restore {
            let (nonce, ciphertext) = encrypt_with_key(&key_mat, pw)?;
            out.push(((*conn_id).to_owned(), nonce, ciphertext));
        }
        out
    };
    drop(payload);

    let mut imported = 0usize;
    let mut updated = 0usize;

    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)
        .map_err(storage)?;

    let merged = if mode == "replace" {
        imported = incoming.len();
        incoming
    } else {
        let mut current = load_connections_from_db(&tx)?;
        for item in incoming {
            if let Some(existing) = current.iter_mut().find(|c| c.id == item.id) {
                *existing = item;
                updated += 1;
            } else {
                current.push(item);
                imported += 1;
            }
        }
        current
    };

    write_connections_in_tx(&tx, &merged)?;

    let passwords_restored = encrypted_passwords.len();
    for (conn_id, nonce, ciphertext) in &encrypted_passwords {
        tx.execute(
            "INSERT INTO secrets (connection_id, nonce, ciphertext) VALUES (?1, ?2, ?3)
             ON CONFLICT(connection_id) DO UPDATE SET nonce = excluded.nonce, ciphertext = excluded.ciphertext",
            params![conn_id, nonce, ciphertext],
        )
        .map_err(storage)?;
    }

    tx.commit().map_err(storage)?;

    Ok(BackupImportResult {
        imported,
        updated,
        total: merged.len(),
        passwords_restored,
        connections: merged,
    })
}

pub fn import_backup_file(path: &Path, passphrase: &str, mode: &str) -> Result<BackupImportResult, DatabaseError> {
    let raw = read_backup_text(path)?;
    let payload = decode_backup(&raw, passphrase)?;
    with_db(|db, dir| import_backup_in_db(db, dir, payload, mode))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_connection_holds_no_password_field() {
        let json = r#"{"id":"c1","name":"x","config":{"kind":"oracle","host":"h","port":1521,"serviceName":"orcl","user":"u"},"password":"p"}"#;
        assert!(serde_json::from_str::<SavedConnection>(json).is_err());
    }

    #[test]
    fn semver_ordering_handles_prereleases_and_build_metadata() {
        assert!(semver_newer("1.0.0", "1.0.0-beta.1"));
        assert!(!semver_newer("1.0.0-beta.1", "1.0.0"));
        assert!(semver_newer("1.0.0-beta.10", "1.0.0-beta.2"));
        assert!(semver_newer("1.0.1+build.5", "1.0.0"));
        assert!(!semver_newer("1.0.0+build.9", "1.0.0+build.1"));
        assert!(semver_newer("v0.2.0", "0.1.9"));
    }

    #[test]
    fn pbkdf2_hmac_sha256_matches_rfc6070_vectors() {
        // RFC 7914 / NIST standard PBKDF2-HMAC-SHA256 test vectors (32-byte dkLen).
        assert_eq!(
            encode_hex(&pbkdf2_hmac_sha256(b"password", b"salt", 1)),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        assert_eq!(
            encode_hex(&pbkdf2_hmac_sha256(b"password", b"salt", 2)),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
        assert_eq!(
            encode_hex(&pbkdf2_hmac_sha256(b"password", b"salt", 4096)),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );
        assert_eq!(
            encode_hex(&pbkdf2_hmac_sha256(
                b"passwordPASSWORDpassword",
                b"saltSALTsaltSALTsaltSALTsaltSALTsalt",
                4096
            )),
            "348c89dbcbd32b2f32d814b8116e84cf2b17347ebc1800181c4e2a1fb8dd53e1"
        );
        // Key > 64 bytes exercises HMAC key pre-hashing branch.
        let long_key = b"passwordPASSWORDpassword".repeat(4);
        assert_eq!(
            encode_hex(&pbkdf2_hmac_sha256(&long_key, b"saltSALTsaltSALTsaltSALTsaltSALTsalt", 4096)),
            "15eaf92a9dbcd409c20d8efc38b2804b3b502797892487512d5321fb5fc879c6"
        );
    }

    #[test]
    fn decode_backup_rejects_invalid_kdf_and_short_salt() {
        let conns = vec![connection("c1")];
        let enc = encode_backup(conns, BTreeMap::new(), true, "valid-pass").unwrap();

        // Unsupported KDF or missing KDF rejected.
        let mut bad_kdf: BackupFile = serde_json::from_str(&enc).unwrap();
        bad_kdf.kdf = Some("sha1".into());
        assert!(decode_backup(&serde_json::to_string(&bad_kdf).unwrap(), "valid-pass").is_err());

        let mut missing_kdf: BackupFile = serde_json::from_str(&enc).unwrap();
        missing_kdf.kdf = None;
        assert!(decode_backup(&serde_json::to_string(&missing_kdf).unwrap(), "valid-pass").is_err());

        // Salt shorter than 16 bytes rejected.
        let mut short_salt: BackupFile = serde_json::from_str(&enc).unwrap();
        short_salt.salt = Some(encode_hex(&[0x11u8; 15]));
        assert!(decode_backup(&serde_json::to_string(&short_salt).unwrap(), "valid-pass").is_err());
    }

    #[test]
    fn publish_key_file_preserves_existing_key_on_already_exists() {
        let dir = std::env::temp_dir().join(format!("docklet-key-race-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let key_path = dir.join(KEY_FILE);
        let original = [0xAAu8; 32];
        let racing = [0xBBu8; 32];

        // First publish into missing target wins via hard_link.
        let tmp1 = dir.join(".docklet.key.first");
        fs::write(&tmp1, &original).unwrap();
        assert!(publish_key_file(&tmp1, &key_path));
        assert!(!tmp1.exists());
        assert_eq!(fs::read(&key_path).unwrap(), original);

        // Concurrent creator hitting AlreadyExists MUST NOT overwrite existing key via rename!
        let tmp2 = dir.join(".docklet.key.second");
        fs::write(&tmp2, &racing).unwrap();
        assert!(!publish_key_file(&tmp2, &key_path));
        assert!(!tmp2.exists());
        assert_eq!(fs::read(&key_path).unwrap(), original);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_backup_replace_rolls_back_on_key_or_sql_failure() {
        let dir = std::env::temp_dir().join(format!("docklet-backup-atomic-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let db = open_connection(&dir).unwrap();

        // Seed an existing connection and encrypted secret.
        let existing = vec![connection("existing-1")];
        write_connections(&db, &existing).unwrap();
        let (nonce, ct) = encrypt(&dir, "existing-secret").unwrap();
        db.execute(
            "INSERT INTO secrets (connection_id, nonce, ciphertext) VALUES (?1, ?2, ?3)",
            params!["existing-1", nonce, ct],
        )
        .unwrap();

        // Case 1: Damaged docklet.key causes upfront key(dir) failure -> existing data untouched.
        let saved_key = fs::read(dir.join(KEY_FILE)).unwrap();
        fs::write(dir.join(KEY_FILE), b"corrupted").unwrap();
        let mut pws = BTreeMap::new();
        pws.insert("new-1".into(), "new-secret".into());
        let bad_key_payload = BackupPayload { connections: vec![connection("new-1")], passwords: pws };
        assert!(import_backup_in_db(&db, &dir, bad_key_payload, "replace").is_err());
        assert_eq!(load_connections_from_db(&db).unwrap(), existing);
        fs::write(dir.join(KEY_FILE), &saved_key).unwrap();
        let (n_check, c_check): (Vec<u8>, Vec<u8>) = db
            .query_row("SELECT nonce, ciphertext FROM secrets WHERE connection_id = 'existing-1'", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap();
        assert_eq!(decrypt(&dir, &n_check, &c_check).unwrap().expose(), "existing-secret");

        // Case 2: Mid-transaction SQL failure (duplicate PK) rolls back DELETE + INSERT atomically.
        let mut pws2 = BTreeMap::new();
        pws2.insert("dup".into(), "secret-dup".into());
        let dup_payload = BackupPayload {
            connections: vec![connection("dup"), connection("dup")],
            passwords: pws2,
        };
        assert!(import_backup_in_db(&db, &dir, dup_payload, "replace").is_err());
        assert_eq!(load_connections_from_db(&db).unwrap(), existing);
        let secret_count: i64 = db
            .query_row("SELECT COUNT(*) FROM secrets WHERE connection_id = 'existing-1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(secret_count, 1);

        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn encrypted_and_plain_backup_round_trip_and_reject_tampering() {
        let conns = vec![connection("c1"), connection("c2")];
        let mut pws = BTreeMap::new();
        pws.insert("c1".into(), "top-secret-db".into());
        pws.insert("ssh:c1".into(), "ssh-pass!".into());

        // Plaintext backup never contains passwords.
        let plain = encode_backup(conns.clone(), pws.clone(), false, "").unwrap();
        assert!(!plain.contains("top-secret-db"));
        let decoded_plain = decode_backup(&plain, "").unwrap();
        assert_eq!(decoded_plain.connections, conns);
        assert!(decoded_plain.passwords.is_empty());

        // Short passphrase rejected.
        assert!(encode_backup(conns.clone(), pws.clone(), true, "12345").is_err());

        // Encrypted backup hides plaintext & round-trips with exact passphrase.
        let enc = encode_backup(conns.clone(), pws.clone(), true, "my-strong-pass").unwrap();
        assert!(!enc.contains("top-secret-db"));
        assert!(!enc.contains("c1 name"));
        let decoded = decode_backup(&enc, "my-strong-pass").unwrap();
        assert_eq!(decoded.connections, conns);
        assert_eq!(decoded.passwords, pws);

        // Wrong passphrase or tampered ciphertext rejected cleanly.
        assert!(decode_backup(&enc, "wrong-pass").is_err());
        let mut parsed: BackupFile = serde_json::from_str(&enc).unwrap();
        let mut ct = decode_hex(parsed.ciphertext.as_deref().unwrap()).unwrap();
        ct[0] ^= 0xFF;
        parsed.ciphertext = Some(encode_hex(&ct));
        let tampered = serde_json::to_string(&parsed).unwrap();
        assert!(decode_backup(&tampered, "my-strong-pass").is_err());
    }

    fn connection(id: &str) -> SavedConnection {
        SavedConnection {
            id: id.into(),
            name: format!("{id} name"),
            config: serde_json::from_str(
                r#"{"kind":"oracle","host":"h","port":1521,"serviceName":"orcl","connectBy":"sid","user":"u"}"#,
            )
            .unwrap(),
            schemas: Some(vec!["HR".into()]),
            environment: Some("prod".into()),
            group: Some("核心业务".into()),
            read_only: Some(true),
            tunnel: None,
        }
    }

    // One test owns DOCKLET_DATA_DIR: the steps share the directory in order.
    #[test]
    fn connections_and_passwords_round_trip_through_the_database() {
        let _g = TEST_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("docklet-vault-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("connections.json"),
            serde_json::to_string(&vec![connection("old")]).unwrap(),
        )
        .unwrap();
        // SAFETY: this is the only test that sets the variable.
        unsafe { std::env::set_var("DOCKLET_DATA_DIR", &dir) };
        assert_eq!(load_connections().unwrap(), vec![connection("old")]);
        assert!(!dir.join("connections.json").exists());

        let saved = vec![connection("c2"), connection("c1")];
        save_connections(&saved).unwrap();
        assert_eq!(load_connections().unwrap(), saved);

        assert!(!has_password("c1").unwrap());
        set_password("c1", &Secret::new("first")).unwrap();
        set_password("c1", &Secret::new("second")).unwrap();
        assert_eq!(get_password("c1").unwrap().unwrap().expose(), "second");
        delete_password("c1").unwrap();
        assert!(get_password("c1").unwrap().is_none());

        assert!(get_preference("appearance").unwrap().is_none());
        set_preference("appearance", r#"{"themePreset":"ocean"}"#).unwrap();
        assert_eq!(get_preference("appearance").unwrap().as_deref(), Some(r#"{"themePreset":"ocean"}"#));
        set_preference("appearance", r#"{"themePreset":"warm"}"#).unwrap();
        assert_eq!(get_preference("appearance").unwrap().as_deref(), Some(r#"{"themePreset":"warm"}"#));

        set_password("c2", &Secret::new("p")).unwrap();
        save_connections(&[connection("c1")]).unwrap();
        assert!(!has_password("c2").unwrap());

        // Property: arbitrary UTF-8 passwords never appear in plaintext in docklet.db
        for sample in ["hunter2-secret", "p@ss!#$%^&*()", "密码🔑\n多行", ""] {
            set_password("c1", &Secret::new(sample)).unwrap();
            assert_eq!(get_password("c1").unwrap().unwrap().expose(), sample);
        }
        set_password("c1", &Secret::new("hunter2-secret")).unwrap();
        let file = fs::read(dir.join("docklet.db")).unwrap();
        assert!(!file.windows(14).any(|w| w == b"hunter2-secret"));
        assert_eq!(fs::read(dir.join(KEY_FILE)).unwrap().len(), 32);

        // Plaintext password from an earlier version is encrypted & purged from db + WAL.
        let db = Connection::open(dir.join("docklet.db")).unwrap();
        db.execute("INSERT INTO passwords (connection_id, password) VALUES ('c1', 'old-plain-pw')", []).unwrap();
        drop(db);
        assert_eq!(get_password("c1").unwrap().unwrap().expose(), "old-plain-pw");
        let file = fs::read(dir.join("docklet.db")).unwrap();
        assert!(!file.windows(12).any(|w| w == b"old-plain-pw"));

        // Verify PRAGMA secure_delete stays ON across persistent reuse.
        let sd: i64 = with_db(|db, _| db.query_row("PRAGMA secure_delete", [], |r| r.get(0)).map_err(storage)).unwrap();
        assert_eq!(sd, 1);

        // End-to-end backup export, inspect, and merge/replace import through docklet.db.
        set_password("c1", &Secret::new("db-secret-1")).unwrap();
        set_password("ssh:c1", &Secret::new("ssh-secret-1")).unwrap();
        let (enc_json, exported_n) = export_backup_json(true, "migrate-2026").unwrap();
        assert_eq!(exported_n, 1);
        let backup_path = dir.join("backup.json");
        fs::write(&backup_path, &enc_json).unwrap();
        let preview = inspect_backup(&backup_path).unwrap();
        assert!(preview.encrypted);
        assert_eq!(preview.count, None);

        save_connections(&[connection("c9")]).unwrap();
        assert!(!has_password("c1").unwrap());
        let merged = import_backup_file(&backup_path, "migrate-2026", "merge").unwrap();
        assert_eq!(merged.imported, 1);
        assert_eq!(merged.updated, 0);
        assert_eq!(merged.total, 2);
        assert_eq!(merged.passwords_restored, 2);
        assert_eq!(get_password("c1").unwrap().unwrap().expose(), "db-secret-1");
        assert_eq!(get_password("ssh:c1").unwrap().unwrap().expose(), "ssh-secret-1");

        let replaced = import_backup_file(&backup_path, "migrate-2026", "replace").unwrap();
        assert_eq!(replaced.total, 1);
        assert_eq!(load_connections().unwrap(), vec![connection("c1")]);

        // Replaced key fails cleanly rather than returning garbage.
        fs::write(dir.join(KEY_FILE), [7u8; 32]).unwrap();
        assert!(get_password("c1").is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&dir).unwrap().permissions().mode();
            assert_eq!(dir_mode & 0o777, 0o700);
            let mode = fs::metadata(dir.join("docklet.db")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // Drop cached handle before removing directory.
        *VAULT.lock().unwrap() = None;
        fs::remove_dir_all(dir).unwrap();
    }
}
