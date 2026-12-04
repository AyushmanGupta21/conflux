import { describe, expect, it } from "vitest";
import {
  AGENT_CURSOR_STEP_MS,
  AGENT_GLOW_FADE_MS,
  AGENT_REVEAL_CHAR_MS,
  AGENT_REVEAL_MAX_STEP_MS,
  AGENT_REVEAL_MIN_MS,
  AGENT_REVEAL_TOTAL_MS,
  LITE_REVEAL_STEP_MS,
  MAX_AGENT_CURSOR_STOPS,
  agentCursorStops,
  agentRevealPlan,
  liteShownLines,
  pointerTarget,
  regionGlow,
  revealFraction,
} from "./agentCursor";

const r = (startLineNumber: number, startColumn: number, endLineNumber: number, endColumn: number) => ({ startLineNumber, startColumn, endLineNumber, endColumn });

describe("agentCursorStops", () => {
  it("is empty without a change", () => {
    expect(agentCursorStops([], 10)).toEqual([]);
  });

  it("points at the start of each changed region, top to bottom", () => {
    expect(agentCursorStops([r(9, 3, 9, 8), r(2, 1, 2, 5)], 20)).toEqual([
      { line: 2, column: 1 },
      { line: 9, column: 3 },
    ]);
  });

  it("one change: one stop, where it begins (a long line's end may be out of view)", () => {
    expect(agentCursorStops([r(8, 30, 8, 120)], 10)).toEqual([{ line: 8, column: 30 }]);
  });

  it("several changes on one line are one stop", () => {
    expect(agentCursorStops([r(5, 7, 5, 9), r(5, 1, 5, 2)], 10)).toEqual([{ line: 5, column: 1 }]);
  });

  it("a large edit becomes a few hops, first and last kept, in order", () => {
    const many = Array.from({ length: 40 }, (_, i) => r(i * 2 + 1, 1, i * 2 + 1, 4));
    const stops = agentCursorStops(many, 100);
    expect(stops).toHaveLength(MAX_AGENT_CURSOR_STOPS);
    expect(stops[0]).toEqual({ line: 1, column: 1 });
    expect(stops.at(-1)).toEqual({ line: 79, column: 1 });
    const lines = stops.map((s) => s.line);
    expect([...lines].sort((a, b) => a - b)).toEqual(lines);
  });

  it("lines past the end of the document are clamped", () => {
    expect(agentCursorStops([r(50, 1, 52, 3)], 10)).toEqual([{ line: 10, column: 1 }]);
  });
});

describe("agentRevealPlan", () => {
  it("is empty without a change", () => {
    expect(agentRevealPlan([], [], [])).toEqual({ windows: [], total: 0 });
  });

  it("one small change: revealed right away, at the character pace with a minimum", () => {
    const plan = agentRevealPlan([{ line: 3, column: 1 }], [3], [10]);
    expect(plan.windows).toEqual([{ start: 0, end: AGENT_REVEAL_MIN_MS }]);
    const long = agentRevealPlan([{ line: 3, column: 1 }], [3], [40]);
    expect(long.total).toBe(40 * AGENT_REVEAL_CHAR_MS);
  });

  it("glides to each stop before revealing there, top to bottom", () => {
    const plan = agentRevealPlan(
      [
        { line: 2, column: 1 },
        { line: 9, column: 1 },
      ],
      [2, 9],
      [10, 10],
    );
    expect(plan.windows[0]).toEqual({ start: 0, end: AGENT_REVEAL_MIN_MS });
    expect(plan.windows[1]!.start).toBe(AGENT_REVEAL_MIN_MS + AGENT_CURSOR_STEP_MS);
    expect(plan.total).toBe(2 * AGENT_REVEAL_MIN_MS + AGENT_CURSOR_STEP_MS);
  });

  it("regions of one stop are revealed one after another, in proportion to their size", () => {
    const plan = agentRevealPlan([{ line: 5, column: 1 }], [5, 5], [30, 10]);
    const duration = 40 * AGENT_REVEAL_CHAR_MS;
    expect(plan.windows[0]).toEqual({ start: 0, end: duration * 0.75 });
    expect(plan.windows[1]).toEqual({ start: duration * 0.75, end: duration });
  });

  it("a large edit never takes longer than the cap, and keeps its order", () => {
    const lines = Array.from({ length: 40 }, (_, i) => i * 3 + 1);
    const stops = agentCursorStops(lines.map((l) => r(l, 1, l, 60)), 200);
    const plan = agentRevealPlan(stops, lines, lines.map(() => 60));
    expect(plan.total).toBeLessThanOrEqual(AGENT_REVEAL_TOTAL_MS + 1e-6);
    for (let i = 1; i < plan.windows.length; i += 1) expect(plan.windows[i]!.start).toBeGreaterThanOrEqual(plan.windows[i - 1]!.end - 1e-6);
    // One huge region is capped per stop too.
    expect(agentRevealPlan([{ line: 1, column: 1 }], [1], [100_000]).total).toBe(AGENT_REVEAL_MAX_STEP_MS);
  });

  it("a deletion (nothing to reveal) still gets a short dwell", () => {
    expect(agentRevealPlan([{ line: 4, column: 2 }], [4], [0]).total).toBe(AGENT_REVEAL_MIN_MS);
  });
});

describe("reveal progress", () => {
  const plan = agentRevealPlan(
    [
      { line: 2, column: 1 },
      { line: 9, column: 1 },
    ],
    [2, 9],
    [10, 10],
  );
  const second = AGENT_REVEAL_MIN_MS + AGENT_CURSOR_STEP_MS;

  it("reveals each region progressively, the next only after the glide", () => {
    expect(revealFraction(plan, 0, 0)).toBe(0);
    expect(revealFraction(plan, 0, AGENT_REVEAL_MIN_MS / 2)).toBeCloseTo(0.5);
    expect(revealFraction(plan, 1, AGENT_REVEAL_MIN_MS + 10)).toBe(0);
    expect(revealFraction(plan, 1, plan.total)).toBe(1);
  });

  it("lines are lit while revealed, then fade out", () => {
    expect(regionGlow(plan, 1, 0)).toBe(0);
    expect(regionGlow(plan, 0, 10)).toBe(1);
    expect(regionGlow(plan, 0, AGENT_REVEAL_MIN_MS + AGENT_GLOW_FADE_MS / 2)).toBeCloseTo(0.5);
    expect(regionGlow(plan, 0, AGENT_REVEAL_MIN_MS + AGENT_GLOW_FADE_MS)).toBe(0);
  });

  it("the pointer rides the reveal, glides to the next stop, and rests at the end", () => {
    expect(pointerTarget(plan, 10)).toEqual({ region: 0, at: "reveal" });
    expect(pointerTarget(plan, AGENT_REVEAL_MIN_MS + 10)).toEqual({ region: 1, at: "start" });
    expect(pointerTarget(plan, second + 10)).toEqual({ region: 1, at: "reveal" });
    expect(pointerTarget(plan, plan.total + 1)).toEqual({ region: 1, at: "end" });
    expect(pointerTarget({ windows: [], total: 0 }, 0)).toBeNull();
  });
});

describe("Lite reveal (whole lines, in blocks)", () => {
  it("nothing before the window starts; everything once it is over", () => {
    expect(liteShownLines(10, 1_000, 0, false)).toBe(0);
    expect(liteShownLines(10, 1_000, 1, true)).toBe(10);
  });

  it("the first block appears as soon as the window starts, then a block per step, top down", () => {
    // 1 s for 10 lines: 4 blocks of about 2.5 lines.
    const shown = [0, 0.3, 0.6, 0.8, 0.99].map((f) => liteShownLines(10, 1_000, f, true));
    expect(shown).toEqual([3, 5, 8, 10, 10]);
    for (let i = 1; i < shown.length; i += 1) expect(shown[i]!).toBeGreaterThanOrEqual(shown[i - 1]!);
  });

  it("never steps faster than a few times a second, and a one-line change is one block", () => {
    const window = 2_000;
    const blocks = new Set(Array.from({ length: 200 }, (_, i) => liteShownLines(100, window, i / 200, true)));
    expect(blocks.size).toBeLessThanOrEqual(Math.floor(window / LITE_REVEAL_STEP_MS));
    expect(liteShownLines(1, 300, 0, true)).toBe(1);
    // A window shorter than a step is one block.
    expect(liteShownLines(40, 100, 0.5, true)).toBe(40);
  });
});
