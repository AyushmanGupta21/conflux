//! Where an agent's write changed a file, as editor ranges (the `ranges` of `file.changed`).
//!
//! The editor uses them to show this device's own agent at work: its pointer walks through
//! the changed places, as for a teammate's agent (docs/plans/multi-device-agents.md, slice 5).
//! Ranges are in the text **after** the write, 1-based lines, and 1-based columns in UTF-16
//! code units (the editor's model). Nothing here is sent anywhere: the event goes to this
//! device's renderer only, which can read the file anyway.
//!
//! - A modified file: one range per changed hunk (`cloud::textdiff::edits`, the minimal edits
//!   live agent edits use), a deletion as an empty range where the text was.
//! - A new (or previously empty) file: one range per block of non-blank lines, so the pointer
//!   walks through the new file instead of resting on line 1.

use serde::Serialize;

use crate::domains::cloud::textdiff;

/// Beyond this the change is not located (diffing it costs more than the walk-through is worth).
pub const MAX_TEXT_BYTES: usize = 512 * 1024;
/// At most this many ranges per write; the editor shows a few pointer stops anyway.
pub const MAX_SPANS: usize = 200;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangedSpan {
    pub start_line_number: u32,
    pub start_column: u32,
    pub end_line_number: u32,
    pub end_column: u32,
}

/// The ranges `after` differs from `before` in (`None`: the file did not exist). `None` when
/// either text is too large to diff; empty when nothing changed.
pub fn changed_spans(before: Option<&str>, after: &str) -> Option<Vec<ChangedSpan>> {
    if after.len() > MAX_TEXT_BYTES || before.is_some_and(|b| b.len() > MAX_TEXT_BYTES) {
        return None;
    }
    let lines = LineIndex::new(after);
    let before = before.unwrap_or("");
    let mut spans = Vec::new();
    if before.is_empty() {
        for (start, end) in blocks(after) {
            spans.push(lines.span(after, start, end));
            if spans.len() >= MAX_SPANS {
                break;
            }
        }
        return Some(spans);
    }
    // Edits are in `before`'s offsets, ascending; shift them into `after`.
    let mut shift: isize = 0;
    for e in textdiff::edits(before, after) {
        let start = (e.start as isize + shift) as usize;
        let end = start + e.text.len();
        shift += e.text.len() as isize - (e.end - e.start) as isize;
        spans.push(lines.span(after, start, end));
        if spans.len() >= MAX_SPANS {
            break;
        }
    }
    Some(spans)
}

/// Byte ranges of the blocks of non-blank lines (line breaks excluded).
fn blocks(text: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut block: Option<(usize, usize)> = None;
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let content = line.trim_end_matches(['\n', '\r']);
        if content.trim().is_empty() {
            if let Some(b) = block.take() {
                out.push(b);
            }
        } else {
            let end = at + content.len();
            block = Some(block.map_or((at, end), |(s, _)| (s, end)));
        }
        at += line.len();
    }
    out.extend(block);
    out
}

/// Byte offset → (line, UTF-16 column), both 1-based.
struct LineIndex {
    starts: Vec<usize>,
}

impl LineIndex {
    fn new(text: &str) -> Self {
        let mut starts = vec![0];
        starts.extend(text.match_indices('\n').map(|(i, _)| i + 1));
        Self { starts }
    }

    fn position(&self, text: &str, offset: usize) -> (u32, u32) {
        let offset = offset.min(text.len());
        let line = self.starts.partition_point(|&s| s <= offset) - 1;
        let start = self.starts[line];
        // Offsets from the diff are on character boundaries; guard anyway.
        let mut end = offset;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        let column = text[start..end].encode_utf16().count();
        (line as u32 + 1, column as u32 + 1)
    }

    fn span(&self, text: &str, start: usize, end: usize) -> ChangedSpan {
        let (start_line_number, start_column) = self.position(text, start);
        let (end_line_number, end_column) = self.position(text, end.max(start));
        ChangedSpan { start_line_number, start_column, end_line_number, end_column }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(a: u32, b: u32, c: u32, d: u32) -> ChangedSpan {
        ChangedSpan { start_line_number: a, start_column: b, end_line_number: c, end_column: d }
    }

    #[test]
    fn an_unchanged_file_has_no_ranges() {
        assert_eq!(changed_spans(Some("a\nb\n"), "a\nb\n"), Some(vec![]));
    }

    #[test]
    fn a_changed_word_is_located_in_the_new_text() {
        let before = "<h1>Hello World</h1>\n<p>x</p>\n";
        let after = "<h1>Hello CONFLUX</h1>\n<p>x</p>\n";
        assert_eq!(changed_spans(Some(before), after), Some(vec![s(1, 11, 1, 18)]));
    }

    #[test]
    fn several_hunks_are_shifted_by_the_earlier_ones() {
        let before = "a\nb\nc\nd\n";
        let after = "a\nnew 1\nnew 2\nb\nc\nD!\n";
        let spans = changed_spans(Some(before), after).unwrap();
        assert_eq!(spans.len(), 2);
        assert_eq!(spans[0].start_line_number, 2);
        assert_eq!(spans[1], s(6, 1, 6, 3));
    }

    #[test]
    fn a_deletion_is_an_empty_range_where_the_text_was() {
        let spans = changed_spans(Some("a\nb\nc\n"), "a\nc\n").unwrap();
        assert_eq!(spans.len(), 1);
        let d = &spans[0];
        assert_eq!((d.start_line_number, d.start_column), (d.end_line_number, d.end_column));
        assert_eq!(d.start_line_number, 2);
    }

    #[test]
    fn a_new_file_is_its_blocks_of_non_blank_lines() {
        let after = "<html>\n<head></head>\n\n<body>\n</body>\n\n\n<footer>x</footer>\n";
        assert_eq!(changed_spans(None, after), Some(vec![s(1, 1, 2, 14), s(4, 1, 5, 8), s(8, 1, 8, 19)]));
        // An existing empty file reads the same way.
        assert_eq!(changed_spans(Some(""), after), changed_spans(None, after));
    }

    #[test]
    fn columns_count_utf16_units_and_crlf_lines_work() {
        let before = "é😀 a\r\nz\r\n";
        let after = "é😀 b\r\nz\r\n";
        // "é" is 1 unit, "😀" 2, the space 1: the change starts at column 5.
        assert_eq!(changed_spans(Some(before), after), Some(vec![s(1, 5, 1, 6)]));
    }

    #[test]
    fn large_texts_are_not_located_and_spans_are_capped() {
        let big = "x".repeat(MAX_TEXT_BYTES + 1);
        assert_eq!(changed_spans(None, &big), None);
        let many: String = (0..(MAX_SPANS + 50)).map(|i| format!("line {i}\n\n")).collect();
        assert_eq!(changed_spans(None, &many).unwrap().len(), MAX_SPANS);
    }
}
