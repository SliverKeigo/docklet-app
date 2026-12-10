//! The statements run from the editor, newest first, in `docklet.db`: what
//! ran, on which connection, when, how long it took and what came of it.
//! Statements that set a password (`IDENTIFIED BY`) are not kept.

use docklet_driver_api::DatabaseError;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::vault::{self, storage};

/// The most entries kept; older ones go as new ones come.
const KEPT: i64 = 5000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    #[serde(default)]
    pub id: i64,
    pub connection_id: String,
    pub sql: String,
    /// Milliseconds since 1970.
    pub ran_at: i64,
    pub ms: i64,
    /// Rows returned or affected.
    #[serde(default)]
    pub rows: Option<i64>,
    #[serde(default)]
    pub error: Option<String>,
}

fn create(db: &Connection) -> Result<(), DatabaseError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS history (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           connection_id TEXT NOT NULL,
           sql TEXT NOT NULL,
           ran_at INTEGER NOT NULL,
           ms INTEGER NOT NULL,
           rows INTEGER,
           error TEXT
         );",
    )
    .map_err(storage)
}

fn sets_password(sql: &str) -> bool {
    let upper = sql.to_uppercase();
    upper.split_whitespace().collect::<Vec<_>>().windows(2).any(|w| w == ["IDENTIFIED", "BY"])
}

fn add_to(db: &Connection, entry: &Entry) -> Result<(), DatabaseError> {
    create(db)?;
    if sets_password(&entry.sql) {
        return Ok(());
    }
    db.execute(
        "INSERT INTO history (connection_id, sql, ran_at, ms, rows, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![entry.connection_id, entry.sql, entry.ran_at, entry.ms, entry.rows, entry.error],
    )
    .map_err(storage)?;
    db.execute(
        "DELETE FROM history WHERE id <= (SELECT id FROM history ORDER BY id DESC LIMIT 1 OFFSET ?1)",
        params![KEPT],
    )
    .map_err(storage)?;
    Ok(())
}

fn list_from(db: &Connection, search: &str, limit: u32) -> Result<Vec<Entry>, DatabaseError> {
    create(db)?;
    let pattern = format!("%{}%", search.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
    let mut statement = db
        .prepare(
            "SELECT id, connection_id, sql, ran_at, ms, rows, error FROM history
             WHERE sql LIKE ?1 ESCAPE '\\' ORDER BY id DESC LIMIT ?2",
        )
        .map_err(storage)?;
    let rows = statement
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
    add_to(&vault::open()?, entry)
}

/// The newest `limit` entries whose SQL contains `search` (any case for ASCII).
pub fn list(search: &str, limit: u32) -> Result<Vec<Entry>, DatabaseError> {
    list_from(&vault::open()?, search, limit)
}

pub fn clear() -> Result<(), DatabaseError> {
    let db = vault::open()?;
    create(&db)?;
    db.execute("DELETE FROM history", []).map_err(storage)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(sql: &str, ran_at: i64) -> Entry {
        Entry { id: 0, connection_id: "c1".into(), sql: sql.into(), ran_at, ms: 3, rows: Some(1), error: None }
    }

    #[test]
    fn entries_come_back_newest_first_and_can_be_searched() {
        let db = Connection::open_in_memory().unwrap();
        add_to(&db, &entry("SELECT 1 FROM dual", 1)).unwrap();
        add_to(&db, &entry("UPDATE t SET a_b = 1", 2)).unwrap();
        add_to(&db, &entry("ALTER USER x IDENTIFIED BY secret", 3)).unwrap();
        let all = list_from(&db, "", 10).unwrap();
        assert_eq!(all.iter().map(|e| e.sql.as_str()).collect::<Vec<_>>(), ["UPDATE t SET a_b = 1", "SELECT 1 FROM dual"]);
        assert_eq!(list_from(&db, "select", 10).unwrap().len(), 1);
        // `_` is a character searched for, not a LIKE wildcard.
        assert_eq!(list_from(&db, "a_b", 10).unwrap().len(), 1);
        assert_eq!(list_from(&db, "t_s", 10).unwrap().len(), 0);
    }
}
