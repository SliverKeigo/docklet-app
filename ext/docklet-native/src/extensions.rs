//! Optional out-of-process Tool Extensions in `<data dir>/extensions`:
//! each directory holds `manifest.json` and its executable, invoked on-demand
//! via JSON-over-stdin/stdout (`EXT_API_VERSION`). Never auto-downloaded.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use docklet_driver_api::{api_compatible, DatabaseError};
use serde::{Deserialize, Serialize};

use crate::catalog::{self, Package};
use crate::drivers::{self, SettingSpec, Status};
use crate::vault::{self, hex_sha256, internal, DriverState};

pub const EXT_API_VERSION: &str = "0.1.0";
const BUILTIN_EXT_REGISTRY: &str = include_str!("../ext_registry.json");
const MAX_EXT_PACKAGE: u64 = 128 << 20;
const MAX_EXT_OUTPUT: usize = 32 << 20;
const INVOKE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionChoice {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandOption {
    pub key: String,
    pub label: String,
    #[serde(rename = "type", default = "default_text")]
    pub kind: String,
    #[serde(default)]
    pub default: serde_json::Value,
    #[serde(default)]
    pub choices: Vec<OptionChoice>,
}

fn default_text() -> String {
    "text".into()
}

fn default_dialog() -> String {
    "dialog".into()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandSpec {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub description: String,
    /// Mount slot: `"connection" | "schema" | "table" | "query" | "global"`.
    pub slot: String,
    /// Presentation mode: `"dialog"` (default) or `"tab"`.
    #[serde(default = "default_dialog")]
    pub display: String,
    /// Context inputs required from Docklet core (`"schemaMetadata" | "tableMetadata" | "targetTable" | "queryResult"`).
    #[serde(default)]
    pub inputs: Vec<String>,
    #[serde(default)]
    pub options: Vec<CommandOption>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionManifest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub version: String,
    pub api_version: String,
    pub executable: String,
    #[serde(default)]
    pub commands: Vec<CommandSpec>,
    #[serde(default)]
    pub settings: Vec<SettingSpec>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionInfo {
    #[serde(flatten)]
    pub manifest: ExtensionManifest,
    pub dir: String,
    pub enabled: bool,
    pub status: Status,
    pub values: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtCatalogEntry {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub version: String,
    pub api_version: String,
    #[serde(default)]
    pub repository: String,
    #[serde(default)]
    pub packages: BTreeMap<String, Package>,
}

impl ExtCatalogEntry {
    pub fn package(&self) -> Option<&Package> {
        if !api_compatible(EXT_API_VERSION, &self.api_version) {
            return None;
        }
        self.packages.get(catalog::platform()?)
    }
}

#[derive(Deserialize)]
struct ExtRegistry {
    extensions: Vec<ExtCatalogEntry>,
}

fn executable_in(dir: &Path, name: &str) -> PathBuf {
    let path = dir.join(name);
    if cfg!(windows) && path.extension().is_none() {
        path.with_extension("exe")
    } else {
        path
    }
}

impl ExtensionInfo {
    fn executable(&self) -> PathBuf {
        executable_in(Path::new(&self.dir), &self.manifest.executable)
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(self.executable());
        cmd.current_dir(&self.dir);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        for spec in &self.manifest.settings {
            if let Some(val) = self.values.get(&spec.key).map(|v| v.trim()).filter(|v| !v.is_empty()) {
                cmd.env(&spec.env, drivers::expand_home(val));
            }
        }
        cmd
    }
}

pub fn extensions_dir() -> Result<PathBuf, DatabaseError> {
    Ok(vault::data_dir()?.join("extensions"))
}

pub fn read_manifest(dir: &Path) -> Result<ExtensionManifest, String> {
    let text = fs::read_to_string(dir.join("manifest.json")).map_err(|e| format!("manifest.json: {e}"))?;
    let manifest: ExtensionManifest = serde_json::from_str(&text).map_err(|e| format!("manifest.json: {e}"))?;
    if !drivers::is_safe_id(&manifest.id) {
        return Err(format!("扩展 id「{}」只能含字母、数字、- 和 _", manifest.id));
    }
    if manifest.executable.is_empty()
        || manifest.executable.contains(['/', '\\', ':'])
        || manifest.executable.starts_with('.')
    {
        return Err("executable 必须是扩展目录里的文件名".into());
    }
    Ok(manifest)
}

pub fn scan(dir: &Path, states: &HashMap<String, DriverState>) -> Vec<ExtensionInfo> {
    let mut found: Vec<ExtensionInfo> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.') && entry.path().is_dir())
        .filter_map(|entry| {
            let manifest = read_manifest(&entry.path()).ok()?;
            let state = states.get(&manifest.id).cloned().unwrap_or_default();
            Some(ExtensionInfo {
                dir: entry.path().to_string_lossy().into_owned(),
                enabled: state.enabled,
                status: Status::Ready,
                values: state.settings,
                manifest,
            })
        })
        .collect();
    found.sort_by(|a, b| a.manifest.name.cmp(&b.manifest.name).then(a.manifest.id.cmp(&b.manifest.id)));
    for info in &mut found {
        info.status = if !api_compatible(EXT_API_VERSION, &info.manifest.api_version) {
            Status::Incompatible
        } else if !info.executable().is_file() {
            Status::Missing
        } else if !info.enabled {
            Status::Disabled
        } else {
            Status::Ready
        };
    }
    found
}

pub fn installed() -> Result<Vec<ExtensionInfo>, DatabaseError> {
    Ok(scan(&extensions_dir()?, &vault::extension_states()?))
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let target = to.join(entry.file_name());
        if ft.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Copies an extension directory atomically into `<data_dir>/extensions/<id>`.
pub fn install_into(source: &Path, dir: &Path) -> Result<ExtensionManifest, DatabaseError> {
    let manifest = read_manifest(source).map_err(internal)?;
    if !executable_in(source, &manifest.executable).is_file() {
        return Err(internal(format!("{} 里没有可执行文件 {}", source.display(), manifest.executable)));
    }
    fs::create_dir_all(dir).map_err(|e| internal(format!("无法创建扩展目录：{e}")))?;
    let target = dir.join(&manifest.id);
    if target.exists() {
        if let (Ok(s), Ok(t)) = (fs::canonicalize(source), fs::canonicalize(&target)) {
            if s == t {
                return Ok(manifest);
            }
        }
    }
    let mut rnd = [0u8; 4];
    let _ = getrandom::fill(&mut rnd);
    let suffix = format!("{:02x}{:02x}{:02x}{:02x}", rnd[0], rnd[1], rnd[2], rnd[3]);
    let stage = dir.join(format!(".stage-{}-{suffix}", manifest.id));
    let backup = dir.join(format!(".backup-{}-{suffix}", manifest.id));
    if let Err(e) = copy_dir(source, &stage) {
        let _ = fs::remove_dir_all(&stage);
        return Err(internal(format!("安装扩展失败：{e}")));
    }
    drivers::swap_staged_dir(&stage, &target, &backup, "扩展")?;
    Ok(manifest)
}

pub fn uninstall_from(id: &str, dir: &Path) -> Result<(), DatabaseError> {
    if !drivers::is_safe_id(id) {
        return Err(internal(format!("非法扩展 id：{id}")));
    }
    let target = dir.join(id);
    if target.exists() {
        fs::remove_dir_all(&target).map_err(|e| internal(format!("无法删除扩展目录：{e}")))?;
    }
    Ok(())
}

fn read_stderr_capped(mut reader: impl Read, limit: usize) -> String {
    let mut captured = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let remaining = limit.saturating_sub(captured.len());
                if remaining > 0 {
                    captured.extend_from_slice(&chunk[..n.min(remaining)]);
                }
                // Keep draining past `limit` to EOF so the child never receives SIGPIPE.
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&captured).into_owned()
}

/// Executes an installed, enabled extension one-shot with `request_json` on stdin and returns its JSON stdout.
pub fn invoke_in(id: &str, request_json: &str, dir: &Path, states: &HashMap<String, DriverState>) -> Result<String, DatabaseError> {
    let info = scan(dir, states)
        .into_iter()
        .find(|e| e.manifest.id == id)
        .ok_or_else(|| internal(format!("未安装扩展「{id}」")))?;
    if info.status != Status::Ready {
        return Err(internal(format!("扩展「{}」当前不可用（状态：{:?}）", info.manifest.name, info.status)));
    }

    let mut child = info
        .command()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| internal(format!("无法启动扩展「{}」：{e}", info.manifest.name)))?;

    let mut stdin = child.stdin.take().ok_or_else(|| internal("无法连接扩展 stdin"))?;
    let payload = request_json.as_bytes().to_vec();
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&payload);
        let _ = stdin.flush();
    });

    let stdout_pipe = child.stdout.take().ok_or_else(|| internal("无法连接扩展 stdout"))?;
    let stderr_pipe = child.stderr.take().ok_or_else(|| internal("无法连接扩展 stderr"))?;

    let out_reader = std::thread::spawn(move || -> std::io::Result<Vec<u8>> {
        let mut buf = Vec::new();
        stdout_pipe.take((MAX_EXT_OUTPUT + 1) as u64).read_to_end(&mut buf)?;
        Ok(buf)
    });
    let err_reader = std::thread::spawn(move || -> String { read_stderr_capped(stderr_pipe, 64 * 1024) });

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if start.elapsed() >= INVOKE_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(internal(format!("扩展「{}」执行超时（超过 30 秒）", info.manifest.name)));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => return Err(internal(format!("等待扩展「{}」退出失败：{e}", info.manifest.name))),
        }
    };
    let _ = writer.join();
    let stdout = out_reader
        .join()
        .map_err(|_| internal("读取扩展输出线程异常"))?
        .map_err(|e| internal(format!("读取扩展输出失败：{e}")))?;
    let stderr = err_reader.join().unwrap_or_default();

    if stdout.len() > MAX_EXT_OUTPUT {
        return Err(internal(format!("扩展「{}」输出超过 32 MB 上限", info.manifest.name)));
    }
    if !status.success() {
        let detail = stderr.trim();
        let msg = if detail.is_empty() {
            format!("扩展「{}」异常退出（{}）", info.manifest.name, status)
        } else {
            format!("扩展「{}」执行失败：{detail}", info.manifest.name)
        };
        return Err(internal(msg));
    }

    let text = String::from_utf8(stdout).map_err(|_| internal("扩展输出不是有效 UTF-8"))?;
    // Validate JSON envelope before handing back to TSX.
    let _: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| internal(format!("扩展「{}」返回了无效 JSON：{e}", info.manifest.name)))?;
    Ok(text)
}

pub fn invoke(id: &str, request_json: &str) -> Result<String, DatabaseError> {
    invoke_in(id, request_json, &extensions_dir()?, &vault::extension_states()?)
}

// --- Manual catalog discovery (same SHA-256 + exact size check as drivers, never auto-installed) ---

pub fn builtin_catalog() -> Vec<ExtCatalogEntry> {
    serde_json::from_str::<ExtRegistry>(BUILTIN_EXT_REGISTRY)
        .expect("ext_registry.json parses")
        .extensions
}

static EXT_ENTRIES: Mutex<Option<Vec<ExtCatalogEntry>>> = Mutex::new(None);

pub fn refresh_catalog() {
    *EXT_ENTRIES.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

fn fetch_latest(agent: &ureq::Agent, entry: &ExtCatalogEntry) -> Option<ExtCatalogEntry> {
    if entry.repository.is_empty() {
        return None;
    }
    let url = format!("https://github.com/{}/releases/latest/download/extension.json", entry.repository);
    let mut resp = agent.get(&url).call().ok()?;
    let bytes = resp.body_mut().with_config().limit(1 << 20).read_to_vec().ok()?;
    let mut newer: ExtCatalogEntry = serde_json::from_slice(&bytes).ok()?;
    newer.repository = entry.repository.clone();
    (newer.id == entry.id && newer.package().is_some()).then_some(newer)
}

pub fn catalog_entries() -> Vec<ExtCatalogEntry> {
    if let Some(cached) = EXT_ENTRIES.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return cached;
    }
    let base = builtin_catalog();
    let shared = crate::http::agent(10, 15, None);
    let fresh: Vec<ExtCatalogEntry> = std::thread::scope(|s| {
        let handles: Vec<_> = base
            .into_iter()
            .map(|e| s.spawn(|| fetch_latest(&shared, &e).unwrap_or(e)))
            .collect();
        handles.into_iter().map(|h| h.join().expect("ext catalog worker")).collect()
    });
    *EXT_ENTRIES.lock().unwrap_or_else(|e| e.into_inner()) = Some(fresh.clone());
    fresh
}

pub fn install_from_catalog(id: &str, dir: &Path) -> Result<ExtensionManifest, DatabaseError> {
    let entry = catalog_entries()
        .into_iter()
        .find(|e| e.id == id)
        .ok_or_else(|| internal(format!("扩展目录中没有「{id}」")))?;
    let package = entry.package().ok_or_else(|| {
        internal(format!(
            "扩展「{}」暂未发布适用于当前平台（{}）的安装包，可先通过「从本地目录安装…」安装",
            entry.name,
            catalog::platform().unwrap_or("未知平台")
        ))
    })?;
    if !package.url.starts_with("https://") {
        return Err(internal(format!("拒绝非 HTTPS 下载地址：{}", package.url)));
    }
    let agent = crate::http::agent(15, 180, None);
    let limit = MAX_EXT_PACKAGE.min(package.size.saturating_add(1));
    let mut resp = agent.get(&package.url).call().map_err(|e| internal(format!("下载扩展失败：{e}")))?;
    let bytes = resp
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|e| internal(format!("读取扩展包失败：{e}")))?;
    if bytes.len() as u64 != package.size {
        return Err(internal(format!("扩展包大小不符：应为 {} 字节，实际 {} 字节", package.size, bytes.len())));
    }
    if !hex_sha256(&bytes).eq_ignore_ascii_case(&package.sha256) {
        return Err(internal("扩展包 SHA-256 校验失败，已放弃安装"));
    }

    fs::create_dir_all(dir).map_err(|e| internal(format!("无法创建扩展目录：{e}")))?;
    let mut rnd = [0u8; 4];
    let _ = getrandom::fill(&mut rnd);
    let staging = dir.join(format!(".download-{}-{:02x}{:02x}{:02x}{:02x}", entry.id, rnd[0], rnd[1], rnd[2], rnd[3]));
    fs::create_dir_all(&staging).map_err(|e| internal(format!("无法创建临时目录：{e}")))?;
    let res = catalog::unpack(&bytes, &staging).and_then(|()| {
        let manifest = read_manifest(&staging).map_err(internal)?;
        if manifest.id != entry.id {
            return Err(internal(format!("扩展包 id 不匹配：期望 {}，实际 {}", entry.id, manifest.id)));
        }
        install_into(&staging, dir)
    });
    let _ = fs::remove_dir_all(&staging);
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_ext_catalog_lists_er_and_schema_diff() {
        let list = builtin_catalog();
        assert!(list.iter().any(|e| e.id == "er-diagram"));
        assert!(list.iter().any(|e| e.id == "schema-diff"));
    }

    #[cfg(unix)]
    #[test]
    fn install_scan_and_invoke_round_trip() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("docklet-ext-test-{}", std::process::id()));
        let src = base.join("src");
        let store = base.join("extensions");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&src).unwrap();

        let manifest = format!(
            r#"{{
              "id":"echo-tool",
              "name":"Echo Tool",
              "description":"test",
              "version":"0.1.0",
              "apiVersion":"{EXT_API_VERSION}",
              "executable":"run.sh",
              "commands":[{{"id":"ping","label":"Ping","slot":"table"}}]
            }}"#
        );
        fs::write(src.join("manifest.json"), manifest).unwrap();
        let script = src.join("run.sh");
        fs::write(&script, "#!/bin/sh\ncat\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let installed = install_into(&src, &store).unwrap();
        assert_eq!(installed.id, "echo-tool");

        let mut states = HashMap::new();
        let list = scan(&store, &states);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].status, Status::Ready);

        let reply = invoke_in("echo-tool", r#"{"ok":true,"title":"pong"}"#, &store, &states).unwrap();
        assert!(reply.contains("\"pong\""));

        // Disabled extension refuses invocation.
        states.insert("echo-tool".into(), DriverState { enabled: false, settings: BTreeMap::new() });
        assert!(invoke_in("echo-tool", r#"{}"#, &store, &states).is_err());

        uninstall_from("echo-tool", &store).unwrap();
        assert!(scan(&store, &HashMap::new()).is_empty());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_ignores_hidden_staging_download_and_backup_dirs() {
        let base = std::env::temp_dir().join(format!("docklet-ext-hidden-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();

        let make = |dir: &Path| {
            fs::create_dir_all(dir).unwrap();
            let manifest = format!(
                r#"{{"id":"demo","name":"Demo","version":"0.1.0","apiVersion":"{EXT_API_VERSION}","executable":"run"}}"#
            );
            fs::write(dir.join("manifest.json"), manifest).unwrap();
            fs::write(executable_in(dir, "run"), "").unwrap();
        };
        make(&base.join("demo"));
        for hidden in [".stage-demo-aabbccdd", ".download-demo-11223344", ".backup-demo-deadbeef"] {
            make(&base.join(hidden));
        }

        let list = scan(&base, &HashMap::new());
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].manifest.id, "demo");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn read_stderr_capped_handles_non_utf8_and_drains_over_64k() {
        let mut raw = Vec::new();
        raw.extend_from_slice(b"err-prefix-");
        raw.extend_from_slice(&[0xFF, 0xFE]);
        raw.extend_from_slice(b"-middle-");
        raw.resize(128 * 1024, b'A');
        let mut cursor = std::io::Cursor::new(raw);
        let decoded = read_stderr_capped(&mut cursor, 64 * 1024);
        assert!(decoded.starts_with("err-prefix-\u{FFFD}\u{FFFD}-middle-"));
        assert!(decoded.len() >= 64 * 1024);
        // Entire input must be drained to EOF (no unread trailing bytes).
        assert_eq!(cursor.position() as usize, 128 * 1024);
    }

    #[cfg(unix)]
    #[test]
    fn invoke_drains_large_stderr_without_sigpipe_and_decodes_non_utf8_error() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("docklet-ext-stderr-{}", std::process::id()));
        let store = base.join("extensions");
        let _ = fs::remove_dir_all(&base);

        // 1. Noisy stderr (> 100 KiB with invalid UTF-8 bytes) + valid JSON stdout succeeds without SIGPIPE.
        let noisy = store.join("noisy");
        fs::create_dir_all(&noisy).unwrap();
        fs::write(
            noisy.join("manifest.json"),
            format!(r#"{{"id":"noisy","name":"Noisy","version":"0.1.0","apiVersion":"{EXT_API_VERSION}","executable":"run.sh"}}"#),
        )
        .unwrap();
        let run_noisy = noisy.join("run.sh");
        fs::write(
            &run_noisy,
            "#!/bin/sh\nprintf '\\377\\376' >&2\ndd if=/dev/zero bs=1024 count=100 2>/dev/null | tr '\\000' 'x' >&2\nprintf '{\"ok\":true}'\n",
        )
        .unwrap();
        fs::set_permissions(&run_noisy, fs::Permissions::from_mode(0o755)).unwrap();

        let out = invoke_in("noisy", "{}", &store, &HashMap::new()).unwrap();
        assert_eq!(out, r#"{"ok":true}"#);

        // 2. Non-UTF-8 stderr on non-zero exit preserves readable error message via lossy decoding.
        let bad = store.join("bad-utf8");
        fs::create_dir_all(&bad).unwrap();
        fs::write(
            bad.join("manifest.json"),
            format!(r#"{{"id":"bad-utf8","name":"BadUtf8","version":"0.1.0","apiVersion":"{EXT_API_VERSION}","executable":"run.sh"}}"#),
        )
        .unwrap();
        let run_bad = bad.join("run.sh");
        fs::write(&run_bad, "#!/bin/sh\nprintf 'boom:\\377\\376:tail\\n' >&2\nexit 1\n").unwrap();
        fs::set_permissions(&run_bad, fs::Permissions::from_mode(0o755)).unwrap();

        let err = invoke_in("bad-utf8", "{}", &store, &HashMap::new()).unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("boom:") && msg.contains(":tail"), "unexpected stderr msg: {msg}");

        let _ = fs::remove_dir_all(&base);
    }
}
