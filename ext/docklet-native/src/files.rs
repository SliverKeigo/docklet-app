//! Files the user picks with the system's dialogs: SQL scripts, zero-alloc
//! streaming CSV exports, and constant-memory Excel workbooks.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use docklet_driver_api::DatabaseError;
use rust_xlsxwriter::{Format, Workbook};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
pub struct Export {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
}

fn failed(what: &str, error: impl std::fmt::Display) -> DatabaseError {
    DatabaseError::Internal { message: format!("{what}：{error}") }
}

pub fn read_text(path: &Path) -> Result<String, DatabaseError> {
    let bytes = std::fs::read(path).map_err(|e| failed("无法读取文件", e))?;
    let text = String::from_utf8(bytes).map_err(|_| failed("无法读取文件", "不是 UTF-8 编码的文本"))?;
    Ok(text.strip_prefix('\u{feff}').map(str::to_owned).unwrap_or(text))
}

pub fn write_text(path: &Path, text: &str) -> Result<(), DatabaseError> {
    std::fs::write(path, text).map_err(|e| failed("无法写入文件", e))
}

/// Writes one RFC 4180 CSV field directly into `out` with zero heap allocations.
fn write_csv_str(out: &mut impl Write, text: &str) -> std::io::Result<()> {
    let needs_quote = text.bytes().any(|b| matches!(b, b',' | b'"' | b'\r' | b'\n'))
        || text.starts_with(' ')
        || text.ends_with(' ');
    if !needs_quote {
        return out.write_all(text.as_bytes());
    }
    out.write_all(b"\"")?;
    let mut start = 0;
    for (i, b) in text.bytes().enumerate() {
        if b == b'"' {
            out.write_all(&text.as_bytes()[start..i])?;
            out.write_all(b"\"\"")?;
            start = i + 1;
        }
    }
    out.write_all(&text.as_bytes()[start..])?;
    out.write_all(b"\"")
}

fn write_csv_header(out: &mut impl Write, cols: &[String]) -> std::io::Result<()> {
    out.write_all(b"\xEF\xBB\xBF")?;
    for (i, col) in cols.iter().enumerate() {
        if i > 0 {
            out.write_all(b",")?;
        }
        write_csv_str(out, col)?;
    }
    out.write_all(b"\r\n")
}

fn write_csv_row(out: &mut impl Write, row: &[serde_json::Value]) -> std::io::Result<()> {
    for (i, value) in row.iter().enumerate() {
        if i > 0 {
            out.write_all(b",")?;
        }
        match value {
            serde_json::Value::Null => {}
            serde_json::Value::String(s) => write_csv_str(out, s)?,
            serde_json::Value::Bool(b) => out.write_all(if *b { b"true" } else { b"false" })?,
            serde_json::Value::Number(n) => write!(out, "{n}")?,
            other => write_csv_str(out, &other.to_string())?,
        }
    }
    out.write_all(b"\r\n")
}

/// Counts significant digits (ignoring `-`, `.`, and leading zeros) so Excel's
/// 15-digit IEEE-754 precision limit handles negative and decimal numbers accurately.
fn significant_digits(s: &str) -> usize {
    let core = s.split(['e', 'E']).next().unwrap_or(s);
    core.bytes()
        .filter(|b| b.is_ascii_digit())
        .skip_while(|&b| b == b'0')
        .count()
}

fn xlsx_cell(
    sheet: &mut rust_xlsxwriter::Worksheet,
    r: u32,
    c: usize,
    value: &serde_json::Value,
) -> Result<(), rust_xlsxwriter::XlsxError> {
    if c > u16::MAX as usize {
        return Ok(());
    }
    let col = c as u16;
    match value {
        serde_json::Value::Null => Ok(()),
        serde_json::Value::String(s) => sheet.write_string(r, col, s).map(|_| ()),
        serde_json::Value::Bool(b) => sheet.write_boolean(r, col, *b).map(|_| ()),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if i.unsigned_abs() < 1_000_000_000_000_000 {
                    return sheet.write_number(r, col, i as f64).map(|_| ());
                }
            }
            let text = n.to_string();
            if let Some(f) = n.as_f64().filter(|f| f.is_finite() && f.abs() < 9_007_199_254_740_992.0 && significant_digits(&text) <= 15) {
                sheet.write_number(r, col, f).map(|_| ())
            } else {
                sheet.write_string(r, col, &text).map(|_| ())
            }
        }
        other => sheet.write_string(r, col, other.to_string()).map(|_| ()),
    }
}

/// Writes an in-memory `Export` through the same streaming CSV / constant-memory XLSX path.
pub fn write_export(format: &str, export: &Export, path: &Path) -> Result<(), DatabaseError> {
    let id = begin(format, path.to_path_buf(), false)?;
    let res = part(&id, "Sheet1", &export.columns)
        .and_then(|()| rows(&id, &export.rows))
        .and_then(|()| finish(&id).map(|_| ()));
    if res.is_err() {
        abort(&id);
    }
    res
}

const SHEET_ROWS: u32 = 1_048_575;

enum Sink {
    Text { path: PathBuf, file: BufWriter<File> },
    Csv { target: CsvTarget, file: Option<BufWriter<File>>, written: Vec<PathBuf>, names: HashSet<String> },
    Xlsx { path: PathBuf, workbook: Box<Workbook>, sheet: Option<usize>, row: u32, names: HashSet<String> },
}

enum CsvTarget {
    File(PathBuf),
    Folder(PathBuf),
}

static SINKS: LazyLock<Mutex<HashMap<String, Sink>>> = LazyLock::new(Default::default);
static NEXT: AtomicU64 = AtomicU64::new(1);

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
    File::create(path)
        .map(|f| BufWriter::with_capacity(64 * 1024, f))
        .map_err(|e| failed("无法写入文件", e))
}

pub fn begin(format: &str, path: PathBuf, folder: bool) -> Result<String, DatabaseError> {
    let sink = match format {
        "sql" => Sink::Text { file: create(&path)?, path },
        "csv" => Sink::Csv {
            target: if folder { CsvTarget::Folder(path) } else { CsvTarget::File(path) },
            file: None,
            written: Vec::new(),
            names: HashSet::new(),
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

fn safe_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| if "\\/:*?\"<>|[]".contains(c) || c.is_control() { '_' } else { c })
        .collect();
    let trimmed = clean.trim_matches([' ', '.']);
    if trimmed.is_empty() { "table".to_owned() } else { trimmed.to_owned() }
}

fn is_windows_reserved(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    )
}

fn csv_file_stem(name: &str, taken: &mut HashSet<String>) -> String {
    let mut base = safe_name(name);
    if is_windows_reserved(&base) {
        base.push('_');
    }
    let mut candidate = base.clone();
    let mut n = 2;
    while taken.contains(&candidate.to_lowercase()) {
        candidate = format!("{base}_{n}");
        n += 1;
    }
    taken.insert(candidate.to_lowercase());
    candidate
}

/// Valid Excel sheet name: <= 31 chars, never empty, never starts/ends with `'`,
/// never reserved `"HISTORY"`, and unique case-insensitively.
pub(crate) fn sheet_name(name: &str, taken: &mut HashSet<String>) -> String {
    let truncated: String = safe_name(name).chars().take(31).collect();
    let cleaned = truncated.trim_matches('\'').to_owned();
    let base = if cleaned.is_empty() {
        "Sheet".to_owned()
    } else if cleaned.eq_ignore_ascii_case("history") {
        format!("{cleaned}_1")
    } else {
        cleaned
    };
    let mut candidate = base.clone();
    let mut n = 2;
    while taken.contains(&candidate.to_lowercase()) {
        let suffix = format!("_{n}");
        let prefix: String = base.chars().take(31 - suffix.len()).collect();
        candidate = format!("{}{}", prefix.trim_end_matches('\''), suffix);
        n += 1;
    }
    taken.insert(candidate.to_lowercase());
    candidate
}

pub fn part(id: &str, name: &str, columns: &[String]) -> Result<(), DatabaseError> {
    with(id, |sink| match sink {
        Sink::Text { .. } => Ok(()),
        Sink::Csv { target, file, written, names } => {
            if let Some(mut done) = file.take() {
                done.flush().map_err(|e| failed("无法写入文件", e))?;
            }
            let path = match target {
                CsvTarget::File(path) if written.is_empty() => path.clone(),
                CsvTarget::File(_) => return Err(failed("无法导出", "一个 CSV 文件只能放一张表")),
                CsvTarget::Folder(dir) => dir.join(format!("{}.csv", csv_file_stem(name, names))),
            };
            let mut out = create(&path)?;
            write_csv_header(&mut out, columns).map_err(|e| failed("无法写入文件", e))?;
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
                if c > u16::MAX as usize {
                    break;
                }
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

pub fn rows(id: &str, rows: &[Vec<serde_json::Value>]) -> Result<(), DatabaseError> {
    with(id, |sink| match sink {
        Sink::Text { .. } => Err(failed("无法导出", "SQL 脚本只接受文本")),
        Sink::Csv { file, .. } => {
            let file = file.as_mut().ok_or_else(|| failed("无法导出", "还没有开始一张表"))?;
            for row in rows {
                write_csv_row(file, row).map_err(|e| failed("无法写入文件", e))?;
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
                    xlsx_cell(current, *row, c, value).map_err(xlsx_error)?;
                }
            }
            Ok(())
        }
    })
}

pub fn text(id: &str, text: &str) -> Result<(), DatabaseError> {
    with(id, |sink| match sink {
        Sink::Text { file, .. } => file.write_all(text.as_bytes()).map_err(|e| failed("无法写入文件", e)),
        _ => Err(failed("无法导出", "只有 SQL 脚本接受文本")),
    })
}

pub fn finish(id: &str) -> Result<Written, DatabaseError> {
    let sink = SINKS.lock().unwrap().remove(id).ok_or_else(|| failed("无法导出", "导出已经结束"))?;
    match sink {
        Sink::Text { path, mut file } => {
            if let Err(e) = file.flush() {
                drop(file);
                let _ = std::fs::remove_file(&path);
                return Err(failed("无法写入文件", e));
            }
            Ok(written(&path, 1))
        }
        Sink::Csv { target, file, written: files, .. } => {
            if let Some(mut file) = file {
                if let Err(e) = file.flush() {
                    drop(file);
                    for p in &files {
                        let _ = std::fs::remove_file(p);
                    }
                    return Err(failed("无法写入文件", e));
                }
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
        let mut buf = Vec::new();
        let s = sample();
        write_csv_header(&mut buf, &s.columns).unwrap();
        for r in &s.rows {
            write_csv_row(&mut buf, r).unwrap();
        }
        assert_eq!(
            String::from_utf8(buf).unwrap(),
            "\u{feff}ID,NAME\r\n1,\"a,b\"\r\n2,\r\n12345678901234567890,\"say \"\"hi\"\"\nbye\"\r\n"
        );
    }

    #[test]
    fn xlsx_writes_a_workbook() {
        let path = std::env::temp_dir().join(format!("docklet-export-test-{}.xlsx", std::process::id()));
        write_export("xlsx", &sample(), &path).unwrap();
        let bytes = std::fs::read(&path).unwrap();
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
        // Colliding sanitized name must not overwrite A_B.csv
        part(&id, "A:B", &["Y".into()]).unwrap();
        part(&id, "CON", &["Z".into()]).unwrap();
        let done = finish(&id).unwrap();
        assert_eq!(done.files, 3);
        assert_eq!(std::fs::read_to_string(dir.join("A_B.csv")).unwrap(), "\u{feff}X\r\n1\r\n\"a,b\"\r\n");
        assert!(dir.join("A_B_2.csv").exists());
        assert!(dir.join("CON_.csv").exists());

        let book = dir.join("all.xlsx");
        let id = begin("xlsx", book.clone(), false).unwrap();
        let trailing_quote = format!("{}'b", "a".repeat(30));
        for name in ["EMPLOYEES", "employees", "HISTORY", &trailing_quote, "A_VERY_LONG_TABLE_NAME_OVER_THIRTY_ONE"] {
            part(&id, name, &["ID".into()]).unwrap();
            rows(&id, &[vec![json!(-123456789012345i64)]]).unwrap();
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
        assert_ne!(sheet_name("HISTORY", &mut taken).to_ascii_lowercase(), "history");
        let q = sheet_name(&format!("{}'b", "a".repeat(30)), &mut taken);
        assert!(!q.ends_with('\''));
        assert!(q.chars().count() <= 31);
        assert_eq!(sheet_name(&"x".repeat(40), &mut taken).chars().count(), 31);
    }
}
