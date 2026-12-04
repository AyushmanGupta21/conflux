import { describe, expect, it } from "vitest";
import { isId, newId } from "./ids";

describe("ids", () => {
  it("creates prefixed, time-sortable ids", () => {
    const a = newId("project");
    const b = newId("project");
    expect(a).toMatch(/^proj_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a < b).toBe(true);
  });

  it("validates kind and shape", () => {
    expect(isId("task", newId("task"))).toBe(true);
    expect(isId("task", newId("project"))).toBe(false);
    expect(isId("task", "task_not-a-ulid")).toBe(false);
    expect(isId("task", "task_01ARZ3NDEKTSV4RRFFQ69G5FAV; DROP")).toBe(false);
  });
});
