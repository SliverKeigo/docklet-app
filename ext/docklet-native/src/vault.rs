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

/// Optional SSH bastion tunnel config (secrets stored under `ssh:<id>`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshTunnelConfig {
    #[serde(default)]
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub user: String,
    /// `"key"` or `"password"`.
    pub auth: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_path: Option<String>,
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
    read_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tunnel: Option<SshTunnelConfig>,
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

/// Reads or atomically creates the 32-byte owner-only AES-256-GCM key (race-free).
fn key(dir: &Path) -> Result<aes_gcm::Key<aes_gcm::Aes256Gcm>, DatabaseError> {
    let path = dir.join(KEY_FILE);
    match fs::read(&path) {
        Ok(bytes) if bytes.len() == 32 => return Ok(*aes_gcm::Key::<aes_gcm::Aes256Gcm>::from_slice(&bytes)),
        Ok(_) => return Err(internal(format!("{} is damaged: the saved passwords cannot be read", path.display()))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(internal(format!("cannot read {}: {e}", path.display()))),
    }
    let mut bytes = [0u8; 32];
    let mut suffix = [0u8; 6];
    getrandom::fill(&mut bytes).map_err(|e| internal(format!("no randomness for a key: {e}")))?;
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
        f.write_all(&bytes)?;
        f.sync_all()
    });
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(internal(format!("cannot create {}: {e}", path.display())));
    }
    // Atomic link avoids clobbering a concurrent creator; fall back to rename if hard_link unsupported.
    if fs::hard_link(&tmp, &path).is_ok() {
        let _ = fs::remove_file(&tmp);
        return Ok(*aes_gcm::Key::<aes_gcm::Aes256Gcm>::from_slice(&bytes));
    }
    let _ = fs::rename(&tmp, &path);
    let _ = fs::remove_file(&tmp);
    let final_bytes = fs::read(&path)
        .map_err(|e| internal(format!("cannot read {}: {e}", path.display())))?;
    if final_bytes.len() != 32 {
        return Err(internal(format!("{} is damaged: the saved passwords cannot be read", path.display())));
    }
    Ok(*aes_gcm::Key::<aes_gcm::Aes256Gcm>::from_slice(&final_bytes))
}

fn encrypt(dir: &Path, password: &str) -> Result<(Vec<u8>, Vec<u8>), DatabaseError> {
    use aes_gcm::aead::{Aead, KeyInit};
    let cipher = aes_gcm::Aes256Gcm::new(&key(dir)?);
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|e| internal(format!("no randomness for a nonce: {e}")))?;
    let ciphertext = cipher
        .encrypt(aes_gcm::Nonce::from_slice(&nonce), password.as_bytes())
        .map_err(|_| internal("cannot encrypt the password"))?;
    Ok((nonce.to_vec(), ciphertext))
}

fn decrypt(dir: &Path, nonce: &[u8], ciphertext: &[u8]) -> Result<Secret, DatabaseError> {
    use aes_gcm::aead::{Aead, KeyInit};
    let cipher = aes_gcm::Aes256Gcm::new(&key(dir)?);
    if nonce.len() != 12 {
        return Err(internal("a saved password is damaged"));
    }
    let plain = cipher
        .decrypt(aes_gcm::Nonce::from_slice(nonce), ciphertext)
        .map_err(|_| internal("a saved password cannot be decrypted (docklet.key was replaced?): enter it again"))?;
    String::from_utf8(plain).map(Secret::new).map_err(|_| internal("a saved password is damaged"))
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

fn write_connections(db: &Connection, connections: &[SavedConnection]) -> Result<(), DatabaseError> {
    let tx = db.unchecked_transaction().map_err(storage)?;
    tx.execute("DELETE FROM connections", []).map_err(storage)?;
    for (position, connection) in connections.iter().enumerate() {
        let config = serde_json::to_string(&connection.config).expect("config serializes");
        let schemas = connection.schemas.as_ref().map(|s| serde_json::to_string(s).expect("schemas serialize"));
        let meta = if connection.environment.is_some() || connection.read_only.is_some() || connection.tunnel.is_some() {
            Some(
                serde_json::to_string(&ConnectionMeta {
                    environment: connection.environment.clone(),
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

pub fn load_connections() -> Result<Vec<SavedConnection>, DatabaseError> {
    with_db(|db, _| {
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
                read_only: meta.read_only,
                tunnel: meta.tunnel,
            });
        }
        Ok(out)
    })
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
            read_only: Some(true),
            tunnel: None,
        }
    }

    // One test owns DOCKLET_DATA_DIR: the steps share the directory in order.
    #[test]
    fn connections_and_passwords_round_trip_through_the_database() {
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

        // Replaced key fails cleanly rather than returning garbage.
        fs::write(dir.join(KEY_FILE), [7u8; 32]).unwrap();
        assert!(get_password("c1").is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join("docklet.db")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // Drop cached handle before removing directory.
        *VAULT.lock().unwrap() = None;
        fs::remove_dir_all(dir).unwrap();
    }
}
