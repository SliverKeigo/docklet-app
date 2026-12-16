//! Manual in-app updater backed by GitHub Releases (`docklet-db/docklet-app`).
//!
//! Checks `releases/latest` on user request, selects the matching macOS/Windows
//! package, downloads with progress + SHA-256 verification against `SHA256SUMS.txt`,
//! and on explicit user action either performs atomic in-place replace + relaunch
//! (macOS `.app` bundle), wait-for-exit installer launch (Windows setup), or falls
//! back to opening the verified installer. Never downloads or restarts unprompted.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use docklet_driver_api::DatabaseError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::vault::{self, internal};

const REPO: &str = "docklet-db/docklet-app";
const USER_AGENT: &str = "Docklet-Updater/1.0";
const MAX_UPDATE_BYTES: u64 = 512 << 20;

static DL_RECEIVED: AtomicU64 = AtomicU64::new(0);
static DL_TOTAL: AtomicU64 = AtomicU64::new(0);
static DL_ACTIVE: AtomicBool = AtomicBool::new(false);
static VERIFIED_DOWNLOADS: LazyLock<Mutex<HashMap<PathBuf, String>>> = LazyLock::new(Default::default);

pub(crate) fn record_verified_download(canonical_path: PathBuf, sha256: String) {
    VERIFIED_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(canonical_path, sha256.to_ascii_lowercase());
}

fn clear_verified_download(canonical_path: &Path) {
    VERIFIED_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(canonical_path);
}

fn sha256_file(path: &Path) -> Result<String, DatabaseError> {
    let mut file = fs::File::open(path).map_err(|e| internal(format!("无法读取安装包进行校验：{e}")))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| internal(format!("读取安装包失败：{e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Re-hashes `target` on disk against the SHA-256 recorded during verified download.
/// Returns `Ok(true)` if verified and intact, `Ok(false)` if no recorded hash exists
/// (caller must fall back to manual open), or `Err` if the file was modified after download.
pub(crate) fn verify_recorded_hash(target: &Path) -> Result<bool, DatabaseError> {
    let expected = VERIFIED_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(target)
        .cloned();
    let Some(expected) = expected else {
        return Ok(false);
    };
    let actual = sha256_file(target)?;
    if !actual.eq_ignore_ascii_case(&expected) {
        return Err(internal("安装包文件已发生变化（SHA-256 校验不匹配），已取消自动安装，请重新下载"));
    }
    Ok(true)
}

/// Strips Windows `\\?\` / `\\?\UNC\` verbatim path prefixes produced by `fs::canonicalize`,
/// which legacy Windows tools (`explorer.exe`, `msiexec.exe`, setup installers) reject.
#[allow(dead_code)]
pub(crate) fn strip_windows_verbatim_str(raw: &str) -> String {
    if raw.get(..8).is_some_and(|p| p.eq_ignore_ascii_case(r"\\?\UNC\")) {
        format!(r"\\{}", &raw[8..])
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    }
}

#[cfg(windows)]
fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    match path.to_str() {
        Some(s) => PathBuf::from(strip_windows_verbatim_str(s)),
        None => path.to_path_buf(),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_url: String,
    pub notes: String,
    pub published_at: String,
    pub asset_name: Option<String>,
    pub download_url: Option<String>,
    pub asset_size: Option<u64>,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub active: bool,
    pub received: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedUpdate {
    pub path: String,
    pub file_name: String,
    pub verified: bool,
    /// `"replace_and_relaunch"` | `"quit_and_install"` | `"open_manual"`
    pub install_mode: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallOutcome {
    /// `"restarting"` when the app should call `Application.quit()`, or `"opened"` for manual install fallback.
    pub mode: String,
    pub message: String,
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Clone, Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

pub fn is_newer(latest: &str, current: &str) -> bool {
    vault::semver_newer(latest, current)
}

fn preferred_suffixes_for(os: &str, arch: &str) -> &'static [&'static str] {
    match (os, arch) {
        ("macos", "aarch64") => &["macos-arm64.zip", "macos-arm64.dmg"],
        ("macos", "x86_64") => &["macos-x86_64.zip", "macos-x86_64.dmg"],
        ("windows", "x86_64") => &["windows-x64-setup.exe", "windows-x64.msi", "windows-x64.zip"],
        ("windows", "aarch64") => &["windows-arm64-setup.exe", "windows-x64-setup.exe", "windows-arm64.zip", "windows-x64.zip"],
        ("linux", "x86_64") => &["linux-x64.deb", "linux-x64.tar.gz"],
        ("linux", "aarch64") => &["linux-arm64.deb", "linux-arm64.tar.gz"],
        _ => &[],
    }
}

fn preferred_suffixes() -> &'static [&'static str] {
    preferred_suffixes_for(std::env::consts::OS, std::env::consts::ARCH)
}

fn pick_asset<'a>(assets: &'a [GhAsset], suffixes: &[&str]) -> Option<&'a GhAsset> {
    suffixes
        .iter()
        .find_map(|suffix| assets.iter().find(|a| a.name.ends_with(suffix)))
}

/// Parses GNU/BSD `SHA256SUMS.txt` lines, safely skipping blank or comment lines.
pub(crate) fn parse_sha256_sums(text: &str, filename: &str) -> Option<String> {
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((hash, rest)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let name = rest.trim().trim_start_matches('*');
        if name == filename && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn http_agent(timeout_secs: u64) -> ureq::Agent {
    crate::http::agent(15, timeout_secs, Some(USER_AGENT))
}

pub fn check(current_version: &str) -> Result<UpdateCheckResult, DatabaseError> {
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let agent = http_agent(30);
    let mut resp = agent
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| internal(format!("检查更新失败（无法访问 GitHub）：{e}")))?;
    let body = resp
        .body_mut()
        .read_to_string()
        .map_err(|e| internal(format!("读取发布信息失败：{e}")))?;
    let release: GhRelease =
        serde_json::from_str(&body).map_err(|e| internal(format!("解析发布信息失败：{e}")))?;

    let latest_clean = release.tag_name.trim_start_matches(['v', 'V']).to_string();
    let current_clean = current_version.trim_start_matches(['v', 'V']).to_string();
    let has_update = is_newer(&latest_clean, &current_clean);

    let asset = pick_asset(&release.assets, preferred_suffixes());
    let mut sha256 = None;
    if let (Some(chosen), Some(sums_asset)) = (asset, release.assets.iter().find(|a| a.name == "SHA256SUMS.txt")) {
        if sums_asset.browser_download_url.starts_with("https://") {
            if let Ok(mut sums_resp) = agent.get(&sums_asset.browser_download_url).call() {
                if let Ok(sums_text) = sums_resp.body_mut().read_to_string() {
                    sha256 = parse_sha256_sums(&sums_text, &chosen.name);
                }
            }
        }
    }

    Ok(UpdateCheckResult {
        current_version: current_clean,
        latest_version: latest_clean,
        has_update,
        release_url: if release.html_url.is_empty() {
            format!("https://github.com/{REPO}/releases")
        } else {
            release.html_url
        },
        notes: release.body.unwrap_or_default().trim().to_string(),
        published_at: release.published_at.unwrap_or_default(),
        asset_name: asset.map(|a| a.name.clone()),
        download_url: asset.map(|a| a.browser_download_url.clone()),
        asset_size: asset.map(|a| a.size),
        sha256,
    })
}

pub fn progress() -> DownloadProgress {
    DownloadProgress {
        active: DL_ACTIVE.load(Ordering::Relaxed),
        received: DL_RECEIVED.load(Ordering::Relaxed),
        total: DL_TOTAL.load(Ordering::Relaxed),
    }
}

pub fn download(url: &str, file_name: &str, expected_sha256: Option<&str>) -> Result<DownloadedUpdate, DatabaseError> {
    if !url.starts_with("https://") {
        return Err(internal("仅允许通过 HTTPS 下载更新包"));
    }
    let safe_name = Path::new(file_name)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty() && !s.starts_with('.'))
        .ok_or_else(|| internal("更新包文件名无效"))?;

    if DL_ACTIVE.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return Err(internal("已有更新包正在下载，请稍候"));
    }

    let dir = vault::data_dir()?.join("updates");
    let dest = dir.join(safe_name);
    let mut rnd = [0u8; 4];
    let _ = getrandom::fill(&mut rnd);
    let partial = dir.join(format!("{safe_name}.{:02x}{:02x}{:02x}{:02x}.part", rnd[0], rnd[1], rnd[2], rnd[3]));

    DL_RECEIVED.store(0, Ordering::Relaxed);
    DL_TOTAL.store(0, Ordering::Relaxed);

    let result = (|| -> Result<DownloadedUpdate, DatabaseError> {
        fs::create_dir_all(&dir).map_err(|e| internal(format!("无法创建更新目录：{e}")))?;
        let mut resp = http_agent(600)
            .get(url)
            .call()
            .map_err(|e| internal(format!("下载更新包失败：{e}")))?;
        if let Some(len) = resp
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
        {
            if len > MAX_UPDATE_BYTES {
                return Err(internal("更新包体积超出安全上限"));
            }
            DL_TOTAL.store(len, Ordering::Relaxed);
        }

        let mut reader = resp.body_mut().as_reader();
        let mut file = fs::File::create(&partial).map_err(|e| internal(format!("无法写入更新包：{e}")))?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        let mut received: u64 = 0;

        loop {
            let n = reader.read(&mut buf).map_err(|e| internal(format!("下载中断：{e}")))?;
            if n == 0 {
                break;
            }
            received = received.saturating_add(n as u64);
            if received > MAX_UPDATE_BYTES {
                return Err(internal("更新包体积超出安全上限"));
            }
            file.write_all(&buf[..n]).map_err(|e| internal(format!("写入磁盘失败：{e}")))?;
            hasher.update(&buf[..n]);
            DL_RECEIVED.store(received, Ordering::Relaxed);
        }
        file.flush().map_err(|e| internal(format!("写入磁盘失败：{e}")))?;
        drop(file);

        let verified_sha256 = if let Some(expected) = expected_sha256.filter(|s| !s.trim().is_empty()) {
            let actual: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
            if !actual.eq_ignore_ascii_case(expected.trim()) {
                return Err(internal("下载文件 SHA-256 校验失败，已自动清理损坏文件"));
            }
            Some(actual)
        } else {
            None
        };
        let verified = verified_sha256.is_some();

        if dest.exists() {
            let _ = fs::remove_file(&dest);
        }
        fs::rename(&partial, &dest).map_err(|e| internal(format!("无法保存更新包：{e}")))?;

        let canonical = fs::canonicalize(&dest).unwrap_or_else(|_| dest.clone());
        if let Some(hash) = verified_sha256 {
            record_verified_download(canonical, hash);
        } else {
            clear_verified_download(&canonical);
        }

        let install_mode = choose_install_mode(&dest, verified).to_string();
        Ok(DownloadedUpdate {
            path: dest.to_string_lossy().into_owned(),
            file_name: safe_name.to_string(),
            verified,
            install_mode,
        })
    })();

    DL_ACTIVE.store(false, Ordering::Relaxed);
    if result.is_err() {
        let _ = fs::remove_file(&partial);
    }
    result
}

/// Validates that `path` points to an existing file strictly inside `<data_dir>/updates`.
pub(crate) fn validated_installer_path(path: &str, updates_dir: &Path) -> Result<PathBuf, DatabaseError> {
    let target = fs::canonicalize(path).map_err(|_| internal("找不到已下载的安装包，请重新下载"))?;
    let root = fs::canonicalize(updates_dir).map_err(|_| internal("找不到更新包目录，请重新下载"))?;
    if !target.is_file() || !target.starts_with(&root) {
        return Err(internal("拒绝打开非更新目录内的文件"));
    }
    Ok(target)
}

/// Resolves the enclosing `.app` bundle from an executable path like
/// `/Applications/Docklet.app/Contents/MacOS/Docklet`, rejecting read-only DMG
/// volumes (`/Volumes/...`) and Gatekeeper App Translocation sandboxes.
pub(crate) fn detect_macos_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name().and_then(|s| s.to_str()) != Some("MacOS") {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name().and_then(|s| s.to_str()) != Some("Contents") {
        return None;
    }
    let bundle = contents_dir.parent()?;
    if bundle.extension().and_then(|s| s.to_str()) != Some("app") {
        return None;
    }
    let s = bundle.to_string_lossy();
    if s.starts_with("/Volumes/") || s.contains("/AppTranslocation/") {
        return None;
    }
    Some(bundle.to_path_buf())
}

fn is_dir_writable(dir: &Path) -> bool {
    let mut rnd = [0u8; 4];
    let _ = getrandom::fill(&mut rnd);
    let probe = dir.join(format!(
        ".docklet-update-probe-{}-{:02x}{:02x}{:02x}{:02x}",
        std::process::id(),
        rnd[0],
        rnd[1],
        rnd[2],
        rnd[3]
    ));
    match fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(target_os = "macos")]
fn writable_current_macos_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let bundle = detect_macos_app_bundle(&exe)?;
    let parent = bundle.parent()?;
    if is_dir_writable(parent) { Some(bundle) } else { None }
}

pub(crate) fn choose_install_mode(path: &Path, verified: bool) -> &'static str {
    if !verified {
        return "open_manual";
    }
    detect_install_mode(path)
}

fn detect_install_mode(path: &Path) -> &'static str {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    #[cfg(target_os = "macos")]
    {
        if matches!(ext.as_str(), "zip" | "dmg") && writable_current_macos_bundle().is_some() {
            return "replace_and_relaunch";
        }
        return "open_manual";
    }
    #[cfg(windows)]
    {
        if matches!(ext.as_str(), "exe" | "msi") {
            return "quit_and_install";
        }
        return "open_manual";
    }
    #[cfg(all(not(target_os = "macos"), not(windows)))]
    {
        let _ = ext;
        "open_manual"
    }
}

#[cfg(target_os = "macos")]
const MACOS_SWAP_SCRIPT: &str = r#"
PID="$1"
DEST="$2"
SRC="$3"
STAGE="$4"
PKG="$5"
is_alive() {
  kill -0 "$1" 2>/dev/null || return 1
  st="$(/bin/ps -o stat= -p "$1" 2>/dev/null | /usr/bin/tr -d ' \t')"
  [ -n "$st" ] && [ "${st#Z}" = "$st" ]
}
i=0
while is_alive "$PID"; do
  i=$((i + 1))
  if [ "$i" -ge 100 ]; then
    rm -rf -- "$STAGE" 2>/dev/null || true
    exit 1
  fi
  sleep 0.2
done
sleep 0.3
BACKUP="${DEST}.docklet-old.$$"
rm -rf -- "$BACKUP" 2>/dev/null || true
if [ -e "$DEST" ]; then
  if ! mv -- "$DEST" "$BACKUP"; then
    rm -rf -- "$STAGE" 2>/dev/null || true
    if [ -z "${DOCKLET_SKIP_RELAUNCH:-}" ]; then open "$DEST" >/dev/null 2>&1 || true; fi
    exit 1
  fi
fi
if mv -- "$SRC" "$DEST"; then
  rm -rf -- "$BACKUP" "$STAGE" "$PKG" 2>/dev/null || true
  /usr/bin/xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
  if [ -z "${DOCKLET_SKIP_RELAUNCH:-}" ]; then open "$DEST" >/dev/null 2>&1 || true; fi
else
  if [ -e "$BACKUP" ]; then
    rm -rf -- "$DEST" 2>/dev/null || true
    mv -- "$BACKUP" "$DEST" 2>/dev/null || true
  fi
  rm -rf -- "$STAGE" 2>/dev/null || true
  if [ -z "${DOCKLET_SKIP_RELAUNCH:-}" ]; then open "$DEST" >/dev/null 2>&1 || true; fi
  exit 1
fi
"#;

#[cfg(target_os = "macos")]
fn find_extracted_app(dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() && p.extension().and_then(|s| s.to_str()) == Some("app") {
            let macos = p.join("Contents").join("MacOS");
            if macos.is_dir() && fs::read_dir(&macos).ok().is_some_and(|mut it| it.next().is_some()) {
                return Some(p);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
pub(crate) fn extract_macos_app(archive: &Path, staging_dir: &Path) -> Result<PathBuf, DatabaseError> {
    fs::create_dir_all(staging_dir).map_err(|e| internal(format!("无法创建临时解压目录：{e}")))?;
    let ext = archive.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let res = (|| -> Result<PathBuf, DatabaseError> {
        if ext == "zip" {
            let out = Command::new("/usr/bin/ditto")
                .args(["-x", "-k"])
                .arg(archive)
                .arg(staging_dir)
                .output()
                .map_err(|e| internal(format!("解压更新包失败：{e}")))?;
            if !out.status.success() {
                let stderr = String::from_utf8_lossy(&out.stderr);
                return Err(internal(format!("解压更新包失败：{}", stderr.trim())));
            }
        } else if ext == "dmg" {
            let mount_dir = staging_dir.join("mnt");
            fs::create_dir_all(&mount_dir).map_err(|e| internal(format!("无法创建镜像挂载目录：{e}")))?;
            let attach = Command::new("/usr/bin/hdiutil")
                .args(["attach", "-nobrowse", "-readonly", "-mountpoint"])
                .arg(&mount_dir)
                .arg(archive)
                .output()
                .map_err(|e| internal(format!("挂载 DMG 失败：{e}")))?;
            if !attach.status.success() {
                let stderr = String::from_utf8_lossy(&attach.stderr);
                return Err(internal(format!("挂载 DMG 失败：{}", stderr.trim())));
            }
            let copy_res = (|| -> Result<(), DatabaseError> {
                let mounted_app = find_extracted_app(&mount_dir)
                    .ok_or_else(|| internal("DMG 中未找到有效的 .app 应用包"))?;
                let name = mounted_app.file_name().unwrap_or_else(|| std::ffi::OsStr::new("Docklet.app"));
                let dest = staging_dir.join(name);
                let cp = Command::new("/usr/bin/ditto")
                    .arg(&mounted_app)
                    .arg(&dest)
                    .output()
                    .map_err(|e| internal(format!("复制新版应用失败：{e}")))?;
                if !cp.status.success() {
                    let stderr = String::from_utf8_lossy(&cp.stderr);
                    return Err(internal(format!("复制新版应用失败：{}", stderr.trim())));
                }
                Ok(())
            })();
            let _ = Command::new("/usr/bin/hdiutil").args(["detach", "-force"]).arg(&mount_dir).output();
            copy_res?;
        } else {
            return Err(internal("不支持的 macOS 更新包格式"));
        }

        let app = find_extracted_app(staging_dir)
            .ok_or_else(|| internal("更新包中未找到有效的 .app 应用包"))?;
        let _ = Command::new("/usr/bin/xattr")
            .args(["-dr", "com.apple.quarantine"])
            .arg(&app)
            .output();
        Ok(app)
    })();

    if res.is_err() {
        let _ = fs::remove_dir_all(staging_dir);
    }
    res
}

#[cfg(target_os = "macos")]
fn spawn_macos_swap(pid: u32, dest: &Path, src: &Path, stage: &Path, pkg: &Path) -> Result<(), DatabaseError> {
    Command::new("/usr/bin/nohup")
        .arg("/bin/sh")
        .arg("-c")
        .arg(MACOS_SWAP_SCRIPT)
        .arg("_")
        .arg(pid.to_string())
        .arg(dest)
        .arg(src)
        .arg(stage)
        .arg(pkg)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| internal(format!("无法启动自动替换升级任务：{e}")))?;
    Ok(())
}

/// Applies a verified installer inside `<data_dir>/updates`:
/// - macOS writable `.app` bundle: extracts new `.app`, spawns atomic replace+relaunch helper, and returns `mode = "restarting"`.
/// - Windows `.exe`/`.msi`: spawns a wait-for-exit launcher so the installer runs cleanly after exit, returning `mode = "restarting"`.
/// - Otherwise (dev mode, read-only volume, portable `.zip`): opens the installer manually and returns `mode = "opened"`.
pub fn install_update(path: &str) -> Result<InstallOutcome, DatabaseError> {
    let updates_dir = vault::data_dir()?.join("updates");
    install_update_in(path, &updates_dir)
}

pub(crate) fn install_update_in(path: &str, updates_dir: &Path) -> Result<InstallOutcome, DatabaseError> {
    let target = validated_installer_path(path, updates_dir)?;
    let can_auto_install = verify_recorded_hash(&target)?;
    let ext = target.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();

    #[cfg(target_os = "macos")]
    {
        if can_auto_install && matches!(ext.as_str(), "zip" | "dmg") {
            if let Some(current_app) = writable_current_macos_bundle() {
                let stage_parent = current_app.parent().unwrap_or(updates_dir);
                let mut rnd = [0u8; 4];
                let _ = getrandom::fill(&mut rnd);
                let staging = stage_parent.join(format!(
                    ".docklet-update-staging-{}-{:02x}{:02x}{:02x}{:02x}",
                    std::process::id(),
                    rnd[0],
                    rnd[1],
                    rnd[2],
                    rnd[3]
                ));
                let new_app = extract_macos_app(&target, &staging)?;
                if let Err(err) = spawn_macos_swap(std::process::id(), &current_app, &new_app, &staging, &target) {
                    let _ = fs::remove_dir_all(&staging);
                    return Err(err);
                }
                return Ok(InstallOutcome {
                    mode: "restarting".into(),
                    message: "正在退出当前版本并自动替换为新版本…".into(),
                });
            }
        }
        Command::new("open")
            .arg(&target)
            .spawn()
            .map_err(|e| internal(format!("无法打开安装包：{e}")))?;
        Ok(InstallOutcome {
            mode: "opened".into(),
            message: format!("已打开安装包「{}」", target.file_name().and_then(|s| s.to_str()).unwrap_or("")),
        })
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let launch_target = strip_verbatim_prefix(&target);
        if can_auto_install && (ext == "exe" || ext == "msi") {
            let ps_script = r#"
$pidToWait = [int]$env:DOCKLET_UPDATE_PID
$exited = $false
for ($i = 0; $i -lt 100; $i++) {
  if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) { $exited = $true; break }
  Start-Sleep -Milliseconds 200
}
if (-not $exited) { exit 1 }
Start-Sleep -Milliseconds 300
if ($env:DOCKLET_UPDATE_KIND -eq 'msi') {
  Start-Process -FilePath 'msiexec.exe' -ArgumentList "/i `"$env:DOCKLET_UPDATE_INSTALLER`""
} else {
  Start-Process -FilePath $env:DOCKLET_UPDATE_INSTALLER
}
"#;
            Command::new("powershell.exe")
                .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps_script])
                .env("DOCKLET_UPDATE_PID", std::process::id().to_string())
                .env("DOCKLET_UPDATE_INSTALLER", &launch_target)
                .env("DOCKLET_UPDATE_KIND", &ext)
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| internal(format!("无法启动自动升级任务：{e}")))?;
            return Ok(InstallOutcome {
                mode: "restarting".into(),
                message: "正在退出当前应用并自动启动安装程序…".into(),
            });
        }
        Command::new("explorer")
            .arg(format!("/select,{}", launch_target.display()))
            .spawn()
            .map_err(|e| internal(format!("无法打开安装包所在目录：{e}")))?;
        Ok(InstallOutcome {
            mode: "opened".into(),
            message: format!("已定位安装包「{}」", target.file_name().and_then(|s| s.to_str()).unwrap_or("")),
        })
    }

    #[cfg(all(not(target_os = "macos"), not(windows)))]
    {
        let _ = (ext, can_auto_install);
        Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .map_err(|e| internal(format!("无法打开安装包：{e}")))?;
        Ok(InstallOutcome {
            mode: "opened".into(),
            message: format!("已打开安装包「{}」", target.file_name().and_then(|s| s.to_str()).unwrap_or("")),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_prefixes_and_lengths() {
        assert!(is_newer("v0.2.0", "0.1.0"));
        assert!(is_newer("0.1.10", "0.1.9"));
        assert!(is_newer("1.0", "0.9.9"));
        assert!(is_newer("1.0.0", "1.0.0-beta.1"));
        assert!(is_newer("1.0.1+build5", "1.0.0"));
        assert!(!is_newer("0.1.0", "0.1.0"));
        assert!(!is_newer("0.1.0", "0.2.0"));
    }

    #[test]
    fn parses_sha256sums_lines_with_blanks_and_comments() {
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let sums = format!("# release checksums\n\n{a}  Docklet-0.2.0-macos-arm64.dmg\n\n{b} *Docklet-0.2.0-windows-x64-setup.exe\n");
        assert_eq!(parse_sha256_sums(&sums, "Docklet-0.2.0-macos-arm64.dmg"), Some(a));
        assert_eq!(parse_sha256_sums(&sums, "Docklet-0.2.0-windows-x64-setup.exe"), Some(b));
        assert_eq!(parse_sha256_sums(&sums, "missing.dmg"), None);
    }

    #[test]
    fn installer_open_rejects_paths_outside_updates_dir() {
        let dir = std::env::temp_dir().join(format!("docklet-upd-{}", std::process::id()));
        let updates = dir.join("updates");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&updates).unwrap();
        let inside = updates.join("Docklet.dmg");
        let outside = dir.join("evil.sh");
        fs::write(&inside, b"ok").unwrap();
        fs::write(&outside, b"evil").unwrap();

        assert!(validated_installer_path(inside.to_str().unwrap(), &updates).is_ok());
        assert!(validated_installer_path(outside.to_str().unwrap(), &updates).is_err());
        assert!(validated_installer_path(updates.join("../evil.sh").to_str().unwrap(), &updates).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detect_macos_app_bundle_handles_installed_dev_dmg_and_translocated_paths() {
        assert_eq!(
            detect_macos_app_bundle(Path::new("/Applications/Docklet.app/Contents/MacOS/Docklet")),
            Some(PathBuf::from("/Applications/Docklet.app"))
        );
        assert_eq!(
            detect_macos_app_bundle(Path::new("/Users/keigo/Applications/Docklet.app/Contents/MacOS/Docklet")),
            Some(PathBuf::from("/Users/keigo/Applications/Docklet.app"))
        );
        assert_eq!(
            detect_macos_app_bundle(Path::new("/Volumes/Docklet 0.3.2/Docklet.app/Contents/MacOS/Docklet")),
            None
        );
        assert_eq!(
            detect_macos_app_bundle(Path::new(
                "/private/var/folders/xx/yy/T/AppTranslocation/1234/d/Docklet.app/Contents/MacOS/Docklet"
            )),
            None
        );
        assert_eq!(
            detect_macos_app_bundle(Path::new("/Users/keigo/Docklet/docklet-app/target/debug/docklet")),
            None
        );
    }

    #[test]
    fn pick_asset_prefers_macos_zip_over_dmg_for_seamless_update() {
        let assets = vec![
            GhAsset { name: "Docklet-0.3.3-macos-arm64.dmg".into(), browser_download_url: "https://ex/dmg".into(), size: 10 },
            GhAsset { name: "Docklet-0.3.3-macos-arm64.zip".into(), browser_download_url: "https://ex/zip".into(), size: 10 },
        ];
        assert_eq!(
            pick_asset(&assets, &["macos-arm64.zip", "macos-arm64.dmg"]).map(|a| a.name.as_str()),
            Some("Docklet-0.3.3-macos-arm64.zip")
        );
        // Falls back cleanly to DMG if zip is absent.
        let dmg_only = vec![assets[0].clone()];
        assert_eq!(
            pick_asset(&dmg_only, &["macos-arm64.zip", "macos-arm64.dmg"]).map(|a| a.name.as_str()),
            Some("Docklet-0.3.3-macos-arm64.dmg")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_zip_extract_and_swap_script_replaces_bundle_and_rolls_back_on_error() {
        let root = std::env::temp_dir().join(format!("docklet-swap-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dest_app = root.join("Apps").join("Docklet.app");
        let new_src_app = root.join("build").join("Docklet.app");
        fs::create_dir_all(dest_app.join("Contents/MacOS")).unwrap();
        fs::write(dest_app.join("Contents/MacOS/Docklet"), b"old-0.3.2").unwrap();
        fs::create_dir_all(new_src_app.join("Contents/MacOS")).unwrap();
        fs::write(new_src_app.join("Contents/MacOS/Docklet"), b"new-0.3.3").unwrap();

        // Package zip exactly like CI release.yml (`ditto -c -k --sequesterRsrc --keepParent`).
        let pkg_zip = root.join("Docklet-0.3.3-macos-arm64.zip");
        let pack = Command::new("/usr/bin/ditto")
            .args(["-c", "-k", "--sequesterRsrc", "--keepParent"])
            .arg(&new_src_app)
            .arg(&pkg_zip)
            .output()
            .unwrap();
        assert!(pack.status.success(), "ditto pack failed");

        // Extract with our real `extract_macos_app`.
        let stage = root.join("staging");
        let extracted = extract_macos_app(&pkg_zip, &stage).unwrap();
        assert_eq!(fs::read(extracted.join("Contents/MacOS/Docklet")).unwrap(), b"new-0.3.3");

        // Run real swap script waiting on a short-lived child process (reaped on a thread like launchd).
        let mut dummy = Command::new("/bin/sleep").arg("0.1").spawn().unwrap();
        let dummy_pid = dummy.id();
        let reaper = std::thread::spawn(move || {
            let _ = dummy.wait();
        });
        let swap = Command::new("/bin/sh")
            .arg("-c")
            .arg(MACOS_SWAP_SCRIPT)
            .arg("_")
            .arg(dummy_pid.to_string())
            .arg(&dest_app)
            .arg(&extracted)
            .arg(&stage)
            .arg(&pkg_zip)
            .env("DOCKLET_SKIP_RELAUNCH", "1")
            .output()
            .unwrap();
        let _ = reaper.join();
        assert!(swap.status.success(), "swap script failed: {}", String::from_utf8_lossy(&swap.stderr));
        assert_eq!(fs::read(dest_app.join("Contents/MacOS/Docklet")).unwrap(), b"new-0.3.3");
        assert!(!stage.exists(), "staging directory should be cleaned up");
        assert!(!pkg_zip.exists(), "downloaded zip archive should be cleaned up");

        // Verify rollback when SRC does not exist: original bundle must remain intact.
        let stage2 = root.join("staging2");
        fs::create_dir_all(&stage2).unwrap();
        let missing_src = stage2.join("DoesNotExist.app");
        let swap_fail = Command::new("/bin/sh")
            .arg("-c")
            .arg(MACOS_SWAP_SCRIPT)
            .arg("_")
            .arg("99999999")
            .arg(&dest_app)
            .arg(&missing_src)
            .arg(&stage2)
            .arg(root.join("missing.zip"))
            .env("DOCKLET_SKIP_RELAUNCH", "1")
            .output()
            .unwrap();
        assert!(!swap_fail.status.success());
        assert_eq!(
            fs::read(dest_app.join("Contents/MacOS/Docklet")).unwrap(),
            b"new-0.3.3",
            "original app must be restored on failure"
        );
        assert!(!stage2.exists(), "staging2 should be cleaned up even on failure");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_unc_and_normal_paths() {
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\C:\Users\Alice\AppData\Roaming\Docklet\updates\Docklet.exe"),
            r"C:\Users\Alice\AppData\Roaming\Docklet\updates\Docklet.exe"
        );
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\UNC\fileserver\share\Docklet 0.3.5.msi"),
            r"\\fileserver\share\Docklet 0.3.5.msi"
        );
        assert_eq!(
            strip_windows_verbatim_str(r"\\?\unc\server\share\pkg.exe"),
            r"\\server\share\pkg.exe"
        );
        assert_eq!(strip_windows_verbatim_str(r"C:\normal\path.exe"), r"C:\normal\path.exe");
        assert_eq!(strip_windows_verbatim_str("/Applications/Docklet.app"), "/Applications/Docklet.app");
        assert_eq!(strip_windows_verbatim_str("中文路径"), "中文路径");
    }

    #[test]
    fn unverified_download_forces_open_manual_install_mode() {
        for name in [
            "Docklet-0.3.5-macos-arm64.zip",
            "Docklet-0.3.5-macos-arm64.dmg",
            "Docklet-0.3.5-windows-x64-setup.exe",
            "Docklet-0.3.5-windows-x64.msi",
        ] {
            assert_eq!(choose_install_mode(Path::new(name), false), "open_manual");
        }
    }

    #[test]
    fn install_update_rejects_toctou_tampering_and_falls_back_when_unrecorded() {
        let dir = std::env::temp_dir().join(format!("docklet-toctou-test-{}", std::process::id()));
        let updates = dir.join("updates");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&updates).unwrap();

        let pkg = updates.join("Docklet-0.3.5-macos-arm64.zip");
        fs::write(&pkg, b"authentic-package-bytes").unwrap();
        let canonical = fs::canonicalize(&pkg).unwrap();
        let expected_hash = vault::hex_sha256(b"authentic-package-bytes");
        record_verified_download(canonical.clone(), expected_hash);

        // Unmodified file passes verification.
        assert_eq!(verify_recorded_hash(&canonical).unwrap(), true);

        // Tamper with the file on disk after download -> install_update_in MUST reject it.
        fs::write(&pkg, b"tampered-package-bytes").unwrap();
        let err = install_update_in(pkg.to_str().unwrap(), &updates).unwrap_err();
        assert!(err.to_string().contains("SHA-256"), "expected SHA-256 mismatch error, got: {err}");

        // Unrecorded file returns Ok(false) so auto-install is disabled (manual fallback only).
        clear_verified_download(&canonical);
        assert_eq!(verify_recorded_hash(&canonical).unwrap(), false);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn preferred_suffixes_select_linux_packages() {
        let assets = vec![
            GhAsset { name: "Docklet-0.3.10-macos-arm64.zip".into(), browser_download_url: "https://example/mac".into(), size: 10 },
            GhAsset { name: "Docklet-0.3.10-linux-x64.tar.gz".into(), browser_download_url: "https://example/tgz".into(), size: 20 },
            GhAsset { name: "Docklet-0.3.10-linux-x64.deb".into(), browser_download_url: "https://example/deb".into(), size: 30 },
        ];
        assert_eq!(
            pick_asset(&assets, preferred_suffixes_for("linux", "x86_64")).map(|a| a.name.as_str()),
            Some("Docklet-0.3.10-linux-x64.deb")
        );
        let tar_only = vec![assets[0].clone(), assets[1].clone()];
        assert_eq!(
            pick_asset(&tar_only, preferred_suffixes_for("linux", "x86_64")).map(|a| a.name.as_str()),
            Some("Docklet-0.3.10-linux-x64.tar.gz")
        );
    }
}
