//! Server-sent events (hand-written, per the WHATWG `text/event-stream` rules) and the
//! Messages API stream accumulator (what the SDK's `MessageStream.finalMessage()` builds).
//!
//! Stream shape (Messages API):
//! `message_start` → (`content_block_start` → `content_block_delta`* → `content_block_stop`)*
//! → `message_delta` (stop reason, output usage) → `message_stop`, with `ping` keep-alives and
//! an `error` event (`{"type":"error","error":{"type":"overloaded_error",...}}`) mid-stream.

use serde_json::{json, Map, Value};

#[derive(Debug, Clone, PartialEq)]
pub struct SseEvent {
    /// `event:` field; `message` when absent.
    pub event: String,
    pub data: String,
}

/// Incremental parser: feed arbitrary byte chunks (split anywhere, even inside a UTF-8
/// sequence or a CRLF pair), get complete events.
#[derive(Default)]
pub struct SseParser {
    buf: Vec<u8>,
    event: Option<String>,
    data: Vec<String>,
    has_data: bool,
    started: bool,
}

impl SseParser {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<SseEvent> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        let mut start = 0;
        let mut i = 0;
        while i < self.buf.len() {
            match self.buf[i] {
                b'\n' => {
                    let line = self.buf[start..i].to_vec();
                    self.line(&line, &mut out);
                    i += 1;
                    start = i;
                }
                b'\r' => {
                    if i + 1 == self.buf.len() {
                        break; // need the next byte to know whether this is CRLF
                    }
                    let line = self.buf[start..i].to_vec();
                    self.line(&line, &mut out);
                    i += if self.buf[i + 1] == b'\n' { 2 } else { 1 };
                    start = i;
                }
                _ => i += 1,
            }
        }
        self.buf.drain(..start);
        out
    }

    /// End of stream: a final unterminated line is processed, then a pending event dispatched.
    pub fn finish(&mut self) -> Vec<SseEvent> {
        let mut out = Vec::new();
        let mut rest = std::mem::take(&mut self.buf);
        if rest.last() == Some(&b'\r') {
            rest.pop();
        }
        if !rest.is_empty() {
            self.line(&rest, &mut out);
        }
        self.line(b"", &mut out);
        out
    }

    fn line(&mut self, raw: &[u8], out: &mut Vec<SseEvent>) {
        let mut text = String::from_utf8_lossy(raw).into_owned();
        if !self.started {
            self.started = true;
            if let Some(stripped) = text.strip_prefix('\u{feff}') {
                text = stripped.to_string();
            }
        }
        if text.is_empty() {
            if self.has_data {
                out.push(SseEvent { event: self.event.take().unwrap_or_else(|| "message".into()), data: self.data.join("\n") });
            }
            self.event = None;
            self.data.clear();
            self.has_data = false;
            return;
        }
        if text.starts_with(':') {
            return; // comment
        }
        let (field, value) = match text.find(':') {
            Some(idx) => {
                let v = &text[idx + 1..];
                (&text[..idx], v.strip_prefix(' ').unwrap_or(v))
            }
            None => (text.as_str(), ""),
        };
        match field {
            "event" => self.event = Some(value.to_string()),
            "data" => {
                self.data.push(value.to_string());
                self.has_data = true;
            }
            _ => {} // id, retry and unknown fields are irrelevant here
        }
    }
}

/// A failure while reading the stream.
#[derive(Debug, Clone, PartialEq)]
pub enum StreamError {
    /// An `error` event: API error type (`overloaded_error`, ...) and message.
    Api { error_type: String, message: String },
    /// A streamed tool input that is not valid JSON.
    InvalidToolInput,
    /// A payload that is not the documented shape.
    Malformed(String),
}

/// Accumulates one streamed message into the final `Message` object, reporting text and
/// thinking deltas as they arrive.
#[derive(Default)]
pub struct MessageAccumulator {
    message: Map<String, Value>,
    content: Vec<Value>,
    /// Raw `input_json_delta` fragments per block index.
    json_parts: Vec<Option<String>>,
    started: bool,
    stopped: bool,
}

/// What a delta means for the caller.
#[derive(Debug, Clone, PartialEq)]
pub enum Delta {
    Text(String),
    Thinking(String),
}

fn as_index(v: &Value) -> Result<usize, StreamError> {
    v.get("index").and_then(Value::as_u64).map(|i| i as usize).ok_or_else(|| StreamError::Malformed("content block event without an index".into()))
}

impl MessageAccumulator {
    pub fn is_complete(&self) -> bool {
        self.stopped
    }

    pub fn has_started(&self) -> bool {
        self.started
    }

    /// Applies one SSE event. Returns the visible deltas it carried.
    pub fn apply(&mut self, ev: &SseEvent) -> Result<Vec<Delta>, StreamError> {
        let data: Value = match serde_json::from_str(&ev.data) {
            Ok(v) => v,
            Err(_) if ev.event == "ping" => return Ok(vec![]),
            Err(e) => return Err(StreamError::Malformed(format!("unparseable event data: {e}"))),
        };
        let kind = if ev.event == "message" { data.get("type").and_then(Value::as_str).unwrap_or("message").to_string() } else { ev.event.clone() };
        match kind.as_str() {
            "ping" => Ok(vec![]),
            "error" => {
                let err = data.get("error").cloned().unwrap_or(Value::Null);
                Err(StreamError::Api {
                    error_type: err.get("type").and_then(Value::as_str).unwrap_or("api_error").to_string(),
                    message: err.get("message").and_then(Value::as_str).unwrap_or("Unknown streaming error.").to_string(),
                })
            }
            "message_start" => {
                let msg = data.get("message").and_then(Value::as_object).cloned().ok_or_else(|| StreamError::Malformed("message_start without a message".into()))?;
                self.content = msg.get("content").and_then(Value::as_array).cloned().unwrap_or_default();
                self.json_parts = vec![None; self.content.len()];
                self.message = msg;
                self.started = true;
                Ok(vec![])
            }
            "content_block_start" => {
                let index = as_index(&data)?;
                let block = data.get("content_block").cloned().ok_or_else(|| StreamError::Malformed("content_block_start without a block".into()))?;
                while self.content.len() <= index {
                    self.content.push(Value::Null);
                    self.json_parts.push(None);
                }
                self.content[index] = block;
                Ok(vec![])
            }
            "content_block_delta" => {
                let index = as_index(&data)?;
                let delta = data.get("delta").cloned().unwrap_or(Value::Null);
                let block = self.content.get_mut(index).and_then(Value::as_object_mut).ok_or_else(|| StreamError::Malformed("delta for an unknown block".into()))?;
                let text_of = |k: &str| delta.get(k).and_then(Value::as_str).unwrap_or("").to_string();
                match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                    "text_delta" => {
                        let t = text_of("text");
                        append(block, "text", &t);
                        Ok(if t.is_empty() { vec![] } else { vec![Delta::Text(t)] })
                    }
                    "thinking_delta" => {
                        let t = text_of("thinking");
                        append(block, "thinking", &t);
                        Ok(if t.is_empty() { vec![] } else { vec![Delta::Thinking(t)] })
                    }
                    "signature_delta" => {
                        block.insert("signature".into(), Value::String(text_of("signature")));
                        Ok(vec![])
                    }
                    "input_json_delta" => {
                        let part = text_of("partial_json");
                        self.json_parts[index].get_or_insert_with(String::new).push_str(&part);
                        Ok(vec![])
                    }
                    "citations_delta" => {
                        if let Some(c) = delta.get("citation") {
                            let list = block.entry("citations").or_insert_with(|| json!([]));
                            if !list.is_array() {
                                *list = json!([]);
                            }
                            if let Some(a) = list.as_array_mut() {
                                a.push(c.clone());
                            }
                        }
                        Ok(vec![])
                    }
                    _ => Ok(vec![]),
                }
            }
            "content_block_stop" => {
                let index = as_index(&data)?;
                if let Some(raw) = self.json_parts.get_mut(index).and_then(Option::take) {
                    // Eager input streaming: the client owns validation, so parse strictly.
                    let input: Value = if raw.trim().is_empty() { json!({}) } else { serde_json::from_str(&raw).map_err(|_| StreamError::InvalidToolInput)? };
                    if let Some(block) = self.content.get_mut(index).and_then(Value::as_object_mut) {
                        block.insert("input".into(), input);
                    }
                }
                Ok(vec![])
            }
            "message_delta" => {
                if let Some(delta) = data.get("delta").and_then(Value::as_object) {
                    for (k, v) in delta {
                        self.message.insert(k.clone(), v.clone());
                    }
                }
                if let Some(usage) = data.get("usage").and_then(Value::as_object) {
                    let entry = self.message.entry("usage").or_insert_with(|| json!({}));
                    if let Some(u) = entry.as_object_mut() {
                        for (k, v) in usage {
                            if !v.is_null() {
                                u.insert(k.clone(), v.clone());
                            }
                        }
                    }
                }
                Ok(vec![])
            }
            "message_stop" => {
                self.stopped = true;
                Ok(vec![])
            }
            _ => Ok(vec![]), // forward-compatible: unknown events are ignored
        }
    }

    /// The final `Message` (content blocks as received, ready to replay unchanged).
    pub fn final_message(&self) -> Value {
        let mut m = self.message.clone();
        m.insert("content".into(), Value::Array(self.content.iter().filter(|b| !b.is_null()).cloned().collect()));
        Value::Object(m)
    }
}

fn append(block: &mut Map<String, Value>, key: &str, text: &str) {
    let current = block.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    block.insert(key.into(), Value::String(current + text));
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Recorded-format streams (shapes from the Messages API streaming reference).
    pub const TEXT_STREAM: &str = concat!(
        "event: message_start\n",
        "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_01\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-opus-5-5\",\"content\":[],\"stop_reason\":null,\"stop_sequence\":null,\"usage\":{\"input_tokens\":100,\"output_tokens\":1,\"cache_read_input_tokens\":50,\"cache_creation_input_tokens\":0}}}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\",\"signature\":\"\"}}\n\n",
        "event: ping\n",
        "data: {\"type\": \"ping\"}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Let me check.\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"EqQBCgIYAhIM\"}}\n\n",
        "event: content_block_stop\n",
        "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\" world\"}}\n\n",
        "event: content_block_stop\n",
        "data: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
        "event: message_delta\n",
        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":20}}\n\n",
        "event: message_stop\n",
        "data: {\"type\":\"message_stop\"}\n\n",
    );

    pub const TOOL_STREAM: &str = concat!(
        "event: message_start\n",
        "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_02\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-opus-5-5\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Reading it.\"}}\n\n",
        "event: content_block_stop\n",
        "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_01\",\"name\":\"read_file\",\"input\":{}}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"relativePath\\\": \\\"src/\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"main.ts\\\"}\"}}\n\n",
        "event: content_block_stop\n",
        "data: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_02\",\"name\":\"git_status\",\"input\":{}}}\n\n",
        "event: content_block_stop\n",
        "data: {\"type\":\"content_block_stop\",\"index\":2}\n\n",
        "event: message_delta\n",
        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":42}}\n\n",
        "event: message_stop\n",
        "data: {\"type\":\"message_stop\"}\n\n",
    );

    pub const OVERLOADED_STREAM: &str = concat!(
        "event: message_start\n",
        "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_03\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-opus-5-5\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n",
        "event: content_block_start\n",
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
        "event: content_block_delta\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Partial\"}}\n\n",
        "event: error\n",
        "data: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n",
    );

    fn run(stream: &str, chunk: usize) -> (MessageAccumulator, Vec<Delta>, Option<StreamError>) {
        let mut parser = SseParser::default();
        let mut acc = MessageAccumulator::default();
        let mut deltas = Vec::new();
        let bytes = stream.as_bytes();
        let mut events = Vec::new();
        for piece in bytes.chunks(chunk) {
            events.extend(parser.push(piece));
        }
        events.extend(parser.finish());
        for ev in events {
            match acc.apply(&ev) {
                Ok(d) => deltas.extend(d),
                Err(e) => return (acc, deltas, Some(e)),
            }
        }
        (acc, deltas, None)
    }

    #[test]
    fn parser_handles_fields_comments_and_line_endings() {
        let mut p = SseParser::default();
        let mut out = p.push(b"\xEF\xBB\xBF: comment\r\nevent: a\r\ndata: one\r\ndata:two\r\n\r\ndata: x");
        out.extend(p.push(b"y\rid: 7\r"));
        out.extend(p.push(b"\n\nevent: empty\n\n"));
        out.extend(p.finish());
        assert_eq!(
            out,
            vec![
                SseEvent { event: "a".into(), data: "one\ntwo".into() },
                SseEvent { event: "message".into(), data: "xy".into() },
            ]
        );
        // Multi-byte characters split across chunks survive.
        let mut p = SseParser::default();
        let bytes = "data: héllo\n\n".as_bytes();
        let mut out = p.push(&bytes[..8]);
        out.extend(p.push(&bytes[8..]));
        assert_eq!(out[0].data, "héllo");
    }

    #[test]
    fn accumulates_thinking_text_and_usage_at_any_chunking() {
        for chunk in [1, 3, 7, 64, 4096] {
            let (acc, deltas, err) = run(TEXT_STREAM, chunk);
            assert!(err.is_none());
            assert!(acc.is_complete());
            assert_eq!(deltas, vec![Delta::Thinking("Let me check.".into()), Delta::Text("Hello".into()), Delta::Text(" world".into())]);
            let m = acc.final_message();
            assert_eq!(m["stop_reason"], "end_turn");
            assert_eq!(m["usage"]["output_tokens"], 20);
            assert_eq!(m["usage"]["input_tokens"], 100);
            assert_eq!(m["content"][0], json!({ "type": "thinking", "thinking": "Let me check.", "signature": "EqQBCgIYAhIM" }));
            assert_eq!(m["content"][1], json!({ "type": "text", "text": "Hello world" }));
        }
    }

    #[test]
    fn assembles_tool_inputs_from_json_deltas() {
        let (acc, _, err) = run(TOOL_STREAM, 5);
        assert!(err.is_none());
        let m = acc.final_message();
        assert_eq!(m["stop_reason"], "tool_use");
        assert_eq!(m["content"][1]["input"], json!({ "relativePath": "src/main.ts" }));
        assert_eq!(m["content"][2]["input"], json!({}));
    }

    #[test]
    fn invalid_tool_json_and_error_events() {
        let broken = TOOL_STREAM.replace("main.ts\\\"}", "main.ts");
        assert_ne!(broken, TOOL_STREAM);
        let (_, _, err) = run(&broken, 4096);
        assert_eq!(err, Some(StreamError::InvalidToolInput));
        let (acc, deltas, err) = run(OVERLOADED_STREAM, 11);
        assert_eq!(deltas, vec![Delta::Text("Partial".into())]);
        assert_eq!(err, Some(StreamError::Api { error_type: "overloaded_error".into(), message: "Overloaded".into() }));
        assert!(!acc.is_complete());
    }
}
