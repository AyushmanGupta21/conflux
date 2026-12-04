//! Validation for user-supplied `git clone` sources (port of `git/cloneUrl.ts`).
//!
//! The URL ends up as an argv entry (never a shell string), but git itself interprets it, so
//! only well-known transports are accepted:
//!
//!   https:// http:// ssh:// git:// file://   and scp-like  user@host:path
//!
//! Rejected: anything starting with "-" (option injection), whitespace/control characters, and
//! every other transport — notably `ext::`, which runs arbitrary commands.

use once_cell::sync::Lazy;
use regex::Regex;

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("{0}")]
pub struct CloneUrlError(pub &'static str);

static WHITESPACE_OR_CONTROL: Lazy<Regex> = Lazy::new(|| Regex::new(r"[\s\x00-\x1f\x7f]").expect("valid regex"));
static TRANSPORT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*::").expect("valid regex"));
static SCHEME_URL: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^(https?|ssh|git|file)://\S+$").expect("valid regex"));
/// user@host:path (no "://"), e.g. git@github.com:org/repo.git
static SCP_LIKE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s:]\S*$").expect("valid regex"));
static HAS_SCHEME: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[a-z]+://").expect("valid regex"));
static QUERY: Lazy<Regex> = Lazy::new(|| Regex::new(r"[?#].*$").expect("valid regex"));
static SCP_PREFIX: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[^@]+@[^:]+:").expect("valid regex"));
static SCHEME_HOST: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[a-z]+://[^/]*").expect("valid regex"));
static UNSAFE_CHARS: Lazy<Regex> = Lazy::new(|| Regex::new(r"[^A-Za-z0-9._-]").expect("valid regex"));
static DOT_GIT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\.git$").expect("valid regex"));

const RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2",
    "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub fn validate(raw: &str) -> Result<String, CloneUrlError> {
    let url = raw.trim();
    if url.is_empty() {
        return Err(CloneUrlError("Enter a repository URL."));
    }
    if url.chars().count() > 2048 {
        return Err(CloneUrlError("That URL is too long."));
    }
    if url.starts_with('-') {
        return Err(CloneUrlError("That is not a repository URL."));
    }
    if WHITESPACE_OR_CONTROL.is_match(url) {
        return Err(CloneUrlError("Repository URLs cannot contain spaces or control characters."));
    }
    if TRANSPORT.is_match(url) {
        return Err(CloneUrlError("That Git transport is not allowed."));
    }
    if !SCHEME_URL.is_match(url) && !SCP_LIKE.is_match(url) {
        return Err(CloneUrlError("Use an https://, ssh://, git:// or file:// URL, or user@host:path."));
    }
    Ok(url.to_string())
}

/// Host part only, for audit records: URLs can embed credentials (https://token@host/...).
pub fn host(url: &str) -> String {
    if HAS_SCHEME.is_match(url) {
        return match url::Url::parse(url) {
            Ok(u) => match (u.host_str(), u.port()) {
                (Some(h), Some(p)) if !h.is_empty() => format!("{h}:{p}"),
                (Some(h), None) if !h.is_empty() => h.to_string(),
                _ => "local".into(),
            },
            Err(_) => "unknown".into(),
        };
    }
    url.split('@').nth(1).and_then(|rest| rest.split(':').next()).unwrap_or("unknown").to_string()
}

/// Folder name git would pick: last path segment without a trailing ".git", made filesystem-safe.
pub fn repository_name(url: &str) -> Result<String, CloneUrlError> {
    let without_query = QUERY.replace(url, "");
    let path = SCP_PREFIX.replace(&without_query, "").into_owned();
    let path = SCHEME_HOST.replace(&path, "").into_owned();
    let segment = path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("");
    let name = DOT_GIT.replace(segment, "");
    let name = UNSAFE_CHARS.replace_all(&name, "-");
    let name = name.trim_start_matches(['.', '-']).to_string();
    if name.is_empty() {
        return Err(CloneUrlError("Could not work out a folder name from that URL."));
    }
    let base = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if RESERVED.contains(&base.as_str()) {
        return Err(CloneUrlError("That repository name is reserved on Windows. Clone it into a folder of your choice."));
    }
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_known_transports() {
        for url in [
            "https://github.com/org/repo.git",
            "http://example.com/repo",
            "ssh://git@example.com:2222/org/repo.git",
            "git://example.com/repo.git",
            "file:///C:/tmp/origin.git",
            "git@github.com:org/repo.git",
        ] {
            assert_eq!(validate(&format!("  {url} ")).as_deref(), Ok(url));
        }
    }

    #[test]
    fn rejects_injection_and_unknown_transports() {
        for (url, fragment) in [
            ("", "Enter a repository URL"),
            ("--upload-pack=calc.exe", "not a repository URL"),
            ("-u calc", "not a repository URL"),
            ("ext::sh -c touch% /tmp/pwned", "spaces or control"),
            ("ext::calc.exe", "transport is not allowed"),
            ("fd::17", "transport is not allowed"),
            ("https://example.com/repo\nevil", "spaces or control"),
            ("C:\\repos\\project", "Use an https"),
            ("javascript:alert(1)", "Use an https"),
        ] {
            let err = validate(url).unwrap_err();
            assert!(err.0.contains(fragment), "{url:?} -> {}", err.0);
        }
        assert_eq!(validate(&"a".repeat(2049)).unwrap_err().0, "That URL is too long.");
    }

    #[test]
    fn derives_folder_names() {
        for (url, name) in [
            ("https://github.com/org/repo.git", "repo"),
            ("https://github.com/org/repo/", "repo"),
            ("git@github.com:org/my-service.git", "my-service"),
            ("ssh://git@example.com:2222/org/tools.git", "tools"),
            ("file:///C:/tmp/origin.git", "origin"),
            ("https://example.com/org/repo.git?ref=main", "repo"),
            ("https://example.com/org/we ird", "we-ird"),
            ("https://example.com/..repo", "repo"),
        ] {
            assert_eq!(repository_name(url).as_deref(), Ok(name), "{url}");
        }
        assert!(repository_name("https://example.com/").is_err());
        assert!(repository_name("https://example.com/org/con.git").is_err());
    }

    #[test]
    fn host_never_contains_credentials() {
        assert_eq!(host("https://ghp_secret@github.com/org/repo.git"), "github.com");
        assert_eq!(host("https://user:pw@example.com:8443/r.git"), "example.com:8443");
        assert_eq!(host("git@github.com:org/repo.git"), "github.com");
        assert_eq!(host("file:///C:/tmp/origin.git"), "local");
    }
}
