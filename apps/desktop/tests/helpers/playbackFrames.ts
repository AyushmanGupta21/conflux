import type { Locator, Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Watching an agent's live edit play in the editor (editor/agentCursor.ts, editor/editorAnimation.ts),
 * frame by frame: an in-page trace samples the agent pointer's position and how much of the
 * change is still hidden on every animation frame, and `captureBurst` saves screenshots.
 */
export interface PlaybackSample {
  /** rAF timestamp (ms). */
  t: number;
  /** The pointer's on-screen box (with any transform), or null when there is none or it is hidden. */
  x: number | null;
  y: number | null;
  /** Characters of the change not shown yet (drawn transparent). */
  hiddenChars: number;
  /** Characters in the editor's rendered lines. */
  shownChars: number;
  /** Characters fading in (Lite's block reveal). */
  fadingChars: number;
  /** The file shown (breadcrumbs). */
  path: string | null;
  /** The editor surface's opacity (it fades in on a file switch). */
  opacity: number;
  mode: string | null;
}

export async function startPlaybackTrace(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __playback?: { samples: unknown[]; longTasks: Array<{ t: number; ms: number }>; stop: boolean; observer?: PerformanceObserver } };
    w.__playback = { samples: [], longTasks: [], stop: false };
    const trace = w.__playback;
    // Long tasks (over 50 ms) while the trace runs, where the browser reports them.
    try {
      trace.observer = new PerformanceObserver((list) => list.getEntries().forEach((e) => trace.longTasks.push({ t: e.startTime, ms: e.duration })));
      trace.observer.observe({ type: "longtask", buffered: false });
    } catch {
      // Not supported: none recorded.
    }
    const loop = (now: number): void => {
      if (trace.stop) return;
      const pointer = document.querySelector<HTMLElement>('[data-testid="remote-cursor"][data-kind="agent"]');
      const shown = pointer && pointer.isConnected && getComputedStyle(pointer).visibility !== "hidden" && pointer.offsetParent !== null;
      const box = shown ? pointer.getBoundingClientRect() : null;
      let hiddenChars = 0;
      document.querySelectorAll(".monaco-editor .view-lines .agent-reveal-hidden").forEach((el) => (hiddenChars += (el.textContent ?? "").length));
      let fadingChars = 0;
      document.querySelectorAll(".monaco-editor .view-lines .agent-reveal-in").forEach((el) => (fadingChars += (el.textContent ?? "").length));
      let shownChars = 0;
      document.querySelectorAll(".monaco-editor .view-lines .view-line").forEach((el) => (shownChars += (el.textContent ?? "").trim().length));
      const pane = document.querySelector<HTMLElement>(".editor-pane");
      const container = pane?.querySelector<HTMLElement>(".monaco-container");
      trace.samples.push({
        t: now,
        x: box ? box.left : null,
        y: box ? box.top : null,
        hiddenChars,
        shownChars,
        fadingChars,
        path: pane?.querySelector(".editor-breadcrumbs-path")?.getAttribute("title") ?? null,
        opacity: container ? Number(getComputedStyle(container).opacity) : 1,
        mode: pane?.getAttribute("data-editor-animation") ?? null,
      });
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
}

export async function stopPlaybackTrace(page: Page): Promise<PlaybackSample[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __playback?: { samples: PlaybackSample[]; stop: boolean; observer?: PerformanceObserver } };
    if (!w.__playback) return [];
    w.__playback.stop = true;
    w.__playback.observer?.disconnect();
    return w.__playback.samples;
  });
}

/** The long tasks (start, duration in ms) the last trace saw. */
export async function tracedLongTasks(page: Page): Promise<Array<{ t: number; ms: number }>> {
  return page.evaluate(() => (window as unknown as { __playback?: { longTasks: Array<{ t: number; ms: number }> } }).__playback?.longTasks ?? []);
}

/** A frame is never "slower" than this when speeds are computed (a 60 Hz frame). */
const MIN_FRAME_MS = 1000 / 60;

/**
 * The pointer's fastest move between consecutive frames, in px per ms (a teleport is a large
 * move in one frame). Frames where it appears, disappears, or the file shown just changed (the
 * editor surface fades in for `switchMs`) are not moves.
 */
export function fastestPointerMove(samples: readonly PlaybackSample[], switchMs = 260): { speed: number; at: number; jump: number } {
  let fastest = { speed: 0, at: 0, jump: 0 };
  let switchedAt = -Infinity;
  for (let i = 1; i < samples.length; i += 1) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    if (a.path !== b.path) switchedAt = b.t;
    if (b.t - switchedAt < switchMs) continue;
    if (a.x === null || a.y === null || b.x === null || b.y === null) continue;
    const jump = Math.hypot(b.x - a.x, b.y - a.y);
    const speed = jump / Math.max(MIN_FRAME_MS, b.t - a.t);
    if (speed > fastest.speed) fastest = { speed, at: b.t, jump };
  }
  return fastest;
}

/**
 * Saves about `count` frames of the editor over `count * everyMs` ms into `dir` as
 * `<prefix>-NN.jpg`: the page's screencast (every composited frame, cheap), evenly thinned out;
 * screenshots when the screencast is unavailable. Returns how many were saved. With `from`, the
 * burst starts shortly before `from` appears (waiting up to `timeout` ms for it).
 */
export async function captureBurst(page: Page, dir: string, prefix: string, count = 30, everyMs = 100, from?: { locator: Locator; timeout: number }): Promise<number> {
  await mkdir(dir, { recursive: true });
  const box = await page.locator(".editor-pane").first().boundingBox();
  const frames: Array<{ at: number; data: string }> = [];
  try {
    const cdp = await page.context().newCDPSession(page);
    cdp.on("Page.screencastFrame", (f: { data: string; sessionId: number }) => {
      frames.push({ at: Date.now(), data: f.data });
      void cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => undefined);
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 80, everyNthFrame: 1 });
    if (from) {
      await from.locator.first().waitFor({ state: "attached", timeout: from.timeout });
      const startAt = Date.now() - 250;
      await page.waitForTimeout(count * everyMs);
      frames.splice(0, Math.max(0, frames.findIndex((f) => f.at >= startAt) - 1));
    } else {
      await page.waitForTimeout(count * everyMs);
    }
    await cdp.send("Page.stopScreencast");
    await cdp.detach();
  } catch {
    frames.length = 0;
  }
  if (frames.length === 0) {
    for (let i = 0; i < count; i += 1) {
      await page.screenshot({ path: join(dir, `${prefix}-${String(i).padStart(2, "0")}.png`), ...(box ? { clip: box } : {}) });
      await page.waitForTimeout(everyMs);
    }
    return count;
  }
  // Where the editor is in each (whole-window) frame.
  if (box) await writeFile(join(dir, `${prefix}-editor-box.json`), JSON.stringify(box));
  // Evenly in time: for each slot, the latest frame at or before it.
  const start = frames[0]!.at;
  let saved = 0;
  for (let i = 0; i < count; i += 1) {
    const due = start + i * everyMs;
    const frame = [...frames].reverse().find((f) => f.at <= due) ?? frames[0]!;
    await writeFile(join(dir, `${prefix}-${String(i).padStart(2, "0")}.jpg`), Buffer.from(frame.data, "base64"));
    saved += 1;
  }
  return saved;
}
