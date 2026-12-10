//! Reusable SQL snippets saved in `docklet.db`.

use docklet_driver_api::DatabaseError;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::vault::{self, storage};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snippet {
    #[serde(default)]
    pub id: i64,
    pub title: String,
    #[serde(default = "default_dialect")]
    pub dialect: String,
    pub sql: String,
    #[serde(default)]
    pub updated_at: i64,
}

fn default_dialect() -> String {
    "all".to_owned()
}

fn create(db: &Connection) -> Result<(), DatabaseError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS snippets (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           title TEXT NOT NULL,
           dialect TEXT NOT NULL DEFAULT 'all',
           sql TEXT NOT NULL,
           updated_at INTEGER NOT NULL
         );",
    )
    .map_err(storage)
}

fn list_from(db: &Connection, search: &str) -> Result<Vec<Snippet>, DatabaseError> {
    create(db)?;
    let pattern = format!("%{}%", search.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
    let mut stmt = db
        .prepare(
            "SELECT id, title, dialect, sql, updated_at FROM snippets
             WHERE title LIKE ?1 ESCAPE '\\' OR sql LIKE ?1 ESCAPE '\\'
             ORDER BY updated_at DESC, id DESC",
        )
        .map_err(storage)?;
    let rows = stmt
        .query_map(params![pattern], |row| {
            Ok(Snippet {
                id: row.get(0)?,
                title: row.get(1)?,
                dialect: row.get(2)?,
                sql: row.get(3)?,
                updated_at: row.get(4)?,
            })
        })
        .map_err(storage)?;
    rows.collect::<Result<_, _>>().map_err(storage)
}

fn save_to(db: &Connection, snippet: &Snippet) -> Result<Snippet, DatabaseError> {
    create(db)?;
    let dialect = if snippet.dialect.trim().is_empty() { "all" } else { snippet.dialect.trim() };
    let id = if snippet.id > 0 {
        db.execute(
            "UPDATE snippets SET title = ?1, dialect = ?2, sql = ?3, updated_at = ?4 WHERE id = ?5",
            params![snippet.title, dialect, snippet.sql, snippet.updated_at, snippet.id],
        )
        .map_err(storage)?;
        snippet.id
    } else {
        db.execute(
            "INSERT INTO snippets (title, dialect, sql, updated_at) VALUES (?1, ?2, ?3, ?4)",
            params![snippet.title, dialect, snippet.sql, snippet.updated_at],
        )
        .map_err(storage)?;
        db.last_insert_rowid()
    };
    Ok(Snippet {
        id,
        title: snippet.title.clone(),
        dialect: dialect.to_owned(),
        sql: snippet.sql.clone(),
        updated_at: snippet.updated_at,
    })
}

fn delete_from(db: &Connection, id: i64) -> Result<(), DatabaseError> {
    create(db)?;
    db.execute("DELETE FROM snippets WHERE id = ?1", params![id]).map_err(storage)?;
    Ok(())
}

pub fn list(search: &str) -> Result<Vec<Snippet>, DatabaseError> {
    list_from(&vault::open()?, search)
}

pub fn save(snippet: &Snippet) -> Result<Snippet, DatabaseError> {
    save_to(&vault::open()?, snippet)
}

pub fn delete(id: i64) -> Result<(), DatabaseError> {
    delete_from(&vault::open()?, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snippets_save_search_update_and_delete() {
        let db = Connection::open_in_memory().unwrap();
        let created = save_to(
            &db,
            &Snippet {
                id: 0,
                title: "慢查询排查".into(),
                dialect: "postgres".into(),
                sql: "SELECT * FROM pg_stat_activity;".into(),
                updated_at: 100,
            },
        )
        .unwrap();
        assert!(created.id > 0);
        assert_eq!(list_from(&db, "pg_stat").unwrap().len(), 1);
        let updated = save_to(
            &db,
            &Snippet { title: "活跃会话".into(), updated_at: 200, ..created.clone() },
        )
        .unwrap();
        assert_eq!(updated.id, created.id);
        assert_eq!(list_from(&db, "活跃").unwrap()[0].title, "活跃会话");
        delete_from(&db, updated.id).unwrap();
        assert!(list_from(&db, "").unwrap().is_empty());
    }
}
