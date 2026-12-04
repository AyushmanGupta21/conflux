//! Affected-test selection (port of `verification/affectedTestSelector.ts`, TASK-VERIFY-023):
//! which test files a change set needs, or whether a global config change requires them all.

const GLOBAL_CONFIG: [&str; 7] =
    ["package.json", "tsconfig.json", "vite.config.ts", "vitest.config.ts", "electron.vite.config.ts", "playwright.config.ts", ".env"];

#[derive(Debug, Clone, PartialEq, Default)]
pub struct AffectedTests {
    pub all_tests_required: bool,
    pub reason: Option<String>,
    pub affected_test_files: Vec<String>,
    pub test_filter_pattern: Option<String>,
}

fn base_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

pub fn select(changed_files: &[String], known_test_files: &[String]) -> AffectedTests {
    if changed_files.is_empty() {
        return AffectedTests::default();
    }
    for file in changed_files {
        let base = base_name(file);
        if GLOBAL_CONFIG.iter().any(|p| p.eq_ignore_ascii_case(base)) {
            return AffectedTests {
                all_tests_required: true,
                reason: Some(format!("Global configuration file \"{base}\" changed")),
                affected_test_files: known_test_files.to_vec(),
                test_filter_pattern: None,
            };
        }
    }
    let mut matched: Vec<String> = Vec::new();
    let mut add = |f: String| {
        if !matched.contains(&f) {
            matched.push(f);
        }
    };
    for file in changed_files {
        if file.contains(".test.") || file.contains(".spec.") {
            add(file.clone());
            continue;
        }
        let base = base_name(file);
        let ext = crate::domains::search::symbols::extension(file);
        let stem = base.strip_suffix(ext).unwrap_or(base);
        for t in known_test_files {
            if t.contains(&format!("{stem}.test.")) || t.contains(&format!("{stem}.spec.")) {
                add(t.clone());
            }
        }
        let dir = &file[..file.len() - base.len()];
        add(format!("{dir}{stem}.test.ts"));
        add(format!("tests/{stem}.e2e.spec.ts"));
    }
    let pattern = (!matched.is_empty()).then(|| matched.iter().map(|f| base_name(f)).collect::<Vec<_>>().join("|"));
    AffectedTests { all_tests_required: false, reason: None, affected_test_files: matched, test_filter_pattern: pattern }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_related_tests_or_everything() {
        let known = vec!["src/auth/login.test.ts".to_string(), "src/other.test.ts".to_string()];
        let r = select(&["src/auth/login.ts".into()], &known);
        assert!(!r.all_tests_required);
        assert_eq!(r.affected_test_files, vec!["src/auth/login.test.ts".to_string(), "tests/login.e2e.spec.ts".to_string()]);
        assert_eq!(r.test_filter_pattern.as_deref(), Some("login.test.ts|login.e2e.spec.ts"));
        let all = select(&["package.json".into()], &known);
        assert!(all.all_tests_required);
        assert_eq!(all.affected_test_files, known);
        assert_eq!(select(&[], &known), AffectedTests::default());
    }
}
