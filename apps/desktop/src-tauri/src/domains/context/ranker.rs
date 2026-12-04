//! 7-factor relevance ranking (port of `context/relevanceRanker.ts`, TASK-CONTEXT-022):
//! lexical 25 %, authority 20 %, dependency 15 %, symbol 15 %, recency 10 %, freshness 10 %,
//! semantic intent 5 %.

use std::collections::HashSet;

use super::ContextItem;
use crate::domains::checks::truncate_chars;

pub struct RankingContext<'a> {
    pub task_title: &'a str,
    pub task_description: &'a str,
    pub active_symbols: &'a [String],
    pub active_file_paths: &'a [String],
    pub now: i64,
}

fn authority(source_type: &str) -> f64 {
    match source_type {
        "project_state" | "task" => 0.95,
        "brain" => 0.90,
        "dependencies" => 0.85,
        "files" => 0.80,
        "verification" => 0.75,
        "git" => 0.70,
        "mcp" => 0.60,
        "external" => 0.50,
        _ => 0.5,
    }
}

pub fn tokenize(text: &str) -> HashSet<String> {
    let lower = text.to_lowercase();
    let cleaned: String = lower.chars().map(|c| if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' { c } else { ' ' }).collect();
    cleaned.split_whitespace().filter(|w| w.len() > 2).map(str::to_string).collect()
}

pub fn composite_score(item: &ContextItem, ctx: &RankingContext<'_>) -> f64 {
    let task_text = format!("{} {}", ctx.task_title, ctx.task_description);
    let task_tokens = tokenize(&task_text);
    let item_tokens = tokenize(&format!("{} {}", item.title, truncate_chars(&item.content, 1500)));

    let overlap = task_tokens.iter().filter(|t| item_tokens.contains(*t)).count() as f64;
    let lexical = if task_tokens.is_empty() { 0.5 } else { (overlap / task_tokens.len().min(5) as f64).min(1.0) };

    let symbol = if ctx.active_symbols.is_empty() {
        0.5
    } else {
        let matched = ctx.active_symbols.iter().filter(|s| item.content.contains(s.as_str())).count();
        if matched > 0 { (0.5 + matched as f64 * 0.25).min(1.0) } else { 0.2 }
    };

    let source = item.provenance.source_type.as_str();
    let dependency = if source == "dependencies" {
        0.95
    } else if item.provenance.uri.as_ref().is_some_and(|u| ctx.active_file_paths.contains(u)) {
        0.9
    } else {
        0.5
    };

    let recency = if item.metadata.get("isActive").and_then(|v| v.as_bool()) == Some(true) {
        1.0
    } else if source == "files" {
        0.8
    } else {
        0.6
    };

    let age = (ctx.now - item.provenance.collected_at).max(0) as f64;
    let freshness = (1.0 - age / 3_600_000.0).max(0.2);

    let lower = task_text.to_lowercase();
    let mut semantic = 0.5;
    if (lower.contains("test") || lower.contains("fail") || lower.contains("error")) && source == "verification" {
        semantic = 1.0;
    }
    if (lower.contains("git") || lower.contains("commit") || lower.contains("branch")) && source == "git" {
        semantic = 1.0;
    }
    if (lower.contains("rule") || lower.contains("guideline") || lower.contains("standard")) && source == "project_state" {
        semantic = 1.0;
    }

    let composite = lexical * 0.25 + authority(source) * 0.20 + dependency * 0.15 + symbol * 0.15 + recency * 0.10 + freshness * 0.10 + semantic * 0.05;
    composite.clamp(0.0, 1.0)
}

/// Scores (rounded to 3 decimals) and sorts descending; ties keep collection order.
pub fn rank(items: Vec<ContextItem>, ctx: &RankingContext<'_>) -> Vec<ContextItem> {
    let mut scored: Vec<ContextItem> = items
        .into_iter()
        .map(|mut item| {
            item.provenance.relevance_score = (composite_score(&item, ctx) * 1000.0).round() / 1000.0;
            item
        })
        .collect();
    scored.sort_by(|a, b| b.provenance.relevance_score.partial_cmp(&a.provenance.relevance_score).unwrap_or(std::cmp::Ordering::Equal));
    scored
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::context::{build_item, TrustLevel};

    #[test]
    fn task_relevant_items_rank_first() {
        let now = crate::db::now_ms();
        let verification = build_item("v", "Verification Diagnostics", "login.test.ts failed", "verification-source", "verification", TrustLevel::Internal, None, 0.5);
        let external = build_item("e", "Weather", "sunny and warm today", "external-source", "external", TrustLevel::External, None, 0.5);
        let ctx = RankingContext { task_title: "Fix failing login test", task_description: "", active_symbols: &[], active_file_paths: &[], now };
        let ranked = rank(vec![external, verification], &ctx);
        assert_eq!(ranked[0].id, "v");
        assert!(ranked[0].provenance.relevance_score > ranked[1].provenance.relevance_score);
        assert!(ranked.iter().all(|i| (0.0..=1.0).contains(&i.provenance.relevance_score)));
        assert_eq!(tokenize("Fix the LOGIN-test, ok?"), ["fix", "the", "login", "test"].iter().map(|s| s.to_string()).collect());
    }
}
