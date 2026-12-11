//! CSV and Excel files read for importing into a table.

use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use calamine::{Data, DataType, Reader};
use docklet_driver_api::DatabaseError;
use serde::Serialize;

pub type Cell = Option<String>;

const MAX_OPEN: usize = 8;
static OPEN: LazyLock<Mutex<VecDeque<(String, Vec<Vec<Cell>>)>>> = LazyLock::new(Default::default);
static NEXT: AtomicU64 = AtomicU64::new(1);

const PREVIEW_ROWS: usize = 20;

fn failed(error: impl std::fmt::Display) -> DatabaseError {
    DatabaseError::Internal { message: format!("无法读取文件：{error}") }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub id: String,
    pub path: String,
    pub name: String,
    pub sheets: Vec<String>,
    pub sheet: String,
    pub row_count: usize,
    pub column_count: usize,
    pub preview: Vec<Vec<Cell>>,
}

fn is_excel(path: &Path) -> bool {
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    matches!(ext.as_str(), "xlsx" | "xlsm" | "xlsb" | "xls" | "ods")
}

fn decode(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(b"\xEF\xBB\xBF") {
        return String::from_utf8_lossy(rest).into_owned();
    }
    if let Some((encoding, _)) = encoding_rs::Encoding::for_bom(bytes) {
        return encoding.decode_with_bom_removal(bytes).0.into_owned();
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => encoding_rs::GB18030.decode(bytes).0.into_owned(),
    }
}

/// Quote-aware separator detection on the first line (ignores `,`/`;`/`\t` inside `"..."`).
fn delimiter(text: &str, path: &Path) -> u8 {
    if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("tsv")) {
        return b'\t';
    }
    let first = text.lines().next().unwrap_or("");
    let (mut comma, mut tab, mut semi) = (0usize, 0usize, 0usize);
    let mut in_quote = false;
    let bytes = first.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                if in_quote && i + 1 < bytes.len() && bytes[i + 1] == b'"' {
                    i += 1;
                } else {
                    in_quote = !in_quote;
                }
            }
            b',' if !in_quote => comma += 1,
            b'\t' if !in_quote => tab += 1,
            b';' if !in_quote => semi += 1,
            _ => {}
        }
        i += 1;
    }
    [(b',', comma), (b'\t', tab), (b';', semi)]
        .into_iter()
        .max_by_key(|&(_, n)| n)
        .filter(|&(_, n)| n > 0)
        .map_or(b',', |(d, _)| d)
}

pub fn read_csv(text: &str, path: &Path) -> Result<Vec<Vec<Cell>>, DatabaseError> {
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .delimiter(delimiter(text, path))
        .from_reader(text.as_bytes());
    let mut rows = Vec::new();
    for record in reader.records() {
        let record = record.map_err(failed)?;
        let row: Vec<Cell> = record.iter().map(|f| (!f.is_empty()).then(|| f.to_owned())).collect();
        if row.iter().any(Option::is_some) {
            rows.push(row);
        }
    }
    Ok(rows)
}

fn excel_cell(cell: &Data) -> Cell {
    match cell {
        Data::Empty | Data::Error(_) => None,
        Data::String(s) if s.is_empty() => None,
        Data::String(s) => Some(s.clone()),
        Data::Int(n) => Some(n.to_string()),
        Data::Float(f) => Some(f.to_string()),
        Data::Bool(b) => Some(if *b { "1" } else { "0" }.into()),
        Data::DateTime(_) => cell.as_datetime().map(|at| {
            let full = at.format("%H:%M:%S%.f").to_string();
            if full == "00:00:00" {
                at.format("%Y-%m-%d").to_string()
            } else {
                at.format("%Y-%m-%d %H:%M:%S%.f").to_string()
            }
        }),
        Data::DateTimeIso(s) | Data::DurationIso(s) => Some(s.replacen('T', " ", 1)),
    }
}

fn read_excel(path: &Path, sheet: &str) -> Result<(Vec<String>, String, Vec<Vec<Cell>>), DatabaseError> {
    let mut book = calamine::open_workbook_auto(path).map_err(failed)?;
    let sheets = book.sheet_names();
    let chosen = if sheet.is_empty() { sheets.first().cloned().unwrap_or_default() } else { sheet.to_owned() };
    let range = book.worksheet_range(&chosen).map_err(failed)?;
    let rows = range
        .rows()
        .map(|row| row.iter().map(excel_cell).collect::<Vec<_>>())
        .filter(|row| row.iter().any(Option::is_some))
        .collect();
    Ok((sheets, chosen, rows))
}

pub fn open(path: &Path, sheet: &str) -> Result<Opened, DatabaseError> {
    let (sheets, sheet, rows) = if is_excel(path) {
        read_excel(path, sheet)?
    } else {
        let bytes = std::fs::read(path).map_err(failed)?;
        (Vec::new(), String::new(), read_csv(&decode(&bytes), path)?)
    };
    let id = format!("import-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let opened = Opened {
        id: id.clone(),
        path: path.to_string_lossy().into_owned(),
        name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        sheets,
        sheet,
        row_count: rows.len(),
        column_count: rows.iter().map(Vec::len).max().unwrap_or(0),
        preview: rows.iter().take(PREVIEW_ROWS).cloned().collect(),
    };
    let mut guard = OPEN.lock().expect("imports lock");
    if guard.len() >= MAX_OPEN {
        guard.pop_front();
    }
    guard.push_back((id, rows));
    Ok(opened)
}

/// Serializes rows `from..from + count` directly to JSON without cloning cells.
pub fn rows_json(id: &str, from: usize, count: usize) -> Result<String, DatabaseError> {
    let open = OPEN.lock().expect("imports lock");
    let (_, rows) = open
        .iter()
        .find(|(k, _)| k == id)
        .ok_or_else(|| DatabaseError::Internal { message: "导入的文件已关闭".into() })?;
    let start = from.min(rows.len());
    let end = start.saturating_add(count).min(rows.len());
    Ok(serde_json::to_string(&rows[start..end]).expect("import rows serialize"))
}

pub fn close(id: &str) {
    OPEN.lock().expect("imports lock").retain(|(k, _)| k != id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn csv_detects_separator_and_keeps_quoted_fields() {
        let rows = read_csv("a;b\r\n1;\"x;y\"\r\n\r\n2;\n", Path::new("t.csv")).unwrap();
        assert_eq!(rows, vec![
            vec![Some("a".into()), Some("b".into())],
            vec![Some("1".into()), Some("x;y".into())],
            vec![Some("2".into()), None],
        ]);
        // Delimiters inside quoted headers must not hijack comma detection.
        let quoted = read_csv("ID,\"A;B;C\"\r\n1,\"hello;world\"\r\n", Path::new("t.csv")).unwrap();
        assert_eq!(quoted, vec![
            vec![Some("ID".into()), Some("A;B;C".into())],
            vec![Some("1".into()), Some("hello;world".into())],
        ]);
    }

    #[test]
    fn csv_text_in_gb18030_or_with_a_bom_decodes() {
        let (gbk, _, _) = encoding_rs::GB18030.encode("姓名,城市\n张三,北京\n");
        assert_eq!(decode(&gbk), "姓名,城市\n张三,北京\n");
        assert_eq!(decode("\u{feff}a,b".as_bytes()), "a,b");
    }

    #[test]
    fn excel_files_round_trip_numbers_text_and_dates() {
        let dir = std::env::temp_dir().join(format!("docklet-import-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("people.xlsx");
        let mut book = rust_xlsxwriter::Workbook::new();
        let sheet = book.add_worksheet().set_name("People").unwrap();
        sheet.write(0, 0, "ID").unwrap();
        sheet.write(0, 1, "NAME").unwrap();
        sheet.write(0, 2, "HIRED").unwrap();
        sheet.write(1, 0, 7).unwrap();
        sheet.write(1, 1, "王五").unwrap();
        let date = rust_xlsxwriter::ExcelDateTime::from_ymd(2005, 1, 31).unwrap();
        sheet.write_with_format(1, 2, &date, &rust_xlsxwriter::Format::new().set_num_format("yyyy-mm-dd")).unwrap();
        book.save(&path).unwrap();

        let opened = open(&path, "").unwrap();
        assert_eq!(opened.sheets, vec!["People".to_string()]);
        assert_eq!((opened.row_count, opened.column_count), (2, 3));
        assert_eq!(opened.preview[1], vec![Some("7".into()), Some("王五".into()), Some("2005-01-31".into())]);
        let slice: Vec<Vec<Cell>> = serde_json::from_str(&rows_json(&opened.id, 1, 5).unwrap()).unwrap();
        assert_eq!(slice.len(), 1);
        close(&opened.id);
        assert!(rows_json(&opened.id, 0, 1).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
