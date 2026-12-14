//! Shared proxy-aware HTTP client builder for app updates, driver catalog, and
//! extension downloads.
//!
//! Proxy resolution order:
//! 1. User preference `httpProxy` saved in `docklet.db`:
//!    - `"direct"` -> explicitly disable proxy
//!    - any non-empty URL (e.g. `http://127.0.0.1:7890` or `socks5://127.0.0.1:7891`) -> use it
//!    - empty / `"system"` -> fall through to automatic detection
//! 2. Standard environment variables (`ALL_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY`)
//! 3. OS system proxy settings (macOS `scutil --proxy` / Windows Internet Settings registry),
//!    since GUI `.app` bundles launched from Finder or Start Menu do not inherit shell env vars.

use std::collections::HashMap;
use std::process::Command;
use std::time::Duration;

use crate::vault;

const PREF_HTTP_PROXY: &str = "httpProxy";

/// Builds a `ureq::Agent` honoring manual Docklet proxy preference, env vars, and OS system proxy.
pub fn agent(connect_timeout_secs: u64, total_timeout_secs: u64, user_agent: Option<&str>) -> ureq::Agent {
    agent_with_proxy(connect_timeout_secs, total_timeout_secs, user_agent, resolve_proxy())
}

fn agent_with_proxy(
    connect_timeout_secs: u64,
    total_timeout_secs: u64,
    user_agent: Option<&str>,
    proxy: Option<ureq::Proxy>,
) -> ureq::Agent {
    let mut cfg = ureq::Agent::config_builder()
        .https_only(true)
        .timeout_connect(Some(Duration::from_secs(connect_timeout_secs)))
        .timeout_global(Some(Duration::from_secs(total_timeout_secs)))
        .proxy(proxy);
    if let Some(ua) = user_agent {
        cfg = cfg.user_agent(ua);
    }
    cfg.build().into()
}

fn resolve_proxy() -> Option<ureq::Proxy> {
    if let Ok(Some(pref)) = vault::get_preference(PREF_HTTP_PROXY) {
        let trimmed = pref.trim();
        if trimmed.eq_ignore_ascii_case("direct") {
            return None;
        }
        if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("system") {
            if let Ok(proxy) = ureq::Proxy::new(trimmed) {
                return Some(proxy);
            }
        }
    }
    if let Some(env_proxy) = ureq::Proxy::try_from_env() {
        return Some(env_proxy);
    }
    if let Some(sys_url) = detect_system_proxy_url() {
        if let Ok(proxy) = ureq::Proxy::new(&sys_url) {
            return Some(proxy);
        }
    }
    None
}

fn detect_system_proxy_url() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let out = Command::new("/usr/sbin/scutil").arg("--proxy").output().ok()?;
        if !out.status.success() {
            return None;
        }
        return parse_macos_scutil_proxy(&String::from_utf8_lossy(&out.stdout));
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let out = Command::new("reg")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        return parse_windows_reg_proxy(&String::from_utf8_lossy(&out.stdout));
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

/// Parses `scutil --proxy` output, preferring Secure Web Proxy (HTTPS), then HTTP, then SOCKS5.
#[allow(dead_code)]
pub(crate) fn parse_macos_scutil_proxy(output: &str) -> Option<String> {
    let mut map = HashMap::<&str, &str>::new();
    for line in output.lines() {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            if !key.is_empty() && !val.is_empty() {
                map.insert(key, val);
            }
        }
    }
    let pick = |enable_k: &str, host_k: &str, port_k: &str, scheme: &str| -> Option<String> {
        if map.get(enable_k).copied() != Some("1") {
            return None;
        }
        let host = map.get(host_k).copied()?.trim();
        let port = map.get(port_k).copied()?.trim();
        if host.is_empty() || port.is_empty() || port == "0" {
            return None;
        }
        let host_fmt = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_string()
        };
        Some(format!("{scheme}://{host_fmt}:{port}"))
    };

    // macOS Secure Web Proxy uses HTTP CONNECT (`http://host:port`).
    pick("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http")
        .or_else(|| pick("HTTPEnable", "HTTPProxy", "HTTPPort", "http"))
        .or_else(|| pick("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5h"))
}

/// Parses `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` output.
#[allow(dead_code)]
pub(crate) fn parse_windows_reg_proxy(output: &str) -> Option<String> {
    let mut enabled = false;
    let mut server: Option<&str> = None;
    for line in output.lines() {
        let mut parts = line.split_whitespace();
        let Some(name) = parts.next() else { continue };
        let Some(_ty) = parts.next() else { continue };
        let Some(val) = parts.next() else { continue };
        if name.eq_ignore_ascii_case("ProxyEnable") {
            enabled = val == "0x1" || val == "1";
        } else if name.eq_ignore_ascii_case("ProxyServer") && !val.is_empty() {
            server = Some(val);
        }
    }
    if !enabled {
        return None;
    }
    let raw = server?;
    if !raw.contains('=') {
        return Some(if raw.contains("://") { raw.to_string() } else { format!("http://{raw}") });
    }
    let mut pairs = HashMap::<String, String>::new();
    for part in raw.split(';') {
        if let Some((proto, addr)) = part.split_once('=') {
            let p = proto.trim().to_ascii_lowercase();
            let a = addr.trim();
            if !p.is_empty() && !a.is_empty() {
                pairs.insert(p, a.to_string());
            }
        }
    }
    if let Some(a) = pairs.get("https").or_else(|| pairs.get("http")) {
        return Some(if a.contains("://") { a.clone() } else { format!("http://{a}") });
    }
    if let Some(a) = pairs.get("socks") {
        return Some(if a.contains("://") { a.clone() } else { format!("socks5h://{a}") });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_macos_scutil_https_http_and_socks_proxies() {
        let clash = "\
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}";
        assert_eq!(parse_macos_scutil_proxy(clash).as_deref(), Some("http://127.0.0.1:7890"));

        let socks_only = "\
<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : 127.0.0.1
}";
        assert_eq!(parse_macos_scutil_proxy(socks_only).as_deref(), Some("socks5h://127.0.0.1:1080"));
        assert!(ureq::Proxy::new("socks5h://127.0.0.1:1080").is_ok());

        assert_eq!(parse_macos_scutil_proxy("<dictionary> {\n  HTTPEnable : 0\n}"), None);
    }

    #[test]
    fn parses_windows_registry_proxy_formats() {
        let single = "\
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
";
        assert_eq!(parse_windows_reg_proxy(single).as_deref(), Some("http://127.0.0.1:7890"));

        let per_proto = "\
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891
";
        assert_eq!(parse_windows_reg_proxy(per_proto).as_deref(), Some("http://127.0.0.1:7890"));

        let socks_only = "\
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    socks=127.0.0.1:1080
";
        assert_eq!(parse_windows_reg_proxy(socks_only).as_deref(), Some("socks5h://127.0.0.1:1080"));

        let disabled = "\
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
";
        assert_eq!(parse_windows_reg_proxy(disabled), None);
    }

    #[test]
    fn agent_enforces_https_only() {
        let client = agent_with_proxy(1, 1, None, None);
        let err = client.get("http://127.0.0.1:1/test").call().unwrap_err();
        assert!(matches!(err, ureq::Error::RequireHttpsOnly(_)), "expected RequireHttpsOnly, got: {err:?}");
    }
}
