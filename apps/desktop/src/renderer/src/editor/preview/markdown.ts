/**
 * A small Markdown (CommonMark + common GFM) parser for the live document preview.
 *
 * It produces a plain AST that `MarkdownView` turns into React elements. Nothing here ever
 * produces HTML strings: raw HTML in the source is kept as literal text, and every link or
 * image destination is classified (`classifyHref`, `classifyImageSrc`) before it can reach
 * the DOM. Block nodes carry the 1-based source line they start on, used for scroll sync.
 */

export type Align = "left" | "center" | "right" | null;

export type Inline =
  | { type: "text"; value: string }
  | { type: "em"; children: Inline[] }
  | { type: "strong"; children: Inline[] }
  | { type: "del"; children: Inline[] }
  | { type: "code"; value: string }
  | { type: "link"; href: string; title: string | null; children: Inline[] }
  | { type: "image"; src: string; alt: string; title: string | null }
  | { type: "br" };

export interface ListItem {
  line: number;
  checked: boolean | null;
  children: Block[];
}

export type Block =
  | { type: "heading"; line: number; level: 1 | 2 | 3 | 4 | 5 | 6; id: string; children: Inline[] }
  | { type: "paragraph"; line: number; children: Inline[] }
  | { type: "code"; line: number; lang: string; text: string }
  | { type: "blockquote"; line: number; children: Block[] }
  | { type: "list"; line: number; ordered: boolean; start: number; tight: boolean; items: ListItem[] }
  | { type: "hr"; line: number }
  | { type: "table"; line: number; align: Align[]; header: Inline[][]; rows: Inline[][][] };

export interface ParseOptions {
  /** Prefix for heading ids so a document can never collide with the app's own element ids. */
  idPrefix?: string;
}

// ---------------------------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------------------------

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const ATX_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_RE = /^ {0,3}> ?/;
const LIST_RE = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;
const TABLE_DELIM_RE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

const isBlank = (line: string): boolean => /^[ \t]*$/.test(line);

/** Expands leading tabs to 4 columns so indentation arithmetic stays simple. */
function expandTabs(line: string): string {
  if (!line.includes("\t")) return line;
  let out = "";
  for (const ch of line) {
    if (ch === "\t") out += " ".repeat(4 - (out.length % 4));
    else if (ch === " ") out += ch;
    else return out + line.slice(line.indexOf(ch));
  }
  return out;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

interface Ctx {
  slugs: Map<string, number>;
  idPrefix: string;
}

export function parseMarkdown(source: string, options: ParseOptions = {}): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n").map(expandTabs);
  const ctx: Ctx = { slugs: new Map(), idPrefix: options.idPrefix ?? "" };
  return parseBlocks(lines, 1, ctx);
}

function startsBlock(line: string): boolean {
  return FENCE_RE.test(line) || ATX_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line) || LIST_RE.test(line);
}

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  let inCode = false;
  for (let i = 0; i < row.length; i += 1) {
    const ch = row[i]!;
    if (ch === "\\" && row[i + 1] === "|") {
      cell += "|";
      i += 1;
    } else if (ch === "`") {
      inCode = !inCode;
      cell += ch;
    } else if (ch === "|" && !inCode) {
      cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

function parseBlocks(lines: string[], baseLine: number, ctx: Ctx): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const lineNo = baseLine + i;
    if (isBlank(line)) {
      i += 1;
      continue;
    }

    // Fenced code.
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const indent = fence[1]!.length;
      const marker = fence[2]!;
      const lang = fence[3] ?? "";
      const body: string[] = [];
      i += 1;
      while (i < lines.length) {
        const l = lines[i]!;
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(l);
        if (close && close[1]![0] === marker[0] && close[1]!.length >= marker.length) {
          i += 1;
          break;
        }
        body.push(l.slice(Math.min(indent, indentOf(l))));
        i += 1;
      }
      blocks.push({ type: "code", line: lineNo, lang, text: body.join("\n") });
      continue;
    }

    // ATX heading.
    const atx = ATX_RE.exec(line);
    if (atx) {
      const children = parseInline(atx[2] ?? "");
      blocks.push({ type: "heading", line: lineNo, level: atx[1]!.length as 1, id: headingId(children, ctx), children });
      i += 1;
      continue;
    }

    // Thematic break (before lists: "* * *" is a rule, not a list).
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr", line: lineNo });
      i += 1;
      continue;
    }

    // Block quote.
    if (QUOTE_RE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && !isBlank(lines[i]!)) {
        const l = lines[i]!;
        if (QUOTE_RE.test(l)) inner.push(l.replace(QUOTE_RE, ""));
        else if (inner.length > 0 && !startsBlock(l)) inner.push(l); // lazy continuation
        else break;
        i += 1;
      }
      blocks.push({ type: "blockquote", line: lineNo, children: parseBlocks(inner, lineNo, ctx) });
      continue;
    }

    // List.
    if (LIST_RE.test(line)) {
      i = parseList(lines, i, baseLine, ctx, blocks);
      continue;
    }

    // Indented code.
    if (INDENTED_CODE_RE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && (INDENTED_CODE_RE.test(lines[i]!) || isBlank(lines[i]!))) {
        body.push(lines[i]!.slice(4));
        i += 1;
      }
      while (body.length > 0 && isBlank(body[body.length - 1]!)) body.pop();
      blocks.push({ type: "code", line: lineNo, lang: "", text: body.join("\n") });
      continue;
    }

    // GFM table: a header row followed by a delimiter row with the same number of cells.
    const next = lines[i + 1];
    if (line.includes("|") && next !== undefined && TABLE_DELIM_RE.test(next) && next.includes("-")) {
      const header = splitRow(line);
      const delims = splitRow(next);
      if (header.length === delims.length) {
        const align: Align[] = delims.map((d) => {
          const left = d.startsWith(":");
          const right = d.endsWith(":");
          return left && right ? "center" : right ? "right" : left ? "left" : null;
        });
        const rows: Inline[][][] = [];
        i += 2;
        while (i < lines.length && !isBlank(lines[i]!) && lines[i]!.includes("|") && !startsBlock(lines[i]!)) {
          const cells = splitRow(lines[i]!);
          rows.push(header.map((_, c) => parseInline(cells[c] ?? "")));
          i += 1;
        }
        blocks.push({ type: "table", line: lineNo, align, header: header.map((h) => parseInline(h)), rows });
        continue;
      }
    }

    // Paragraph (or a setext heading).
    const para: string[] = [];
    let setext: 1 | 2 | null = null;
    while (i < lines.length) {
      const l = lines[i]!;
      if (isBlank(l)) break;
      if (para.length > 0) {
        const se = SETEXT_RE.exec(l);
        if (se) {
          setext = se[1]![0] === "=" ? 1 : 2;
          i += 1;
          break;
        }
        if (startsBlock(l)) {
          // Only a list starting at 1 (or a bullet) may interrupt a paragraph.
          const lm = LIST_RE.exec(l);
          if (!lm || /^\d/.test(lm[2]!) === false || lm[2]!.startsWith("1")) break;
        }
      }
      para.push(l.trim());
      i += 1;
    }
    const text = para.join("\n");
    if (setext) {
      const children = parseInline(text);
      blocks.push({ type: "heading", line: lineNo, level: setext, id: headingId(children, ctx), children });
    } else {
      blocks.push({ type: "paragraph", line: lineNo, children: parseInline(text) });
    }
  }
  return blocks;
}

function parseList(lines: string[], start: number, baseLine: number, ctx: Ctx, out: Block[]): number {
  const first = LIST_RE.exec(lines[start]!)!;
  const ordered = /^\d/.test(first[2]!);
  const delimiter = first[2]!.slice(-1);
  const startNumber = ordered ? Number.parseInt(first[2]!, 10) : 1;
  const items: ListItem[] = [];
  let tight = true;
  let i = start;

  while (i < lines.length) {
    const m = LIST_RE.exec(lines[i]!);
    if (!m) break;
    const markerIsOrdered = /^\d/.test(m[2]!);
    if (markerIsOrdered !== ordered || m[2]!.slice(-1) !== delimiter) break;
    if (HR_RE.test(lines[i]!)) break;

    const spacing = m[3]!.length;
    // 5+ spaces after the marker means the content is indented code: count only one.
    const contentIndent = m[1]!.length + m[2]!.length + (spacing === 0 ? 1 : spacing > 4 ? 1 : spacing);
    const itemLine = baseLine + i;
    const body: string[] = [lines[i]!.slice(Math.min(contentIndent, lines[i]!.length))];
    i += 1;
    let sawBlank = false;
    while (i < lines.length) {
      const l = lines[i]!;
      if (isBlank(l)) {
        body.push("");
        sawBlank = true;
        i += 1;
        continue;
      }
      if (indentOf(l) >= contentIndent) {
        body.push(l.slice(contentIndent));
        if (sawBlank) tight = false;
        sawBlank = false;
        i += 1;
        continue;
      }
      // Lazy paragraph continuation.
      if (!sawBlank && !startsBlock(l)) {
        body.push(l.trim());
        i += 1;
        continue;
      }
      break;
    }
    // Trailing blank lines belong between items, not to this one.
    let trailing = 0;
    while (body.length > 0 && body[body.length - 1] === "") {
      body.pop();
      trailing += 1;
    }
    if (trailing > 0 && i < lines.length && LIST_RE.test(lines[i]!)) {
      const nm = LIST_RE.exec(lines[i]!)!;
      if (/^\d/.test(nm[2]!) === ordered && nm[2]!.slice(-1) === delimiter) tight = false;
    }

    let checked: boolean | null = null;
    const task = /^\[([ xX])\][ \t]+/.exec(body[0] ?? "");
    if (task) {
      checked = task[1] !== " ";
      body[0] = body[0]!.slice(task[0].length);
    }
    items.push({ line: itemLine, checked, children: parseBlocks(body, itemLine, ctx) });
    if (trailing > 0 && !(i < lines.length && LIST_RE.test(lines[i]!))) break;
  }

  out.push({ type: "list", line: baseLine + start, ordered, start: startNumber, tight, items });
  return i;
}

export function plainText(nodes: Inline[]): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case "text":
        case "code":
          return n.value;
        case "image":
          return n.alt;
        case "br":
          return " ";
        default:
          return plainText(n.children);
      }
    })
    .join("");
}

/** GitHub-style heading slug, made unique within the document. */
export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function headingId(children: Inline[], ctx: Ctx): string {
  const base = slugify(plainText(children)) || "section";
  const seen = ctx.slugs.get(base) ?? 0;
  ctx.slugs.set(base, seen + 1);
  return ctx.idPrefix + (seen === 0 ? base : `${base}-${seen}`);
}

// ---------------------------------------------------------------------------------------------
// Inlines
// ---------------------------------------------------------------------------------------------

const PUNCT = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–" };

function decodeEntity(text: string, i: number): { value: string; end: number } | null {
  const m = /^&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/.exec(text.slice(i, i + 40));
  if (!m) return null;
  let value: string | undefined;
  if (m[1] || m[2]) {
    const code = m[1] ? Number.parseInt(m[1], 10) : Number.parseInt(m[2]!, 16);
    value = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
  } else value = ENTITIES[m[3]!];
  return value === undefined ? null : { value, end: i + m[0].length };
}

/** Finds the `]` closing the bracket opened at `open`, honouring nesting, escapes and code. */
function matchBracket(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") i += 1;
    else if (ch === "`") {
      const run = /^`+/.exec(text.slice(i))![0];
      const close = text.indexOf(run, i + run.length);
      if (close >= 0) i = close + run.length - 1;
    } else if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Parses `(dest "title")` at `open`; returns null when it is not a valid destination. */
function parseDestination(text: string, open: number): { href: string; title: string | null; end: number } | null {
  if (text[open] !== "(") return null;
  let i = open + 1;
  while (text[i] === " " || text[i] === "\n") i += 1;
  let href = "";
  if (text[i] === "<") {
    const close = text.indexOf(">", i);
    if (close < 0) return null;
    href = text.slice(i + 1, close);
    i = close + 1;
  } else {
    let depth = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length && PUNCT.includes(text[i + 1]!)) {
        href += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === " " || ch === "\n") break;
      if (ch === "(") depth += 1;
      if (ch === ")") {
        if (depth === 0) break;
        depth -= 1;
      }
      href += ch;
      i += 1;
    }
  }
  while (text[i] === " " || text[i] === "\n") i += 1;
  let title: string | null = null;
  const q = text[i];
  if (q === '"' || q === "'" || q === "(") {
    const closeChar = q === "(" ? ")" : q;
    const close = text.indexOf(closeChar, i + 1);
    if (close < 0) return null;
    title = text.slice(i + 1, close);
    i = close + 1;
    while (text[i] === " " || text[i] === "\n") i += 1;
  }
  if (text[i] !== ")") return null;
  return { href, title, end: i + 1 };
}

/** Index of the closing delimiter run (exactly `len` of `ch`) for an emphasis opened before `from`. */
function findCloser(text: string, from: number, ch: string, len: number): number {
  let i = from;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") {
      const run = /^`+/.exec(text.slice(i))![0];
      const close = text.indexOf(run, i + run.length);
      i = close >= 0 ? close + run.length : i + run.length;
      continue;
    }
    if (c === ch) {
      let run = 0;
      while (text[i + run] === ch) run += 1;
      const prev = text[i - 1] ?? " ";
      const after = text[i + run] ?? " ";
      const rightFlanking = !/\s/.test(prev);
      // `_` may not close inside a word (snake_case_names stay as they are).
      const wordOk = ch !== "_" || !/[\p{L}\p{N}]/u.test(after);
      if (run === len && rightFlanking && wordOk && i > from) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

const AUTOLINK_RE = /^<((?:https?|mailto):[^\s<>]*)>/i;
const BARE_URL_RE = /^(?:https?:\/\/|www\.)[^\s<]*[^\s<?!.,:*_~)'"]/i;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = (): void => {
    if (buf) {
      const last = out[out.length - 1];
      if (last && last.type === "text") last.value += buf;
      else out.push({ type: "text", value: buf });
      buf = "";
    }
  };
  const push = (node: Inline): void => {
    flush();
    out.push(node);
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    // Backslash escape / hard break.
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === "\n") {
        push({ type: "br" });
        i += 2;
        continue;
      }
      if (next !== undefined && PUNCT.includes(next)) {
        buf += next;
        i += 2;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }

    // Line break: two or more trailing spaces make it hard.
    if (ch === "\n") {
      const hard = / {2,}$/.test(buf);
      buf = buf.replace(/ +$/, "");
      if (hard) push({ type: "br" });
      else buf += "\n";
      i += 1;
      while (text[i] === " ") i += 1;
      continue;
    }

    // Code span.
    if (ch === "`") {
      const run = /^`+/.exec(text.slice(i))![0];
      const close = findCodeClose(text, i + run.length, run.length);
      if (close >= 0) {
        let value = text.slice(i + run.length, close).replace(/\n/g, " ");
        if (value.length > 2 && value.startsWith(" ") && value.endsWith(" ") && value.trim() !== "") value = value.slice(1, -1);
        push({ type: "code", value });
        i = close + run.length;
        continue;
      }
      buf += run;
      i += run.length;
      continue;
    }

    // Entity.
    if (ch === "&") {
      const ent = decodeEntity(text, i);
      if (ent) {
        buf += ent.value;
        i = ent.end;
        continue;
      }
    }

    // Image / link.
    if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
      const isImage = ch === "!";
      const open = isImage ? i + 1 : i;
      const close = matchBracket(text, open);
      if (close > 0) {
        const dest = parseDestination(text, close + 1);
        if (dest) {
          const label = text.slice(open + 1, close);
          if (isImage) push({ type: "image", src: dest.href, alt: plainText(parseInline(label)), title: dest.title });
          else push({ type: "link", href: dest.href, title: dest.title, children: stripLinks(parseInline(label)) });
          i = dest.end;
          continue;
        }
      }
    }

    // Autolinks: <https://…> and bare URLs (GFM).
    if (ch === "<") {
      const auto = AUTOLINK_RE.exec(text.slice(i));
      if (auto) {
        push({ type: "link", href: auto[1]!, title: null, children: [{ type: "text", value: auto[1]! }] });
        i += auto[0].length;
        continue;
      }
    }
    if ((ch === "h" || ch === "w" || ch === "H" || ch === "W") && !/[\p{L}\p{N}]/u.test(text[i - 1] ?? " ")) {
      const bare = BARE_URL_RE.exec(text.slice(i));
      if (bare) {
        const url = bare[0];
        push({ type: "link", href: /^www\./i.test(url) ? `https://${url}` : url, title: null, children: [{ type: "text", value: url }] });
        i += url.length;
        continue;
      }
    }

    // Emphasis, strong, strikethrough.
    if (ch === "*" || ch === "_" || ch === "~") {
      let run = 0;
      while (text[i + run] === ch) run += 1;
      const after = text[i + run];
      const prev = text[i - 1] ?? " ";
      const leftFlanking = after !== undefined && !/\s/.test(after);
      const wordOk = ch !== "_" || !/[\p{L}\p{N}]/u.test(prev);
      if (leftFlanking && wordOk) {
        if (ch === "~" && run === 2) {
          const close = findCloser(text, i + 2, "~", 2);
          if (close > 0) {
            push({ type: "del", children: parseInline(text.slice(i + 2, close)) });
            i = close + 2;
            continue;
          }
        } else if (ch !== "~" && run <= 3) {
          const close = findCloser(text, i + run, ch, run);
          if (close > 0) {
            const inner = parseInline(text.slice(i + run, close));
            const node: Inline =
              run === 1
                ? { type: "em", children: inner }
                : run === 2
                  ? { type: "strong", children: inner }
                  : { type: "strong", children: [{ type: "em", children: inner }] };
            push(node);
            i = close + run;
            continue;
          }
        }
      }
      buf += ch.repeat(run);
      i += run;
      continue;
    }

    buf += ch;
    i += 1;
  }
  flush();
  return out;
}

function findCodeClose(text: string, from: number, len: number): number {
  let i = from;
  while (i < text.length) {
    const idx = text.indexOf("`", i);
    if (idx < 0) return -1;
    let run = 0;
    while (text[idx + run] === "`") run += 1;
    if (run === len) return idx;
    i = idx + run;
  }
  return -1;
}

/** Links may not contain links: an inner link keeps only its text. */
function stripLinks(nodes: Inline[]): Inline[] {
  const flat = nodes.flatMap((n): Inline[] => {
    if (n.type === "link") return stripLinks(n.children);
    if (n.type === "em" || n.type === "strong" || n.type === "del") return [{ ...n, children: stripLinks(n.children) }];
    return [n];
  });
  const merged: Inline[] = [];
  for (const n of flat) {
    const last = merged[merged.length - 1];
    if (n.type === "text" && last?.type === "text") merged[merged.length - 1] = { type: "text", value: last.value + n.value };
    else merged.push(n);
  }
  return merged;
}

// ---------------------------------------------------------------------------------------------
// Destination safety
// ---------------------------------------------------------------------------------------------

export type HrefKind =
  | { kind: "external"; url: string }
  | { kind: "anchor"; id: string }
  | { kind: "workspace"; path: string; anchor: string | null }
  | { kind: "blocked"; reason: string };

const ALLOWED_SCHEMES = new Set(["http", "https", "mailto"]);

/** The scheme the browser would see: it ignores ASCII whitespace and control characters. */
function schemeOf(href: string): string | null {
  // eslint-disable-next-line no-control-regex
  const cleaned = href.replace(/[\u0000- \u007f]/g, "");
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  return m ? m[1]!.toLowerCase() : null;
}

/**
 * Classifies a Markdown link destination. Only http(s) and mailto leave the app; `#x` jumps
 * within the preview; a relative path opens that file in the editor when it stays inside
 * the workspace. Everything else (javascript:, data:, file:, vbscript:, …) is blocked.
 */
export function classifyHref(href: string, documentPath: string): HrefKind {
  const raw = href.trim();
  if (raw === "") return { kind: "blocked", reason: "Empty link" };
  const scheme = schemeOf(raw);
  if (scheme !== null) {
    if (!ALLOWED_SCHEMES.has(scheme)) return { kind: "blocked", reason: `${scheme}: links are not opened` };
    try {
      const url = new URL(raw);
      return { kind: "external", url: url.href };
    } catch {
      return { kind: "blocked", reason: "Invalid link" };
    }
  }
  if (raw.startsWith("//") || raw.startsWith("\\\\")) return { kind: "blocked", reason: "Network paths are not opened" };
  if (raw.startsWith("#")) return { kind: "anchor", id: safeDecode(raw.slice(1)) };
  const hashAt = raw.indexOf("#");
  const pathPart = (hashAt >= 0 ? raw.slice(0, hashAt) : raw).split("?")[0]!;
  const anchor = hashAt >= 0 ? safeDecode(raw.slice(hashAt + 1)) : null;
  const resolved = resolveWorkspacePath(safeDecode(pathPart), documentPath);
  if (resolved === null) return { kind: "blocked", reason: "The link points outside this folder" };
  return { kind: "workspace", path: resolved, anchor };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Resolves `target` against the document's folder; null when it would leave the workspace. */
export function resolveWorkspacePath(target: string, documentPath: string): string | null {
  const t = target.replace(/\\/g, "/");
  if (/^[a-zA-Z]:/.test(t)) return null;
  const base = t.startsWith("/") ? [] : documentPath.replace(/\\/g, "/").split("/").slice(0, -1);
  const parts = [...base];
  for (const seg of t.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length === 0 ? null : parts.join("/");
}

const DATA_IMAGE_RE = /^data:image\/(?:png|gif|jpe?g|webp|avif|bmp|svg\+xml)(?:;[a-z0-9=.+-]+)*;base64,[a-z0-9+/=\s]+$/i;

/**
 * Images: only inline `data:image/…;base64` sources are shown (an <img> never runs script,
 * SVG included). Remote images are never fetched; workspace images show their alt text.
 */
export function classifyImageSrc(src: string): { kind: "inline"; src: string } | { kind: "placeholder"; reason: string } {
  const raw = src.trim();
  if (DATA_IMAGE_RE.test(raw)) return { kind: "inline", src: raw.replace(/\s/g, "") };
  const scheme = schemeOf(raw);
  if (scheme === "http" || scheme === "https") return { kind: "placeholder", reason: "Remote images are not loaded in the preview" };
  return { kind: "placeholder", reason: "Images are not shown in the preview" };
}
