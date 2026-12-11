//! Statement execution history in `docklet.db`, newest first.
//! Password-setting statements across Oracle, PostgreSQL and MySQL are never recorded.

use docklet_driver_api::DatabaseError;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::vault::{self, storage};

const KEPT: i64 = 5000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    #[serde(default)]
    pub id: i64,
    pub connection_id: String,
    pub sql: String,
    pub ran_at: i64,
    pub ms: i64,
    #[serde(default)]
    pub rows: Option<i64>,
    #[serde(default)]
    pub error: Option<String>,
}

/// Zero-allocation SQL keyword scanner that skips `--` and `/* */` comments and
/// detects password-setting statements in Oracle, PostgreSQL and MySQL.
pub(crate) fn sets_password(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut prev: &[u8] = b"";
    while i < len {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        if b == b'\'' || b == b'"' {
            let q = b;
            if prev.eq_ignore_ascii_case(b"PASSWORD") {
                return true;
            }
            i += 1;
            while i < len {
                if bytes[i] == b'\\' && q == b'\'' && i + 1 < len {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    if i < len && bytes[i] == q {
                        i += 1;
                        continue;
                    }
                    break;
                }
                i += 1;
            }
            prev = b"";
            continue;
        }
        if b == b'=' && prev.eq_ignore_ascii_case(b"PASSWORD") {
            return true;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &bytes[start..i];
            if (prev.eq_ignore_ascii_case(b"IDENTIFIED") && word.eq_ignore_ascii_case(b"BY"))
                || (prev.eq_ignore_ascii_case(b"WITH") && word.eq_ignore_ascii_case(b"PASSWORD"))
                || (prev.eq_ignore_ascii_case(b"SET") && word.eq_ignore_ascii_case(b"PASSWORD"))
                || (prev.eq_ignore_ascii_case(b"ENCRYPTED") && word.eq_ignore_ascii_case(b"PASSWORD"))
            {
                return true;
            }
            prev = word;
            continue;
        }
        i += 1;
    }
    false
}

fn add_to(db: &Connection, entry: &Entry) -> Result<(), DatabaseError> {
    if sets_password(&entry.sql) {
        return Ok(());
    }
    db.prepare_cached(
        "INSERT INTO history (connection_id, sql, ran_at, ms, rows, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )
    .map_err(storage)?
    .execute(params![entry.connection_id, entry.sql, entry.ran_at, entry.ms, entry.rows, entry.error])
    .map_err(storage)?;
    let last_id = db.last_insert_rowid();
    if last_id > KEPT {
        db.prepare_cached(
            "DELETE FROM history WHERE id <= (SELECT id FROM history ORDER BY id DESC LIMIT 1 OFFSET ?1)",
        )
        .map_err(storage)?
        .execute(params![KEPT])
        .map_err(storage)?;
    }
    Ok(())
}

fn list_from(db: &Connection, search: &str, limit: u32) -> Result<Vec<Entry>, DatabaseError> {
    let pattern = format!("%{}%", search.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
    let mut stmt = db
        .prepare_cached(
            "SELECT id, connection_id, sql, ran_at, ms, rows, error FROM history
             WHERE sql LIKE ?1 ESCAPE '\\' ORDER BY id DESC LIMIT ?2",
        )
        .map_err(storage)?;
    let rows = stmt
        .query_map(params![pattern, limit], |row| {
            Ok(Entry {
                id: row.get(0)?,
                connection_id: row.get(1)?,
                sql: row.get(2)?,
                ran_at: row.get(3)?,
                ms: row.get(4)?,
                rows: row.get(5)?,
                error: row.get(6)?,
            })
        })
        .map_err(storage)?;
    rows.collect::<Result<_, _>>().map_err(storage)
}

pub fn add(entry: &Entry) -> Result<(), DatabaseError> {
    vault::with_db(|db, _| add_to(db, entry))
}

pub fn list(search: &str, limit: u32) -> Result<Vec<Entry>, DatabaseError> {
    vault::with_db(|db, _| list_from(db, search, limit))
}

pub fn clear() -> Result<(), DatabaseError> {
    vault::with_db(|db, _| {
        db.execute("DELETE FROM history", []).map(|_| ()).map_err(storage)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                connection_id TEXT NOT NULL,
                sql TEXT NOT NULL,
                ran_at INTEGER NOT NULL,
                ms INTEGER NOT NULL,
                rows INTEGER,
                error TEXT
             );",
        )
        .unwrap();
        db
    }

    fn entry(sql: &str, ran_at: i64) -> Entry {
        Entry { id: 0, connection_id: "c1".into(), sql: sql.into(), ran_at, ms: 3, rows: Some(1), error: None }
    }

    #[test]
    fn entries_come_back_newest_first_and_can_be_searched() {
        let db = test_db();
        add_to(&db, &entry("SELECT 1 FROM dual", 1)).unwrap();
        add_to(&db, &entry("UPDATE t SET a_b = 1", 2)).unwrap();
        // Password statements across Oracle, Postgres, and MySQL are all redacted.
        for secret_sql in [
            "ALTER USER x IDENTIFIED BY secret",
            "ALTER USER x IDENTIFIED/*c*/BY \"secret\"",
            "ALTER USER alice WITH PASSWORD 's3cr3t'",
            "ALTER ROLE bob PASSWORD 'topsecret'",
            "SET PASSWORD FOR 'root'@'localhost' = 'pw123'",
            "CREATE USER u WITH ENCRYPTED PASSWORD 'abc'",
        ] {
            assert!(sets_password(secret_sql), "must redact: {secret_sql}");
            add_to(&db, &entry(secret_sql, 3)).unwrap();
        }
        assert!(!sets_password("SELECT password_hash FROM users"));
        let all = list_from(&db, "", 10).unwrap();
        assert_eq!(all.iter().map(|e| e.sql.as_str()).collect::<Vec<_>>(), ["UPDATE t SET a_b = 1", "SELECT 1 FROM dual"]);
        assert_eq!(list_from(&db, "select", 10).unwrap().len(), 1);
        assert_eq!(list_from(&db, "a_b", 10).unwrap().len(), 1);
        assert_eq!(list_from(&db, "t_s", 10).unwrap().len(), 0);
    }
}
