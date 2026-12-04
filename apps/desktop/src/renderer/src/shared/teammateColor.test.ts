import { afterEach, describe, expect, it } from "vitest";
import { hueOrder, JOIN_ORDER_HUES, REMOTE_HUES, setTeammateHueMembers, teammateHue, teammateJoinRank } from "./teammateColor";

afterEach(() => setTeammateHueMembers(null));

describe("teammate hues by join order (G11)", () => {
  it("gives the n-th member to join the n-th colour, ties by id", () => {
    const order = hueOrder([
      { user_id: "u_d", joined_at: "2026-11-04T00:00:00Z" },
      { user_id: "u_b", joined_at: "2026-11-01T00:00:00Z" },
      { user_id: "u_a", joined_at: "2026-11-01T00:00:00Z" },
      { user_id: "u_c", joined_at: "2026-11-02T00:00:00Z" },
    ]);
    expect([...order]).toEqual([
      ["u_a", JOIN_ORDER_HUES[0]],
      ["u_b", JOIN_ORDER_HUES[1]],
      ["u_c", JOIN_ORDER_HUES[2]],
      ["u_d", JOIN_ORDER_HUES[3]],
    ]);
  });

  it("uses every colour once before repeating", () => {
    expect(new Set(JOIN_ORDER_HUES).size).toBe(REMOTE_HUES);
    const members = Array.from({ length: 7 }, (_, i) => ({ user_id: `u_${i}`, joined_at: `2026-11-0${i + 1}T00:00:00Z` }));
    const hues = [...hueOrder(members).values()];
    expect(new Set(hues.slice(0, 6)).size).toBe(6);
    expect(hues[6]).toBe(hues[0]);
  });

  it("is what teammateHue returns while the members are known, a stable hash otherwise", () => {
    const before = teammateHue("u_x");
    setTeammateHueMembers([
      { user_id: "u_y", joined_at: "2026-11-01T00:00:00Z" },
      { user_id: "u_x", joined_at: "2026-11-02T00:00:00Z" },
    ]);
    expect(teammateHue("u_y")).toBe(JOIN_ORDER_HUES[0]);
    expect(teammateHue("u_x")).toBe(JOIN_ORDER_HUES[1]);
    expect(teammateJoinRank("u_y")).toBe(0);
    expect(teammateJoinRank("u_nobody")).toBeGreaterThan(1000);
    setTeammateHueMembers(null);
    expect(teammateHue("u_x")).toBe(before);
    expect(teammateHue("u_x")).toBeGreaterThanOrEqual(0);
    expect(teammateHue("u_x")).toBeLessThan(REMOTE_HUES);
  });
});
