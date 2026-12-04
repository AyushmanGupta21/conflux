//! Outbound-request guard against SSRF (port of `security/ssrfValidator.ts`, TASK-SEC-008).
//!
//! Every request to a user-supplied endpoint (issue-tracker instance URLs, observability
//! hosts, webhook destinations, MCP servers, …) goes through here:
//!   1. only `http:`/`https:` URLs are accepted,
//!   2. `localhost`, `*.localhost`, `*.local` and `*.internal` names are refused,
//!   3. literal IPs and every DNS answer must be public (no loopback, RFC 1918, link-local /
//!      cloud metadata, CGNAT, unique-local, multicast or reserved ranges),
//!   4. the client returned by [`guarded_client`] is pinned to the addresses that were checked
//!      (no DNS rebinding between check and connect) and only follows redirects that stay on
//!      the same, still-allowed host.
//!
//! [`Options::LOCAL_DEV`] additionally allows loopback (never private or link-local) for the
//! integrations whose TypeScript explicitly targets a local service (Grafana's default
//! `http://localhost:3000`).

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use url::{Host, Url};

pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REDIRECTS: usize = 5;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Options {
    /// Allow `localhost` / `127.0.0.0/8` / `::1` targets (local development services only).
    pub allow_loopback: bool,
}

impl Options {
    pub const STRICT: Options = Options { allow_loopback: false };
    pub const LOCAL_DEV: Options = Options { allow_loopback: true };
}

/// A URL that passed the checks, with the addresses it is allowed to connect to.
#[derive(Debug, Clone, PartialEq)]
pub struct CheckedUrl {
    pub url: Url,
    pub addrs: Vec<SocketAddr>,
}

fn private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 0 // 0.0.0.0/8 current network
        || a == 127 // loopback
        || a == 10 // RFC 1918
        || (a == 172 && (16..=31).contains(&b)) // RFC 1918
        || (a == 192 && b == 168) // RFC 1918
        || (a == 169 && b == 254) // link-local, cloud metadata 169.254.169.254
        || (a == 100 && (64..=127).contains(&b)) // CGNAT (100.100.100.200 metadata on some clouds)
        || a >= 224 // multicast + reserved
}

fn embedded_v4(ip: Ipv6Addr) -> Option<Ipv4Addr> {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return Some(v4);
    }
    let s = ip.segments();
    // NAT64 (64:ff9b::/96) and deprecated IPv4-compatible (::a.b.c.d) forms.
    if (s[0] == 0x64 && s[1] == 0xff9b && s[2..6] == [0, 0, 0, 0]) || (s[..6] == [0, 0, 0, 0, 0, 0] && (s[6] != 0 || s[7] > 1)) {
        let [a, b] = s[6].to_be_bytes();
        let [c, d] = s[7].to_be_bytes();
        return Some(Ipv4Addr::new(a, b, c, d));
    }
    None
}

/// Private, loopback, link-local, unique-local, multicast or reserved.
pub fn is_private_addr(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => private_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = embedded_v4(v6) {
                return private_v4(v4);
            }
            let first = v6.segments()[0];
            v6.is_loopback()
                || v6.is_unspecified()
                || (first & 0xffc0) == 0xfe80 // link-local fe80::/10
                || (first & 0xfe00) == 0xfc00 // unique local fc00::/7
                || (first & 0xff00) == 0xff00 // multicast
        }
    }
}

/// `isPrivateIp`: anything that does not parse as an IP address is treated as unsafe.
pub fn is_private_ip(ip: &str) -> bool {
    let s = ip.trim();
    let s = s.strip_prefix('[').and_then(|x| x.strip_suffix(']')).unwrap_or(s);
    s.parse::<IpAddr>().map(is_private_addr).unwrap_or(true)
}

pub fn is_loopback_addr(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()),
    }
}

fn addr_allowed(ip: IpAddr, opts: Options) -> bool {
    !is_private_addr(ip) || (allows_loopback(opts) && is_loopback_addr(ip))
}

/// Loopback is allowed for `LOCAL_DEV` targets, and — in debug builds only — when the E2E suite
/// sets `CONFLUX_E2E_ALLOW_LOOPBACK=1` so integrations can talk to its local mock servers.
/// Release builds ignore the variable; private, link-local and metadata ranges stay blocked.
fn allows_loopback(opts: Options) -> bool {
    opts.allow_loopback || (cfg!(debug_assertions) && std::env::var_os("CONFLUX_E2E_ALLOW_LOOPBACK").is_some_and(|v| v == "1"))
}

fn is_local_name(host: &str) -> bool {
    host == "localhost" || host.ends_with(".localhost")
}

fn is_internal_name(host: &str) -> bool {
    is_local_name(host) || host.ends_with(".local") || host.ends_with(".internal")
}

/// `validateSsrfTarget`: synchronous checks (scheme, host names, literal IPs). Host names that
/// need DNS are accepted here; [`validate_url_safety`] resolves and checks them.
pub fn validate_target(raw: &str, opts: Options) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "Malformed URL.".to_string())?;
    check_parsed(&url, opts)?;
    Ok(url)
}

fn check_parsed(url: &Url, opts: Options) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("Prohibited protocol '{}:'. Only http: and https: are permitted.", url.scheme()));
    }
    match url.host() {
        None => Err("Malformed URL.".into()),
        Some(Host::Domain(name)) => {
            let host = name.trim_end_matches('.').to_ascii_lowercase();
            if is_internal_name(&host) && !(allows_loopback(opts) && is_local_name(&host)) {
                return Err(format!("Prohibited private hostname '{host}'."));
            }
            Ok(())
        }
        Some(Host::Ipv4(ip)) => ip_check(IpAddr::V4(ip), opts),
        Some(Host::Ipv6(ip)) => ip_check(IpAddr::V6(ip), opts),
    }
}

fn ip_check(ip: IpAddr, opts: Options) -> Result<(), String> {
    if addr_allowed(ip, opts) { Ok(()) } else { Err(format!("Target IP address '{ip}' is in a private or restricted range.")) }
}

async fn system_resolve(host: String, port: u16) -> Result<Vec<IpAddr>, String> {
    tokio::net::lookup_host((host.as_str(), port))
        .await
        .map(|addrs| addrs.map(|a| a.ip()).collect())
        .map_err(|e| e.to_string())
}

/// `validateUrlSafety`: the synchronous checks plus DNS resolution (every answer must be
/// allowed, so a name that resolves to a private address is refused — DNS rebinding).
pub async fn validate_url_safety(raw: &str, opts: Options) -> Result<CheckedUrl, String> {
    validate_url_safety_with(raw, opts, system_resolve).await
}

pub async fn validate_url_safety_with<F, Fut>(raw: &str, opts: Options, resolve: F) -> Result<CheckedUrl, String>
where
    F: FnOnce(String, u16) -> Fut,
    Fut: Future<Output = Result<Vec<IpAddr>, String>>,
{
    let url = validate_target(raw, opts)?;
    let port = url.port_or_known_default().unwrap_or(443);
    let ips = match url.host() {
        Some(Host::Ipv4(ip)) => vec![IpAddr::V4(ip)],
        Some(Host::Ipv6(ip)) => vec![IpAddr::V6(ip)],
        Some(Host::Domain(name)) => {
            let name = name.to_string();
            let ips = resolve(name.clone(), port).await.map_err(|e| format!("DNS lookup failed for '{name}': {e}"))?;
            if ips.is_empty() {
                return Err(format!("DNS resolution failed for host '{name}'."));
            }
            if let Some(bad) = ips.iter().find(|ip| !addr_allowed(**ip, opts)) {
                return Err(format!("Host '{name}' resolved to private IP address '{bad}'."));
            }
            ips
        }
        None => return Err("Malformed URL.".into()),
    };
    Ok(CheckedUrl { addrs: ips.into_iter().map(|ip| SocketAddr::new(ip, port)).collect(), url })
}

/// Builds a client for one checked URL: pinned to the checked addresses, redirects only to the
/// same allowed host, request timeout [`REQUEST_TIMEOUT`]. Loopback targets bypass proxies.
pub fn client_for_checked(checked: &CheckedUrl, opts: Options) -> Result<reqwest::Client, String> {
    let host = checked.url.host_str().unwrap_or_default().to_string();
    let origin_host = host.clone();
    let mut builder = reqwest::Client::builder()
        .user_agent(concat!("CONFLUX-Desktop/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            let ok = attempt.previous().len() < MAX_REDIRECTS
                && attempt.url().host_str() == Some(origin_host.as_str())
                && check_parsed(attempt.url(), opts).is_ok();
            if ok { attempt.follow() } else { attempt.stop() }
        }));
    if matches!(checked.url.host(), Some(Host::Domain(_))) {
        builder = builder.resolve_to_addrs(&host, &checked.addrs);
    }
    if checked.addrs.iter().all(|a| is_loopback_addr(a.ip())) {
        builder = builder.no_proxy();
    }
    builder.build().map_err(|e| {
        log::error!("building the guarded http client failed: {e}");
        "The outbound HTTP client could not be created.".to_string()
    })
}

/// Validates `raw` and returns the parsed URL with a client that may only reach it.
pub async fn guarded_client(raw: &str, opts: Options) -> Result<(Url, reqwest::Client), String> {
    let checked = validate_url_safety(raw, opts).await.map_err(|reason| format!("Outbound request blocked: {reason}"))?;
    let client = client_for_checked(&checked, opts)?;
    Ok((checked.url, client))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_private_ipv4_ranges() {
        for ip in ["127.0.0.1", "127.1.2.3", "10.0.0.1", "10.254.1.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.100.100.200", "224.0.0.1", "255.255.255.255"] {
            assert!(is_private_ip(ip), "{ip}");
        }
        for ip in ["8.8.8.8", "1.1.1.1", "140.82.121.4", "172.32.0.1", "100.128.0.1"] {
            assert!(!is_private_ip(ip), "{ip}");
        }
        assert!(is_private_ip("not-an-ip"), "unparseable input is unsafe");
    }

    #[test]
    fn identifies_private_ipv6_ranges_and_mapped_ipv4() {
        for ip in ["::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:192.168.1.5", "64:ff9b::a9fe:a9fe", "[::1]"] {
            assert!(is_private_ip(ip), "{ip}");
        }
        for ip in ["2606:4700:4700::1111", "::ffff:8.8.8.8"] {
            assert!(!is_private_ip(ip), "{ip}");
        }
    }

    #[test]
    fn sync_checks_reject_protocols_internal_names_and_private_literals() {
        for bad in ["file:///etc/passwd", "gopher://evil.com", "ftp://example.com", "javascript:alert(1)", "not a url"] {
            assert!(validate_target(bad, Options::STRICT).is_err(), "{bad}");
        }
        for bad in [
            "http://localhost:3000/api",
            "http://sub.localhost:8080",
            "http://app.internal/status",
            "http://printer.local",
            "http://LOCALHOST./x",
            "http://127.0.0.1:8080",
            "http://169.254.169.254/latest/meta-data/",
            "http://192.168.0.1/admin",
            "http://[::1]:80/",
            "http://2130706433/",
            "http://0x7f.0.0.1/",
            "http://[::ffff:169.254.169.254]/",
        ] {
            let err = validate_target(bad, Options::STRICT).unwrap_err();
            assert!(err.contains("Prohibited") || err.contains("restricted"), "{bad}: {err}");
        }
        assert!(validate_target("https://example.com/api", Options::STRICT).is_ok());
        assert!(validate_target("https://8.8.8.8/", Options::STRICT).is_ok());
    }

    #[test]
    fn local_dev_allows_loopback_only() {
        for ok in ["http://localhost:3000", "http://127.0.0.1:9", "http://[::1]:3000/"] {
            assert!(validate_target(ok, Options::LOCAL_DEV).is_ok(), "{ok}");
        }
        for bad in ["http://10.0.0.5", "http://169.254.169.254/", "http://app.internal", "http://nas.local"] {
            assert!(validate_target(bad, Options::LOCAL_DEV).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn dns_answers_are_checked() {
        let rebind = validate_url_safety_with("https://rebind.attacker.com", Options::STRICT, |_, _| async { Ok(vec!["127.0.0.1".parse().unwrap()]) }).await;
        let err = rebind.unwrap_err();
        assert!(err.contains("resolved to private IP address '127.0.0.1'"), "{err}");

        let mixed = validate_url_safety_with("https://mixed.example", Options::STRICT, |_, _| async {
            Ok(vec!["93.184.216.34".parse().unwrap(), "10.0.0.1".parse().unwrap()])
        })
        .await;
        assert!(mixed.is_err(), "any private answer refuses the host");

        let empty = validate_url_safety_with("https://nx.example", Options::STRICT, |_, _| async { Ok(vec![]) }).await;
        assert!(empty.unwrap_err().contains("DNS resolution failed"));

        let ok = validate_url_safety_with("https://example.com/api/data", Options::STRICT, |host, port| async move {
            assert_eq!((host.as_str(), port), ("example.com", 443));
            Ok(vec!["93.184.216.34".parse().unwrap()])
        })
        .await
        .unwrap();
        assert_eq!(ok.addrs, vec!["93.184.216.34:443".parse().unwrap()]);
    }

    #[tokio::test]
    async fn guarded_client_blocks_private_targets_and_cross_host_redirects() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let err = guarded_client("http://169.254.169.254/latest/meta-data/", Options::STRICT).await.unwrap_err();
        assert!(err.starts_with("Outbound request blocked:"), "{err}");
        assert!(guarded_client("http://127.0.0.1:1/", Options::STRICT).await.is_err());

        // A loopback stub that redirects to the metadata service: the redirect is not followed.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = socket.read(&mut buf).await;
                let reply = "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = socket.write_all(reply.as_bytes()).await;
            }
        });
        let (url, client) = guarded_client(&format!("http://{addr}/hook"), Options::LOCAL_DEV).await.unwrap();
        let res = client.get(url).send().await.unwrap();
        assert_eq!(res.status().as_u16(), 302, "redirect to a private host is returned, not followed");
    }
}
