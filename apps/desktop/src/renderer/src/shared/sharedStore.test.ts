import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSharedStore } from "./sharedStore";

type StatusListener = (payload: { status: "disconnected" | "connecting" | "live" }) => void;
let statusListener: StatusListener | null = null;
let current: { ok: true; data: { status: "disconnected" | "connecting" | "live" } } | Promise<never>;
let resolveAsk: ((value: unknown) => void) | null = null;

beforeEach(() => {
  statusListener = null;
  resolveAsk = null;
  useSharedStore.setState({ realtimeStatus: "disconnected" });
  const off = () => () => undefined;
  (globalThis as unknown as { window: unknown }).window = {
    conflux: {
      cloud: {
        listProjects: vi.fn(async () => ({ ok: true, data: { signedIn: true, projects: [] } })),
        getRealtimeStatus: vi.fn(() => new Promise((resolve) => (resolveAsk = () => resolve(current)))),
      },
      events: {
        onCloudChanged: off,
        onAuthStateChanged: off,
        onCloudPresence: off,
        onCloudRealtimeStatus: (cb: StatusListener) => {
          statusListener = cb;
          return () => (statusListener = null);
        },
      },
    },
  };
});
afterEach(() => vi.restoreAllMocks());

describe("the realtime status shown in the window", () => {
  it("is live when the channel went live before the window listened (no change event comes)", async () => {
    current = { ok: true, data: { status: "live" } };
    const stop = useSharedStore.getState().init();
    resolveAsk?.(undefined);
    await vi.waitFor(() => expect(useSharedStore.getState().realtimeStatus).toBe("live"));
    stop();
  });

  it("a change event that arrives first wins over the older answer", async () => {
    current = { ok: true, data: { status: "live" } };
    const stop = useSharedStore.getState().init();
    statusListener?.({ status: "connecting" });
    resolveAsk?.(undefined);
    await new Promise((r) => setTimeout(r, 10));
    expect(useSharedStore.getState().realtimeStatus).toBe("connecting");
    stop();
  });

  it("stays as it was when the core cannot answer", async () => {
    current = Promise.reject(new Error("no core"));
    const stop = useSharedStore.getState().init();
    resolveAsk?.(undefined);
    await new Promise((r) => setTimeout(r, 10));
    expect(useSharedStore.getState().realtimeStatus).toBe("disconnected");
    stop();
  });
});
