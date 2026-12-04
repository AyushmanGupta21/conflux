import type { ConnectionOptions, NatsConnection } from "nats";
import { describe, expect, it, vi } from "vitest";
import { connectNatsInBackground } from "./natsConnector";
import { RealtimeCluster } from "./realtimeCluster";

const fakeConnection = () => {
  const nc = {
    published: [] as string[],
    isClosed: () => false,
    close: async () => undefined,
    info: { max_payload: 1024 * 1024 },
    publish: (subject: string) => void nc.published.push(subject),
    subscribe: () => ({ unsubscribe: () => undefined, [Symbol.asyncIterator]: async function* () {} }),
    status: () => ({ [Symbol.asyncIterator]: async function* () {} }),
  };
  return nc;
};

describe("connectNatsInBackground", () => {
  it("keeps retrying with a bounded, growing delay and hands over the connection once NATS is up", async () => {
    const attempts: number[] = [];
    const nc = fakeConnection();
    let calls = 0;
    const connect = vi.fn(async (options: ConnectionOptions) => {
      attempts.push(Date.now());
      calls += 1;
      expect(options).toMatchObject({ reconnect: true, maxReconnectAttempts: -1 });
      if (calls < 4) throw new Error("ECONNREFUSED");
      return nc as unknown as NatsConnection;
    });
    const logs: Array<{ message: string; extra?: Record<string, unknown> }> = [];
    const onConnected = vi.fn();
    const connector = connectNatsInBackground({
      connect,
      options: { servers: "nats://127.0.0.1:1" },
      onConnected,
      log: (_level, message, extra) => void logs.push({ message, ...(extra ? { extra } : {}) }),
      initialDelayMs: 10,
      maxDelayMs: 25,
    });
    expect(await connector.ready).toBe(nc);
    expect(connect).toHaveBeenCalledTimes(4);
    expect(onConnected).toHaveBeenCalledOnce();
    // 10, 20, then capped at 25 ms.
    expect(logs.filter((l) => l.message.includes("retrying")).map((l) => l.extra?.["retry_in_ms"])).toEqual([10, 20, 25]);
    expect(logs.at(-1)?.message).toMatch(/resumed/);
  });

  it("stops retrying when stopped", async () => {
    const connect = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const connector = connectNatsInBackground({ connect, options: {}, onConnected: vi.fn(), initialDelayMs: 5_000 });
    await new Promise((r) => setTimeout(r, 20));
    connector.stop();
    expect(await connector.ready).toBeNull();
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("a cluster started without NATS starts relaying once a connection is attached", async () => {
    const cluster = new RealtimeCluster(null);
    const resumed = vi.fn();
    cluster.on({ reconnect: resumed });
    cluster.start();
    // Before NATS: local only, never throws.
    cluster.publishDocUpdate({ document_id: "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV", project_id: "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV", update: "AAAA" });
    const nc = fakeConnection();
    cluster.attach(nc as unknown as NatsConnection);
    await vi.waitFor(() => expect(resumed).toHaveBeenCalledOnce());
    cluster.publishDocUpdate({ document_id: "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV", project_id: "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV", update: "AAAA" });
    // The document edited while NATS was missing is announced for reload, then the new update.
    expect(nc.published).toEqual(["conflux.rt.doc.proj_01ARZ3NDEKTSV4RRFFQ69G5FAV", "conflux.rt.doc.proj_01ARZ3NDEKTSV4RRFFQ69G5FAV"]);
    cluster.stop();
  });
});
