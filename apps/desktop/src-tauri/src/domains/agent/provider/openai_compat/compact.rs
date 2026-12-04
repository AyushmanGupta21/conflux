//! Context compaction for models with a small per-minute token limit (Groq's free tier allows
//! about 8K tokens a minute per model, so a long run's history alone can exceed it).
//!
//! Before a turn is sent, when the estimated prompt is over the model's budget, older parts of
//! the history are condensed, oldest first, until it fits:
//!   1. old tool results keep a short head (inside each untrusted wrapper, which stays opened
//!      and closed exactly as it was) and say how much was left out;
//!   2. old assistant thoughts keep a short head;
//!   3. long string arguments of old tool calls (file contents written earlier) are replaced by
//!      a note of their size (this goes first: it is the least useful);
//!   4. if that is still too much, old tool results are left out (a fixed note says so) and old
//!      thoughts are dropped.
//!
//! Never touched: the system prompt, the task (the first user message), any other user
//! message, the latest turns, and the pairing of tool calls with their results. Only text that
//! is already in the history is kept (a prefix of it), so nothing redacted comes back; the
//! notes added are fixed text. Only the request copy is condensed: the run's history is not.

use serde_json::Value;

use super::super::{ModelMessage, ModelRequest, ROLE_ASSISTANT, ROLE_TOOL, ROLE_USER};

/// Rough token estimate for prompt budgeting (about 4 characters a token, as providers count
/// English and code), plus a little per message for the chat format.
pub fn estimate_tokens(request: &ModelRequest) -> usize {
    let text: usize = request.system_prompt.len()
        + request.messages.iter().map(|m| m.content.len() + m.tool_calls.iter().map(|c| c.name.len() + Value::Object(c.arguments.clone()).to_string().len()).sum::<usize>()).sum::<usize>()
        + request.tools.iter().map(|t| t.name.len() + t.description.len() + t.parameters.to_string().len()).sum::<usize>();
    text.div_ceil(4) + request.messages.len() * 4
}

/// The newest messages always sent as they are.
const KEEP_LATEST: usize = 4;
/// What an old tool result or thought keeps (characters, per untrusted block).
const KEEP_HEAD: usize = 400;
/// Tool call arguments longer than this are replaced in old calls.
const LONG_ARGUMENT: usize = 300;

const OPEN: &str = "<untrusted_content";
const CLOSE: &str = "</untrusted_content>";

/// The request with its older history condensed until its estimate is within `budget` tokens
/// (or nothing more can be condensed). `None` when it already fits.
pub fn compact(request: &ModelRequest, budget: usize) -> Option<ModelRequest> {
    if estimate_tokens(request) <= budget {
        return None;
    }
    let mut out = request.clone();
    let first_user = out.messages.iter().position(|m| m.role == ROLE_USER);
    let protected_from = out.messages.len().saturating_sub(KEEP_LATEST);
    let old: Vec<usize> = (0..protected_from).filter(|i| Some(*i) != first_user).collect();
    // Least useful first: file contents written earlier, then the heads of old results and
    // thoughts, then (still too large) old results and thoughts left out altogether.
    let passes: [fn(&mut ModelMessage) -> bool; 5] = [condense_arguments, condense_tool_result, condense_thought, omit_tool_result, omit_thought];
    for pass in passes {
        for &i in &old {
            if pass(&mut out.messages[i]) && estimate_tokens(&out) <= budget {
                return Some(out);
            }
        }
    }
    Some(out)
}

fn condense_tool_result(m: &mut ModelMessage) -> bool {
    if m.role != ROLE_TOOL || m.content.len() <= KEEP_HEAD + 120 {
        return false;
    }
    let condensed = condense_text(&m.content);
    if condensed.len() >= m.content.len() {
        return false;
    }
    m.content = condensed;
    true
}

fn condense_thought(m: &mut ModelMessage) -> bool {
    if m.role != ROLE_ASSISTANT || m.content.len() <= KEEP_HEAD + 120 {
        return false;
    }
    let condensed = condense_text(&m.content);
    if condensed.len() >= m.content.len() {
        return false;
    }
    m.content = condensed;
    true
}

fn omit_tool_result(m: &mut ModelMessage) -> bool {
    if m.role != ROLE_TOOL || m.content.starts_with("[An earlier result") {
        return false;
    }
    let chars = m.content.chars().count();
    if chars <= 200 {
        return false;
    }
    m.content = omitted_note(chars);
    true
}

fn omit_thought(m: &mut ModelMessage) -> bool {
    // Only beside tool calls: an assistant message with neither would not be sent at all.
    if m.role != ROLE_ASSISTANT || m.content.is_empty() || m.tool_calls.is_empty() {
        return false;
    }
    m.content = String::new();
    true
}

fn condense_arguments(m: &mut ModelMessage) -> bool {
    let mut changed = false;
    for call in &mut m.tool_calls {
        for value in call.arguments.values_mut() {
            if let Value::String(s) = value {
                if s.chars().count() > LONG_ARGUMENT {
                    *s = format!("[{} characters, left out of this earlier call to fit the model's token limit]", s.chars().count());
                    changed = true;
                }
            }
        }
    }
    changed
}

/// The head of `text`, keeping every untrusted block opened and closed: each block keeps the
/// head of its own content. Text with an unbalanced wrapper is replaced whole by a fixed note.
pub fn condense_text(text: &str) -> String {
    let opens = text.matches(OPEN).count();
    if opens != text.matches(CLOSE).count() {
        return omitted_note(text.chars().count());
    }
    if opens == 0 {
        return head(text);
    }
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(OPEN) {
        let before = &rest[..start];
        if !before.trim().is_empty() {
            out.push_str(&head(before));
            out.push('\n');
        }
        let block = &rest[start..];
        let (Some(tag_end), Some(close)) = (block.find('>'), block.find(CLOSE)) else { return omitted_note(text.chars().count()) };
        let inner_start = tag_end + 1;
        // Nested or out-of-order wrappers: not something to cut into.
        if close < inner_start || block[inner_start..close].contains(OPEN) {
            return omitted_note(text.chars().count());
        }
        out.push_str(&block[..inner_start]);
        out.push('\n');
        out.push_str(&head(block[inner_start..close].trim_matches('\n')));
        out.push('\n');
        out.push_str(CLOSE);
        rest = &block[close + CLOSE.len()..];
    }
    if !rest.trim().is_empty() {
        out.push('\n');
        out.push_str(&head(rest));
    }
    out
}

fn head(text: &str) -> String {
    let total = text.chars().count();
    if total <= KEEP_HEAD {
        return text.to_string();
    }
    let kept: String = text.chars().take(KEEP_HEAD).collect();
    format!("{kept}\n[{} more characters left out of this earlier result to fit the model's token limit]", total - KEEP_HEAD)
}

fn omitted_note(chars: usize) -> String {
    format!("[An earlier result of {chars} characters was left out to fit the model's token limit. Call the tool again if you need it.]")
}

/// Prompt budget (tokens) of `model` on `preset`, when its free tier limits tokens per minute.
/// What is left of the limit after the turn's output cap (free tiers count it too).
pub fn prompt_budget(preset_id: &str, model: &str, max_tokens: i64) -> Option<usize> {
    let per_minute: i64 = match (preset_id, model) {
        // Groq's free tier: 8K tokens a minute for the GPT-OSS models, 6K for the others.
        ("groq", m) if m.starts_with("openai/gpt-oss") => 8_000,
        ("groq", _) => 6_000,
        _ => return None,
    };
    Some((per_minute - max_tokens.min(per_minute / 2)).max(1_000) as usize)
}
