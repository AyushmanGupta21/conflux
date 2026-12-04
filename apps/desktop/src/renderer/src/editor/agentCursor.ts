/**
 * How an agent's live edit is shown (multi-device slice 5), as on the website's demo: the agent's
 * pointer walks through the changed places top to bottom and, at each, the new text appears
 * progressively with the pointer riding the reveal point; the changed lines light up and then
 * fade.
 *
 * The edit is already in the document when it arrives (saves and shared editing never wait for
 * this). The reveal is purely visual: text not yet "revealed" is drawn transparent by an editor
 * decoration, never removed from the buffer. Owner decision 2026-12-02: a visual typing reveal
 * replaces the earlier "never animate typing" rule; it stays short (capped per edit), large
 * changes reveal line by line, and reduced motion shows the final state at once.
 */

export interface ChangedRegion {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export interface CursorStop {
  line: number;
  column: number;
}

/** At most this many stops: a large edit still reads as a few hops, not a long tour. */
export const MAX_AGENT_CURSOR_STOPS = 6;
/** The pointer's glide from one changed place to the next (before revealing there). */
export const AGENT_CURSOR_STEP_MS = 550;
/** Reveal pace for small changes, per character. */
export const AGENT_REVEAL_CHAR_MS = 26;
/** Shortest and longest reveal at one stop. */
export const AGENT_REVEAL_MIN_MS = 450;
export const AGENT_REVEAL_MAX_STEP_MS = 1_400;
/** The whole walk-through (glides and reveals) never takes longer than this. */
export const AGENT_REVEAL_TOTAL_MS = 3_000;
/** After a change is revealed its lines stay lit, then fade over this long. */
export const AGENT_GLOW_FADE_MS = 2_600;
/** A change spanning more lines than this is revealed line by line instead of character by character. */
export const AGENT_REVEAL_BLOCK_LINES = 3;

export function agentCursorStops(regions: readonly ChangedRegion[], lineCount: number): CursorStop[] {
  if (regions.length === 0 || lineCount < 1) return [];
  const clamp = (line: number): number => Math.min(Math.max(1, line), lineCount);
  const sorted = [...regions].sort((a, b) => a.startLineNumber - b.startLineNumber || a.startColumn - b.startColumn);
  const starts: CursorStop[] = [];
  for (const r of sorted) {
    const line = clamp(r.startLineNumber);
    // One stop per line: neighbouring changes on a line read as one.
    if (starts.at(-1)?.line !== line) starts.push({ line, column: Math.max(1, r.startColumn) });
  }
  if (starts.length <= MAX_AGENT_CURSOR_STOPS) return starts;
  // Keep the first and last, and evenly spaced ones in between.
  return Array.from({ length: MAX_AGENT_CURSOR_STOPS }, (_, i) => starts[Math.round((i * (starts.length - 1)) / (MAX_AGENT_CURSOR_STOPS - 1))]!);
}

/** When each changed region is revealed, on a timeline starting when the edit is shown (ms). */
export interface RevealPlan {
  windows: { start: number; end: number }[];
  /** When the last region is fully revealed. */
  total: number;
}

/**
 * The reveal timeline for regions sorted top to bottom (`startLines[i]`, `lengths[i]` characters).
 * Regions are grouped by the stop they belong to (the last stop at or above them); the pointer
 * glides to each stop and the stop's regions are revealed one after another. Everything is
 * scaled down to fit `AGENT_REVEAL_TOTAL_MS`.
 */
export function agentRevealPlan(stops: readonly CursorStop[], startLines: readonly number[], lengths: readonly number[]): RevealPlan {
  const n = Math.min(startLines.length, lengths.length);
  if (n === 0) return { windows: [], total: 0 };
  const groups: number[][] = [];
  let stopIndex = 0;
  for (let i = 0; i < n; i += 1) {
    while (stopIndex + 1 < stops.length && stops[stopIndex + 1]!.line <= startLines[i]!) stopIndex += 1;
    (groups[stopIndex] ??= []).push(i);
  }
  const steps = groups.filter((g) => g && g.length > 0);
  const durations = steps.map((g) => {
    const chars = g.reduce((sum, i) => sum + Math.max(0, lengths[i]!), 0);
    return Math.min(AGENT_REVEAL_MAX_STEP_MS, Math.max(AGENT_REVEAL_MIN_MS, chars * AGENT_REVEAL_CHAR_MS));
  });
  const raw = durations.reduce((a, b) => a + b, 0) + AGENT_CURSOR_STEP_MS * (steps.length - 1);
  const scale = raw > AGENT_REVEAL_TOTAL_MS ? AGENT_REVEAL_TOTAL_MS / raw : 1;
  const windows: RevealPlan["windows"] = new Array(n);
  let t = 0;
  steps.forEach((group, s) => {
    if (s > 0) t += AGENT_CURSOR_STEP_MS * scale;
    const duration = durations[s]! * scale;
    const chars = group.reduce((sum, i) => sum + Math.max(0, lengths[i]!), 0);
    let at = t;
    for (const i of group) {
      // A stop's time is shared by its regions in proportion to their size (all at once if empty).
      const share = chars > 0 ? (duration * Math.max(0, lengths[i]!)) / chars : 0;
      windows[i] = { start: at, end: at + share };
      at += share;
    }
    t += duration;
  });
  return { windows, total: t };
}

/** How much of region `i` is revealed at time `t` (0..1). */
export function revealFraction(plan: RevealPlan, i: number, t: number): number {
  const w = plan.windows[i];
  if (!w) return 1;
  if (t >= w.end) return 1;
  if (t <= w.start) return 0;
  return (t - w.start) / (w.end - w.start);
}

/** How brightly region `i`'s lines are lit at time `t` (0..1): full while revealing, then fading. */
export function regionGlow(plan: RevealPlan, i: number, t: number): number {
  const w = plan.windows[i];
  if (!w || t < w.start) return 0;
  if (t <= w.end) return 1;
  return Math.max(0, 1 - (t - w.end) / AGENT_GLOW_FADE_MS);
}

/**
 * Where the pointer is at time `t`: riding the reveal of the region being revealed, gliding to
 * the next region's start between stops, and resting at the end of the last one when done.
 */
export function pointerTarget(plan: RevealPlan, t: number): { region: number; at: "start" | "reveal" | "end" } | null {
  const n = plan.windows.length;
  if (n === 0) return null;
  for (let i = 0; i < n; i += 1) {
    const w = plan.windows[i]!;
    if (t < w.end) return { region: i, at: t >= w.start ? "reveal" : "start" };
  }
  return { region: n - 1, at: "end" };
}

/** Lite playback (editor/editorAnimation.ts): one step of the line-by-line reveal lasts at least this long. */
export const LITE_REVEAL_STEP_MS = 240;
/** Lite playback updates the editor at most this often (well under 30 fps). */
export const LITE_TICK_MS = 100;

/**
 * Lite playback: how many lines of a `span`-line region are shown at fraction `f` of its reveal
 * window (`windowMs` long). Whole blocks of lines appear, the first as soon as the window starts
 * (`started`), one block per `LITE_REVEAL_STEP_MS` at least; all of it once the window is over.
 */
export function liteShownLines(span: number, windowMs: number, f: number, started: boolean): number {
  if (span <= 0 || !started) return 0;
  if (f >= 1) return span;
  const blocks = Math.max(1, Math.min(span, Math.floor(windowMs / LITE_REVEAL_STEP_MS)));
  const block = Math.min(blocks - 1, Math.max(0, Math.floor(f * blocks)));
  return Math.min(span, Math.ceil(((block + 1) * span) / blocks));
}
