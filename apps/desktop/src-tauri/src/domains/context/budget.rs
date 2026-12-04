//! Deduplication, tiered byte budget and summarization (port of `context/contextBudgetManager.ts`
//! and `context/contextSummarizer.ts`, TASK-CONTEXT-023/024/025).

use std::collections::HashMap;

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::ContextItem;

pub const DEFAULT_TOTAL_MAX_BYTES: usize = 64_000;

#[derive(Debug)]
pub struct BudgetResult {
    pub items: Vec<ContextItem>,
    pub total_bytes: usize,
    pub deduplicated_count: usize,
    pub summarized_count: usize,
    pub dropped_count: usize,
}

fn merged_with(item: &ContextItem) -> Vec<Value> {
    item.metadata.get("mergedWith").and_then(Value::as_array).cloned().unwrap_or_default()
}

/// Identical content (trimmed, CRLF-normalised) is kept once — the higher-scored copy, with
/// the others listed in `metadata.mergedWith`. Collection order is preserved.
pub fn deduplicate(items: Vec<ContextItem>) -> (Vec<ContextItem>, usize) {
    let mut out: Vec<ContextItem> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut removed = 0;
    for item in items {
        let normalized = item.content.trim().replace("\r\n", "\n");
        let hash = hex::encode(Sha256::digest(normalized.as_bytes()));
        match index.get(&hash) {
            None => {
                index.insert(hash, out.len());
                out.push(item);
            }
            Some(&i) => {
                removed += 1;
                let existing = &mut out[i];
                if item.provenance.relevance_score > existing.provenance.relevance_score {
                    let mut merged = item;
                    let mut list = merged_with(existing);
                    list.push(Value::String(existing.id.clone()));
                    merged.metadata.insert("mergedWith".into(), Value::Array(list));
                    *existing = merged;
                } else {
                    let mut list = merged_with(existing);
                    list.push(Value::String(item.id));
                    existing.metadata.insert("mergedWith".into(), Value::Array(list));
                }
            }
        }
    }
    (out, removed)
}

fn tier(source_type: &str) -> usize {
    match source_type {
        "task" | "project_state" => 0,
        "files" => 1,
        "dependencies" | "brain" | "verification" | "git" => 2,
        _ => 3,
    }
}

/// Items must already be sorted by relevance. Tiers: task/instructions 25 %, files 45 %,
/// dependencies/brain/verification/git 20 %, external/MCP 10 %. An item that does not fit
/// but has ≥ 200 bytes of room is summarized; otherwise it is dropped.
pub fn apply(items: Vec<ContextItem>, max_bytes: Option<usize>) -> BudgetResult {
    let (items, deduplicated_count) = deduplicate(items);
    let total_max = max_bytes.unwrap_or(DEFAULT_TOTAL_MAX_BYTES);
    let quotas = [total_max * 25 / 100, total_max * 45 / 100, total_max * 20 / 100, total_max * 10 / 100];
    let mut usage = [0usize; 4];
    let (mut accepted, mut total, mut summarized, mut dropped) = (Vec::new(), 0usize, 0usize, 0usize);

    for item in items {
        if total >= total_max {
            dropped += 1;
            continue;
        }
        let t = tier(&item.provenance.source_type);
        let tier_remaining = quotas[t].saturating_sub(usage[t]);
        let global_remaining = total_max.saturating_sub(total);
        let allowed = tier_remaining.min(global_remaining);
        let bytes = item.content.len();
        if bytes <= allowed {
            total += bytes;
            usage[t] += bytes;
            accepted.push(item);
        } else if allowed >= 200 {
            let s = summarize_item(item, allowed);
            let b = s.content.len();
            if b <= global_remaining {
                total += b;
                usage[t] += b;
                summarized += 1;
                accepted.push(s);
            } else {
                dropped += 1;
            }
        } else {
            dropped += 1;
        }
    }
    BudgetResult { items: accepted, total_bytes: total, deduplicated_count, summarized_count: summarized, dropped_count: dropped }
}

/// Compacts an item to roughly `max_bytes`: code keeps its structural outline, diagnostics
/// keep head and tail, anything else is head+tail truncated.
pub fn summarize_item(mut item: ContextItem, max_bytes: usize) -> ContextItem {
    if item.provenance.byte_length <= max_bytes {
        return item;
    }
    let content = match item.provenance.source_type.as_str() {
        "files" => summarize_code(&item.content, max_bytes),
        "verification" => summarize_diagnostics(&item.content, max_bytes),
        _ => summarize_generic(&item.content, max_bytes),
    };
    item.provenance.byte_length = content.len();
    item.provenance.is_summarized = Some(true);
    item.content = content;
    item
}

pub fn summarize_code(content: &str, max_bytes: usize) -> String {
    const KEEP: [&str; 8] = ["import ", "export ", "interface ", "type ", "class ", "function ", "//", "/*"];
    let mut lines = vec!["// [Summarized: Structural Outline]"];
    lines.extend(content.split('\n').filter(|l| {
        let t = l.trim();
        KEEP.iter().any(|k| t.starts_with(k))
    }));
    let outline = lines.join("\n");
    if outline.len() <= max_bytes { outline } else { summarize_generic(content, max_bytes) }
}

pub fn summarize_diagnostics(content: &str, max_bytes: usize) -> String {
    let lines: Vec<&str> = content.split('\n').collect();
    if lines.len() <= 25 {
        return summarize_generic(content, max_bytes);
    }
    let combined = format!(
        "{}\n... [{} intermediate log lines omitted] ...\n{}",
        lines[..15].join("\n"),
        lines.len() - 25,
        lines[lines.len() - 10..].join("\n")
    );
    truncate_bytes(&combined, max_bytes).to_string()
}

pub fn summarize_generic(content: &str, max_bytes: usize) -> String {
    if content.len() <= max_bytes {
        return content.to_string();
    }
    let half = (max_bytes / 2).saturating_sub(40);
    let head = truncate_bytes(content, half);
    let tail = tail_bytes(content, half);
    format!("{head}\n... [Summarized / Truncated for Budget] ...\n{tail}")
}

/// Longest prefix of at most `max` bytes ending on a character boundary.
fn truncate_bytes(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn tail_bytes(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut start = s.len() - max;
    while !s.is_char_boundary(start) {
        start += 1;
    }
    &s[start..]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::context::{build_item, TrustLevel};

    fn item(id: &str, source: &str, content: &str, score: f64) -> ContextItem {
        let mut i = build_item(id, id, content, "s", source, TrustLevel::Internal, None, score);
        i.provenance.relevance_score = score;
        i
    }

    #[test]
    fn dedup_keeps_best_and_records_merges() {
        let (out, removed) = deduplicate(vec![item("a", "files", "same\r\n", 0.4), item("b", "files", " same", 0.9), item("c", "git", "other", 0.1)]);
        assert_eq!(removed, 1);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].id, "b");
        assert_eq!(out[0].metadata["mergedWith"], serde_json::json!(["a"]));
    }

    #[test]
    fn budget_summarizes_and_drops() {
        let big = "x".repeat(5_000);
        let other = "y".repeat(5_000);
        let r = apply(
            vec![item("t", "task", "task text", 1.0), item("b", "brain", &big, 0.9), item("e", "external", &other, 0.2), item("e2", "mcp", &"z".repeat(900), 0.1)],
            Some(4_000),
        );
        assert_eq!(r.items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), vec!["t", "b", "e"]);
        assert_eq!((r.summarized_count, r.dropped_count), (2, 1));
        assert!(r.total_bytes <= 4_000);
        assert_eq!(r.items[1].provenance.is_summarized, Some(true));
        assert!(r.items[1].content.contains("[Summarized / Truncated for Budget]"));
    }

    #[test]
    fn summarizers() {
        let code = "import a from 'a';\nconst x = 1;\nexport function f() {\n  return x;\n}\n";
        assert_eq!(summarize_code(code, 1000), "// [Summarized: Structural Outline]\nimport a from 'a';\nexport function f() {");
        let log: String = (0..40).map(|i| format!("line {i}\n")).collect();
        let d = summarize_diagnostics(&log, 10_000);
        assert!(d.contains("intermediate log lines omitted"));
        assert!(d.starts_with("line 0"));
        let g = summarize_generic(&"é".repeat(500), 300);
        assert!(g.len() <= 300 + 60);
    }
}
