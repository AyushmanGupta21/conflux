//! Secret detection and redaction (port of `security/secretDetector.ts` + `securityTypes.ts`).
//! Used before anything leaves the machine or reaches a log: audit metadata, model context,
//! tool output.

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;

pub struct Rule {
    pub kind: &'static str,
    pub risk: &'static str,
    pub regex: Regex,
}

pub static RULES: Lazy<Vec<Rule>> = Lazy::new(|| {
    let r = |kind, risk, pattern: &str| Rule { kind, risk, regex: Regex::new(pattern).expect("valid secret pattern") };
    vec![
        r("aws_access_key", "critical", r"\b(AKIA[0-9A-Z]{16})\b"),
        r("aws_secret_key", "critical", r#"(?i)(?:aws_secret_access_key|aws_sec_key|aws_secret)\s*[:=]\s*['"]?([A-Za-z0-9/+=]{40})['"]?"#),
        r("github_token", "critical", r"\b(gh[pousr]_[A-Za-z0-9_]{36,255})\b"),
        r("slack_token", "critical", r"\b(xox[baprs]-[0-9]{10,13}-[0-9]{10,13}-[a-zA-Z0-9]{24,32})\b"),
        r("slack_webhook", "high", r"https://hooks\.slack\.com/services/T[a-zA-Z0-9_]+/B[a-zA-Z0-9_]+/[a-zA-Z0-9_]+"),
        r(
            "private_key",
            "critical",
            r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----",
        ),
        r("jwt_token", "high", r"\beyJ[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+\.?[A-Za-z0-9\-_.+/=]*\b"),
        r("database_url", "critical", r#"(?i)\b(?:postgres|postgresql|mysql|mongodb(?:\+srv)?)://[^:\s]+:[^@\s]+@[^:\s/]+(?::\d+)?/[^\s'"]+"#),
        r("generic_api_key", "high", r#"(?i)(?:api[_-]?key|secret[_-]?key|auth[_-]?token)\s*[:=]\s*['"]?([a-zA-Z0-9\-_]{20,80})['"]?"#),
        r("bearer_header", "high", r"(?i)Bearer\s+([a-zA-Z0-9\-_.]{20,})"),
        // Anthropic keys never appear in context or logs.
        r("anthropic_api_key", "critical", r"\b(sk-ant-[A-Za-z0-9\-_]{20,})\b"),
        // Keys of the free model presets (Groq, OpenRouter, NVIDIA).
        r("groq_api_key", "critical", r"\b(gsk_[A-Za-z0-9]{20,})\b"),
        r("openrouter_api_key", "critical", r"\b(sk-or-v1-[A-Za-z0-9]{20,})\b"),
        r("nvidia_api_key", "critical", r"\b(nvapi-[A-Za-z0-9_\-]{20,})"),
    ]
});

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretMatch {
    pub secret_type: &'static str,
    pub masked_preview: String,
    pub start_index: usize,
    pub end_index: usize,
    pub risk_level: &'static str,
}

pub fn mask_preview(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= 8 {
        return "********".into();
    }
    let prefix: String = chars[..4].iter().collect();
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    format!("{prefix}...{suffix}")
}

pub fn detect(text: &str) -> Vec<SecretMatch> {
    let mut out = Vec::new();
    for rule in RULES.iter() {
        for caps in rule.regex.captures_iter(text) {
            let whole = caps.get(0).expect("match");
            let secret = caps.get(1).map(|m| m.as_str()).unwrap_or(whole.as_str());
            out.push(SecretMatch {
                secret_type: rule.kind,
                masked_preview: mask_preview(secret),
                start_index: whole.start(),
                end_index: whole.end(),
                risk_level: rule.risk,
            });
        }
    }
    out.sort_by_key(|m| m.start_index);
    out
}

pub fn has_secrets(text: &str) -> bool {
    RULES.iter().any(|r| r.regex.is_match(text))
}

/// Replaces each secret with `[REDACTED:<TYPE>]`. For patterns with a capture group only the
/// secret itself is replaced, so surrounding context (`api_key=`) stays readable.
pub fn redact(text: &str) -> String {
    let mut out = text.to_string();
    for rule in RULES.iter() {
        let placeholder = format!("[REDACTED:{}]", rule.kind.to_uppercase());
        out = rule
            .regex
            .replace_all(&out, |caps: &regex::Captures<'_>| {
                let whole = &caps[0];
                match caps.get(1) {
                    Some(secret) if !secret.as_str().is_empty() => whole.replacen(secret.as_str(), &placeholder, 1),
                    _ => placeholder.clone(),
                }
            })
            .into_owned();
    }
    out
}

/// Redacts strings recursively and blanks values under sensitive keys.
pub fn sanitize_json(value: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    static SENSITIVE_KEY: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)password|secret|token|authorization|cookie|key").unwrap());
    match value {
        Value::String(s) => Value::String(redact(s)),
        Value::Array(items) => Value::Array(items.iter().map(sanitize_json).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| {
                    let v = if SENSITIVE_KEY.is_match(k) && v.is_string() { Value::String("[REDACTED]".into()) } else { sanitize_json(v) };
                    (k.clone(), v)
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_known_secrets_keeping_context() {
        let text = "api_key = 'abcdefghijklmnopqrstuvwxyz123456' and ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";
        let out = redact(text);
        assert!(out.contains("api_key = '[REDACTED:GENERIC_API_KEY]'"), "{out}");
        assert!(out.contains("[REDACTED:GITHUB_TOKEN]"));
        assert!(!out.contains("ghp_"));
        assert!(has_secrets(text));
        assert!(!has_secrets("hello world"));
    }

    #[test]
    fn detects_with_masked_preview() {
        let m = detect("key AKIAABCDEFGHIJKLMNOP end");
        assert_eq!(m.len(), 1);
        assert_eq!(m[0].secret_type, "aws_access_key");
        assert_eq!(m[0].masked_preview, "AKIA...MNOP");
    }

    #[test]
    fn sanitizes_nested_json() {
        let v = serde_json::json!({ "token": "abc", "nested": { "note": "Bearer abcdefghijklmnopqrstuvwxyz" }, "n": 1 });
        let s = sanitize_json(&v);
        assert_eq!(s["token"], "[REDACTED]");
        assert_eq!(s["nested"]["note"], "Bearer [REDACTED:BEARER_HEADER]");
        assert_eq!(s["n"], 1);
    }
}
