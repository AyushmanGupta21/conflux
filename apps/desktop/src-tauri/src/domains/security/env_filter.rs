//! Environment filter (port of `security/environmentFilter.ts` + the deny/allow lists in
//! `security/securityTypes.ts`, TASK-SEC-021): strips credentials, cloud tokens and
//! execution-hijacking variables from an environment before it reaches a child process.

use std::collections::{BTreeMap, HashMap};

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;

use crate::services::process::DANGEROUS_ENV;

static SENSITIVE: Lazy<Vec<Regex>> = Lazy::new(|| {
    [
        "SECRET",
        "TOKEN",
        "KEY",
        "PASSWORD",
        "PASSWD",
        "CREDENTIAL",
        "AUTH",
        "PRIVATE",
        "^AWS_",
        "^AZURE_",
        "^GCP_",
        "^GITHUB_",
        "^SLACK_",
        "^CONFLUX_JWT$",
        "^DATABASE_URL$",
    ]
    .iter()
    .map(|p| Regex::new(&format!("(?i){p}")).expect("valid regex"))
    .collect()
});

pub const SAFE_ALLOWLIST: [&str; 18] = [
    "PATH",
    "PATHEXT",
    "USER",
    "USERNAME",
    "HOME",
    "USERPROFILE",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TERM",
    "TMP",
    "TEMP",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "NODE_ENV",
    "ELECTRON_RUN_AS_NODE",
    "CONFLUX_ENV",
];

/// Mirrors `environmentFilterResultSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FilterResult {
    pub filtered_count: usize,
    pub removed_keys: Vec<String>,
    pub safe_keys: Vec<String>,
    pub sanitized_env: BTreeMap<String, String>,
}

pub fn is_sensitive_env_var(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    if DANGEROUS_ENV.contains(&upper.as_str()) || upper.contains("NODE_OPTIONS") || upper.contains("LD_PRELOAD") {
        return true;
    }
    SENSITIVE.iter().any(|r| r.is_match(key))
}

/// `allow_list` overrides everything; `strict` keeps only [`SAFE_ALLOWLIST`] names, which are
/// then still checked against the deny list.
pub fn filter_environment(env: &HashMap<String, String>, allow_list: &[&str], strict: bool) -> FilterResult {
    let allow: Vec<String> = allow_list.iter().map(|k| k.to_ascii_uppercase()).collect();
    let mut sanitized = BTreeMap::new();
    let mut removed = Vec::new();
    let mut safe = Vec::new();
    for (key, value) in env {
        let upper = key.to_ascii_uppercase();
        let keep = allow.contains(&upper) || (!(strict && !SAFE_ALLOWLIST.contains(&upper.as_str())) && !is_sensitive_env_var(key));
        if keep {
            sanitized.insert(key.clone(), value.clone());
            safe.push(key.clone());
        } else {
            removed.push(key.clone());
        }
    }
    removed.sort();
    safe.sort();
    FilterResult { filtered_count: removed.len(), removed_keys: removed, safe_keys: safe, sanitized_env: sanitized }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn strips_credentials_and_hijack_variables() {
        let input = env(&[
            ("PATH", "/usr/bin"),
            ("HOME", "/home/u"),
            ("GITHUB_TOKEN", "ghp_x"),
            ("AWS_REGION", "eu-west-1"),
            ("node_options", "--require x"),
            ("MY_API_KEY", "k"),
            ("EDITOR", "vim"),
        ]);
        let r = filter_environment(&input, &[], false);
        assert_eq!(r.removed_keys, ["AWS_REGION", "GITHUB_TOKEN", "MY_API_KEY", "node_options"]);
        assert_eq!(r.safe_keys, ["EDITOR", "HOME", "PATH"]);
        assert_eq!(r.filtered_count, 4);
        assert!(!r.sanitized_env.contains_key("GITHUB_TOKEN"));

        let strict = filter_environment(&input, &[], true);
        assert_eq!(strict.safe_keys, ["HOME", "PATH"]);
        let allowed = filter_environment(&input, &["aws_region"], true);
        assert!(allowed.safe_keys.contains(&"AWS_REGION".to_string()));
        assert!(filter_environment(&env(&[("ELECTRON_RUN_AS_NODE", "1")]), &[], true).safe_keys.is_empty());
    }
}
