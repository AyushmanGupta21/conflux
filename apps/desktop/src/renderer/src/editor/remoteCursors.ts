import { monaco } from "./monacoSetup";

/**
 * Teammates' cursors as Monaco content widgets (PRESENCE-004/005), Figma-style: a coloured bar
 * with a name tag above the line. Unlike an inline `after` decoration the tag never becomes
 * part of the line text, so code does not shift when a teammate's cursor passes. Widgets keep
 * their DOM node between updates, so CSS can glide them from one position to the next (off
 * while the editor scrolls, and for reduced motion). The tag shrinks to the bar after a few
 * seconds without movement and comes back when the cursor moves.
 */

import { teammateHue } from "../shared/teammateColor";

export { REMOTE_HUES, teammateHue } from "../shared/teammateColor";

/** How long a cursor that has not moved keeps its name tag. */
export const LABEL_IDLE_MS = 3_000;

export interface RemoteCursor {
  /** Key of the cursor in this layer (a user id, or an agent id for an agent's cursor). */
  userId: string;
  name: string;
  line: number;
  column: number;
  /** Whose colour it wears (default: `userId`). An agent wears its owner's colour. */
  hueOf?: string;
  /** An agent's cursor: same glide, its own look (it shows where a live edit landed). */
  kind?: "person" | "agent";
}

interface Entry {
  widget: monaco.editor.IContentWidget;
  node: HTMLDivElement;
  /** The name's text (inside the tag, after the agent's robot icon). */
  label: HTMLSpanElement;
  position: monaco.IPosition;
  idleTimer: number | undefined;
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** The agent's pointer: an arrow drawn in its owner's colour (CSS fills it), as on the website. */
function pointerIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "remote-cursor-pointer");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M2.5 1.5v11.2l3.1-2.9 2.2 4.7 2-.9-2.2-4.6h4.3z");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

/** A small robot (Lucide's "bot") before an agent's name: it is an agent, not a person. */
function botIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "remote-cursor-bot");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const d of ["M12 8V4H8", "M2 14h2", "M20 14h2", "M15 13v2", "M9 13v2"]) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  const rect = document.createElementNS(SVG_NS, "rect");
  for (const [k, v] of [["width", "16"], ["height", "12"], ["x", "4"], ["y", "8"], ["rx", "2"]] as const) rect.setAttribute(k, v);
  svg.append(rect);
  return svg;
}

/**
 * Lite playback: a moved agent pointer hops to its new place with a short transform (no layout
 * per frame), at most this fast on average (px per ms), between these durations.
 */
export const LITE_POINTER_SPEED = 1.2;
export const LITE_POINTER_HOP_MIN_MS = 160;
export const LITE_POINTER_HOP_MAX_MS = 360;

export class RemoteCursorLayer {
  private readonly entries = new Map<string, Entry>();
  private scrollTimer: number | undefined;
  private readonly scrollSub: monaco.IDisposable;
  private lite = false;
  private isScrolling = false;

  private readonly modelSub: monaco.IDisposable;

  constructor(private readonly editor: monaco.editor.ICodeEditor) {
    // Lite: a pointer never hops from one file to another (positions are per file); the next
    // update brings it back, fading in at its place.
    this.modelSub = editor.onDidChangeModel(() => {
      if (!this.lite) return;
      for (const [userId, entry] of this.entries) this.remove(userId, entry);
    });
    // Gliding is for cursor moves, not for scrolling: pause transitions while the view moves.
    this.scrollSub = editor.onDidScrollChange(() => {
      const root = editor.getDomNode();
      if (!root) return;
      root.classList.add("remote-cursors-scrolling");
      this.isScrolling = true;
      window.clearTimeout(this.scrollTimer);
      this.scrollTimer = window.setTimeout(() => {
        root.classList.remove("remote-cursors-scrolling");
        this.isScrolling = false;
      }, 160);
    });
  }

  /** The view is scrolling (glides are paused): a move now would jump, so callers may wait. */
  get scrolling(): boolean {
    return this.isScrolling;
  }

  /**
   * Lite playback (editor/editorAnimation.ts): no CSS glide, blur or glow; a move is a short
   * transform from the old place (compositor only), which also runs with reduced motion.
   */
  setLite(lite: boolean): void {
    if (this.lite === lite) return;
    this.lite = lite;
    for (const entry of this.entries.values()) entry.node.classList.toggle("is-lite", lite);
  }

  /** Shows exactly `cursors` (clamped to the model); removes everyone else. */
  update(cursors: RemoteCursor[]): void {
    const model = this.editor.getModel();
    const seen = new Set<string>();
    for (const c of model ? cursors : []) {
      seen.add(c.userId);
      const line = Math.min(Math.max(1, c.line), model!.getLineCount());
      const column = Math.min(Math.max(1, c.column), model!.getLineMaxColumn(line));
      let entry = this.entries.get(c.userId);
      if (!entry) {
        entry = this.create(c);
        entry.position = { lineNumber: line, column };
        this.placeTag(entry, line);
        this.entries.set(c.userId, entry);
        this.editor.addContentWidget(entry.widget);
        if (this.lite) this.animate(entry.node, [{ opacity: 0 }, { opacity: 1 }], 150);
        this.wake(entry);
        continue;
      }
      if (entry.label.textContent !== c.name) entry.label.textContent = c.name;
      this.placeTag(entry, line);
      if (entry.position.lineNumber !== line || entry.position.column !== column) {
        const before = this.lite ? this.editor.getScrolledVisiblePosition(entry.position) : null;
        const placed = `${entry.node.style.top}|${entry.node.style.left}`;
        entry.position = { lineNumber: line, column };
        this.editor.layoutContentWidget(entry.widget);
        if (before) this.hop(entry, before, placed);
        this.wake(entry);
      }
    }
    for (const [userId, entry] of this.entries) {
      if (!seen.has(userId)) this.remove(userId, entry);
    }
  }

  dispose(): void {
    for (const [userId, entry] of this.entries) this.remove(userId, entry);
    this.scrollSub.dispose();
    this.modelSub.dispose();
    window.clearTimeout(this.scrollTimer);
  }

  /**
   * Lite: Monaco places the widget at its new position in its next frame; from then on, the node
   * is drawn from its old place to the new one with a transform (FLIP). `placed`: its top and
   * left before the move.
   */
  private hop(entry: Entry, before: { top: number; left: number }, placed: string): void {
    const after = this.editor.getScrolledVisiblePosition(entry.position);
    if (!after) return;
    const dx = before.left - after.left;
    const dy = before.top - after.top;
    if (dx === 0 && dy === 0) return;
    // Further than a screen: fade in at the new place instead of crossing the editor.
    const far = Math.abs(dy) > (this.editor.getLayoutInfo().height || 600);
    const start = (): void => {
      if (far) {
        this.animate(entry.node, [{ opacity: 0 }, { opacity: 1 }], 150);
        return;
      }
      // A hop still under way continues from where it is drawn now (no snap back).
      const [ox, oy] = this.drawnOffset(entry.node);
      const fromX = dx + ox;
      const fromY = dy + oy;
      const duration = Math.min(LITE_POINTER_HOP_MAX_MS, Math.max(LITE_POINTER_HOP_MIN_MS, Math.hypot(fromX, fromY) / LITE_POINTER_SPEED));
      this.animate(entry.node, [{ transform: `translate(${fromX}px, ${fromY}px)` }, { transform: "translate(0, 0)" }], duration, "ease-in-out");
    };
    // Monaco moves the node in its own frame callback: the hop starts right as it does (a
    // mutation callback runs before that frame is painted), so it is never drawn at its new
    // place first.
    if (`${entry.node.style.top}|${entry.node.style.left}` !== placed || typeof MutationObserver !== "function") {
      start();
      return;
    }
    const observer = new MutationObserver(() => {
      if (`${entry.node.style.top}|${entry.node.style.left}` === placed) return;
      observer.disconnect();
      window.clearTimeout(timeout);
      start();
    });
    observer.observe(entry.node, { attributes: true, attributeFilter: ["style"] });
    const timeout = window.setTimeout(() => observer.disconnect(), 500);
  }

  /** The translation a running hop draws the node at (0, 0 when none). */
  private drawnOffset(node: HTMLElement): [number, number] {
    if (!node.getAnimations?.().length || typeof DOMMatrixReadOnly !== "function") return [0, 0];
    try {
      const m = new DOMMatrixReadOnly(getComputedStyle(node).transform);
      return [m.m41, m.m42];
    } catch {
      return [0, 0];
    }
  }

  private animate(node: HTMLElement, frames: Keyframe[], duration: number, easing = "ease-out"): void {
    // The Web Animations API (not CSS transitions, which reduced motion turns off app-wide).
    if (typeof node.animate !== "function") return;
    node.getAnimations?.().forEach((a) => a.cancel());
    node.animate(frames, { duration, easing });
  }

  private create(c: RemoteCursor): Entry {
    const node = document.createElement("div");
    const agent = c.kind === "agent";
    node.className = `remote-cursor-widget remote-hue-${teammateHue(c.hueOf ?? c.userId)}${agent ? " is-agent" : ""}${this.lite ? " is-lite" : ""}`;
    node.setAttribute("data-testid", "remote-cursor");
    node.setAttribute("data-kind", agent ? "agent" : "person");
    node.setAttribute("data-user", c.userId);
    node.setAttribute("aria-hidden", "true");
    node.style.setProperty("--remote-line-height", `${this.editor.getOption(monaco.editor.EditorOption.lineHeight)}px`);
    // A person's cursor is a text caret; an agent's is a pointer (an arrow with its name to the
    // lower right), so it never reads as someone typing.
    const mark = agent ? pointerIcon() : document.createElement("span");
    if (!agent) mark.setAttribute("class", "remote-cursor-bar");
    const tag = document.createElement("span");
    tag.className = "remote-cursor-tag";
    const label = document.createElement("span");
    label.className = "remote-cursor-name";
    label.textContent = c.name;
    if (agent) tag.append(botIcon());
    tag.append(label);
    node.append(mark, tag);
    // Hovering the bar brings the name back.
    node.addEventListener("mouseenter", () => node.classList.remove("is-idle"));
    const entry: Entry = {
      node,
      label,
      position: { lineNumber: 1, column: 1 },
      idleTimer: undefined,
      widget: {
        getId: () => `conflux.remote-cursor.${agent ? "agent." : ""}${c.userId}`,
        getDomNode: () => node,
        getPosition: () => ({ position: entry.position, preference: [monaco.editor.ContentWidgetPositionPreference.EXACT] }),
      },
    };
    return entry;
  }

  /** A person's name tag sits above the line, or below it on the top visible line (never clipped). */
  private placeTag(entry: Entry, line: number): void {
    const top = this.editor.getVisibleRanges()[0]?.startLineNumber ?? 1;
    entry.node.classList.toggle("is-below", line <= top);
  }

  private wake(entry: Entry): void {
    entry.node.classList.remove("is-idle");
    window.clearTimeout(entry.idleTimer);
    entry.idleTimer = window.setTimeout(() => entry.node.classList.add("is-idle"), LABEL_IDLE_MS);
  }

  private remove(userId: string, entry: Entry): void {
    window.clearTimeout(entry.idleTimer);
    this.editor.removeContentWidget(entry.widget);
    this.entries.delete(userId);
  }
}
