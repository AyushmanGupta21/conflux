import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { classifyHref, classifyImageSrc, parseInline, parseMarkdown, resolveWorkspacePath, type Block } from "./markdown";
import { MarkdownView } from "./MarkdownView";

function html(source: string, documentPath = "docs/README.md"): string {
  return renderToStaticMarkup(createElement(MarkdownView, { blocks: parseMarkdown(source, { idPrefix: "p-" }), documentPath, onLink: () => {} }));
}

describe("markdown blocks", () => {
  it("parses ATX and setext headings with unique ids", () => {
    const blocks = parseMarkdown("# Hello *world*\n\n## Hello world\n\nTitle\n=====\n\nSub\n---", { idPrefix: "p-" });
    expect(blocks.map((b) => b.type)).toEqual(["heading", "heading", "heading", "heading"]);
    const ids = blocks.map((b) => (b.type === "heading" ? `${b.level}:${b.id}` : ""));
    expect(ids).toEqual(["1:p-hello-world", "2:p-hello-world-1", "1:p-title", "2:p-sub"]);
  });

  it("parses paragraphs and keeps soft line breaks inside one paragraph", () => {
    const blocks = parseMarkdown("one\ntwo\n\nthree");
    expect(blocks).toHaveLength(2);
    expect(html("one\ntwo\n\nthree")).toBe('<p data-line="1">one\ntwo</p><p data-line="4">three</p>');
  });

  it("parses fenced code with a language and keeps the content literal", () => {
    const blocks = parseMarkdown("```ts\nconst a = 1 < 2;\n**not bold**\n```\nafter");
    expect(blocks[0]).toEqual({ type: "code", line: 1, lang: "ts", text: "const a = 1 < 2;\n**not bold**" });
    expect(blocks[1]?.type).toBe("paragraph");
    const out = html("~~~python\nprint('<b>')\n~~~");
    expect(out).toContain('<span class="md-code-lang" aria-label="Language: python">python</span>');
    expect(out).toContain("<code>print(&#x27;&lt;b&gt;&#x27;)</code>");
  });

  it("treats an unclosed fence as code to the end of the document", () => {
    const blocks = parseMarkdown("```\nstill typing");
    expect(blocks).toEqual([{ type: "code", line: 1, lang: "", text: "still typing" }]);
  });

  it("parses indented code", () => {
    expect(parseMarkdown("    let x = 1;\n    x += 1;")[0]).toEqual({ type: "code", line: 1, lang: "", text: "let x = 1;\nx += 1;" });
  });

  it("parses block quotes with nested content and lazy continuation", () => {
    const blocks = parseMarkdown("> # Note\n> body *here*\nlazy\n> - item");
    expect(blocks).toHaveLength(1);
    const quote = blocks[0] as Extract<Block, { type: "blockquote" }>;
    expect(quote.children.map((b) => b.type)).toEqual(["heading", "paragraph", "list"]);
    expect(html("> quoted")).toBe('<blockquote data-line="1"><p data-line="1">quoted</p></blockquote>');
  });

  it("parses horizontal rules", () => {
    expect(parseMarkdown("---\n***\n_ _ _").map((b) => b.type)).toEqual(["hr", "hr", "hr"]);
  });

  it("parses unordered, ordered and nested lists", () => {
    const src = "- one\n- two\n  - nested a\n  - nested b\n    1. deep\n- three\n\n3. c\n4. d";
    const blocks = parseMarkdown(src);
    expect(blocks.map((b) => b.type)).toEqual(["list", "list"]);
    const ul = blocks[0] as Extract<Block, { type: "list" }>;
    expect(ul.ordered).toBe(false);
    expect(ul.items).toHaveLength(3);
    const nested = ul.items[1]!.children[1] as Extract<Block, { type: "list" }>;
    expect(nested.type).toBe("list");
    expect(nested.items).toHaveLength(2);
    expect(nested.items[1]!.children[1]?.type).toBe("list");
    const ol = blocks[1] as Extract<Block, { type: "list" }>;
    expect(ol.ordered).toBe(true);
    expect(ol.start).toBe(3);
    const out = html(src);
    expect(out).toContain('<ol data-line="8" start="3">');
    expect(out).toContain('<li data-line="3"><span class="md-tight" data-line="3">nested a</span></li>');
  });

  it("parses task lists", () => {
    const list = parseMarkdown("- [ ] todo\n- [x] done\n- plain")[0] as Extract<Block, { type: "list" }>;
    expect(list.items.map((i) => i.checked)).toEqual([false, true, null]);
    const out = html("- [x] done");
    expect(out).toContain('class="md-task"');
    expect(out).toContain('type="checkbox"');
    expect(out).toContain("checked");
    expect(out).toContain("disabled");
  });

  it("marks loose lists (blank line between items) as not tight", () => {
    const list = parseMarkdown("- a\n\n- b")[0] as Extract<Block, { type: "list" }>;
    expect(list.tight).toBe(false);
    expect(html("- a\n\n- b")).toContain('<li data-line="1"><p data-line="1">a</p></li>');
  });

  it("parses GFM tables with alignment and escaped pipes", () => {
    const src = "| Name | Qty | Note |\n|:-----|:---:|-----:|\n| a | 1 | x \\| y |\n| `b|c` | 2 |";
    const table = parseMarkdown(src)[0] as Extract<Block, { type: "table" }>;
    expect(table.type).toBe("table");
    expect(table.align).toEqual(["left", "center", "right"]);
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]![2]).toEqual([{ type: "text", value: "x | y" }]);
    expect(table.rows[1]![0]).toEqual([{ type: "code", value: "b|c" }]);
    expect(table.rows[1]![2]).toEqual([]);
    const out = html(src);
    expect(out).toContain('<th style="text-align:left">Name</th>');
    expect(out).toContain('<th style="text-align:center">Qty</th>');
    expect(out).toContain('<td style="text-align:right">x | y</td>');
  });

  it("does not treat a lone pipe line as a table", () => {
    expect(parseMarkdown("a | b\nc | d")[0]?.type).toBe("paragraph");
  });

  it("puts a 1-based data-line on every block", () => {
    const out = html("# A\n\npara\n\n- x\n\n> q\n\n---\n\n```\ncode\n```\n\n| a |\n|---|\n| 1 |");
    for (const line of [1, 3, 5, 7, 9, 11, 15]) expect(out).toContain(`data-line="${line}"`);
  });

  it("handles CRLF line endings", () => {
    expect(parseMarkdown("# A\r\n\r\ntext\r\n").map((b) => b.line)).toEqual([1, 3]);
  });
});

describe("markdown inlines", () => {
  it("parses emphasis, strong, strike and combinations", () => {
    expect(parseInline("*a* **b** ***c*** ~~d~~ _e_ __f__")).toEqual([
      { type: "em", children: [{ type: "text", value: "a" }] },
      { type: "text", value: " " },
      { type: "strong", children: [{ type: "text", value: "b" }] },
      { type: "text", value: " " },
      { type: "strong", children: [{ type: "em", children: [{ type: "text", value: "c" }] }] },
      { type: "text", value: " " },
      { type: "del", children: [{ type: "text", value: "d" }] },
      { type: "text", value: " " },
      { type: "em", children: [{ type: "text", value: "e" }] },
      { type: "text", value: " " },
      { type: "strong", children: [{ type: "text", value: "f" }] },
    ]);
    expect(html("**bold *and em* inside**")).toBe('<p data-line="1"><strong>bold <em>and em</em> inside</strong></p>');
  });

  it("leaves intraword underscores and unmatched delimiters alone", () => {
    expect(parseInline("snake_case_name and 2 * 3")).toEqual([{ type: "text", value: "snake_case_name and 2 * 3" }]);
    expect(parseInline("**open")).toEqual([{ type: "text", value: "**open" }]);
  });

  it("parses code spans literally", () => {
    expect(parseInline("use `a *b* <c>` and `` x`y ``")).toEqual([
      { type: "text", value: "use " },
      { type: "code", value: "a *b* <c>" },
      { type: "text", value: " and " },
      { type: "code", value: "x`y" },
    ]);
  });

  it("handles escapes, entities and hard breaks", () => {
    expect(parseInline("\\*not em\\* &amp; &#65; &bogus;")).toEqual([{ type: "text", value: "*not em* & A &bogus;" }]);
    expect(parseInline("a  \nb\\\nc").map((n) => n.type)).toEqual(["text", "br", "text", "br", "text"]);
  });

  it("parses links, titles, autolinks and bare URLs", () => {
    expect(parseInline('[docs](https://example.com/a_(b) "Title")')).toEqual([
      { type: "link", href: "https://example.com/a_(b)", title: "Title", children: [{ type: "text", value: "docs" }] },
    ]);
    expect(parseInline("<https://x.dev>")[0]).toMatchObject({ type: "link", href: "https://x.dev" });
    expect(parseInline("see https://x.dev/page. ok")[1]).toMatchObject({ type: "link", href: "https://x.dev/page" });
    expect(parseInline("[outer [inner](b)](a)")[0]).toMatchObject({ type: "link", href: "a", children: [{ type: "text", value: "outer inner" }] });
  });

  it("parses images", () => {
    expect(parseInline("![a *logo*](img/logo.png)")).toEqual([{ type: "image", src: "img/logo.png", alt: "a logo", title: null }]);
  });
});

describe("markdown safety", () => {
  it("shows raw HTML as text, never as markup", () => {
    const out = html('<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">\n\nHi <b>there</b>');
    expect(out).not.toContain("<script");
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<b>");
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(out).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("keeps HTML inside headings, tables and code as text", () => {
    const out = html('# <iframe src="x">\n\n| <svg onload=alert(1)> |\n|---|\n| <a href="javascript:x">y</a> |');
    expect(out).not.toMatch(/<iframe|<svg|<a /);
    expect(out).toContain("&lt;iframe");
  });

  it("blocks javascript:, data:, vbscript: and file: links, including obfuscated ones", () => {
    for (const href of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "java\tscript:alert(1)", " javascript:x", "\u0001javascript:x", "data:text/html,<script>", "vbscript:x", "file:///C:/Windows"]) {
      expect(classifyHref(href, "README.md").kind, href).toBe("blocked");
    }
    const out = html("[click](javascript:alert(1))");
    expect(out).not.toContain("alert");
    expect(out).toContain('data-testid="md-link-blocked"');
    expect(out).not.toContain("href=");
  });

  it("classifies allowed links", () => {
    expect(classifyHref("https://example.com/x?y=1", "README.md")).toEqual({ kind: "external", url: "https://example.com/x?y=1" });
    expect(classifyHref("mailto:a@b.c", "README.md")).toEqual({ kind: "external", url: "mailto:a@b.c" });
    expect(classifyHref("#usage", "README.md")).toEqual({ kind: "anchor", id: "usage" });
    expect(classifyHref("../src/main.ts#L3", "docs/guide.md")).toEqual({ kind: "workspace", path: "src/main.ts", anchor: "L3" });
    expect(classifyHref("other%20file.md", "docs/guide.md")).toEqual({ kind: "workspace", path: "docs/other file.md", anchor: null });
    expect(classifyHref("../../etc/passwd", "docs/guide.md").kind).toBe("blocked");
    expect(classifyHref("//evil.example/x", "README.md").kind).toBe("blocked");
    expect(classifyHref("C:/Windows/win.ini", "README.md").kind).toBe("blocked");
  });

  it("never renders an href attribute (navigation goes through the confirm handler)", () => {
    const out = html("[a](https://example.com) [b](#x) [c](src/a.ts)");
    expect(out).not.toContain("href=");
    expect(out).toContain('data-link-kind="external"');
    expect(out).toContain('data-link-kind="anchor"');
    expect(out).toContain('data-link-kind="workspace"');
  });

  it("only shows inline data: images; remote and file images become placeholders", () => {
    expect(classifyImageSrc("data:image/png;base64,iVBORw0KGgo=").kind).toBe("inline");
    expect(classifyImageSrc("data:text/html;base64,PHNjcmlwdD4=").kind).toBe("placeholder");
    expect(classifyImageSrc("https://tracker.example/pixel.png").kind).toBe("placeholder");
    expect(classifyImageSrc("javascript:alert(1)").kind).toBe("placeholder");
    const out = html("![Logo](https://tracker.example/p.png) ![Dot](data:image/png;base64,iVBORw0KGgo=)");
    expect(out).toContain('data-testid="md-image-placeholder"');
    expect(out).not.toContain("tracker.example");
    expect(out).toContain('<img src="data:image/png;base64,iVBORw0KGgo=" alt="Dot"/>');
  });

  it("resolves workspace paths without leaving the root", () => {
    expect(resolveWorkspacePath("./a/../b.md", "x/y.md")).toBe("x/b.md");
    expect(resolveWorkspacePath("/top.md", "x/y.md")).toBe("top.md");
    expect(resolveWorkspacePath("..", "y.md")).toBeNull();
  });
});
