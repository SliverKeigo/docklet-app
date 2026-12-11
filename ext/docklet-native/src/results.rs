//! Big results stay on the native side so the 256 MB JS heap only holds the
//! visible viewport window. Uses LRU eviction (up to `KEPT` results) and
//! serializes requested windows directly to JSON with zero `QueryRow` clones.

use std::collections::VecDeque;
use std::sync::{LazyLock, Mutex};

use docklet_driver_api::{QueryResult, QueryRow};
use serde::Serialize;

const KEPT: usize = 8;

static RESULTS: LazyLock<Mutex<VecDeque<(String, Vec<QueryRow>)>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PagedResult {
    #[serde(flatten)]
    pub result: QueryResult,
    pub total_rows: usize,
}

pub fn page(mut result: QueryResult, first: usize) -> PagedResult {
    let total_rows = result.rows.len();
    if total_rows > first {
        let all = std::mem::take(&mut result.rows);
        result.rows = all[..first].to_vec();
        let mut kept = RESULTS.lock().expect("results lock");
        kept.retain(|(id, _)| *id != result.query_id.0);
        if kept.len() >= KEPT {
            kept.pop_front();
        }
        kept.push_back((result.query_id.0.clone(), all));
    }
    PagedResult { result, total_rows }
}

/// Serializes rows `start..end` directly to JSON without cloning `QueryRow`s,
/// promoting `query_id` to most-recently-used (true LRU).
pub fn rows_json(query_id: &str, start: usize, end: usize) -> Option<String> {
    let mut kept = RESULTS.lock().expect("results lock");
    let pos = kept.iter().position(|(id, _)| id == query_id)?;
    if pos + 1 < kept.len() {
        if let Some(entry) = kept.remove(pos) {
            kept.push_back(entry);
        }
    }
    let (_, rows) = kept.back()?;
    let end = end.min(rows.len());
    let slice = rows.get(start.min(end)..end).unwrap_or_default();
    Some(serde_json::to_string(slice).expect("rows serialize"))
}

pub fn release(query_id: &str) {
    RESULTS.lock().expect("results lock").retain(|(id, _)| id != query_id);
}

#[cfg(test)]
pub(crate) static TEST_GUARD: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;
    use docklet_driver_api::{QueryId, Value};

    fn result(id: &str, n: i64) -> QueryResult {
        QueryResult {
            query_id: QueryId(id.into()),
            columns: vec![],
            rows: (0..n).map(|i| QueryRow(vec![Value::Int(i)])).collect(),
            rows_affected: None,
            truncated: false,
            elapsed_ms: 1,
            in_transaction: false,
        }
    }

    #[test]
    fn a_big_result_hands_out_its_first_rows_and_the_rest_by_range() {
        let _g = TEST_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let paged = page(result("big", 1000), 200);
        assert_eq!((paged.result.rows.len(), paged.total_rows), (200, 1000));
        let json = rows_json("big", 990, 1200).unwrap();
        let window: Vec<QueryRow> = serde_json::from_str(&json).unwrap();
        assert_eq!(window.len(), 10);
        assert_eq!(window[0], QueryRow(vec![Value::Int(990)]));
        // Bounds safety for inverted/overflow ranges
        assert_eq!(rows_json("big", 5000, 10).unwrap(), "[]");
        release("big");
        assert!(rows_json("big", 0, 10).is_none());
    }

    #[test]
    fn a_small_result_is_not_kept() {
        let _g = TEST_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let paged = page(result("small", 5), 200);
        assert_eq!((paged.result.rows.len(), paged.total_rows), (5, 5));
        assert!(rows_json("small", 0, 5).is_none());
    }

    #[test]
    fn lru_eviction_keeps_actively_read_results_alive() {
        let _g = TEST_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        for i in 0..KEPT {
            page(result(&format!("lru-{i}"), 20), 5);
        }
        // Touch oldest (`lru-0`) so `lru-1` becomes least-recently-used.
        assert!(rows_json("lru-0", 0, 5).is_some());
        page(result("lru-new", 20), 5);
        assert!(rows_json("lru-0", 0, 5).is_some());
        assert!(rows_json("lru-1", 0, 5).is_none());
        for i in 0..KEPT {
            release(&format!("lru-{i}"));
        }
        release("lru-new");
    }
}
