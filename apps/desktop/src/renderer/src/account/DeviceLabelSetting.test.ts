import { describe, expect, it } from "vitest";
import { DEVICE_LABEL_MAX, deviceLabelProblem } from "./DeviceLabelSetting";

describe("device label (G2): plain text, at most 32 characters", () => {
  it("counts what the core will keep, and says when it is too long", () => {
    expect(deviceLabelProblem("Desktop · Bengaluru")).toBeNull();
    expect(deviceLabelProblem("é".repeat(DEVICE_LABEL_MAX))).toBeNull();
    expect(deviceLabelProblem("é".repeat(DEVICE_LABEL_MAX + 1))).toBe("At most 32 characters.");
    // Invisible and control characters are removed before counting, as the core does.
    expect(deviceLabelProblem(`${"x".repeat(DEVICE_LABEL_MAX)}\u200b\u0007 `)).toBeNull();
  });
});
