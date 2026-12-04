//! Minimal text edits for live agent edits (docs/plans/multi-device-agents.md, slice 5).
//!
//! When a team run writes a file, the change goes into the file's shared document as the
//! smallest set of edits rather than "delete everything, insert everything", so teammates'
//! cursors, selections and unsaved edits elsewhere in the file survive.
//!
//! - [`edits`]: a line-level Myers diff, each changed hunk trimmed to the characters that
//!   actually differ. Offsets are UTF-8 byte offsets on character boundaries (the shared
//!   document's `yrs` offset kind).
//! - [`rebase`]: the agent changed `base` (the file on disk before its write) into `after`; the
//!   shared document may hold more than `base` (teammates' unsaved edits, or this device's
//!   own). The agent's edits are moved onto the document's text, and refused with
//!   [`Overlap`] when they touch text someone else changed (collaboration.md #73: never
//!   overwrite; both versions are kept, the file on disk and the shared document).

/// Replace `start..end` (byte offsets into the text the edit applies to) with `text`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Edit {
    pub start: usize,
    pub end: usize,
    pub text: String,
}

/// The agent's change and someone else's unsaved change touch the same text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Overlap;

/// Beyond this many line edits the diff gives up and treats the middle as one changed hunk
/// (bounds time and memory: the trace is O(D²)).
const MAX_LINE_EDITS: usize = 1_000;

/// Edits (ascending, non-overlapping) that turn `old` into `new`.
pub fn edits(old: &str, new: &str) -> Vec<Edit> {
    if old == new {
        return Vec::new();
    }
    let a: Vec<&str> = old.split_inclusive('\n').collect();
    let b: Vec<&str> = new.split_inclusive('\n').collect();
    let starts = |lines: &[&str]| {
        let mut out = Vec::with_capacity(lines.len() + 1);
        let mut at = 0;
        out.push(0);
        for l in lines {
            at += l.len();
            out.push(at);
        }
        out
    };
    let (sa, sb) = (starts(&a), starts(&b));
    line_hunks(&a, &b)
        .into_iter()
        .filter_map(|(a0, a1, b0, b1)| {
            let (old_seg, new_seg) = (&old[sa[a0]..sa[a1]], &new[sb[b0]..sb[b1]]);
            let pre = common_prefix(old_seg, new_seg);
            let suf = common_suffix(&old_seg[pre..], &new_seg[pre..]);
            let (start, end) = (sa[a0] + pre, sa[a1] - suf);
            let text = &new_seg[pre..new_seg.len() - suf];
            (start != end || !text.is_empty()).then(|| Edit { start, end, text: text.to_string() })
        })
        .collect()
}

/// The agent's edits from `base` to `after`, positioned in `current`.
pub fn rebase(base: &str, after: &str, current: &str) -> Result<Vec<Edit>, Overlap> {
    let mine = edits(base, after);
    if current == base {
        return Ok(mine);
    }
    let theirs = edits(base, current);
    let mut out = Vec::with_capacity(mine.len());
    for e in mine {
        if theirs.iter().any(|t| overlaps(&e, t) && !lines_after_lines(base, &e, t)) {
            return Err(Overlap);
        }
        let shift: isize = theirs.iter().filter(|t| t.end <= e.start).map(|t| t.text.len() as isize - (t.end - t.start) as isize).sum();
        let start = (e.start as isize + shift) as usize;
        out.push(Edit { start, end: start + (e.end - e.start), text: e.text });
    }
    Ok(out)
}

/// Applies ascending, non-overlapping edits (tests and checks).
pub fn apply(text: &str, edits: &[Edit]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for e in edits {
        out.push_str(&text[at..e.start]);
        out.push_str(&e.text);
        at = e.end;
    }
    out.push_str(&text[at..]);
    out
}

/// Both insert at the same line start and theirs is whole lines: theirs stays first and ours
/// starts on the line after it (what a CRDT does with concurrent inserts), so nothing is
/// interleaved. E.g. two agents each appending to a file that ends with a newline. Inserts
/// in the middle of a line, or after text that does not end the line, remain an overlap.
fn lines_after_lines(base: &str, e: &Edit, t: &Edit) -> bool {
    let insertions = e.start == e.end && t.start == t.end && e.start == t.start;
    let line_start = e.start == 0 || base.as_bytes().get(e.start - 1) == Some(&b'\n');
    insertions && line_start && t.text.ends_with('\n')
}

fn overlaps(e: &Edit, t: &Edit) -> bool {
    match (e.start == e.end, t.start == t.end) {
        // Two insertions at the same point: their order would be a guess.
        (true, true) => e.start == t.start,
        (true, false) => t.start < e.start && e.start < t.end,
        (false, true) => e.start < t.start && t.start < e.end,
        (false, false) => e.start.max(t.start) < e.end.min(t.end),
    }
}

fn common_prefix(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(x, y)| x == y).map(|(x, _)| x.len_utf8()).sum()
}

fn common_suffix(a: &str, b: &str) -> usize {
    a.chars().rev().zip(b.chars().rev()).take_while(|(x, y)| x == y).map(|(x, _)| x.len_utf8()).sum()
}

/// Changed hunks `(old_start, old_end, new_start, new_end)` in line indexes.
fn line_hunks(a: &[&str], b: &[&str]) -> Vec<(usize, usize, usize, usize)> {
    let mut pre = 0;
    while pre < a.len() && pre < b.len() && a[pre] == b[pre] {
        pre += 1;
    }
    let mut suf = 0;
    while suf < a.len() - pre && suf < b.len() - pre && a[a.len() - 1 - suf] == b[b.len() - 1 - suf] {
        suf += 1;
    }
    let (am, bm) = (&a[pre..a.len() - suf], &b[pre..b.len() - suf]);
    if am.is_empty() && bm.is_empty() {
        return Vec::new();
    }
    let hunks = myers(am, bm).unwrap_or_else(|| vec![(0, am.len(), 0, bm.len())]);
    hunks.into_iter().map(|(a0, a1, b0, b1)| (a0 + pre, a1 + pre, b0 + pre, b1 + pre)).collect()
}

/// Myers' O(ND) diff; `None` when more than [`MAX_LINE_EDITS`] edits are needed.
fn myers(a: &[&str], b: &[&str]) -> Option<Vec<(usize, usize, usize, usize)>> {
    let (n, m) = (a.len() as isize, b.len() as isize);
    let max = (n + m) as usize;
    let limit = max.min(MAX_LINE_EDITS) as isize;
    let off = max as isize + 1;
    let mut v = vec![0isize; 2 * max + 3];
    // trace[d] = v[-d..=d] after round d.
    let mut trace: Vec<Vec<isize>> = Vec::new();
    let mut end = None;
    'rounds: for d in 0..=limit {
        for k in (-d..=d).step_by(2) {
            let i = (k + off) as usize;
            let mut x = if k == -d || (k != d && v[i - 1] < v[i + 1]) { v[i + 1] } else { v[i - 1] + 1 };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[i] = x;
            if x >= n && y >= m {
                trace.push(v[(off - d) as usize..=(off + d) as usize].to_vec());
                end = Some(d);
                break 'rounds;
            }
        }
        trace.push(v[(off - d) as usize..=(off + d) as usize].to_vec());
    }
    let end = end?;

    // Walk back from (n, m): each round is one insertion or deletion plus a snake.
    #[derive(Clone, Copy)]
    enum Op {
        Same,
        Del,
        Ins,
    }
    let mut ops = Vec::new();
    let (mut x, mut y) = (n, m);
    for d in (1..=end).rev() {
        let prev = &trace[(d - 1) as usize];
        let get = |k: isize| prev[(k + d - 1) as usize];
        let k = x - y;
        let down = k == -d || (k != d && get(k - 1) < get(k + 1));
        let k_prev = if down { k + 1 } else { k - 1 };
        let x_prev = get(k_prev);
        let y_prev = x_prev - k_prev;
        let (x_mid, y_mid) = if down { (x_prev, y_prev + 1) } else { (x_prev + 1, y_prev) };
        while x > x_mid && y > y_mid {
            ops.push(Op::Same);
            x -= 1;
            y -= 1;
        }
        ops.push(if down { Op::Ins } else { Op::Del });
        x = x_prev;
        y = y_prev;
    }
    while x > 0 && y > 0 {
        ops.push(Op::Same);
        x -= 1;
        y -= 1;
    }
    ops.reverse();

    let mut hunks = Vec::new();
    let (mut ai, mut bi) = (0usize, 0usize);
    let mut open: Option<(usize, usize)> = None;
    for op in ops {
        match op {
            Op::Same => {
                if let Some((a0, b0)) = open.take() {
                    hunks.push((a0, ai, b0, bi));
                }
                ai += 1;
                bi += 1;
            }
            Op::Del => {
                open.get_or_insert((ai, bi));
                ai += 1;
            }
            Op::Ins => {
                open.get_or_insert((ai, bi));
                bi += 1;
            }
        }
    }
    if let Some((a0, b0)) = open {
        hunks.push((a0, ai, b0, bi));
    }
    Some(hunks)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(old: &str, new: &str) -> Vec<Edit> {
        let e = edits(old, new);
        assert_eq!(apply(old, &e), new, "edits {e:?}");
        e
    }

    #[test]
    fn diffs_are_minimal_and_reproduce_the_new_text() {
        assert!(check("same\n", "same\n").is_empty());
        assert_eq!(check("a\nb\nc\n", "a\nB\nc\n"), vec![Edit { start: 2, end: 3, text: "B".into() }]);
        // A change inside a line touches only the changed characters.
        assert_eq!(check("let total = 1;\n", "let total = 42;\n"), vec![Edit { start: 12, end: 13, text: "42".into() }]);
        // Separate hunks stay separate, so text between them is never rewritten.
        let e = check("one\ntwo\nthree\nfour\nfive\n", "ONE\ntwo\nthree\nfour\nFIVE\n");
        assert_eq!(e.len(), 2);
        assert!(e[0].end <= 3 && e[1].start >= 18);
        check("", "new file\n");
        check("gone\n", "");
        check("no newline", "no newline at end");
        check("a\r\nb\r\n", "a\r\nb2\r\nc\r\n");
        check("héllo wörld\nñ\n", "héllo wörld!\nñ ü\n");
        check("x\ny\nz\n", "z\ny\nx\n");
        // Multi-byte characters: offsets stay on character boundaries.
        let e = check("日本語\n", "日本人\n");
        assert_eq!(e, vec![Edit { start: 6, end: 9, text: "人".into() }]);
    }

    #[test]
    fn a_large_rewrite_falls_back_to_one_hunk() {
        let old: String = (0..3000).map(|i| format!("old {i}\n")).collect();
        let new: String = (0..3000).map(|i| format!("new {i}\n")).collect();
        let e = check(&old, &new);
        assert_eq!(e.len(), 1);
    }

    #[test]
    fn rebases_the_agent_edits_past_other_people_s_edits() {
        let base = "line 1\nline 2\nline 3\nline 4\n";
        let after = "line 1\nline 2\nline THREE\nline 4\n";
        // Unchanged document: the plain diff.
        assert_eq!(apply(base, &rebase(base, after, base).unwrap()), after);
        // A teammate typed above the agent's change: both survive.
        let current = "// teammate\nline 1\nline 2\nline 3\nline 4\n";
        let r = rebase(base, after, current).unwrap();
        assert_eq!(apply(current, &r), "// teammate\nline 1\nline 2\nline THREE\nline 4\n");
        // ...and below it.
        let current = "line 1\nline 2\nline 3\nline 4 edited\n";
        assert_eq!(apply(current, &rebase(base, after, current).unwrap()), "line 1\nline 2\nline THREE\nline 4 edited\n");
    }

    #[test]
    fn overlapping_changes_are_refused_rather_than_overwritten() {
        let base = "a\nb\nc\n";
        assert_eq!(rebase(base, "a\nB\nc\n", "a\nX\nc\n"), Err(Overlap));
        // Text typed right after the agent's change is not an overlap: both survive.
        let current = "a\nbb\nc\n";
        assert_eq!(apply(current, &rebase(base, "a\nB\nc\n", current).unwrap()), "a\nBb\nc\n");
        // Both inserted at the same point inside a line: the order would be a guess.
        assert_eq!(rebase("ab\n", "aXb\n", "aYb\n"), Err(Overlap));
        assert_eq!(rebase("a\n", "a\nagent", "a\nteammate"), Err(Overlap), "theirs does not end the line");
        // Whole lines inserted at the same line start: theirs first, ours on the next line.
        let current = "teammate\n";
        assert_eq!(apply(current, &rebase("", "agent\n", current).unwrap()), "teammate\nagent\n");
        // Two agents appending to the same file (the live two-device test).
        let (base, current) = ("fn a() {}\n", "fn a() {}\nfn b() {}\nfn c() {}\n");
        assert_eq!(apply(current, &rebase(base, "fn a() {}\n// checked", current).unwrap()), "fn a() {}\nfn b() {}\nfn c() {}\n// checked");
        // A deletion that spans the teammate's insertion point.
        assert_eq!(rebase("a\nb\nc\n", "a\n", "a\nb\nX\nc\n"), Err(Overlap));
    }
}
