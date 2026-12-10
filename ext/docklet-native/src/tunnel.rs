//! Local TCP port forwarding over OpenSSH (`ssh -N -L`), shared by every
//! network database driver (Oracle, PostgreSQL, MySQL).
//!
//! When a saved connection enables an SSH tunnel, Docklet binds an ephemeral
//! local port, spawns `ssh -N -T -L 127.0.0.1:<local>:<db_host>:<db_port>`,
//! rewrites the driver's `ConnectionConfig` to point at `127.0.0.1:<local>`,
//! and tears down the `ssh` process automatically when the connection closes.

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use docklet_driver_api::{ConnectionConfig, ConnectionId, DatabaseError, Secret};

use crate::vault::SshTunnelConfig;

pub struct ActiveTunnel {
    child: Child,
    pub local_port: u16,
    askpass_script: Option<PathBuf>,
}

impl Drop for ActiveTunnel {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(path) = self.askpass_script.take() {
            let _ = fs::remove_file(path);
        }
    }
}

static TUNNELS: LazyLock<Mutex<HashMap<ConnectionId, ActiveTunnel>>> = LazyLock::new(Default::default);

pub fn attach(id: ConnectionId, tunnel: ActiveTunnel) {
    if let Ok(mut map) = TUNNELS.lock() {
        map.insert(id, tunnel);
    }
}

pub fn detach(id: &ConnectionId) {
    if let Ok(mut map) = TUNNELS.lock() {
        map.remove(id);
    }
}

/// Extracts `(target_host, target_port)` from a network `ConnectionConfig` and
/// returns a cloned config pointed at `127.0.0.1:local_port`.
pub fn rewrite_config(config: &ConnectionConfig, local_port: u16) -> Option<(String, u16, ConnectionConfig)> {
    match config {
        ConnectionConfig::Postgres { host, port, database, user, ssl_mode } => Some((
            host.clone(),
            *port,
            ConnectionConfig::Postgres {
                host: "127.0.0.1".into(),
                port: local_port,
                database: database.clone(),
                user: user.clone(),
                ssl_mode: *ssl_mode,
            },
        )),
        ConnectionConfig::Mysql { host, port, database, user, ssl_mode } => Some((
            host.clone(),
            *port,
            ConnectionConfig::Mysql {
                host: "127.0.0.1".into(),
                port: local_port,
                database: database.clone(),
                user: user.clone(),
                ssl_mode: *ssl_mode,
            },
        )),
        ConnectionConfig::Oracle { host, port, service_name, connect_by, user, ssl_mode } => Some((
            host.clone(),
            *port,
            ConnectionConfig::Oracle {
                host: "127.0.0.1".into(),
                port: local_port,
                service_name: service_name.clone(),
                connect_by: *connect_by,
                user: user.clone(),
                ssl_mode: *ssl_mode,
            },
        )),
        ConnectionConfig::Sqlite { .. } => None,
    }
}

fn pick_local_port() -> Result<u16, DatabaseError> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| DatabaseError::ConnectionFailed {
        message: format!("无法分配本地 SSH 转发端口：{e}"),
    })?;
    let port = listener
        .local_addr()
        .map_err(|e| DatabaseError::ConnectionFailed {
            message: format!("无法读取本地 SSH 转发端口：{e}"),
        })?
        .port();
    drop(listener);
    Ok(port)
}

fn create_askpass_script() -> Result<PathBuf, DatabaseError> {
    let mut rnd = [0u8; 8];
    let _ = getrandom::fill(&mut rnd);
    let hex: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    #[cfg(windows)]
    let (name, body) = (format!("docklet-askpass-{hex}.cmd"), "@echo off\r\necho %DOCKLET_SSH_PASS%\r\n");
    #[cfg(not(windows))]
    let (name, body) = (format!("docklet-askpass-{hex}.sh"), "#!/bin/sh\nprintf '%s\\n' \"$DOCKLET_SSH_PASS\"\n");

    let path = std::env::temp_dir().join(name);
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o700);
    }
    use std::io::Write;
    opts.open(&path)
        .and_then(|mut f| f.write_all(body.as_bytes()))
        .map_err(|e| DatabaseError::ConnectionFailed {
            message: format!("无法创建 SSH 认证脚本：{e}"),
        })?;
    Ok(path)
}

fn fail(msg: impl Into<String>) -> DatabaseError {
    DatabaseError::ConnectionFailed { message: msg.into() }
}

/// Opens an SSH local port-forwarding tunnel to `target_host:target_port`.
pub fn open(
    tunnel: &SshTunnelConfig,
    target_host: &str,
    target_port: u16,
    ssh_password: Option<&Secret>,
) -> Result<ActiveTunnel, DatabaseError> {
    if tunnel.host.trim().is_empty() || tunnel.user.trim().is_empty() || tunnel.port == 0 {
        return Err(DatabaseError::InvalidConfig {
            message: "SSH 隧道缺少主机、端口或用户名".into(),
        });
    }
    let local_port = pick_local_port()?;
    let forward = format!("127.0.0.1:{local_port}:{target_host}:{target_port}");
    let mut cmd = Command::new("ssh");
    cmd.args([
        "-N",
        "-T",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=30",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-p",
        &tunnel.port.to_string(),
        "-L",
        &forward,
    ]);

    let mut askpass_script = None;
    if tunnel.auth == "key" {
        if let Some(key) = tunnel.key_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cmd.args(["-i", key, "-o", "IdentitiesOnly=yes"]);
        }
        if let Some(passphrase) = ssh_password.filter(|s| !s.expose().is_empty()) {
            let script = create_askpass_script()?;
            cmd.env("SSH_ASKPASS", &script)
                .env("SSH_ASKPASS_REQUIRE", "force")
                .env("DISPLAY", "docklet:0")
                .env("DOCKLET_SSH_PASS", passphrase.expose());
            askpass_script = Some(script);
        } else {
            cmd.args(["-o", "BatchMode=yes"]);
        }
    } else {
        let Some(pw) = ssh_password else {
            return Err(fail("SSH 隧道使用密码认证，请填写 SSH 密码"));
        };
        let script = create_askpass_script()?;
        cmd.args(["-o", "PreferredAuthentications=password,keyboard-interactive"])
            .env("SSH_ASKPASS", &script)
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env("DISPLAY", "docklet:0")
            .env("DOCKLET_SSH_PASS", pw.expose());
        askpass_script = Some(script);
    }

    cmd.arg(format!("{}@{}", tunnel.user.trim(), tunnel.host.trim()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        if let Some(p) = &askpass_script {
            let _ = fs::remove_file(p);
        }
        fail(format!("无法启动 ssh 客户端（请确认系统已安装 OpenSSH）：{e}"))
    })?;

    let deadline = Instant::now() + Duration::from_secs(12);
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], local_port));
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            let mut err_text = String::new();
            if let Some(mut stderr) = child.stderr.take() {
                let _ = stderr.read_to_string(&mut err_text);
            }
            if let Some(p) = askpass_script.take() {
                let _ = fs::remove_file(p);
            }
            let detail = err_text.trim();
            return Err(fail(if detail.is_empty() {
                format!("SSH 隧道连接失败（退出码 {status}）")
            } else {
                format!("SSH 隧道连接失败：{detail}")
            }));
        }
        if TcpStream::connect_timeout(&addr, Duration::from_millis(80)).is_ok() {
            // Connected: remove temporary askpass helper immediately.
            if let Some(p) = askpass_script.take() {
                let _ = fs::remove_file(p);
            }
            return Ok(ActiveTunnel {
                child,
                local_port,
                askpass_script: None,
            });
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(p) = askpass_script.take() {
                let _ = fs::remove_file(p);
            }
            return Err(fail("SSH 隧道连接超时（12 秒内未建立本地转发端口）"));
        }
        std::thread::sleep(Duration::from_millis(60));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use docklet_driver_api::{OracleConnectBy, SslMode};

    #[test]
    fn rewrites_network_configs_to_local_tunnel_port() {
        let pg = ConnectionConfig::Postgres {
            host: "db.internal".into(),
            port: 5432,
            database: "prod".into(),
            user: "app".into(),
            ssl_mode: Some(SslMode::Require),
        };
        let (h, p, rewritten) = rewrite_config(&pg, 55123).unwrap();
        assert_eq!((h.as_str(), p), ("db.internal", 5432));
        match rewritten {
            ConnectionConfig::Postgres { host, port, ssl_mode, .. } => {
                assert_eq!(host, "127.0.0.1");
                assert_eq!(port, 55123);
                assert_eq!(ssl_mode, Some(SslMode::Require));
            }
            _ => panic!("expected postgres"),
        }

        let ora = ConnectionConfig::Oracle {
            host: "ora.internal".into(),
            port: 1521,
            service_name: "orcl".into(),
            connect_by: OracleConnectBy::Sid,
            user: "sys".into(),
            ssl_mode: None,
        };
        let (h, p, _) = rewrite_config(&ora, 55124).unwrap();
        assert_eq!((h.as_str(), p), ("ora.internal", 1521));

        let sqlite = ConnectionConfig::Sqlite { path: ":memory:".into(), read_only: false };
        assert!(rewrite_config(&sqlite, 55125).is_none());
    }
}
