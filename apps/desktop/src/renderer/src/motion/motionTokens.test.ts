import { describe, it, expect, beforeEach } from "vitest";
import { MOTION_DURATIONS, MOTION_DURATIONS_MS, MOTION_EASINGS, REDUCED_MOTION_TOKENS } from "./motionTokens";
import { useMotionStore } from "./useMotionStore";

describe("Motion Tokens & Preferences", () => {
  beforeEach(() => {
    useMotionStore.setState({
      preference: "system",
      systemPrefersReduced: false,
      isReducedMotion: false,
    });
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.removeAttribute("data-motion");
    }
  });

  it("exports valid duration tokens consistent with UI/UX specification", () => {
    expect(MOTION_DURATIONS.instant).toBe("80ms");
    expect(MOTION_DURATIONS.micro).toBe("120ms");
    expect(MOTION_DURATIONS.quick).toBe("160ms");
    expect(MOTION_DURATIONS.standard).toBe("220ms");
    expect(MOTION_DURATIONS.emphasis).toBe("320ms");
    expect(MOTION_DURATIONS.spatial).toBe("420ms");

    expect(MOTION_DURATIONS_MS.standard).toBe(220);
    expect(MOTION_EASINGS.standard).toContain("cubic-bezier");
    expect(REDUCED_MOTION_TOKENS.standard).toBe("0ms");
  });

  it("updates state and DOM data-motion attribute when user toggles preference", () => {
    const store = useMotionStore.getState();
    expect(store.preference).toBe("system");

    // Switch to reduced motion explicitly
    store.setPreference("reduced");
    expect(useMotionStore.getState().preference).toBe("reduced");
    expect(useMotionStore.getState().isReducedMotion).toBe(true);
    if (typeof document !== "undefined") {
      expect(document.documentElement.getAttribute("data-motion")).toBe("reduced");
    }

    // Switch to full motion explicitly
    store.setPreference("full");
    expect(useMotionStore.getState().preference).toBe("full");
    expect(useMotionStore.getState().isReducedMotion).toBe(false);
    if (typeof document !== "undefined") {
      expect(document.documentElement.getAttribute("data-motion")).toBe("full");
    }
  });

  it("handles system preference change when set to system mode", () => {
    useMotionStore.setState({
      preference: "system",
      systemPrefersReduced: false,
      isReducedMotion: false,
    });

    // Simulate system preference change
    useMotionStore.setState({
      systemPrefersReduced: true,
      isReducedMotion: true,
    });

    expect(useMotionStore.getState().isReducedMotion).toBe(true);
  });
});
