//! Local TCP port forwarding over OpenSSH (`ssh -N -L`) or Cloudflare Access
//! (`cloudflared access tcp`), shared by every network database driver.

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{LazyLock, Mutex, Once, mpsc};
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
static ATEXIT_REGISTERED: Once = Once::new();

extern "C" fn cleanup_tunnels_on_exit() {
    match TUNNELS.try_lock() {
        Ok(mut map) => {
            map.clear();
        }
        Err(std::sync::TryLockError::Poisoned(poisoned)) => {
            poisoned.into_inner().clear();
        }
        Err(std::sync::TryLockError::WouldBlock) => {}
    }
}

fn register_exit_cleanup() {
    ATEXIT_REGISTERED.call_once(|| {
        unsafe extern "C" {
            fn atexit(cb: extern "C" fn()) -> std::ffi::c_int;
        }
        // SAFETY: `cleanup_tunnels_on_exit` is a valid `extern "C"` callback that only
        // uses non-blocking `try_lock` on `TUNNELS` and drops active child processes.
        unsafe {
            let _ = atexit(cleanup_tunnels_on_exit);
        }
    });
}

pub fn attach(id: ConnectionId, tunnel: ActiveTunnel) {
    register_exit_cleanup();
    let mut map = TUNNELS.lock().unwrap_or_else(|e| e.into_inner());
    map.insert(id, tunnel);
}

pub fn detach(id: &ConnectionId) {
    let mut map = TUNNELS.lock().unwrap_or_else(|e| e.into_inner());
    map.remove(id);
}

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
        ConnectionConfig::Mssql { host, port, database, user, ssl_mode } => Some((
            host.clone(),
            *port,
            ConnectionConfig::Mssql {
                host: "127.0.0.1".into(),
                port: local_port,
                database: database.clone(),
                user: user.clone(),
                ssl_mode: *ssl_mode,
            },
        )),
        ConnectionConfig::Redis { host, port, database, user, ssl_mode } => Some((
            host.clone(),
            *port,
            ConnectionConfig::Redis {
                host: "127.0.0.1".into(),
                port: local_port,
                database: *database,
                user: user.clone(),
                ssl_mode: *ssl_mode,
            },
        )),
        ConnectionConfig::Mongodb {
            host,
            port,
            database,
            auth_source,
            user,
            ssl_mode,
            ..
        } => Some((
            host.clone(),
            *port,
            ConnectionConfig::Mongodb {
                host: "127.0.0.1".into(),
                port: local_port,
                database: database.clone(),
                auth_source: auth_source.clone(),
                user: user.clone(),
                ssl_mode: *ssl_mode,
                srv: false,
                direct_connection: true,
            },
        )),
        ConnectionConfig::Sqlite { .. } => None,
    }
}

/// Validates SSH endpoint arguments to prevent OpenSSH option injection (e.g. `-oProxyCommand=...`).
pub(crate) fn validate_tunnel_endpoint(tunnel: &SshTunnelConfig) -> Result<(&str, &str), DatabaseError> {
    let bad = |raw: &str| {
        let s = raw.trim();
        s.is_empty()
            || s.starts_with('-')
            || raw.chars().any(|c| c.is_control() || c == '@' || c == '\0')
            || s.chars().any(char::is_whitespace)
    };
    if tunnel.port == 0 || bad(&tunnel.host) || bad(&tunnel.user) {
        return Err(DatabaseError::InvalidConfig {
            message: "SSH 隧道主机、端口或用户名格式无效".into(),
        });
    }
    Ok((tunnel.user.trim(), tunnel.host.trim()))
}

pub(crate) fn format_forward_spec(local_port: u16, target_host: &str, target_port: u16) -> String {
    let h = target_host.trim();
    if h.contains(':') && !h.starts_with('[') {
        format!("127.0.0.1:{local_port}:[{h}]:{target_port}")
    } else {
        format!("127.0.0.1:{local_port}:{h}:{target_port}")
    }
}

fn pick_local_port() -> Result<u16, DatabaseError> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| fail(format!("无法分配本地 SSH 转发端口：{e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| fail(format!("无法读取本地 SSH 转发端口：{e}")))?
        .port();
    Ok(port)
}

fn create_askpass_script() -> Result<PathBuf, DatabaseError> {
    let mut rnd = [0u8; 8];
    let _ = getrandom::fill(&mut rnd);
    let hex: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    // Delayed expansion (`!VAR!`) prevents cmd.exe command injection on `&`, `|`, `>`, `<`, or `off`.
    #[cfg(windows)]
    let (name, body) = (
        format!("docklet-askpass-{hex}.cmd"),
        "@echo off\r\nsetlocal EnableDelayedExpansion\r\necho(!DOCKLET_SSH_PASS!\r\n",
    );
    #[cfg(not(windows))]
    let (name, body) = (
        format!("docklet-askpass-{hex}.sh"),
        "#!/bin/sh\nprintf '%s\\n' \"$DOCKLET_SSH_PASS\"\n",
    );

    let path = std::env::temp_dir().join(name);
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o700);
    }
    opts.open(&path)
        .and_then(|mut f| f.write_all(body.as_bytes()))
        .map_err(|e| fail(format!("无法创建 SSH 认证脚本：{e}")))?;
    Ok(path)
}

fn fail(msg: impl Into<String>) -> DatabaseError {
    DatabaseError::ConnectionFailed { message: msg.into() }
}

/// Validates Cloudflare Access TCP hostname to prevent flag injection or malformed endpoints.
pub(crate) fn validate_cf_hostname(raw: &str) -> Result<&str, DatabaseError> {
    let s = raw.trim();
    let bad = s.is_empty()
        || s.starts_with('-')
        || s.contains("://")
        || s.chars().any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '@' | ':' | '\0'));
    if bad {
        return Err(DatabaseError::InvalidConfig {
            message: "Cloudflare Access 主机名格式无效（请填写纯域名，如 redis.example.com）".into(),
        });
    }
    Ok(s)
}

/// Resolves the `cloudflared` executable path (GUI apps on macOS often omit Homebrew dirs from PATH).
pub(crate) fn resolve_cloudflared_bin(custom: Option<&str>) -> Result<PathBuf, DatabaseError> {
    if let Some(raw) = custom.map(str::trim).filter(|s| !s.is_empty()) {
        if raw.contains('\0') {
            return Err(DatabaseError::InvalidConfig {
                message: "cloudflared 路径包含非法字符".into(),
            });
        }
        return Ok(PathBuf::from(raw));
    }

    if let Some(path_var) = std::env::var_os("PATH") {
        let exe_name = if cfg!(windows) { "cloudflared.exe" } else { "cloudflared" };
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(exe_name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    #[cfg(target_os = "macos")]
    let fallbacks: &[&str] = &[
        "/opt/homebrew/bin/cloudflared",
        "/usr/local/bin/cloudflared",
        "/opt/local/bin/cloudflared",
    ];
    #[cfg(target_os = "linux")]
    let fallbacks: &[&str] = &[
        "/usr/local/bin/cloudflared",
        "/usr/bin/cloudflared",
        "/snap/bin/cloudflared",
    ];
    #[cfg(windows)]
    let fallbacks: &[&str] = &[
        r"C:\Program Files\cloudflared\cloudflared.exe",
        r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
    ];

    for p in fallbacks {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Ok(pb);
        }
    }

    #[cfg(windows)]
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let pb = PathBuf::from(local).join("cloudflared").join("cloudflared.exe");
        if pb.is_file() {
            return Ok(pb);
        }
    }

    Ok(PathBuf::from(if cfg!(windows) { "cloudflared.exe" } else { "cloudflared" }))
}

fn open_cloudflared(
    tunnel: &SshTunnelConfig,
    service_token_secret: Option<&Secret>,
) -> Result<ActiveTunnel, DatabaseError> {
    let hostname = validate_cf_hostname(tunnel.cf_hostname.as_deref().unwrap_or(""))?;
    let bin = resolve_cloudflared_bin(tunnel.cf_bin_path.as_deref())?;
    let local_port = pick_local_port()?;
    let listen_url = format!("127.0.0.1:{local_port}");

    let mut cmd = Command::new(&bin);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.args(["access", "tcp", "--hostname", hostname, "--url", &listen_url]);

    if let Some(id) = tunnel.cf_service_token_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        cmd.env("TUNNEL_SERVICE_TOKEN_ID", id);
        if let Some(secret) = service_token_secret.filter(|s| !s.expose().is_empty()) {
            cmd.env("TUNNEL_SERVICE_TOKEN_SECRET", secret.expose());
        }
    }

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            fail("找不到 cloudflared 客户端。请先安装 cloudflared（macOS: brew install cloudflared）或在连接设置中指定可执行文件路径")
        } else {
            fail(format!("无法启动 cloudflared（{}）：{e}", bin.display()))
        }
    })?;

    // Stream stderr on a background reader so we detect listener readiness WITHOUT sending a
    // dummy TCP probe (which would trigger a duplicate Cloudflare Zero Trust browser login),
    // and continue draining stderr afterwards so pipe buffers never deadlock.
    let (tx, rx) = mpsc::channel::<String>();
    if let Some(stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut line = String::new();
            let mut notify = Some(tx);
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if let Some(sender) = &notify {
                            if sender.send(line.clone()).is_err() {
                                notify = None;
                            }
                        }
                    }
                }
            }
        });
    }

    let mut log_tail: Vec<String> = Vec::new();
    let started = Instant::now();
    let deadline = started + Duration::from_secs(12);
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], local_port));

    loop {
        while let Ok(line) = rx.try_recv() {
            let lower = line.to_ascii_lowercase();
            let ready = lower.contains("websocket listener") || lower.contains("listening on");
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                log_tail.push(trimmed.to_string());
                if log_tail.len() > 8 {
                    log_tail.remove(0);
                }
            }
            if ready {
                return Ok(ActiveTunnel {
                    child,
                    local_port,
                    askpass_script: None,
                });
            }
        }

        if let Ok(Some(status)) = child.try_wait() {
            // Drain any remaining buffered lines sent just before exit.
            std::thread::sleep(Duration::from_millis(20));
            while let Ok(line) = rx.try_recv() {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    log_tail.push(trimmed.to_string());
                }
            }
            let detail = log_tail.join(" | ");
            return Err(fail(if detail.is_empty() {
                format!("Cloudflare Access 隧道启动失败（退出码 {status}）")
            } else {
                format!("Cloudflare Access 隧道启动失败：{detail}")
            }));
        }

        // Fallback probe only if a custom wrapper suppresses INFO logs after 1.5s.
        if started.elapsed() >= Duration::from_millis(1500)
            && TcpStream::connect_timeout(&addr, Duration::from_millis(80)).is_ok()
        {
            return Ok(ActiveTunnel {
                child,
                local_port,
                askpass_script: None,
            });
        }

        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let detail = log_tail.join(" | ");
            return Err(fail(if detail.is_empty() {
                "Cloudflare Access 隧道启动超时（12 秒内未监听本地转发端口）".into()
            } else {
                format!("Cloudflare Access 隧道启动超时：{detail}")
            }));
        }

        std::thread::sleep(Duration::from_millis(35));
    }
}

pub fn open(
    tunnel: &SshTunnelConfig,
    target_host: &str,
    target_port: u16,
    ssh_password: Option<&Secret>,
) -> Result<ActiveTunnel, DatabaseError> {
    if tunnel.is_cloudflared() {
        return open_cloudflared(tunnel, ssh_password);
    }
    let (user, host) = validate_tunnel_endpoint(tunnel)?;
    let local_port = pick_local_port()?;
    let forward = format_forward_spec(local_port, target_host, target_port);
    let mut cmd = Command::new("ssh");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.args([
        "-N",
        "-T",
        "-o", "ExitOnForwardFailure=yes",
        "-o", "ConnectTimeout=10",
        "-o", "ServerAliveInterval=30",
        "-o", "ServerAliveCountMax=3",
        "-o", "StrictHostKeyChecking=accept-new",
        "-p", &tunnel.port.to_string(),
        "-L", &forward,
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

    // `--` terminates OpenSSH option parsing so user/host can never be parsed as flags.
    cmd.arg("--")
        .arg(format!("{user}@{host}"))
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
            if let Some(p) = askpass_script.take() {
                let _ = fs::remove_file(p);
            }
            // Drain stderr asynchronously so >64KB of SSH warnings never deadlocks the pipe.
            if let Some(mut stderr) = child.stderr.take() {
                std::thread::spawn(move || {
                    let mut sink = [0u8; 4096];
                    while matches!(stderr.read(&mut sink), Ok(n) if n > 0) {}
                });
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
                assert_eq!((host.as_str(), port, ssl_mode), ("127.0.0.1", 55123, Some(SslMode::Require)));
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
        assert_eq!(rewrite_config(&ora, 55124).unwrap().0, "ora.internal");
        let redis = ConnectionConfig::Redis {
            host: "cache.internal".into(),
            port: 6379,
            database: 2,
            user: Some("ops".into()),
            ssl_mode: Some(SslMode::Require),
        };
        let (rh, rp, r_rewritten) = rewrite_config(&redis, 55126).unwrap();
        assert_eq!((rh.as_str(), rp), ("cache.internal", 6379));
        match r_rewritten {
            ConnectionConfig::Redis { host, port, database, user, ssl_mode } => {
                assert_eq!((host.as_str(), port, database, user.as_deref(), ssl_mode), ("127.0.0.1", 55126, 2, Some("ops"), Some(SslMode::Require)));
            }
            _ => panic!("expected redis"),
        }
        assert!(rewrite_config(&ConnectionConfig::Sqlite { path: ":memory:".into(), read_only: false }, 55125).is_none());
    }

    #[test]
    fn rejects_ssh_option_injection_and_brackets_ipv6() {
        let bad_user = SshTunnelConfig { enabled: true, host: "bastion".into(), port: 22, user: "-oProxyCommand=id".into(), auth: "key".into(), ..Default::default() };
        let bad_host = SshTunnelConfig { enabled: true, host: "-oProxyCommand=id".into(), port: 22, user: "root".into(), auth: "key".into(), ..Default::default() };
        let bad_ws = SshTunnelConfig { enabled: true, host: "a b".into(), port: 22, user: "root".into(), auth: "key".into(), ..Default::default() };
        assert!(validate_tunnel_endpoint(&bad_user).is_err());
        assert!(validate_tunnel_endpoint(&bad_host).is_err());
        assert!(validate_tunnel_endpoint(&bad_ws).is_err());
        assert_eq!(format_forward_spec(12345, "::1", 5432), "127.0.0.1:12345:[::1]:5432");
        assert_eq!(format_forward_spec(12345, "db.internal", 5432), "127.0.0.1:12345:db.internal:5432");
    }

    #[test]
    fn validates_cloudflared_hostnames_and_preserves_legacy_ssh_json() {
        assert_eq!(validate_cf_hostname("redis.sliverkeigo.fun").unwrap(), "redis.sliverkeigo.fun");
        assert_eq!(validate_cf_hostname("  pg.sliverkeigo.fun ").unwrap(), "pg.sliverkeigo.fun");
        for bad in ["", "   ", "-hostname", "https://pg.example.com", "a b", "pg.example.com:5432", "u@h", "pg/path", "bad\nline"] {
            assert!(validate_cf_hostname(bad).is_err(), "accepted bad cf hostname: {bad:?}");
        }

        // Existing saved SSH tunnel JSON (without `kind`) must deserialize as SSH.
        let legacy: SshTunnelConfig = serde_json::from_str(
            r#"{"enabled":true,"host":"bastion.internal","port":22,"user":"ops","auth":"key"}"#,
        ).unwrap();
        assert!(!legacy.is_cloudflared());

        let cf: SshTunnelConfig = serde_json::from_str(
            r#"{"enabled":true,"kind":"cloudflared","cfHostname":"redis.sliverkeigo.fun","cfServiceTokenId":"tok-1"}"#,
        ).unwrap();
        assert!(cf.is_cloudflared());
        assert_eq!(cf.cf_hostname.as_deref(), Some("redis.sliverkeigo.fun"));
        assert_eq!(cf.cf_service_token_id.as_deref(), Some("tok-1"));
    }

    #[cfg(unix)]
    #[test]
    fn open_cloudflared_launches_listener_passes_service_token_env_and_cleans_up() {
        use std::os::unix::fs::PermissionsExt;
        let mut rnd = [0u8; 6];
        let _ = getrandom::fill(&mut rnd);
        let hex: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("docklet-cf-test-{hex}"));
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-cloudflared.sh");
        let args_out = dir.join("args.txt");
        let body = format!(
            "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$*\" \"$TUNNEL_SERVICE_TOKEN_ID\" \"$TUNNEL_SERVICE_TOKEN_SECRET\" > \"{}\"\nprintf '2026-12-17T00:00:00Z INF Start Websocket listener host=%s\\n' \"$6\" >&2\nsleep 20\n",
            args_out.display()
        );
        fs::write(&script, body).unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();

        let cfg = SshTunnelConfig {
            enabled: true,
            kind: Some("cloudflared".into()),
            cf_hostname: Some("redis.sliverkeigo.fun".into()),
            cf_service_token_id: Some("id-abc".into()),
            cf_bin_path: Some(script.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let active = open(&cfg, "localhost", 6379, Some(&Secret::new("sec-xyz"))).unwrap();
        assert!(active.local_port > 0);
        let recorded = fs::read_to_string(&args_out).unwrap();
        assert!(recorded.contains("access tcp --hostname redis.sliverkeigo.fun --url 127.0.0.1:"));
        assert!(recorded.contains("|id-abc|sec-xyz"));
        drop(active);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn exit_cleanup_drains_tunnels_and_terminates_children() {
        let child = Command::new("/bin/sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        let id = ConnectionId(format!("test-tunnel-cleanup-{pid}"));
        attach(
            id.clone(),
            ActiveTunnel {
                child,
                local_port: 0,
                askpass_script: None,
            },
        );
        assert!(TUNNELS.lock().unwrap_or_else(|e| e.into_inner()).contains_key(&id));
        cleanup_tunnels_on_exit();
        assert!(!TUNNELS.lock().unwrap_or_else(|e| e.into_inner()).contains_key(&id));
    }

    #[test]
    fn rewrite_config_mongodb_enforces_direct_connection_and_disables_srv() {
        let cfg = ConnectionConfig::Mongodb {
            host: "mongo.internal".into(),
            port: 27017,
            database: Some("shop".into()),
            auth_source: Some("admin".into()),
            user: Some("dev".into()),
            ssl_mode: None,
            srv: true,
            direct_connection: false,
        };
        let (orig_host, orig_port, rewritten) = rewrite_config(&cfg, 54321).expect("mongodb rewrite");
        assert_eq!(orig_host, "mongo.internal");
        assert_eq!(orig_port, 27017);
        match rewritten {
            ConnectionConfig::Mongodb {
                host,
                port,
                database,
                auth_source,
                user,
                srv,
                direct_connection,
                ..
            } => {
                assert_eq!(host, "127.0.0.1");
                assert_eq!(port, 54321);
                assert_eq!(database.as_deref(), Some("shop"));
                assert_eq!(auth_source.as_deref(), Some("admin"));
                assert_eq!(user.as_deref(), Some("dev"));
                assert!(!srv);
                assert!(direct_connection);
            }
            other => panic!("unexpected variant: {other:?}"),
        }
    }
}
