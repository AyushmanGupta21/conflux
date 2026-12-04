import { describe, expect, it } from "vitest";
import type { CloudPresenceMember } from "@conflux/ipc";
import { agentFollowPath, followStep, useFollowStore } from "./followStore";
import { REMOTE_HUES, teammateHue } from "./teammateColor";

const bob = (over: Partial<CloudPresenceMember> = {}): CloudPresenceMember =>
  ({ user_id: "user_bob", display_name: "Bob", status: "active", active_file: "src/a.ts", cursor: { line: 12, column: 4 }, last_seen: "x", ...over }) as CloudPresenceMember;

describe("followStep", () => {
  it("opens the teammate's file, then reveals their cursor", () => {
    expect(followStep(bob(), "README.md")).toEqual({ kind: "open", path: "src/a.ts" });
    expect(followStep(bob(), "src\\a.ts")).toEqual({ kind: "reveal", line: 12, column: 4 });
  });
  it("waits while the teammate has no file or cursor, and stops when they leave", () => {
    expect(followStep(bob({ active_file: null }), "src/a.ts")).toEqual({ kind: "none" });
    expect(followStep(bob({ cursor: null }), "src/a.ts")).toEqual({ kind: "none" });
    expect(followStep(undefined, "src/a.ts")).toEqual({ kind: "left" });
  });
});

describe("useFollowStore", () => {
  it("toggles following one teammate at a time", () => {
    const s = useFollowStore.getState();
    s.toggle("user_bob");
    expect(useFollowStore.getState().following).toBe("user_bob");
    s.toggle("user_carol");
    expect(useFollowStore.getState().following).toBe("user_carol");
    s.toggle("user_carol");
    expect(useFollowStore.getState().following).toBeNull();
  });
});

describe("following an agent", () => {
  it("is one target at a time: an agent or a person", () => {
    const s = useFollowStore.getState();
    s.follow("user_bob");
    s.toggleAgent("agent_1");
    expect(useFollowStore.getState()).toMatchObject({ following: null, followingAgent: "agent_1" });
    s.toggle("user_bob");
    expect(useFollowStore.getState()).toMatchObject({ following: "user_bob", followingAgent: null });
    s.followAgent("agent_1");
    s.stop();
    expect(useFollowStore.getState()).toMatchObject({ following: null, followingAgent: null });
  });

  it("goes where presence says the agent is, else to a file it has claimed", () => {
    const mark = (agentId: string, editing: boolean, claimed: boolean) => ({ agentId, editing, claimed });
    const marks = new Map([
      ["src/claimed.ts", [mark("agent_1", false, true)]],
      ["src/other.ts", [mark("agent_2", true, true)]],
      ["src/now.ts", [mark("agent_1", true, false)]],
    ]);
    expect(agentFollowPath(marks, "agent_1")).toBe("src/now.ts");
    expect(agentFollowPath(new Map([["src/claimed.ts", [mark("agent_1", false, true)]]]), "agent_1")).toBe("src/claimed.ts");
    expect(agentFollowPath(marks, "agent_9")).toBeNull();
  });
});

describe("watching one of this device's agents", () => {
  it("is one target at a time, toggles off, and Stop ends it", () => {
    const s = useFollowStore.getState();
    s.follow("user_bob");
    s.toggleWatchLocal("local_agent_1");
    expect(useFollowStore.getState()).toMatchObject({ watchingLocal: "local_agent_1", following: null, followingAgent: null });
    s.toggleWatchLocal("local_agent_1");
    expect(useFollowStore.getState().watchingLocal).toBeNull();
    s.toggleWatchLocal("local_agent_2");
    s.followAgent("agent_1");
    expect(useFollowStore.getState()).toMatchObject({ watchingLocal: null, followingAgent: "agent_1" });
    s.toggleWatchLocal("local_agent_2");
    s.stop();
    expect(useFollowStore.getState()).toMatchObject({ watchingLocal: null, following: null, followingAgent: null });
  });
});

describe("teammateHue", () => {
  it("is stable per person and within range", () => {
    expect(teammateHue("user_bob")).toBe(teammateHue("user_bob"));
    for (const id of ["a", "user_1", "user_bob", "user_alice", "ü-ñ"]) {
      const h = teammateHue(id);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(REMOTE_HUES);
    }
  });
});
