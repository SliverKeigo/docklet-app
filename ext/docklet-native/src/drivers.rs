//! The drivers installed in `<data dir>/drivers`: a directory each, holding a
//! `manifest.json` and the driver's executable, which Docklet runs as a
//! process (`docklet_driver_api::protocol`). Whether each is on, and its
//! settings, are in `docklet.db`; a setting reaches the process as the
//! environment variable its manifest names.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use docklet_driver_api::{api_compatible, DatabaseError, DatabaseKind, API_VERSION};
use serde::{Deserialize, Serialize};

use crate::vault::{self, DriverState};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingSpec {
    pub key: String,
    pub label: String,
    /// The environment variable the driver process reads it from.
    pub env: String,
    /// `text` or `directory`.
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
    /// The executable's file name in the driver's directory (`.exe` added on Windows).
    pub executable: String,
    #[serde(default)]
    pub settings: Vec<SettingSpec>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Ready,
    Disabled,
    /// Built against another major (or 0.x minor) driver API.
    Incompatible,
    /// The executable is not there.
    Missing,
    /// Another enabled driver already serves its kind.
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

    /// The process this driver runs as, with its settings in its environment.
    pub fn command(&self) -> Command {
        let mut command = Command::new(self.executable());
        command.current_dir(&self.dir);
        for spec in &self.manifest.settings {
            if let Some(value) = self.values.get(&spec.key).map(|v| v.trim()).filter(|v| !v.is_empty()) {
                command.env(&spec.env, expand_home(value));
            }
        }
        command
    }

    /// What changes when the process must be started again.
    pub fn fingerprint(&self) -> String {
        format!("{}|{}|{:?}", self.dir, self.manifest.version, self.values)
    }
}

fn executable_in(dir: &Path, name: &str) -> PathBuf {
    let path = dir.join(name);
    if cfg!(windows) && path.extension().is_none() { path.with_extension("exe") } else { path }
}

/// `~/x` as the home directory's `x`.
pub fn expand_home(path: &str) -> String {
    match (path.strip_prefix("~/"), std::env::var_os("HOME")) {
        (Some(rest), Some(home)) => Path::new(&home).join(rest).to_string_lossy().into_owned(),
        _ => path.to_owned(),
    }
}

fn internal(message: impl Into<String>) -> DatabaseError {
    DatabaseError::Internal { message: message.into() }
}

pub fn drivers_dir() -> Result<PathBuf, DatabaseError> {
    Ok(vault::data_dir()?.join("drivers"))
}

pub(crate) fn read_manifest(dir: &Path) -> Result<Manifest, String> {
    let text = fs::read_to_string(dir.join("manifest.json")).map_err(|e| format!("manifest.json: {e}"))?;
    let manifest: Manifest = serde_json::from_str(&text).map_err(|e| format!("manifest.json: {e}"))?;
    let safe = !manifest.id.is_empty() && manifest.id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !safe {
        return Err(format!("驱动 id「{}」只能含字母、数字、- 和 _", manifest.id));
    }
    if manifest.executable.contains(['/', '\\']) || manifest.executable.starts_with('.') {
        return Err("executable 必须是驱动目录里的文件名".into());
    }
    Ok(manifest)
}

/// The drivers in `dir`, sorted by name, each with its status under `states`.
pub fn scan(dir: &Path, states: &HashMap<String, DriverState>) -> Vec<DriverInfo> {
    let mut found: Vec<DriverInfo> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.path().is_dir())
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

/// The installed drivers, as `docklet.db` has them set.
pub fn installed() -> Result<Vec<DriverInfo>, DatabaseError> {
    let dir = drivers_dir()?;
    Ok(scan(&dir, &vault::driver_states()?))
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            // `fs::copy` keeps the permission bits: the executable stays executable.
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Copies the driver in `source` (its manifest and executable) into `dir`,
/// replacing an installed one with the same id.
pub fn install_into(source: &Path, dir: &Path) -> Result<Manifest, DatabaseError> {
    let manifest = read_manifest(source).map_err(internal)?;
    if !executable_in(source, &manifest.executable).is_file() {
        return Err(internal(format!("{} 里没有可执行文件 {}", source.display(), manifest.executable)));
    }
    let target = dir.join(&manifest.id);
    if target.exists() {
        fs::remove_dir_all(&target).map_err(|e| internal(format!("无法替换已安装的驱动：{e}")))?;
    }
    copy_dir(source, &target).map_err(|e| internal(format!("安装失败：{e}")))?;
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
        // Again: replaces it.
        install_into(&built, &root).unwrap();
        uninstall_from("pkg", &root).unwrap();
        assert!(scan(&root, &HashMap::new()).is_empty());

        let broken = driver(&source, "nobin", "oracle", API_VERSION, false);
        assert!(install_into(&broken, &root).is_err());
        assert!(uninstall_from("../source", &root).is_err());
    }
}
