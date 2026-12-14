//! External drivers in `<data dir>/drivers`: each directory holds `manifest.json`
//! and its executable, run out-of-process via `docklet_driver_api::protocol`.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use docklet_driver_api::{api_compatible, DatabaseError, DatabaseKind, API_VERSION};
use serde::{Deserialize, Serialize};

use crate::vault::{self, internal, DriverState};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingSpec {
    pub key: String,
    pub label: String,
    pub env: String,
    #[serde(rename = "type", default = "text")]
    pub kind: String,
    #[serde(default)]
    pub hint: String,
}

fn text() -> String {
    "text".into()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub id: String,
    pub kind: DatabaseKind,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub version: String,
    pub api_version: String,
    pub executable: String,
    #[serde(default)]
    pub settings: Vec<SettingSpec>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Ready,
    Disabled,
    Incompatible,
    Missing,
    Duplicate,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverInfo {
    #[serde(flatten)]
    pub manifest: Manifest,
    pub dir: String,
    pub enabled: bool,
    pub status: Status,
    pub values: BTreeMap<String, String>,
}

impl DriverInfo {
    fn executable(&self) -> PathBuf {
        executable_in(Path::new(&self.dir), &self.manifest.executable)
    }

    pub fn command(&self) -> Command {
        let mut command = Command::new(self.executable());
        command.current_dir(&self.dir);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        for spec in &self.manifest.settings {
            if let Some(value) = self.values.get(&spec.key).map(|v| v.trim()).filter(|v| !v.is_empty()) {
                command.env(&spec.env, expand_home(value));
            }
        }
        command
    }

    /// Changes whenever the driver binary, version, env mapping, or values change.
    pub fn fingerprint(&self) -> String {
        let envs: Vec<(&str, &str)> = self.manifest.settings.iter().map(|s| (s.key.as_str(), s.env.as_str())).collect();
        format!("{}|{}|{}|{:?}|{:?}", self.dir, self.manifest.version, self.manifest.executable, envs, self.values)
    }
}

pub(crate) fn is_safe_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn executable_in(dir: &Path, name: &str) -> PathBuf {
    let path = dir.join(name);
    if cfg!(windows) && path.extension().is_none() { path.with_extension("exe") } else { path }
}

/// Expands `~` or `~/x` (supporting `$HOME` on Unix and `%USERPROFILE%` on Windows).
pub fn expand_home(path: &str) -> String {
    let home = || std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    if path == "~" {
        return home().map(|h| PathBuf::from(h).to_string_lossy().into_owned()).unwrap_or_else(|| path.to_owned());
    }
    match (path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")), home()) {
        (Some(rest), Some(h)) => Path::new(&h).join(rest).to_string_lossy().into_owned(),
        _ => path.to_owned(),
    }
}

pub fn drivers_dir() -> Result<PathBuf, DatabaseError> {
    Ok(vault::data_dir()?.join("drivers"))
}

pub(crate) fn read_manifest(dir: &Path) -> Result<Manifest, String> {
    let text = fs::read_to_string(dir.join("manifest.json")).map_err(|e| format!("manifest.json: {e}"))?;
    let manifest: Manifest = serde_json::from_str(&text).map_err(|e| format!("manifest.json: {e}"))?;
    if !is_safe_id(&manifest.id) {
        return Err(format!("驱动 id「{}」只能含字母、数字、- 和 _", manifest.id));
    }
    if manifest.executable.is_empty()
        || manifest.executable.contains(['/', '\\', ':'])
        || manifest.executable.starts_with('.')
    {
        return Err("executable 必须是驱动目录里的文件名".into());
    }
    Ok(manifest)
}

pub fn scan(dir: &Path, states: &HashMap<String, DriverState>) -> Vec<DriverInfo> {
    let mut found: Vec<DriverInfo> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.') && entry.path().is_dir())
        .filter_map(|entry| {
            let manifest = read_manifest(&entry.path()).ok()?;
            let state = states.get(&manifest.id).cloned().unwrap_or_default();
            Some(DriverInfo {
                dir: entry.path().to_string_lossy().into_owned(),
                enabled: state.enabled,
                status: Status::Ready,
                values: state.settings,
                manifest,
            })
        })
        .collect();
    found.sort_by(|a, b| a.manifest.name.cmp(&b.manifest.name).then(a.manifest.id.cmp(&b.manifest.id)));
    let mut served = Vec::new();
    for info in &mut found {
        info.status = if !api_compatible(API_VERSION, &info.manifest.api_version) {
            Status::Incompatible
        } else if !info.executable().is_file() {
            Status::Missing
        } else if !info.enabled {
            Status::Disabled
        } else if served.contains(&info.manifest.kind) {
            Status::Duplicate
        } else {
            served.push(info.manifest.kind);
            Status::Ready
        };
    }
    found
}

pub fn installed() -> Result<Vec<DriverInfo>, DatabaseError> {
    Ok(scan(&drivers_dir()?, &vault::driver_states()?))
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

/// Atomically swaps `stage` into `target`, preserving any existing `target` via `backup`
/// so a failed swap rolls back cleanly instead of leaving the installation deleted.
pub(crate) fn swap_staged_dir(stage: &Path, target: &Path, backup: &Path, label: &str) -> Result<(), DatabaseError> {
    let had_target = target.exists();
    if had_target {
        if let Err(e) = fs::rename(target, backup) {
            let _ = fs::remove_dir_all(stage);
            return Err(internal(format!("无法替换已安装的{label}：{e}")));
        }
    }
    if let Err(e) = fs::rename(stage, target) {
        let _ = fs::remove_dir_all(stage);
        if had_target {
            let _ = fs::rename(backup, target);
        }
        return Err(internal(format!("无法完成{label}安装：{e}")));
    }
    if had_target {
        let _ = fs::remove_dir_all(backup);
    }
    Ok(())
}

/// Copies the driver in `source` into `dir` atomically via staging, safe even if `source == target`.
pub fn install_into(source: &Path, dir: &Path) -> Result<Manifest, DatabaseError> {
    let manifest = read_manifest(source).map_err(internal)?;
    if !executable_in(source, &manifest.executable).is_file() {
        return Err(internal(format!("{} 里没有可执行文件 {}", source.display(), manifest.executable)));
    }
    fs::create_dir_all(dir).map_err(|e| internal(format!("无法创建驱动目录：{e}")))?;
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
        return Err(internal(format!("安装失败：{e}")));
    }
    swap_staged_dir(&stage, &target, &backup, "驱动")?;
    Ok(manifest)
}

pub fn uninstall_from(id: &str, dir: &Path) -> Result<(), DatabaseError> {
    let target = dir.join(id);
    if read_manifest(&target).map(|m| m.id) != Ok(id.to_owned()) {
        return Err(internal(format!("没有安装驱动 {id}")));
    }
    fs::remove_dir_all(&target).map_err(|e| internal(format!("卸载失败：{e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("docklet-drivers-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn driver(root: &Path, id: &str, kind: &str, api: &str, with_executable: bool) -> PathBuf {
        let dir = root.join(id);
        fs::create_dir_all(&dir).unwrap();
        let manifest = format!(
            r#"{{"id":"{id}","kind":"{kind}","name":"{id}","version":"1.0.0","apiVersion":"{api}","executable":"run",
                "settings":[{{"key":"home","label":"Home","env":"X_HOME","type":"directory"}}]}}"#
        );
        fs::write(dir.join("manifest.json"), manifest).unwrap();
        if with_executable {
            fs::write(executable_in(&dir, "run"), "").unwrap();
        }
        dir
    }

    #[test]
    fn each_driver_gets_a_status() {
        let root = temp("scan");
        driver(&root, "a-oracle", "oracle", API_VERSION, true);
        driver(&root, "b-oracle", "oracle", API_VERSION, true);
        driver(&root, "c-mysql", "mysql", API_VERSION, false);
        driver(&root, "d-sqlite", "sqlite", "9.0.0", true);
        driver(&root, "e-postgres", "postgres", API_VERSION, true);
        fs::create_dir_all(root.join("not-a-driver")).unwrap();
        let mut states = HashMap::new();
        states.insert("e-postgres".to_owned(), DriverState { enabled: false, settings: BTreeMap::new() });

        let statuses: Vec<_> = scan(&root, &states).into_iter().map(|d| (d.manifest.id, d.status)).collect();
        assert_eq!(
            statuses,
            vec![
                ("a-oracle".into(), Status::Ready),
                ("b-oracle".into(), Status::Duplicate),
                ("c-mysql".into(), Status::Missing),
                ("d-sqlite".into(), Status::Incompatible),
                ("e-postgres".into(), Status::Disabled),
            ]
        );
    }

    #[test]
    fn settings_reach_the_process_as_its_environment() {
        let root = temp("env");
        driver(&root, "o", "oracle", API_VERSION, true);
        let mut states = HashMap::new();
        let settings = BTreeMap::from([("home".to_owned(), " /opt/ic ".to_owned())]);
        states.insert("o".to_owned(), DriverState { enabled: true, settings });
        let info = scan(&root, &states).remove(0);
        let env: Vec<_> = info.command().get_envs().map(|(k, v)| (k.to_owned(), v.map(|v| v.to_owned()))).collect();
        assert_eq!(env, vec![("X_HOME".into(), Some("/opt/ic".into()))]);
    }

    #[test]
    fn install_copies_a_driver_and_uninstall_removes_it() {
        let (source, root) = (temp("source"), temp("installed"));
        let built = driver(&source, "pkg", "oracle", API_VERSION, true);
        assert_eq!(install_into(&built, &root).unwrap().id, "pkg");
        assert_eq!(scan(&root, &HashMap::new())[0].status, Status::Ready);
        // Re-installing from its own installed path must not delete itself!
        assert_eq!(install_into(&root.join("pkg"), &root).unwrap().id, "pkg");
        assert_eq!(scan(&root, &HashMap::new())[0].status, Status::Ready);
        install_into(&built, &root).unwrap();
        uninstall_from("pkg", &root).unwrap();
        assert!(scan(&root, &HashMap::new()).is_empty());

        let broken = driver(&source, "nobin", "oracle", API_VERSION, false);
        assert!(install_into(&broken, &root).is_err());
        assert!(uninstall_from("../source", &root).is_err());
    }

    #[test]
    fn scan_ignores_hidden_staging_download_and_backup_dirs() {
        let root = temp("hidden");
        driver(&root, "oracle", "oracle", API_VERSION, true);
        // Hidden temp dirs containing valid manifests must never show up as duplicate drivers.
        for hidden in [".stage-oracle-01020304", ".download-oracle-01020304", ".backup-oracle-01020304"] {
            let d = root.join(hidden);
            fs::create_dir_all(&d).unwrap();
            let manifest = format!(
                r#"{{"id":"oracle","kind":"oracle","name":"oracle","version":"1.0.0","apiVersion":"{API_VERSION}","executable":"run"}}"#
            );
            fs::write(d.join("manifest.json"), manifest).unwrap();
            fs::write(executable_in(&d, "run"), "").unwrap();
        }
        let list = scan(&root, &HashMap::new());
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].manifest.id, "oracle");
        assert_eq!(list[0].status, Status::Ready);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn swap_staged_dir_replaces_and_rolls_back_on_failure() {
        let root = temp("swap-rollback");
        let target = root.join("oracle");
        let stage_ok = root.join(".stage-oracle-ok");
        let backup = root.join(".backup-oracle-1");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("ver.txt"), b"v1").unwrap();
        fs::create_dir_all(&stage_ok).unwrap();
        fs::write(stage_ok.join("ver.txt"), b"v2").unwrap();

        // Successful swap replaces target and removes backup.
        swap_staged_dir(&stage_ok, &target, &backup, "驱动").unwrap();
        assert_eq!(fs::read(target.join("ver.txt")).unwrap(), b"v2");
        assert!(!backup.exists());
        assert!(!stage_ok.exists());

        // Failed swap (missing stage) must roll back backup -> target intact.
        let missing_stage = root.join(".stage-oracle-missing");
        let backup2 = root.join(".backup-oracle-2");
        assert!(swap_staged_dir(&missing_stage, &target, &backup2, "驱动").is_err());
        assert_eq!(fs::read(target.join("ver.txt")).unwrap(), b"v2");
        assert!(!backup2.exists());
        let _ = fs::remove_dir_all(&root);
    }
}
