//! Contradiction detection between active memories (port of `brain/contradictionDetector.ts`):
//! polarity rules over opposing directives plus a same-type similarity/negation heuristic.

use std::collections::HashSet;

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;

use super::repo::BrainMemory;
use crate::db::now_ms;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContradictionReport {
    pub contradiction_id: String,
    pub memory_id_a: String,
    pub memory_id_b: String,
    pub title_a: String,
    pub title_b: String,
    pub knowledge_type: String,
    pub conflict_reason: String,
    /// `low | medium | high`
    pub severity: &'static str,
    pub detected_at: i64,
}

struct PolarityRule {
    positive: Vec<Regex>,
    negative: Vec<Regex>,
    concept: &'static str,
}

fn rule(positive: &[&str], negative: &[&str], concept: &'static str) -> PolarityRule {
    let compile = |list: &[&str]| -> Vec<Regex> { list.iter().map(|p| Regex::new(&format!("(?i){p}")).expect("valid polarity regex")).collect() };
    PolarityRule { positive: compile(positive), negative: compile(negative), concept }
}

static RULES: Lazy<Vec<PolarityRule>> = Lazy::new(|| {
    let status_open = [r#"\bstatus\s*=\s*['"]?OPEN['"]?"#, r"\bstatus\s+is\s+OPEN\b"];
    let status_pending = [r#"\bstatus\s*=\s*['"]?PENDING['"]?"#, r"\bstatus\s+is\s+PENDING\b"];
    vec![
        rule(
            &[r"\balways\s+use\b", r"\bmust\s+use\b", r"\brequire\b", r"\benable\b", r"\ballow\b"],
            &[r"\bnever\s+use\b", r"\bdo\s+not\s+use\b", r"\bprohibit\b", r"\bdisable\b", r"\bforbid\b", r"\bavoid\b"],
            "Usage rule directive",
        ),
        rule(&[r"\bcamelCase\b"], &[r"\bsnake_case\b", r"\bkebab-case\b", r"\bPascalCase\b"], "Naming casing convention"),
        rule(&[r"\bsnake_case\b"], &[r"\bcamelCase\b", r"\bkebab-case\b", r"\bPascalCase\b"], "Naming casing convention"),
        rule(&status_open, &status_pending, "Status enumeration value"),
        rule(&status_pending, &status_open, "Status enumeration value"),
        rule(&[r"\bPostgreSQL\b", r"\bPostgres\b"], &[r"\bMongoDB\b", r"\bMySQL\b", r"\bDynamoDB\b"], "Database technology choice"),
        rule(&[r"\bREST\s+only\b", r"\bprohibit\s+GraphQL\b"], &[r"\bGraphQL\s+only\b", r"\bmandate\s+GraphQL\b"], "API architecture protocol"),
    ]
});

static WORD: Lazy<Regex> = Lazy::new(|| Regex::new(r"\b[a-z0-9_-]{3,}\b").expect("valid regex"));
static NEGATION: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\b(not|never|prohibit|avoid|forbidden|deprecated)\b").expect("valid regex"));

pub fn tokenize(text: &str) -> HashSet<String> {
    let lower = text.to_lowercase();
    WORD.find_iter(&lower).map(|m| m.as_str().to_string()).collect()
}

fn jaccard(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = a.intersection(b).count();
    let union = a.len() + b.len() - inter;
    if union > 0 { inter as f64 / union as f64 } else { 0.0 }
}

fn combined(m: &BrainMemory) -> String {
    format!("{} {} {}", m.title, m.content, m.reason.as_deref().unwrap_or(""))
}

fn report(a: &BrainMemory, b: &BrainMemory, reason: String, severity: &'static str) -> ContradictionReport {
    ContradictionReport {
        contradiction_id: format!("contra-{}", uuid::Uuid::new_v4()),
        memory_id_a: a.memory_id.clone(),
        memory_id_b: b.memory_id.clone(),
        title_a: a.title.clone(),
        title_b: b.title.clone(),
        knowledge_type: a.knowledge_type.clone(),
        conflict_reason: reason,
        severity,
        detected_at: now_ms(),
    }
}

pub fn detect_between(candidate: &BrainMemory, existing: &BrainMemory) -> Option<ContradictionReport> {
    if candidate.status != "active" || existing.status != "active" || candidate.memory_id == existing.memory_id {
        return None;
    }
    let file_overlap = candidate
        .related_files
        .iter()
        .any(|f| existing.related_files.iter().any(|e| e.to_lowercase() == f.to_lowercase()));
    let text_a = combined(candidate);
    let text_b = combined(existing);

    for rule in RULES.iter() {
        let has = |list: &[Regex], text: &str| list.iter().any(|r| r.is_match(text));
        let (a_pos, a_neg) = (has(&rule.positive, &text_a), has(&rule.negative, &text_a));
        let (b_pos, b_neg) = (has(&rule.positive, &text_b), has(&rule.negative, &text_b));
        if (a_pos && b_neg) || (a_neg && b_pos) {
            let similarity = jaccard(&tokenize(&text_a), &tokenize(&text_b));
            if file_overlap || similarity >= 0.15 || candidate.knowledge_type == existing.knowledge_type {
                return Some(report(
                    candidate,
                    existing,
                    format!(
                        "Opposing directives detected in {} between \"{}\" and \"{}\".",
                        rule.concept, candidate.title, existing.title
                    ),
                    if file_overlap { "high" } else { "medium" },
                ));
            }
        }
    }

    if candidate.knowledge_type == existing.knowledge_type {
        let similarity = jaccard(&tokenize(&text_a), &tokenize(&text_b));
        if similarity >= 0.35 && NEGATION.is_match(&text_a) != NEGATION.is_match(&text_b) {
            return Some(report(
                candidate,
                existing,
                format!("High topic similarity with divergent negative/positive polarity regarding \"{}\".", candidate.title),
                "medium",
            ));
        }
    }
    None
}

pub fn detect_all(memories: &[BrainMemory]) -> Vec<ContradictionReport> {
    let active: Vec<&BrainMemory> = memories.iter().filter(|m| m.status == "active").collect();
    let mut reports = Vec::new();
    for i in 0..active.len() {
        for j in (i + 1)..active.len() {
            if let Some(r) = detect_between(active[i], active[j]) {
                reports.push(r);
            }
        }
    }
    reports
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem(id: &str, kind: &str, title: &str, content: &str, files: &[&str]) -> BrainMemory {
        BrainMemory {
            memory_id: id.into(),
            project_id: "p".into(),
            workspace_id: "w".into(),
            knowledge_type: kind.into(),
            title: title.into(),
            content: content.into(),
            reason: None,
            source_type: "human".into(),
            source_id: None,
            confidence: 1.0,
            status: "active".into(),
            superseded_by: None,
            related_files: files.iter().map(|s| s.to_string()).collect(),
            tags: vec![],
            metadata: serde_json::json!({}),
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn detects_opposing_directives_and_casing() {
        let a = mem("a", "convention", "Variable naming", "Always use camelCase for variables", &["src/a.ts"]);
        let b = mem("b", "convention", "Variable naming", "Use snake_case for variables", &["SRC/A.ts"]);
        let r = detect_between(&a, &b).unwrap();
        assert_eq!(r.severity, "high");
        assert!(r.conflict_reason.contains("Usage rule directive") || r.conflict_reason.contains("Naming casing convention"));

        let db1 = mem("c", "decision", "Database", "We use PostgreSQL", &[]);
        let db2 = mem("d", "decision", "Database", "We use MongoDB", &[]);
        assert_eq!(detect_between(&db1, &db2).unwrap().severity, "medium");

        let unrelated = mem("e", "risk", "Flaky CI", "The CI runner is slow", &[]);
        assert!(detect_between(&db1, &unrelated).is_none());
        assert_eq!(detect_all(&[a, b, db1, db2, unrelated]).len(), 2);
    }

    #[test]
    fn ignores_inactive_memories() {
        let a = mem("a", "decision", "DB", "PostgreSQL", &[]);
        let mut b = mem("b", "decision", "DB", "MongoDB", &[]);
        b.status = "superseded".into();
        assert!(detect_between(&a, &b).is_none());
    }
}
