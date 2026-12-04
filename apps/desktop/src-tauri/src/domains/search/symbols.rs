//! Top-level declaration extraction (port of `search/symbolExtractor.ts`).
//! Line-anchored regex heuristics, not a parser: "jump to a top-level declaration", not a
//! language server. The first matching pattern per line wins.

use once_cell::sync::Lazy;
use regex::Regex;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SymbolEntry {
    pub name: String,
    pub kind: &'static str,
    pub line_number: u32,
}

const JS_TS_EXTENSIONS: [&str; 6] = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
const PY_EXTENSIONS: [&str; 1] = [".py"];

/// `ext` includes the dot, like Node's `path.extname`.
pub fn is_indexable_extension(ext: &str) -> bool {
    JS_TS_EXTENSIONS.contains(&ext) || PY_EXTENSIONS.contains(&ext)
}

/// Node's `extname`: the last `.suffix` of the file name (none for dotfiles like `.env`).
pub fn extension(path: &str) -> &str {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    match name.rfind('.') {
        Some(i) if i > 0 => &name[i..],
        _ => "",
    }
}

type Patterns = Vec<(&'static str, Regex)>;

fn compile(list: &[(&'static str, &str)]) -> Patterns {
    list.iter().map(|(kind, re)| (*kind, Regex::new(re).expect("valid symbol regex"))).collect()
}

// `[A-Za-z_$][A-Za-z0-9_$]*` spells out JS's ASCII `[\w$]` (Rust's `\w` is Unicode-aware).
static JS_TS: Lazy<Patterns> = Lazy::new(|| {
    compile(&[
        ("class", r"^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)"),
        ("interface", r"^\s*(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)"),
        ("enum", r"^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)"),
        ("type", r"^\s*(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^=]*)?="),
        ("function", r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)"),
        (
            "variable",
            r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)\s*(?::[^=]+)?=>|function\b)",
        ),
    ])
});

static PY: Lazy<Patterns> = Lazy::new(|| {
    compile(&[("class", r"^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)"), ("function", r"^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)")])
});

pub fn extract(content: &str, ext: &str) -> Vec<SymbolEntry> {
    let patterns: &Patterns = if PY_EXTENSIONS.contains(&ext) {
        &PY
    } else if JS_TS_EXTENSIONS.contains(&ext) {
        &JS_TS
    } else {
        return Vec::new();
    };
    let mut symbols = Vec::new();
    for (i, line) in content.split('\n').enumerate() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        for (kind, re) in patterns {
            if let Some(name) = re.captures(line).and_then(|c| c.get(1)) {
                symbols.push(SymbolEntry { name: name.as_str().to_string(), kind, line_number: (i + 1) as u32 });
                break;
            }
        }
    }
    symbols
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sym(name: &str, kind: &'static str, line_number: u32) -> SymbolEntry {
        SymbolEntry { name: name.into(), kind, line_number }
    }

    #[test]
    fn recognises_extensions() {
        for ext in [".ts", ".tsx", ".js", ".py"] {
            assert!(is_indexable_extension(ext));
        }
        for ext in [".md", ".json", ""] {
            assert!(!is_indexable_extension(ext));
        }
        assert_eq!(extension("src/a.test.ts"), ".ts");
        assert_eq!(extension(".env"), "");
        assert_eq!(extension("dir.d/file"), "");
    }

    #[test]
    fn extracts_typescript_declarations() {
        let content = [
            "export class OrderService {",
            "  placeOrder() {}",
            "}",
            "",
            "export interface OrderResponse {",
            "  id: string;",
            "}",
            "",
            "export type OrderStatus = 'pending' | 'shipped';",
            "",
            "export enum OrderPriority { Low, High }",
            "",
            "export function fetchOrder(id: string) {",
            "  return id;",
            "}",
            "",
            "export const submitOrder = async (order: unknown) => {",
            "  return order;",
            "};",
        ]
        .join("\r\n");
        let symbols = extract(&content, ".ts");
        for expected in [
            sym("OrderService", "class", 1),
            sym("OrderResponse", "interface", 5),
            sym("OrderStatus", "type", 9),
            sym("OrderPriority", "enum", 11),
            sym("fetchOrder", "function", 13),
            sym("submitOrder", "variable", 17),
        ] {
            assert!(symbols.contains(&expected), "missing {expected:?} in {symbols:?}");
        }
    }

    #[test]
    fn extracts_python_declarations_and_ignores_other_languages() {
        let content = "class Widget:\n    def render(self):\n        pass\n\ndef build_widget():\n    pass";
        let symbols = extract(content, ".py");
        assert_eq!(symbols, vec![sym("Widget", "class", 1), sym("render", "function", 2), sym("build_widget", "function", 5)]);
        assert!(extract("class Foo {}", ".json").is_empty());
    }
}
