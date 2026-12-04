//! Diagnostics from verification output (port of `verification/diagnosticsParser.ts`).
//! Best-effort pattern matching of `tsc` (non-pretty) and ESLint "stylish" output — not a
//! language server; unknown formats simply yield nothing.

use std::path::Path;

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;

/// Mirrors `diagnosticEntrySchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticEntry {
    pub severity: String,
    pub relative_path: String,
    pub line: u32,
    pub column: u32,
    pub message: String,
    pub source: String,
}

static TSC_LINE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$").expect("valid regex"));
static ESLINT_HEADER: Lazy<Regex> = Lazy::new(|| Regex::new(r"^/|^[A-Za-z]:[\\/]").expect("valid regex"));
static ESLINT_ROW: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\s*(\d+):(\d+)\s+(error|warning)\s+(.+?)\s{2,}(\S+)\s*$").expect("valid regex"));
static ANSI: Lazy<Regex> = Lazy::new(|| Regex::new(r"\x1b\[[0-9;]*m").expect("valid regex"));

const MAX_PATH_CHARS: usize = 4096;

fn is_absolute(p: &str) -> bool {
    p.starts_with('/') || p.starts_with('\\') || (p.len() > 2 && p.as_bytes()[1] == b':' && (p.as_bytes()[2] == b'\\' || p.as_bytes()[2] == b'/'))
}

fn to_workspace_relative(root: &Path, file: &str) -> String {
    let file = file.replace('\\', "/");
    if !is_absolute(&file) {
        return file;
    }
    let root = root.to_string_lossy().replace('\\', "/");
    let root = root.trim_end_matches('/');
    let (f, r) = if cfg!(windows) { (file.to_lowercase(), root.to_lowercase()) } else { (file.clone(), root.to_string()) };
    match f.strip_prefix(&format!("{r}/")) {
        // Keep the original casing when lower-casing did not change byte offsets.
        Some(rest) if f.len() == file.len() => file[file.len() - rest.len()..].to_string(),
        Some(rest) => rest.to_string(),
        None => file,
    }
}

pub fn parse(output: &str, root: &Path) -> Vec<DiagnosticEntry> {
    let mut out = Vec::new();
    let mut eslint_file: Option<String> = None;
    let mut push = |severity: &str, path: String, line: &str, col: &str, message: String, source: &str| {
        let (Ok(line), Ok(column)) = (line.parse::<u32>(), col.parse::<u32>()) else { return };
        if line == 0 || column == 0 || path.chars().count() > MAX_PATH_CHARS {
            return;
        }
        out.push(DiagnosticEntry { severity: severity.into(), relative_path: path, line, column, message, source: source.into() });
    };
    for raw in output.split('\n') {
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        let line = ANSI.replace_all(raw, "");
        if let Some(c) = TSC_LINE.captures(&line) {
            push(&c[4], to_workspace_relative(root, &c[1]), &c[2], &c[3], format!("{} ({})", &c[6], &c[5]), "typescript");
            continue;
        }
        let trimmed = line.trim();
        if ESLINT_HEADER.is_match(trimmed) {
            eslint_file = Some(trimmed.to_string());
            continue;
        }
        if let (Some(c), Some(file)) = (ESLINT_ROW.captures(&line), eslint_file.as_deref()) {
            push(&c[3], to_workspace_relative(root, file), &c[1], &c[2], format!("{} ({})", c[4].trim(), &c[5]), "eslint");
            continue;
        }
        if trimmed.is_empty() {
            eslint_file = None;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tsc_and_eslint() {
        let root = Path::new("C:/repo");
        let output = "src/index.ts(3,10): error TS2322: Type 'string' is not assignable to type 'number'.\r\n\
                      \x1b[4mC:/repo/src/a.ts\x1b[24m\n  12:5  warning  Unexpected console statement  no-console\n\n  1:1 error stray  rule\n";
        let d = parse(output, root);
        assert_eq!(d.len(), 2);
        assert_eq!(
            d[0],
            DiagnosticEntry {
                severity: "error".into(),
                relative_path: "src/index.ts".into(),
                line: 3,
                column: 10,
                message: "Type 'string' is not assignable to type 'number'. (TS2322)".into(),
                source: "typescript".into()
            }
        );
        assert_eq!((d[1].relative_path.as_str(), d[1].line, d[1].severity.as_str()), ("src/a.ts", 12, "warning"));
        assert_eq!(d[1].message, "Unexpected console statement (no-console)");
        assert!(parse("all good", root).is_empty());
    }
}
