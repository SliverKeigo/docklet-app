//! Downloadable drivers: `registry.json` refreshed concurrently from each
//! repository's latest GitHub release (`driver.json`). Every `.tar.gz` is
//! verified by exact byte size and SHA-256 before unpacking.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use docklet_driver_api::{api_compatible, DatabaseError, DatabaseKind, API_VERSION};
use serde::{Deserialize, Serialize};

use crate::drivers::{self, Manifest};
use crate::vault::{hex_sha256, internal};

const BUILTIN: &str = include_str!("../registry.json");
const MAX_PACKAGE: u64 = 256 << 20;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Package {
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub kind: DatabaseKind,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub version: String,
    pub api_version: String,
    #[serde(default)]
    pub repository: String,
    pub packages: BTreeMap<String, Package>,
}

impl Entry {
    pub fn package(&self) -> Option<&Package> {
        if !api_compatible(API_VERSION, &self.api_version) {
            return None;
        }
        self.packages.get(platform()?)
    }
}

#[derive(Deserialize)]
struct Registry {
    drivers: Vec<Entry>,
}

pub fn platform() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some("darwin-arm64"),
        ("macos", "x86_64") => Some("darwin-x64"),
        ("linux", "x86_64") => Some("linux-x64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        ("windows", "x86_64") => Some("windows-x64"),
        ("windows", "aarch64") => Some("windows-arm64"),
        _ => None,
    }
}

pub fn builtin() -> Vec<Entry> {
    serde_json::from_str::<Registry>(BUILTIN).expect("registry.json parses").drivers
}

fn agent(timeout_secs: u64) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(6)))
        .timeout_global(Some(Duration::from_secs(timeout_secs)))
        .build()
        .into()
}

fn download(agent: &ureq::Agent, url: &str, limit: u64) -> Result<Vec<u8>, String> {
    if !url.starts_with("https://") {
        return Err(format!("拒绝非 HTTPS 下载地址：{url}"));
    }
    let mut response = agent.get(url).call().map_err(|e| format!("下载 {url} 失败：{e}"))?;
    response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|e| format!("下载 {url} 失败：{e}"))
}

fn latest(agent: &ureq::Agent, entry: &Entry) -> Option<Entry> {
    if entry.repository.is_empty() {
        return None;
    }
    let url = format!("https://github.com/{}/releases/latest/download/driver.json", entry.repository);
    let mut newer: Entry = serde_json::from_slice(&download(agent, &url, 1 << 20).ok()?).ok()?;
    newer.repository = entry.repository.clone();
    (newer.id == entry.id && newer.kind == entry.kind && newer.package().is_some()).then_some(newer)
}

static ENTRIES: Mutex<Option<Vec<Entry>>> = Mutex::new(None);

pub fn refresh() {
    *ENTRIES.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

#[cfg(test)]
pub fn newer(a: &str, b: &str) -> bool {
    crate::vault::semver_newer(a, b)
}

/// Fetches all driver registries concurrently without holding the global cache mutex.
pub fn entries() -> Vec<Entry> {
    if let Some(cached) = ENTRIES.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return cached;
    }
    let base = builtin();
    let shared = agent(12);
    let fresh: Vec<Entry> = std::thread::scope(|s| {
        let handles: Vec<_> = base
            .into_iter()
            .map(|e| s.spawn(|| latest(&shared, &e).unwrap_or(e)))
            .collect();
        handles.into_iter().map(|h| h.join().expect("catalog worker")).collect()
    });
    let mut guard = ENTRIES.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(fresh.clone());
    fresh
}

pub fn install_package(entry: &Entry, package: &Package, bytes: &[u8], dir: &Path) -> Result<Manifest, DatabaseError> {
    if !drivers::is_safe_id(&entry.id) {
        return Err(internal(format!("非法驱动 id：{}", entry.id)));
    }
    if bytes.len() as u64 != package.size {
        return Err(internal(format!("驱动包大小不对：应为 {} 字节，下载到 {} 字节", package.size, bytes.len())));
    }
    if !hex_sha256(bytes).eq_ignore_ascii_case(&package.sha256) {
        return Err(internal("驱动包的 sha256 校验不通过，已放弃安装"));
    }
    fs::create_dir_all(dir).map_err(|e| internal(format!("无法创建驱动目录：{e}")))?;
    let mut rnd = [0u8; 4];
    let _ = getrandom::fill(&mut rnd);
    let staging = dir.join(format!(".download-{}-{:02x}{:02x}{:02x}{:02x}", entry.id, rnd[0], rnd[1], rnd[2], rnd[3]));
    fs::create_dir_all(&staging).map_err(|e| internal(format!("无法解压驱动：{e}")))?;
    let result = unpack(bytes, &staging).and_then(|()| {
        let manifest = drivers::read_manifest(&staging).map_err(internal)?;
        if manifest.id != entry.id || manifest.kind != entry.kind {
            return Err(internal(format!("驱动包里是 {}，不是 {}", manifest.id, entry.id)));
        }
        drivers::install_into(&staging, dir)
    });
    let _ = fs::remove_dir_all(&staging);
    result
}

/// Only plain files at the archive's top level: nothing lands outside `into`.
pub(crate) fn unpack(bytes: &[u8], into: &Path) -> Result<(), DatabaseError> {
    let broken = |e: std::io::Error| internal(format!("驱动包无法解压：{e}"));
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes));
    for entry in archive.entries().map_err(broken)? {
        let mut entry = entry.map_err(broken)?;
        let path = entry.path().map_err(broken)?.into_owned();
        let mut parts = path.components().filter(|c| !matches!(c, std::path::Component::CurDir));
        let (Some(std::path::Component::Normal(name)), None) = (parts.next(), parts.next()) else {
            continue;
        };
        if entry.header().entry_type() != tar::EntryType::Regular {
            continue;
        }
        let name = name.to_owned();
        entry.unpack(into.join(name)).map_err(broken)?;
    }
    Ok(())
}

pub fn install(entry: &Entry, dir: &Path) -> Result<Manifest, DatabaseError> {
    let package = entry
        .package()
        .ok_or_else(|| internal(format!("{} 驱动没有适用于本机（{}）的版本", entry.name, platform().unwrap_or("未知平台"))))?;
    let limit = MAX_PACKAGE.min(package.size.saturating_add(1));
    let bytes = download(&agent(300), &package.url, limit).map_err(internal)?;
    install_package(entry, package, &bytes, dir)
}

pub fn find(id: &str) -> Option<Entry> {
    entries().into_iter().find(|e| e.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drivers::Status;
    use std::path::PathBuf;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("docklet-catalog-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn entry() -> Entry {
        Entry {
            id: "oracle".into(),
            kind: DatabaseKind::Oracle,
            name: "Oracle".into(),
            description: String::new(),
            version: "1.0.0".into(),
            api_version: API_VERSION.into(),
            repository: String::new(),
            packages: BTreeMap::new(),
        }
    }

    fn tarball(id: &str, extra: &[(&str, &[u8])]) -> Vec<u8> {
        let manifest = format!(r#"{{"id":"{id}","kind":"oracle","name":"Oracle","version":"1.0.0","apiVersion":"{API_VERSION}","executable":"run"}}"#);
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        let files: Vec<(&str, &[u8])> = [("manifest.json", manifest.as_bytes()), ("run", b"#!/bin/sh\n".as_slice())]
            .into_iter()
            .chain(extra.iter().copied())
            .collect();
        for (name, data) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder.append_data(&mut header, name, data).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn package_of(bytes: &[u8]) -> Package {
        Package { url: String::new(), sha256: hex_sha256(bytes), size: bytes.len() as u64 }
    }

    #[test]
    fn the_builtin_registry_has_oracle_for_macos() {
        let oracle = builtin().into_iter().find(|e| e.id == "oracle").expect("oracle is registered");
        assert!(oracle.repository.contains('/'));
        for platform in ["darwin-arm64", "darwin-x64"] {
            let package = &oracle.packages[platform];
            assert!(package.url.starts_with("https://github.com/"));
            assert_eq!(package.sha256.len(), 64);
        }
    }

    #[test]
    fn a_checked_package_is_installed() {
        let dir = temp("ok");
        let bytes = tarball("oracle", &[]);
        let manifest = install_package(&entry(), &package_of(&bytes), &bytes, &dir).unwrap();
        assert_eq!(manifest.id, "oracle");
        assert_eq!(drivers::scan(&dir, &Default::default())[0].status, Status::Ready);
    }

    #[test]
    fn a_package_that_does_not_match_is_refused() {
        let dir = temp("bad");
        let bytes = tarball("oracle", &[]);
        let mut wrong = package_of(&bytes);
        wrong.sha256 = "0".repeat(64);
        assert!(install_package(&entry(), &wrong, &bytes, &dir).is_err());
        let other = tarball("other", &[]);
        assert!(install_package(&entry(), &package_of(&other), &other, &dir).is_err());
        let mut evil = entry();
        evil.id = "../escape".into();
        assert!(install_package(&evil, &package_of(&bytes), &bytes, &dir).is_err());
        assert!(drivers::scan(&dir, &Default::default()).is_empty());
    }

    #[test]
    fn nothing_is_unpacked_outside_the_driver() {
        let dir = temp("escape");
        let bytes = tarball("oracle", &[("sub/evil", b"x")]);
        install_package(&entry(), &package_of(&bytes), &bytes, &dir).unwrap();
        assert!(!dir.join("oracle/sub").exists());
    }

    #[test]
    #[ignore]
    fn the_released_driver_downloads_and_installs() {
        let dir = temp("github");
        let oracle = builtin().into_iter().find(|e| e.id == "oracle").unwrap();
        let newest = latest(&agent(15), &oracle).expect("the latest release has driver.json");
        install(&newest, &dir).unwrap();
        assert_eq!(drivers::scan(&dir, &Default::default())[0].status, Status::Ready);
    }

    #[test]
    fn files_under_a_dot_directory_are_unpacked() {
        let dir = temp("dot");
        let manifest = format!(r#"{{"id":"oracle","kind":"oracle","name":"Oracle","version":"1.0.0","apiVersion":"{API_VERSION}","executable":"run"}}"#);
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        for (name, data) in [("./manifest.json", manifest.as_bytes()), ("./run", b"x".as_slice())] {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder.append_data(&mut header, name, data).unwrap();
        }
        let bytes = builder.into_inner().unwrap().finish().unwrap();
        install_package(&entry(), &package_of(&bytes), &bytes, &dir).unwrap();
        assert_eq!(drivers::scan(&dir, &Default::default())[0].status, Status::Ready);
    }

    #[test]
    fn versions_compare_by_number() {
        assert!(newer("0.1.10", "0.1.9"));
        assert!(newer("v0.2", "0.1.9"));
        assert!(newer("1.0.0", "1.0.0-rc.1"));
        assert!(!newer("0.1.2", "0.1.2"));
        assert!(!newer("0.1.1", "0.1.2"));
    }

    #[test]
    fn download_rejects_plaintext_http() {
        assert!(download(&agent(5), "http://example.com/driver.tar.gz", 1024).is_err());
    }
}
