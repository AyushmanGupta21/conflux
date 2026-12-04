import { describe, expect, it } from "vitest";
import type { TeamStatus } from "@conflux/ipc";
import { arrivedChangesets } from "./autoReceive";

const cs = (id: string, over: Record<string, unknown> = {}) => ({
  changeset_id: id,
  kind: "complete",
  expired: false,
  file_count: 2,
  local: null,
  agent: { agent_id: "agt_p", name: "Refactor API", owner_user_id: "usr_p", owner_name: "Priya" },
  ...over,
});

describe("automatic receive: what counts as arriving", () => {
  it("only new, finished, someone else's, not yet applied here, with files", () => {
    const status = {
      changesets: [
        cs("chs_new"),
        cs("chs_seen"),
        cs("chs_partial", { kind: "partial" }),
        cs("chs_mine", { agent: { agent_id: "agt_m", name: "x", owner_user_id: "usr_me", owner_name: "Me" } }),
        cs("chs_applied", { local: { status: "done", applied: 2, merged: 0, already: 0, conflicts: 0, refused: 0, applied_at: 1 } }),
        cs("chs_expired", { expired: true }),
        cs("chs_empty", { file_count: 0 }),
      ],
    } as unknown as TeamStatus;
    expect(arrivedChangesets(new Set(["chs_seen"]), status, "usr_me").map((c) => c.changeset_id)).toEqual(["chs_new"]);
  });
});
