//! Big results stay on this side. The app's JS heap is capped (256 MB), so a
//! query hands JS its first rows and the total; the grid asks for the rows in
//! view as it scrolls. The last few results are kept, older ones dropped.

use std::collections::VecDeque;
use std::sync::{LazyLock, Mutex};

use docklet_driver_api::{QueryResult, QueryRow};
use serde::Serialize;

/// Results kept for scrolling: one per open tab is the common case.
const KEPT: usize = 8;

static RESULTS: LazyLock<Mutex<VecDeque<(String, Vec<QueryRow>)>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

/// A result with only its first rows; the rest are in `rows(query_id, ..)`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PagedResult {
    #[serde(flatten)]
    pub result: QueryResult,
    pub total_rows: usize,
}

/// Keeps `result`'s rows here when there are more than `first`, and returns the first ones.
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

/// Rows `start..end` of a kept result (fewer past its end); `None` once it was dropped.
pub fn rows(query_id: &str, start: usize, end: usize) -> Option<Vec<QueryRow>> {
    let kept = RESULTS.lock().expect("results lock");
    let (_, rows) = kept.iter().find(|(id, _)| id == query_id)?;
    let end = end.min(rows.len());
    Some(rows.get(start.min(end)..end).unwrap_or_default().to_vec())
}

pub fn release(query_id: &str) {
    RESULTS.lock().expect("results lock").retain(|(id, _)| id != query_id);
}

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
        let paged = page(result("big", 1000), 200);
        assert_eq!((paged.result.rows.len(), paged.total_rows), (200, 1000));
        let window = rows("big", 990, 1200).unwrap();
        assert_eq!(window.len(), 10);
        assert_eq!(window[0], QueryRow(vec![Value::Int(990)]));
        release("big");
        assert!(rows("big", 0, 10).is_none());
    }

    #[test]
    fn a_small_result_is_not_kept() {
        let paged = page(result("small", 5), 200);
        assert_eq!((paged.result.rows.len(), paged.total_rows), (5, 5));
        assert!(rows("small", 0, 5).is_none());
    }
}
