import type { NatsConnection } from "nats";
import { describe, expect, it, vi } from "vitest";
import { RealtimeCluster, type ClusterDocMessage } from "./realtimeCluster";

const DOC = "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PROJECT = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

/** A NATS stand-in: records publishes, can fail them, and emits status events on demand. */
function fakeNats(maxPayload = 1024 * 1024) {
  const published: Array<{ subject: string; body: Record<string, unknown> }> = [];
  let failing = false;
  const statuses: Array<{ type: string }> = [];
  let wake: (() => void) | null = null;
  const nc = {
    info: { max_payload: maxPayload },
    isClosed: () => false,
    publish: (subject: string, data: Uint8Array) => {
      if (failing) throw new Error("CONNECTION_CLOSED");
      published.push({ subject, body: JSON.parse(new TextDecoder().decode(data)) as Record<string, unknown> });
    },
    subscribe: () => ({ unsubscribe: () => undefined, [Symbol.asyncIterator]: async function* () {} }),
    status: () => ({
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (statuses.length > 0) yield statuses.shift()!;
          await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    }),
  };
  return {
    nc: nc as unknown as NatsConnection,
    published,
    fail: (on: boolean) => (failing = on),
    emit: (type: string) => {
      statuses.push({ type });
      wake?.();
    },
  };
}

describe("RealtimeCluster", () => {
  it("relays an update, or asks for a reload when it is too large for one NATS message", () => {
    const fake = fakeNats(4_096);
    const cluster = new RealtimeCluster(fake.nc);
    cluster.publishDocUpdate({ document_id: DOC, project_id: PROJECT, update: "AAAA" });
    cluster.publishDocUpdate({ document_id: DOC, project_id: PROJECT, update: "A".repeat(8_000) });
    expect(fake.published.map((p) => [p.subject, p.body["kind"]])).toEqual([
      [`conflux.rt.doc.${PROJECT}`, "update"],
      [`conflux.rt.doc.${PROJECT}`, "resync"],
    ]);
    expect(fake.published[0]!.body["origin"]).toBe(cluster.instanceId);
  });

  it("never throws when NATS is down; announces the missed documents once it is back", async () => {
    const fake = fakeNats();
    const log = vi.fn();
    const cluster = new RealtimeCluster(fake.nc, log);
    const reconnected = vi.fn();
    cluster.on({ reconnect: reconnected });
    cluster.start();
    fake.fail(true);
    expect(() => cluster.publishDocUpdate({ document_id: DOC, project_id: PROJECT, update: "AAAA" })).not.toThrow();
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("publish failed"), expect.anything());
    fake.fail(false);
    fake.emit("reconnect");
    await vi.waitFor(() => expect(reconnected).toHaveBeenCalled());
    expect(fake.published.map((p) => p.body)).toEqual([{ kind: "resync", origin: cluster.instanceId, document_id: DOC, project_id: PROJECT }]);
    cluster.stop();
  });

  it("ignores its own messages and drops malformed ones", async () => {
    const cluster = new RealtimeCluster(fakeNats().nc, () => undefined);
    const seen: ClusterDocMessage[] = [];
    cluster.on({ doc: (m) => void seen.push(m) });
    const valid = { kind: "update", document_id: DOC, project_id: PROJECT, update: "AAAA" };
    await cluster.receive(`conflux.rt.doc.${PROJECT}`, encode({ ...valid, origin: cluster.instanceId }));
    await cluster.receive(`conflux.rt.doc.${PROJECT}`, encode({ ...valid, origin: "0123456789ab", document_id: "../etc" }));
    await cluster.receive(`conflux.rt.doc.${PROJECT}`, new TextEncoder().encode("{not json"));
    await cluster.receive(`conflux.rt.doc.${PROJECT}`, encode({ ...valid, origin: "0123456789ab", agent: { agent_id: "agt_x", user_id: "u" } }));
    expect(seen).toEqual([]);
    await cluster.receive(`conflux.rt.doc.${PROJECT}`, encode({ ...valid, origin: "0123456789ab" }));
    expect(seen).toEqual([{ ...valid, origin: "0123456789ab" }]);
  });
});
