//! What Docklet keeps between launches, in one SQLite file (`docklet.db` in the
//! data directory): the saved connections and, for those whose password the
//! user chose to remember, that password. The same on macOS, Windows and Linux.
//!
//! A saved password never leaves Rust: the bridge reads it when it connects
//! (`Database::connect_saved`), TSX only learns whether one is saved. The file
//! is the user's own (owner-only on macOS and Linux; Windows keeps the profile
//! directory per user).
//!
//! Passwords are encrypted (AES-256-GCM) with a random key kept beside the
//! database in `docklet.key`, made the same way on every platform: no system
//! keychain. A copy of `docklet.db` alone does not give them away; the data
//! directory as a whole (key and database) still does.

use std::fs;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use docklet_driver_api::{ConnectionConfig, DatabaseError, Secret};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

/// Tracks which data directories have already completed schema init + migration
/// in this process, avoiding 5x DDL + filesystem stat overhead on every call.
static INITIALIZED_DIR: LazyLock<Mutex<Option<PathBuf>>> = LazyLock::new(|| Mutex::new(None));

/// Optional SSH bastion tunnel config (secrets stored separately in `secrets` under `ssh:<id>`).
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
    /// The schemas the tree shows; none saved means only the user's own.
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
    DatabaseError::Internal {
        message: message.into(),
    }
}

pub(crate) fn storage(error: rusqlite::Error) -> DatabaseError {
    internal(format!("docklet.db: {error}"))
}

/// `$DOCKLET_DATA_DIR`, else the platform's place for an app's own data:
/// `~/Library/Application Support/Docklet`, `%APPDATA%\Docklet`, or
/// `$XDG_DATA_HOME/docklet` (`~/.local/share/docklet`).
pub(crate) fn data_dir() -> Result<PathBuf, DatabaseError> {
    let var = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
    if let Some(dir) = var("DOCKLET_DATA_DIR") {
        return Ok(dir);
    }
    if cfg!(target_os = "macos") {
        let home = var("HOME").ok_or_else(|| internal("HOME is not set"))?;
        Ok(home.join("Library/Application Support/Docklet"))
    } else if cfg!(windows) {
        let app_data = var("APPDATA").ok_or_else(|| internal("APPDATA is not set"))?;
        Ok(app_data.join("Docklet"))
    } else if let Some(xdg) = var("XDG_DATA_HOME") {
        Ok(xdg.join("docklet"))
    } else {
        let home = var("HOME").ok_or_else(|| internal("HOME is not set"))?;
        Ok(home.join(".local/share/docklet"))
    }
}

/// Opens (creating and migrating once per data directory) the database file.
/// Uses WAL mode for fast concurrent reads and snappy startup.
pub(crate) fn open() -> Result<Connection, DatabaseError> {
    let dir = data_dir()?;
    let path = dir.join("docklet.db");
    let already_ready = path.exists()
        && INITIALIZED_DIR
            .lock()
            .map(|g| g.as_ref() == Some(&dir))
            .unwrap_or(false);

    if !already_ready {
        fs::create_dir_all(&dir)
            .map_err(|error| internal(format!("cannot create {}: {error}", dir.display())))?;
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
                .map_err(|error| internal(format!("cannot create {}: {error}", path.display())))?;
        }
    }

    let db = Connection::open(&path).map_err(storage)?;
    db.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(storage)?;

    if !already_ready {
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
             CREATE TABLE IF NOT EXISTS preferences (
                 key TEXT PRIMARY KEY,
                 value TEXT NOT NULL
             );",
        )
        .map_err(storage)?;
        // Upgrade older docklet.db tables that predate `meta`.
        let _ = db.execute("ALTER TABLE connections ADD COLUMN meta TEXT", []);
        import_json(&db, &dir)?;
        encrypt_plaintext(&db, &dir)?;
        if let Ok(mut guard) = INITIALIZED_DIR.lock() {
            *guard = Some(dir);
        }
    } else {
        // Check legacy plaintext migration only if a test/older version inserted into `passwords`.
        let has_plain: i64 = db
            .query_row("SELECT EXISTS(SELECT 1 FROM passwords LIMIT 1)", [], |r| r.get(0))
            .unwrap_or(0);
        if has_plain != 0 {
            encrypt_plaintext(&db, &dir)?;
        }
    }
    Ok(db)
}

const KEY_FILE: &str = "docklet.key";

/// The key passwords are encrypted with, made (32 random bytes, owner-only)
/// the first time one is needed.
fn key(dir: &std::path::Path) -> Result<aes_gcm::Key<aes_gcm::Aes256Gcm>, DatabaseError> {
    let path = dir.join(KEY_FILE);
    match fs::read(&path) {
        Ok(bytes) if bytes.len() == 32 => return Ok(*aes_gcm::Key::<aes_gcm::Aes256Gcm>::from_slice(&bytes)),
        Ok(_) => return Err(internal(format!("{} is damaged: the saved passwords cannot be read", path.display()))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(internal(format!("cannot read {}: {error}", path.display()))),
    }
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| internal(format!("no randomness for a key: {error}")))?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    options
        .open(&path)
        .and_then(|mut file| file.write_all(&bytes))
        .map_err(|error| internal(format!("cannot create {}: {error}", path.display())))?;
    Ok(*aes_gcm::Key::<aes_gcm::Aes256Gcm>::from_slice(&bytes))
}

fn encrypt(dir: &std::path::Path, password: &str) -> Result<(Vec<u8>, Vec<u8>), DatabaseError> {
    use aes_gcm::aead::{Aead, KeyInit};
    let cipher = aes_gcm::Aes256Gcm::new(&key(dir)?);
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|error| internal(format!("no randomness for a nonce: {error}")))?;
    let ciphertext = cipher
        .encrypt(aes_gcm::Nonce::from_slice(&nonce), password.as_bytes())
        .map_err(|_| internal("cannot encrypt the password"))?;
    Ok((nonce.to_vec(), ciphertext))
}

fn decrypt(dir: &std::path::Path, nonce: &[u8], ciphertext: &[u8]) -> Result<Secret, DatabaseError> {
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

/// Moves the plaintext passwords of earlier versions into `secrets`, encrypted.
fn encrypt_plaintext(db: &Connection, dir: &std::path::Path) -> Result<(), DatabaseError> {
    let plain: Vec<(String, String)> = {
        let mut statement = db.prepare("SELECT connection_id, password FROM passwords").map_err(storage)?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).map_err(storage)?;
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
    // The rollback journal held the plaintext too; VACUUM rewrites the file.
    db.execute_batch("VACUUM;").map_err(storage)
}

/// Moves the connections of the earlier `connections.json` into the database
/// once, then removes the file. Their passwords were in the macOS Keychain and
/// are not read back: the first connect asks for each again.
fn import_json(db: &Connection, dir: &std::path::Path) -> Result<(), DatabaseError> {
    let path = dir.join("connections.json");
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(internal(format!("cannot read connections.json: {error}"))),
    };
    let old: Vec<SavedConnection> = serde_json::from_str(&text)
        .map_err(|error| internal(format!("connections.json is unreadable: {error}")))?;
    let empty: i64 = db
        .query_row("SELECT COUNT(*) FROM connections", [], |row| row.get(0))
        .map_err(storage)?;
    if empty == 0 {
        write_connections(db, &old)?;
    }
    fs::remove_file(&path)
        .map_err(|error| internal(format!("cannot remove connections.json: {error}")))
}

fn write_connections(db: &Connection, connections: &[SavedConnection]) -> Result<(), DatabaseError> {
    let tx = db.unchecked_transaction().map_err(storage)?;
    tx.execute("DELETE FROM connections", []).map_err(storage)?;
    for (position, connection) in connections.iter().enumerate() {
        let config = serde_json::to_string(&connection.config).expect("config serializes");
        let schemas = connection
            .schemas
            .as_ref()
            .map(|s| serde_json::to_string(s).expect("schemas serialize"));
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
    // A connection no longer saved takes its password (and SSH tunnel password) with it.
    tx.execute(
        "DELETE FROM secrets WHERE connection_id NOT IN (SELECT id FROM connections) AND connection_id NOT IN (SELECT 'ssh:' || id FROM connections)",
        [],
    )
    .map_err(storage)?;
    tx.commit().map_err(storage)
}

/// What the user set for an installed driver: on or off, and its settings by key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DriverState {
    pub enabled: bool,
    pub settings: std::collections::BTreeMap<String, String>,
}

impl Default for DriverState {
    /// A driver just installed is on.
    fn default() -> Self {
        Self { enabled: true, settings: Default::default() }
    }
}

/// Every driver's state the user changed; the others have the default.
pub fn driver_states() -> Result<std::collections::HashMap<String, DriverState>, DatabaseError> {
    let db = open()?;
    let mut statement = db.prepare("SELECT id, enabled, settings FROM drivers").map_err(storage)?;
    let rows = statement
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?, row.get::<_, String>(2)?)))
        .map_err(storage)?;
    let mut states = std::collections::HashMap::new();
    for row in rows {
        let (id, enabled, settings) = row.map_err(storage)?;
        states.insert(id, DriverState { enabled, settings: serde_json::from_str(&settings).unwrap_or_default() });
    }
    Ok(states)
}

pub fn set_driver_state(id: &str, state: &DriverState) -> Result<(), DatabaseError> {
    let settings = serde_json::to_string(&state.settings).expect("settings serialize");
    open()?
        .execute(
            "INSERT INTO drivers (id, enabled, settings) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET enabled = ?2, settings = ?3",
            params![id, state.enabled, settings],
        )
        .map(|_| ())
        .map_err(storage)
}

pub fn delete_driver_state(id: &str) -> Result<(), DatabaseError> {
    open()?.execute("DELETE FROM drivers WHERE id = ?1", params![id]).map(|_| ()).map_err(storage)
}

/// The saved connections, in the order they were saved.
pub fn load_connections() -> Result<Vec<SavedConnection>, DatabaseError> {
    let db = open()?;
    let mut statement = db
        .prepare("SELECT id, name, config, schemas, meta FROM connections ORDER BY position")
        .map_err(storage)?;
    let rows = statement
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
            .map_err(|error| internal(format!("connection {id} has an unreadable config: {error}")))?;
        let schemas = schemas
            .map(|s| serde_json::from_str(&s))
            .transpose()
            .map_err(|error| internal(format!("connection {id} has unreadable schemas: {error}")))?;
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
}

/// Replaces the saved connections (in one transaction).
pub fn save_connections(connections: &[SavedConnection]) -> Result<(), DatabaseError> {
    write_connections(&open()?, connections)
}

pub fn set_password(id: &str, password: &Secret) -> Result<(), DatabaseError> {
    let db = open()?;
    let (nonce, ciphertext) = encrypt(&data_dir()?, password.expose())?;
    db.execute(
        "INSERT INTO secrets (connection_id, nonce, ciphertext) VALUES (?1, ?2, ?3)
         ON CONFLICT(connection_id) DO UPDATE SET nonce = excluded.nonce, ciphertext = excluded.ciphertext",
        params![id, nonce, ciphertext],
    )
    .map(|_| ())
    .map_err(storage)
}

pub fn get_password(id: &str) -> Result<Option<Secret>, DatabaseError> {
    let db = open()?;
    let found = db
        .query_row(
            "SELECT nonce, ciphertext FROM secrets WHERE connection_id = ?1",
            params![id],
            |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, Vec<u8>>(1)?)),
        )
        .optional()
        .map_err(storage)?;
    found.map(|(nonce, ciphertext)| decrypt(&data_dir()?, &nonce, &ciphertext)).transpose()
}

pub fn has_password(id: &str) -> Result<bool, DatabaseError> {
    open()?
        .query_row("SELECT COUNT(*) FROM secrets WHERE connection_id = ?1", params![id], |row| row.get::<_, i64>(0))
        .map(|n| n > 0)
        .map_err(storage)
}

pub fn delete_password(id: &str) -> Result<(), DatabaseError> {
    open()?
        .execute("DELETE FROM secrets WHERE connection_id = ?1", params![id])
        .map(|_| ())
        .map_err(storage)
}

/// Reads a persisted app preference value by `key`, or `None` if unset.
pub fn get_preference(key: &str) -> Result<Option<String>, DatabaseError> {
    open()?
        .query_row("SELECT value FROM preferences WHERE key = ?1", params![key], |row| row.get(0))
        .optional()
        .map_err(storage)
}

/// Saves a persisted app preference value under `key`.
pub fn set_preference(key: &str, value: &str) -> Result<(), DatabaseError> {
    open()?
        .execute(
            "INSERT INTO preferences (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .map(|_| ())
        .map_err(storage)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_connection_holds_no_password_field() {
        let json = r#"{"id":"c1","name":"x","config":{"kind":"oracle","host":"h","port":1521,"serviceName":"orcl","user":"u"},"password":"p"}"#;
        assert!(serde_json::from_str::<SavedConnection>(json).is_err());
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
        // The file of earlier versions is imported once, then removed.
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

        // Dropping a connection drops its password.
        set_password("c2", &Secret::new("p")).unwrap();
        save_connections(&[connection("c1")]).unwrap();
        assert!(!has_password("c2").unwrap());

        // The file holds no password in the clear, and the key is apart.
        set_password("c1", &Secret::new("hunter2-secret")).unwrap();
        let file = fs::read(dir.join("docklet.db")).unwrap();
        assert!(!file.windows(14).any(|w| w == b"hunter2-secret"));
        assert_eq!(fs::read(dir.join(KEY_FILE)).unwrap().len(), 32);

        // A plaintext password of an earlier version is encrypted on the next open.
        let db = Connection::open(dir.join("docklet.db")).unwrap();
        db.execute("INSERT INTO passwords (connection_id, password) VALUES ('c1', 'old-plain-pw')", []).unwrap();
        drop(db);
        assert_eq!(get_password("c1").unwrap().unwrap().expose(), "old-plain-pw");
        let file = fs::read(dir.join("docklet.db")).unwrap();
        assert!(!file.windows(12).any(|w| w == b"old-plain-pw"));

        // Another key cannot read it: it says so rather than answering garbage.
        fs::write(dir.join(KEY_FILE), [7u8; 32]).unwrap();
        assert!(get_password("c1").is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join("docklet.db")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
