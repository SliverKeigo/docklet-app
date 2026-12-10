//! Files the user picks with the system's dialogs: SQL scripts opened and
//! saved, and rows exported as CSV or Excel.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use docklet_driver_api::DatabaseError;
use rust_xlsxwriter::{Format, Workbook};
use serde::{Deserialize, Serialize};

/// Rows to export: column names and cells, text or numbers (`null`: empty).
#[derive(Debug, Deserialize)]
pub struct Export {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
}

fn failed(what: &str, error: impl std::fmt::Display) -> DatabaseError {
    DatabaseError::Internal { message: format!("{what}：{error}") }
}

/// A script's text: UTF-8, a byte order mark dropped.
pub fn read_text(path: &Path) -> Result<String, DatabaseError> {
    let bytes = std::fs::read(path).map_err(|e| failed("无法读取文件", e))?;
    let text = String::from_utf8(bytes).map_err(|_| failed("无法读取文件", "不是 UTF-8 编码的文本"))?;
    Ok(text.strip_prefix('\u{feff}').map(str::to_owned).unwrap_or(text))
}

pub fn write_text(path: &Path, text: &str) -> Result<(), DatabaseError> {
    std::fs::write(path, text).map_err(|e| failed("无法写入文件", e))
}

fn cell_text(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Null => String::new(),
        serde_json::Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn csv_field(text: &str) -> String {
    if text.contains([',', '"', '\r', '\n']) || text.starts_with(' ') || text.ends_with(' ') {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text.to_owned()
    }
}

fn csv_line(cells: impl IntoIterator<Item = String>) -> String {
    cells.into_iter().map(|c| csv_field(&c)).collect::<Vec<_>>().join(",") + "\r\n"
}

/// RFC 4180 CSV with a byte order mark, so Excel reads it as UTF-8.
pub fn csv(export: &Export) -> String {
    let mut out = String::from("\u{feff}");
    out.push_str(&csv_line(export.columns.clone()));
    for row in &export.rows {
        out.push_str(&csv_line(row.iter().map(cell_text)));
    }
    out
}

/// Writes one Excel cell: numbers a double holds exactly as numbers.
fn xlsx_cell(sheet: &mut rust_xlsxwriter::Worksheet, r: u32, c: u16, value: &serde_json::Value) -> Result<(), rust_xlsxwriter::XlsxError> {
    match value {
        serde_json::Value::Null => Ok(()),
        serde_json::Value::Number(n) => match n.as_f64().filter(|f| f.abs() < 9_007_199_254_740_992.0 && n.to_string().len() <= 15) {
            Some(f) => sheet.write_number(r, c, f).map(|_| ()),
            None => sheet.write_string(r, c, n.to_string()).map(|_| ()),
        },
        other => sheet.write_string(r, c, cell_text(other)).map(|_| ()),
    }
}

/// One sheet: the column names bold and frozen, numbers as numbers.
pub fn xlsx(export: &Export, path: &Path) -> Result<(), DatabaseError> {
    const MOST_ROWS: usize = 1_048_575;
    if export.rows.len() > MOST_ROWS {
        return Err(failed("无法导出为 Excel", format!("Excel 一张表最多 {MOST_ROWS} 行，这里有 {} 行；请导出为 CSV", export.rows.len())));
    }
    let xlsx_error = |e: rust_xlsxwriter::XlsxError| failed("无法导出为 Excel", e);
    let mut workbook = Workbook::new();
    let sheet = workbook.add_worksheet();
    let bold = Format::new().set_bold();
    for (c, name) in export.columns.iter().enumerate() {
        sheet.write_string_with_format(0, c as u16, name, &bold).map_err(xlsx_error)?;
    }
    for (r, row) in export.rows.iter().enumerate() {
        for (c, value) in row.iter().enumerate() {
            xlsx_cell(sheet, r as u32 + 1, c as u16, value).map_err(xlsx_error)?;
        }
    }
    sheet.set_freeze_panes(1, 0).map_err(xlsx_error)?;
    sheet.autofit();
    workbook.save(path).map_err(|e| failed("无法写入文件", e))
}

/// The most rows a sheet holds, its column names' row aside.
const SHEET_ROWS: u32 = 1_048_575;

/// An export written as it is read: a SQL script, CSV files (one per table,
/// in a folder; or one file), or an Excel workbook (one sheet per table,
/// rows going to disk as they come). Started by [`begin`], fed by [`part`],
/// [`rows`] and [`text`], then [`finish`]ed or [`abort`]ed.
enum Sink {
    Text { path: PathBuf, file: BufWriter<File> },
    Csv { target: CsvTarget, file: Option<BufWriter<File>>, written: Vec<PathBuf> },
    Xlsx { path: PathBuf, workbook: Box<Workbook>, sheet: Option<usize>, row: u32, names: HashSet<String> },
}

enum CsvTarget {
    File(PathBuf),
    Folder(PathBuf),
}

static SINKS: LazyLock<Mutex<HashMap<String, Sink>>> = LazyLock::new(Default::default);
static NEXT: AtomicU64 = AtomicU64::new(1);

/// What an export wrote: the file, or the folder of CSV files.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Written {
    pub path: String,
    pub name: String,
    pub files: usize,
}

fn written(path: &Path, files: usize) -> Written {
    Written {
        path: path.to_string_lossy().into_owned(),
        name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        files,
    }
}

fn create(path: &Path) -> Result<BufWriter<File>, DatabaseError> {
    File::create(path).map(BufWriter::new).map_err(|e| failed("无法写入文件", e))
}

/// Starts an export of `format` (`sql`, `csv`, `xlsx`) to `path`: a folder
/// for CSV of several tables. Gives its id.
pub fn begin(format: &str, path: PathBuf, folder: bool) -> Result<String, DatabaseError> {
    let sink = match format {
        "sql" => Sink::Text { file: create(&path)?, path },
        "csv" => Sink::Csv {
            target: if folder { CsvTarget::Folder(path) } else { CsvTarget::File(path) },
            file: None,
            written: Vec::new(),
        },
        "xlsx" => Sink::Xlsx { path, workbook: Box::new(Workbook::new()), sheet: None, row: 0, names: HashSet::new() },
        other => return Err(failed("无法导出", format!("不支持的格式 {other}"))),
    };
    let id = format!("export-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    SINKS.lock().unwrap().insert(id.clone(), sink);
    Ok(id)
}

fn with<T>(id: &str, work: impl FnOnce(&mut Sink) -> Result<T, DatabaseError>) -> Result<T, DatabaseError> {
    let mut sinks = SINKS.lock().unwrap();
    let sink = sinks.get_mut(id).ok_or_else(|| failed("无法导出", "导出已经结束"))?;
    work(sink)
}

/// A name safe as a file's or a sheet's: no path or sheet separators.
fn safe_name(name: &str) -> String {
    name.chars().map(|c| if "\\/:*?\"<>|[]".contains(c) || c.is_control() { '_' } else { c }).collect()
}

/// An Excel sheet name: at most 31 characters, unique whatever the case.
fn sheet_name(name: &str, taken: &mut HashSet<String>) -> String {
    let base: String = safe_name(name).trim_matches('\'').chars().take(31).collect();
    let base = if base.is_empty() { "Sheet".to_owned() } else { base };
    let mut candidate = base.clone();
    let mut n = 2;
    while taken.contains(&candidate.to_lowercase()) {
        let suffix = format!("_{n}");
        candidate = base.chars().take(31 - suffix.len()).collect::<String>() + &suffix;
        n += 1;
    }
    taken.insert(candidate.to_lowercase());
    candidate
}

/// The next table: a CSV file of its own (in a folder) or a sheet, its column names first.
pub fn part(id: &str, name: &str, columns: &[String]) -> Result<(), DatabaseError> {
    with(id, |sink| match sink {
        Sink::Text { .. } => Ok(()),
        Sink::Csv { target, file, written } => {
            if let Some(mut done) = file.take() {
                done.flush().map_err(|e| failed("无法写入文件", e))?;
            }
            let path = match target {
                CsvTarget::File(path) if written.is_empty() => path.clone(),
                CsvTarget::File(_) => return Err(failed("无法导出", "一个 CSV 文件只能放一张表")),
                CsvTarget::Folder(dir) => dir.join(format!("{}.csv", safe_name(name))),
            };
            let mut out = create(&path)?;
            out.write_all(("\u{feff}".to_owned() + &csv_line(columns.iter().cloned())).as_bytes())
                .map_err(|e| failed("无法写入文件", e))?;
            *file = Some(out);
            written.push(path);
            Ok(())
        }
        Sink::Xlsx { workbook, sheet, row, names, .. } => {
            let xlsx_error = |e: rust_xlsxwriter::XlsxError| failed("无法导出为 Excel", e);
            let title = sheet_name(name, names);
            let new = workbook.add_worksheet_with_constant_memory().map_err(xlsx_error)?;
            new.set_name(&title).map_err(xlsx_error)?;
            let bold = Format::new().set_bold();
            for (c, column) in columns.iter().enumerate() {
                new.write_string_with_format(0, c as u16, column, &bold).map_err(xlsx_error)?;
                new.set_column_width(c as u16, (column.chars().count() as f64 + 4.0).clamp(10.0, 40.0)).map_err(xlsx_error)?;
            }
            new.set_freeze_panes(1, 0).map_err(xlsx_error)?;
            *sheet = Some(names.len() - 1);
            *row = 0;
            Ok(())
        }
    })
}

/// Rows of the current table, cells as `files::Export` has them.
pub fn rows(id: &str, rows: &[Vec<serde_json::Value>]) -> Result<(), DatabaseError> {
    with(id, |sink| match sink {
        Sink::Text { .. } => Err(failed("无法导出", "SQL 脚本只接受文本")),
        Sink::Csv { file, .. } => {
            let file = file.as_mut().ok_or_else(|| failed("无法导出", "还没有开始一张表"))?;
            for row in rows {
                file.write_all(csv_line(row.iter().map(cell_text)).as_bytes()).map_err(|e| failed("无法写入文件", e))?;
            }
            Ok(())
        }
        Sink::Xlsx { workbook, sheet, row, .. } => {
            let index = sheet.ok_or_else(|| failed("无法导出", "还没有开始一张表"))?;
            if *row as usize + rows.len() > SHEET_ROWS as usize {
                return Err(failed("无法导出为 Excel", format!("Excel 一张表最多 {SHEET_ROWS} 行；请导出为 CSV")));
            }
            let xlsx_error = |e: rust_xlsxwriter::XlsxError| failed("无法导出为 Excel", e);
            let current = workbook.worksheet_from_index(index).map_err(xlsx_error)?;
            for cells in rows {
                *row += 1;
                for (c, value) in cells.iter().enumerate() {
                    xlsx_cell(current, *row, c as u16, value).map_err(xlsx_error)?;
                }
            }
            Ok(())
        }
    })
}

/// Text of a SQL script.
pub fn text(id: &str, text: &str) -> Result<(), DatabaseError> {
    with(id, |sink| match sink {
        Sink::Text { file, .. } => file.write_all(text.as_bytes()).map_err(|e| failed("无法写入文件", e)),
        _ => Err(failed("无法导出", "只有 SQL 脚本接受文本")),
    })
}

/// Ends the export, its files complete.
pub fn finish(id: &str) -> Result<Written, DatabaseError> {
    let sink = SINKS.lock().unwrap().remove(id).ok_or_else(|| failed("无法导出", "导出已经结束"))?;
    match sink {
        Sink::Text { path, mut file } => {
            file.flush().map_err(|e| failed("无法写入文件", e))?;
            Ok(written(&path, 1))
        }
        Sink::Csv { target, file, written: files } => {
            if let Some(mut file) = file {
                file.flush().map_err(|e| failed("无法写入文件", e))?;
            }
            let path = match target {
                CsvTarget::File(path) | CsvTarget::Folder(path) => path,
            };
            Ok(written(&path, files.len()))
        }
        Sink::Xlsx { path, mut workbook, names, .. } => {
            if names.is_empty() {
                workbook.add_worksheet();
            }
            workbook.save(&path).map_err(|e| failed("无法写入文件", e))?;
            Ok(written(&path, 1))
        }
    }
}

/// Ends the export, removing what it wrote.
pub fn abort(id: &str) {
    let Some(sink) = SINKS.lock().unwrap().remove(id) else { return };
    match sink {
        Sink::Text { path, file } => {
            drop(file);
            let _ = std::fs::remove_file(path);
        }
        Sink::Csv { file, written, .. } => {
            drop(file);
            for path in written {
                let _ = std::fs::remove_file(path);
            }
        }
        // Nothing is on disk before `save`.
        Sink::Xlsx { .. } => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample() -> Export {
        serde_json::from_value(json!({
            "columns": ["ID", "NAME"],
            "rows": [[1, "a,b"], [2, null], [12345678901234567890u64, "say \"hi\"\nbye"]]
        }))
        .unwrap()
    }

    #[test]
    fn csv_quotes_what_needs_it_and_leaves_null_empty() {
        assert_eq!(
            csv(&sample()),
            "\u{feff}ID,NAME\r\n1,\"a,b\"\r\n2,\r\n12345678901234567890,\"say \"\"hi\"\"\nbye\"\r\n"
        );
    }

    #[test]
    fn xlsx_writes_a_workbook() {
        let path = std::env::temp_dir().join(format!("docklet-export-test-{}.xlsx", std::process::id()));
        xlsx(&sample(), &path).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        // A zip archive.
        assert_eq!(&bytes[..2], b"PK");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn scripts_read_as_utf8_without_their_byte_order_mark() {
        let path = std::env::temp_dir().join(format!("docklet-script-test-{}.sql", std::process::id()));
        std::fs::write(&path, "\u{feff}SELECT '中' FROM dual;").unwrap();
        assert_eq!(read_text(&path).unwrap(), "SELECT '中' FROM dual;");
        std::fs::write(&path, [0xff, 0xfe, 0x00]).unwrap();
        assert!(read_text(&path).is_err());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn an_export_writes_csv_files_per_table_and_sheets_per_table() {
        let dir = std::env::temp_dir().join(format!("docklet-sink-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let id = begin("csv", dir.clone(), true).unwrap();
        part(&id, "A/B", &["X".into()]).unwrap();
        rows(&id, &[vec![json!(1)], vec![json!("a,b")]]).unwrap();
        part(&id, "C", &["Y".into()]).unwrap();
        let done = finish(&id).unwrap();
        assert_eq!(done.files, 2);
        assert_eq!(std::fs::read_to_string(dir.join("A_B.csv")).unwrap(), "\u{feff}X\r\n1\r\n\"a,b\"\r\n");

        let book = dir.join("all.xlsx");
        let id = begin("xlsx", book.clone(), false).unwrap();
        for name in ["EMPLOYEES", "employees", "A_VERY_LONG_TABLE_NAME_OVER_THIRTY_ONE"] {
            part(&id, name, &["ID".into()]).unwrap();
            rows(&id, &[vec![json!(1)]]).unwrap();
        }
        finish(&id).unwrap();
        assert_eq!(&std::fs::read(&book).unwrap()[..2], b"PK");

        let script = dir.join("dump.sql");
        let id = begin("sql", script.clone(), false).unwrap();
        text(&id, "SELECT 1 FROM dual;\n").unwrap();
        abort(&id);
        assert!(!script.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sheet_names_are_short_safe_and_unique() {
        let mut taken = HashSet::new();
        assert_eq!(sheet_name("a:b", &mut taken), "a_b");
        assert_eq!(sheet_name("A:B", &mut taken), "A_B_2");
        assert_eq!(sheet_name(&"x".repeat(40), &mut taken).chars().count(), 31);
    }
}
