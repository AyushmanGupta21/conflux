import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTeamStore } from "./teamStore";

const PROJECT = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function status(tag: string): unknown {
  return { project_id: PROJECT, agents: [], runs: [], claims: [], dependencies: [], ready_tasks: [], tag };
}

describe("team store refresh (single flight)", () => {
  let pending: Array<(value: unknown) => void>;
  let getStatus: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    pending = [];
    getStatus = vi.fn(() => new Promise((resolve) => pending.push(resolve)));
    (globalThis as unknown as { window: unknown }).window = { conflux: { team: { getStatus } } };
    useTeamStore.getState().setProject(null);
    useTeamStore.getState().setProject(PROJECT);
  });

  afterEach(() => {
    useTeamStore.getState().setProject(null);
  });

  it("shares one follow-up fetch among calls made while a fetch is going", async () => {
    const store = useTeamStore.getState();
    const first = store.refresh();
    // Events, the poll and writes asking again while the first fetch is slow.
    const later = [store.refresh(), store.refresh(), store.refresh(), store.refresh()];
    expect(getStatus).toHaveBeenCalledTimes(1);

    pending.shift()!({ ok: true, data: { status: status("one") } });
    await first;
    await vi.waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
    pending.shift()!({ ok: true, data: { status: status("two") } });
    await Promise.all(later);

    expect(getStatus).toHaveBeenCalledTimes(2);
    expect((useTeamStore.getState().status as unknown as { tag: string }).tag).toBe("two");
    expect(useTeamStore.getState().refreshing).toBe(false);
  });

  it("starts a new fetch once the last one has finished", async () => {
    const store = useTeamStore.getState();
    const first = store.refresh();
    pending.shift()!({ ok: false, error: { code: "INTERNAL_ERROR", message: "down" } });
    await first;
    expect(useTeamStore.getState().error).toBe("down");
    const second = store.refresh();
    expect(getStatus).toHaveBeenCalledTimes(2);
    pending.shift()!({ ok: true, data: { status: status("back") } });
    await second;
    expect(useTeamStore.getState().error).toBeNull();
  });
});
