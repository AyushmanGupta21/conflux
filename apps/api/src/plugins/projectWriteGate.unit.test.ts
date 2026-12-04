import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app";

/** At most 3 writes per project in their handlers at once; reads, heartbeats and other projects never wait. */
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const P1 = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const P2 = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAW";

async function gatedApp() {
  const inside = new Map<string, number>();
  const peak = new Map<string, number>();
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const enter = async (key: string) => {
    inside.set(key, (inside.get(key) ?? 0) + 1);
    peak.set(key, Math.max(peak.get(key) ?? 0, inside.get(key)!));
    await gate;
    inside.set(key, inside.get(key)! - 1);
    return { ok: true };
  };
  app = await buildApp({
    config: { NODE_ENV: "test", LOG_LEVEL: "silent", SERVICE_VERSION: "test", CORS_ALLOWED_ORIGINS: [] },
    routes: [
      (api) => {
        api.post("/projects/:projectId/work", async (request) => enter(`write:${(request.params as { projectId: string }).projectId}`));
        api.post("/projects/:projectId/agents/:agentId/heartbeat", async () => enter("heartbeat"));
        api.get("/projects/:projectId/work", async () => enter("read"));
      },
    ],
  });
  return { inside, peak, open };
}

describe("project write gate", () => {
  it("lets three writes per project run at once and queues the rest without blocking anything else", async () => {
    const { inside, peak, open } = await gatedApp();
    const writes = Array.from({ length: 8 }, () => app!.inject({ method: "POST", url: `/api/v1/projects/${P1}/work` }));
    const other = Array.from({ length: 2 }, () => app!.inject({ method: "POST", url: `/api/v1/projects/${P2}/work` }));
    const beats = Array.from({ length: 5 }, () => app!.inject({ method: "POST", url: `/api/v1/projects/${P1}/agents/agt_x/heartbeat` }));
    const reads = Array.from({ length: 5 }, () => app!.inject({ method: "GET", url: `/api/v1/projects/${P1}/work` }));
    await new Promise((r) => setTimeout(r, 100));
    expect(inside.get(`write:${P1}`)).toBe(3);
    expect(inside.get(`write:${P2}`)).toBe(2);
    expect(inside.get("heartbeat")).toBe(5);
    expect(inside.get("read")).toBe(5);
    open();
    const all = await Promise.all([...writes, ...other, ...beats, ...reads]);
    expect(all.every((r) => r.statusCode === 200)).toBe(true);
    expect(peak.get(`write:${P1}`)).toBe(3);
  });

  it("releases the slot when a write fails", async () => {
    app = await buildApp({
      config: { NODE_ENV: "test", LOG_LEVEL: "silent", SERVICE_VERSION: "test", CORS_ALLOWED_ORIGINS: [] },
      routes: [
        (api) => {
          api.post("/projects/:projectId/fail", async () => {
            throw new Error("boom");
          });
        },
      ],
    });
    const results = await Promise.all(Array.from({ length: 10 }, () => app!.inject({ method: "POST", url: `/api/v1/projects/${P1}/fail` })));
    expect(results.map((r) => r.statusCode)).toEqual(Array(10).fill(500));
  });
});
