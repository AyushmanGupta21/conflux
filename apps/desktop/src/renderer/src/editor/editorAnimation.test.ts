import { beforeEach, describe, expect, it } from "vitest";
import { MIN_FRAME_SAMPLE, SLOW_FRAME_MS, chooseEditorAnimation, isSlowMachine, useEditorAnimationStore } from "./editorAnimation";

const frames = (count: number, slow: number): number[] => Array.from({ length: count }, (_, i) => (i < slow ? SLOW_FRAME_MS + 20 : 16.7));

describe("chooseEditorAnimation", () => {
  it("Auto plays Full on a capable machine without reduced motion", () => {
    expect(chooseEditorAnimation("auto", { reducedMotion: false, slowMachine: false })).toBe("full");
  });

  it("Auto plays Lite when reduced motion is asked for, or on a slow machine (never the final state only)", () => {
    expect(chooseEditorAnimation("auto", { reducedMotion: true, slowMachine: false })).toBe("lite");
    expect(chooseEditorAnimation("auto", { reducedMotion: false, slowMachine: true })).toBe("lite");
    expect(chooseEditorAnimation("auto", { reducedMotion: true, slowMachine: true })).toBe("lite");
  });

  it("an explicit choice wins over the system and the machine", () => {
    for (const env of [
      { reducedMotion: true, slowMachine: true },
      { reducedMotion: false, slowMachine: false },
    ]) {
      expect(chooseEditorAnimation("full", env)).toBe("full");
      expect(chooseEditorAnimation("lite", env)).toBe("lite");
      expect(chooseEditorAnimation("off", env)).toBe("off");
    }
  });
});

describe("isSlowMachine", () => {
  it("decides nothing from too few frames", () => {
    expect(isSlowMachine(4, frames(MIN_FRAME_SAMPLE - 1, MIN_FRAME_SAMPLE - 1))).toBeNull();
  });

  it("a machine with few cores is slow once several frames miss 30 fps (a stray slow frame is not enough)", () => {
    expect(isSlowMachine(4, frames(60, 2))).toBe(false);
    expect(isSlowMachine(4, frames(60, 5))).toBe(false);
    expect(isSlowMachine(4, frames(60, 6))).toBe(true);
    expect(isSlowMachine(2, frames(30, 6))).toBe(true);
  });

  it("a larger machine only when a quarter of the frames do", () => {
    expect(isSlowMachine(16, frames(60, 6))).toBe(false);
    expect(isSlowMachine(16, frames(60, 14))).toBe(false);
    expect(isSlowMachine(16, frames(60, 15))).toBe(true);
    expect(isSlowMachine(undefined, frames(60, 15))).toBe(true);
  });

  it("ignores gaps that are not frames (a hidden window)", () => {
    const sample = [...frames(40, 0), 5_000, 2_000, 1_500, 4_000];
    expect(isSlowMachine(4, sample)).toBe(false);
  });
});

describe("useEditorAnimationStore", () => {
  beforeEach(() => useEditorAnimationStore.setState({ setting: "auto", slowMachine: false, measured: false }));

  it("measures once per session: the first decisive sample sticks", () => {
    const store = useEditorAnimationStore.getState();
    store.reportFrames(frames(5, 5));
    expect(useEditorAnimationStore.getState().measured).toBe(false);
    store.reportFrames(frames(60, 30));
    expect(useEditorAnimationStore.getState()).toMatchObject({ measured: true, slowMachine: true });
    store.reportFrames(frames(60, 0));
    expect(useEditorAnimationStore.getState().slowMachine).toBe(true);
  });

  it("the setting applies at once", () => {
    useEditorAnimationStore.getState().setSetting("lite");
    expect(useEditorAnimationStore.getState().setting).toBe("lite");
  });
});
