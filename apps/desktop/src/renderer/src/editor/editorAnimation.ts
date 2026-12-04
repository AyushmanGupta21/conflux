import { create } from "zustand";
import { useMotionStore } from "../motion/useMotionStore";

/**
 * How an agent's live edit plays in the editor (owner decision 2026-12-03).
 *
 * - `full`: the website's playback (editor/agentCursor.ts): typing reveal, gliding pointer with
 *   its glow, the purple wash fading.
 * - `lite`: the same story, cheaper: text appears line by line or in blocks with a short fade,
 *   the pointer hops with a short transform (no blur or glow shadows), a solid tint fades out
 *   in a few steps, file switches fade quickly, scrolling is instant; at most a few updates a
 *   second and no layout reads per frame. For reduced motion and slower machines.
 * - `off`: the final state at once, with a still pointer.
 *
 * The setting (persisted) is Auto by default: Lite when the system or the app asks for reduced
 * motion, or on a slow machine (detected once per session from the first playback's frame
 * times), else Full. Every mode is visual only: the agent's edit is already in the buffer.
 */
export type EditorAnimationSetting = "auto" | "full" | "lite" | "off";
export type EditorAnimationMode = "full" | "lite" | "off";

const STORAGE_KEY = "conflux_editor_animation";

/** A frame slower than this (ms) misses 30 fps. */
export const SLOW_FRAME_MS = 33;
/** Frame intervals sampled during the first playback of a session. */
export const FRAME_SAMPLE_SIZE = 60;
/** Fewer intervals than this decide nothing (the playback was too short to tell). */
export const MIN_FRAME_SAMPLE = 20;
/** The first frames of a playback (the file opening, its first layout) are not measured. */
export const WARMUP_FRAMES = 5;

export function chooseEditorAnimation(setting: EditorAnimationSetting, env: { reducedMotion: boolean; slowMachine: boolean }): EditorAnimationMode {
  if (setting !== "auto") return setting;
  return env.reducedMotion || env.slowMachine ? "lite" : "full";
}

/**
 * Whether measured frame intervals (ms, one per animation frame) say this machine is slow for
 * the Full playback. A machine with few cores (`hardwareConcurrency <= 4`) is slow once several
 * frames miss 30 fps (a tenth of them, at least 6); a larger one only when a quarter do. Gaps
 * over a second (a hidden window, a debugger) are not frames and are ignored. `null`: not
 * enough frames to tell yet.
 */
export function isSlowMachine(hardwareConcurrency: number | undefined, frameIntervals: readonly number[]): boolean | null {
  const frames = frameIntervals.filter((ms) => ms > 0 && ms < 1_000);
  if (frames.length < MIN_FRAME_SAMPLE) return null;
  const slow = frames.filter((ms) => ms > SLOW_FRAME_MS).length;
  const fewCores = typeof hardwareConcurrency === "number" && hardwareConcurrency > 0 && hardwareConcurrency <= 4;
  return fewCores ? slow >= Math.max(6, Math.ceil(frames.length / 10)) : slow >= Math.max(6, Math.ceil(frames.length / 4));
}

function readSetting(): EditorAnimationSetting {
  try {
    const stored = typeof window !== "undefined" ? window.localStorage?.getItem(STORAGE_KEY) : null;
    if (stored === "auto" || stored === "full" || stored === "lite" || stored === "off") return stored;
  } catch {
    // Storage unavailable: the default.
  }
  return "auto";
}

interface EditorAnimationState {
  setting: EditorAnimationSetting;
  /** This session's machine was measured slow for the Full playback (Auto then picks Lite). */
  slowMachine: boolean;
  /** The first playback's frames have been measured (once per session). */
  measured: boolean;
  setSetting: (setting: EditorAnimationSetting) => void;
  /** Reports the first playback's frame intervals; decides `slowMachine` once enough are in. */
  reportFrames: (frameIntervals: readonly number[]) => void;
}

export const useEditorAnimationStore = create<EditorAnimationState>((set, get) => ({
  setting: readSetting(),
  slowMachine: false,
  measured: false,
  setSetting: (setting) => {
    try {
      window.localStorage?.setItem(STORAGE_KEY, setting);
    } catch {
      // Not persisted; still applies for this session.
    }
    set({ setting });
  },
  reportFrames: (frameIntervals) => {
    if (get().measured) return;
    const slow = isSlowMachine(typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined, frameIntervals);
    if (slow === null) return;
    set({ measured: true, slowMachine: slow });
  },
}));

/** The mode the editor plays agent edits in now. */
export function useEditorAnimationMode(): EditorAnimationMode {
  const setting = useEditorAnimationStore((s) => s.setting);
  const slowMachine = useEditorAnimationStore((s) => s.slowMachine);
  const reducedMotion = useMotionStore((s) => s.isReducedMotion);
  return chooseEditorAnimation(setting, { reducedMotion, slowMachine });
}

/**
 * Samples animation-frame intervals while a Full playback runs, the first time in a session,
 * and reports them (Auto switches to Lite for the session on a slow machine). Returns a stop
 * function; costs one rAF callback a frame for at most `FRAME_SAMPLE_SIZE` frames.
 */
export function sampleFirstPlaybackFrames(): () => void {
  const store = useEditorAnimationStore.getState();
  if (store.measured || store.setting !== "auto" || typeof requestAnimationFrame !== "function") return () => undefined;
  const intervals: number[] = [];
  let last = 0;
  let raf = 0;
  let seen = 0;
  let stopped = false;
  const frame = (now: number): void => {
    if (stopped) return;
    seen += 1;
    if (last > 0 && seen > WARMUP_FRAMES) intervals.push(now - last);
    last = now;
    if (intervals.length >= FRAME_SAMPLE_SIZE) {
      stopped = true;
      useEditorAnimationStore.getState().reportFrames(intervals);
      return;
    }
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(raf);
    useEditorAnimationStore.getState().reportFrames(intervals);
  };
}
