//! Manual in-app updater backed by GitHub Releases (`SliverKeigo/docklet-app`).
//!
//! Checks `releases/latest` on user request, selects the matching macOS/Windows
//! archive, downloads with progress + SHA-256 verification against `SHA256SUMS.txt`,
//! and opens the installer natively. Never auto-downloads or auto-restarts.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use docklet_driver_api::DatabaseError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::vault;

const REPO: &str = "SliverKeigo/docklet-app";
const USER_AGENT: &str = "Docklet-Updater/1.0";

static DL_RECEIVED: AtomicU64 = AtomicU64::new(0);
static DL_TOTAL: AtomicU64 = AtomicU64::new(0);
static DL_ACTIVE: AtomicBool = AtomicBool::new(false);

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

#[derive(Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

fn internal(msg: impl Into<String>) -> DatabaseError {
    DatabaseError::Internal { message: msg.into() }
}

/// Compares dotted semver versions (`v0.2.0` > `0.1.9`).
pub fn is_newer(latest: &str, current: &str) -> bool {
    let parse = |s: &str| -> Vec<u64> {
        s.trim()
            .trim_start_matches(['v', 'V'])
            .split('-')
            .next()
            .unwrap_or("")
            .split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let a = parse(latest);
    let b = parse(current);
    let len = a.len().max(b.len());
    for i in 0..len {
        let av = a.get(i).copied().unwrap_or(0);
        let bv = b.get(i).copied().unwrap_or(0);
        if av != bv {
            return av > bv;
        }
    }
    false
}

/// Picks the preferred installer suffix for this OS & CPU architecture.
fn preferred_suffixes() -> &'static [&'static str] {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => &["macos-arm64.dmg", "macos-arm64.zip"],
        ("macos", "x86_64") => &["macos-x86_64.dmg", "macos-x86_64.zip"],
        ("windows", "x86_64") => &["windows-x64-setup.exe", "windows-x64.msi", "windows-x64.zip"],
        ("windows", "aarch64") => &["windows-arm64-setup.exe", "windows-x64-setup.exe", "windows-arm64.zip", "windows-x64.zip"],
        _ => &[],
    }
}

fn pick_asset<'a>(assets: &'a [GhAsset], suffixes: &[&str]) -> Option<&'a GhAsset> {
    for suffix in suffixes {
        if let Some(found) = assets.iter().find(|a| a.name.ends_with(suffix)) {
            return Some(found);
        }
    }
    None
}

fn parse_sha256_sums(text: &str, filename: &str) -> Option<String> {
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?.trim_start_matches('*');
        if name == filename && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn http_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(std::time::Duration::from_secs(30)))
        .user_agent(USER_AGENT)
        .build()
        .into()
}

pub fn check(current_version: &str) -> Result<UpdateCheckResult, DatabaseError> {
    let url = format!("https://api.github.com/repos/{REPO}/releases/latest");
    let agent = http_agent();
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
        if let Ok(mut sums_resp) = agent.get(&sums_asset.browser_download_url).call() {
            if let Ok(sums_text) = sums_resp.body_mut().read_to_string() {
                sha256 = parse_sha256_sums(&sums_text, &chosen.name);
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
        .filter(|s| !s.is_empty())
        .ok_or_else(|| internal("更新包文件名无效"))?;

    let dir = vault::data_dir()?.join("updates");
    fs::create_dir_all(&dir).map_err(|e| internal(format!("无法创建更新目录：{e}")))?;
    let dest = dir.join(safe_name);
    let partial = dir.join(format!("{safe_name}.part"));

    DL_RECEIVED.store(0, Ordering::Relaxed);
    DL_TOTAL.store(0, Ordering::Relaxed);
    DL_ACTIVE.store(true, Ordering::Relaxed);

    let result = (|| -> Result<DownloadedUpdate, DatabaseError> {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(std::time::Duration::from_secs(600)))
            .user_agent(USER_AGENT)
            .build()
            .into();
        let mut resp = agent
            .get(url)
            .call()
            .map_err(|e| internal(format!("下载更新包失败：{e}")))?;
        if let Some(len) = resp
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
        {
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
            file.write_all(&buf[..n]).map_err(|e| internal(format!("写入磁盘失败：{e}")))?;
            hasher.update(&buf[..n]);
            received += n as u64;
            DL_RECEIVED.store(received, Ordering::Relaxed);
        }
        file.flush().map_err(|e| internal(format!("写入磁盘失败：{e}")))?;
        drop(file);

        let verified = if let Some(expected) = expected_sha256.filter(|s| !s.trim().is_empty()) {
            let actual: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
            if !actual.eq_ignore_ascii_case(expected.trim()) {
                let _ = fs::remove_file(&partial);
                return Err(internal("下载文件 SHA-256 校验失败，已自动清理损坏文件"));
            }
            true
        } else {
            false
        };

        if dest.exists() {
            let _ = fs::remove_file(&dest);
        }
        fs::rename(&partial, &dest).map_err(|e| internal(format!("无法保存更新包：{e}")))?;

        Ok(DownloadedUpdate {
            path: dest.to_string_lossy().into_owned(),
            file_name: safe_name.to_string(),
            verified,
        })
    })();

    DL_ACTIVE.store(false, Ordering::Relaxed);
    if result.is_err() {
        let _ = fs::remove_file(&partial);
    }
    result
}

/// Opens the downloaded installer natively (`.dmg` mounts on macOS; `.zip` reveals/opens).
pub fn open_installer(path: &str) -> Result<(), DatabaseError> {
    let target = PathBuf::from(path);
    if !target.exists() {
        return Err(internal("找不到已下载的安装包，请重新下载"));
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&target)
            .spawn()
            .map_err(|e| internal(format!("无法打开安装包：{e}")))?;
        Ok(())
    }
    #[cfg(windows)]
    {
        let ext = target
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext == "exe" {
            std::process::Command::new(&target)
                .spawn()
                .map_err(|e| internal(format!("无法启动安装程序：{e}")))?;
        } else if ext == "msi" {
            std::process::Command::new("msiexec")
                .arg("/i")
                .arg(&target)
                .spawn()
                .map_err(|e| internal(format!("无法启动 MSI 安装程序：{e}")))?;
        } else {
            std::process::Command::new("explorer")
                .arg(format!("/select,{}", target.display()))
                .spawn()
                .map_err(|e| internal(format!("无法打开安装包所在目录：{e}")))?;
        }
        Ok(())
    }
    #[cfg(all(not(target_os = "macos"), not(windows)))]
    {
        std::process::Command::new("xdg-open")
            .arg(target.parent().unwrap_or(&target))
            .spawn()
            .map_err(|e| internal(format!("无法打开安装包所在目录：{e}")))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_prefixes_and_lengths() {
        assert!(is_newer("v0.2.0", "0.1.0"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(is_newer("0.1.10", "0.1.2"));
        assert!(!is_newer("0.1.0", "0.1.0"));
        assert!(!is_newer("0.1.0", "0.2.0"));
    }

    #[test]
    fn parses_sha256sums_lines() {
        let sums = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  Docklet-0.2.0-macos-arm64.dmg\nbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb *Docklet-0.2.0-windows-x64.zip\n";
        assert_eq!(
            parse_sha256_sums(sums, "Docklet-0.2.0-macos-arm64.dmg").as_deref(),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );
        assert_eq!(
            parse_sha256_sums(sums, "Docklet-0.2.0-windows-x64.zip").as_deref(),
            Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
        );
        assert_eq!(parse_sha256_sums(sums, "missing.dmg"), None);
    }
}
