---
inclusion: auto
name: performance
description: CONFLUX performance guidance — renderer re-renders, list virtualization, Monaco/xterm code-splitting and bundle size, Tauri IPC chattiness, Fastify API latency and Postgres connection/lock contention, indexes and migrations, Redis/NATS, memory limits, and how to measure (performance benchmarks E2E, API load test). Use when optimizing, profiling, or adding hot paths, large lists, polling, or new queries.
---

# CONFLUX — Performance

Measure before and after; never trade away validation, authorization, RLS, idempotency or audit for speed (the load-test work changed none of them — keep it that way). Correctness rules in [coding-standards.md](coding-standards.md) and [security.md](security.md) still apply.

## Measurement tools that exist

| What | Where |
|---|---|
| Desktop benchmark suite (9 benchmarks, TASK-PERF-001..009) | Rust `src-tauri/src/domains/performance.rs`, exposed via `performance:*` channels; renderer `performance/`; asserted by `apps/desktop/tests/performanceBenchmarks.e2e.spec.ts` |
| Large repo behaviour | `largeRepoMonorepo.e2e.spec.ts` + `tests/fixtures/largeMonorepoFixture.ts` |
| API load test (N people × M agents) | `apps/api/scripts/loadTest.ts`, method and results in [docs/ops/load-test.md](../../docs/ops/load-test.md) (resets the `conflux_test` DB) |
| Event write throughput | `apps/api/scripts/eventThroughput.ts` |
| Server metrics | `apps/api/src/metrics/` (Prometheus format) |

Known: PERF-003/PERF-004 miss targets on unsigned local builds because Windows Defender slows file I/O; the assertions stay strict (docs/project-status.md §6). Do not loosen them.

## Renderer

- **Re-renders:** select the smallest slice from zustand (`useXStore((s) => s.byId[id])`); avoid returning new objects/arrays from selectors; keep derived data in `*Model.ts` and memoize where a component re-renders on every event.
- **Event storms:** realtime/agent events are wake signals — coalesce refetches (one in-flight fetch per key) rather than fetching per event. Agent playback is already throttled (Lite mode updates "well under 30 fps", `editor/agentCursor.ts`).
- **Lists:** any list that can grow with the project (files, activity, audit, chat history, runs) uses `@tanstack/react-virtual` like `workbench/ExplorerView.tsx`, or paginates via the API cursor. Do not render unbounded arrays.
- **Code-splitting:** Monaco is set up in `editor/monacoSetup.ts` with `?worker` imports and loaded through dynamic `import()` (`editor/editorStore.ts` → `monacoModels`). Keep Monaco, xterm and rarely opened dialogs out of the initial chunk; never import `monaco-editor` from a module the shell loads eagerly.
- **Bundle:** Vite builds for `chrome120` without sourcemaps (`apps/desktop/vite.config.ts`). There is no bundle-size budget or analyzer configured — TODO: confirm. Justify any new renderer dependency by size as well as need.
- **Motion:** animate `transform`/`opacity` only; reduced/lite modes must also be cheaper, not just slower.

## IPC and Rust core

- Batch: prefer one channel returning what a view needs over many fine-grained calls per render (same lesson as the API's combined Team view).
- Long work (Git, indexing, verification, agent runs) runs on tokio tasks/`services/tasks.rs` and reports progress via events; never block the IPC handler or the main thread.
- SQLite: index columns used in hot lookups (add a new migration in `src-tauri/migrations`); keep transactions short.
- Resource limits for agents/processes live in `domains/memory_limits.rs` and `domains/resource.rs`; respect them rather than raising limits to make a feature fit.

## API and Postgres

- **Event-sequence lock:** `appendEvent` serialises event-writing requests per project (contiguous sequence for realtime). Keep work *before* the event short; `appendEvent` is a single CTE statement — do not split it into multiple round trips.
- **Per-project write gate:** `apps/api/src/plugins/projectWriteGate.ts` admits at most 3 mutating requests (POST/PUT/PATCH/DELETE) per project per instance into their handlers, appended after auth/tenant preHandlers; reads and heartbeats are not gated. Do not work around it; tune `perProject` only with load-test evidence.
- **Pool:** `DATABASE_POOL_MAX=20`; more connections only add lock waiters. Avoid holding a transaction across external calls.
- **Fewer round trips:** one tenant transaction per request; prefer combined read endpoints (`GET /projects/:id/team/view`) to N parallel list calls.
- **Indexes:** every hot query path needs an index; add it in a new numbered migration with `CREATE INDEX IF NOT EXISTS` and a comment explaining the query (precedent: `packages/db/migrations/0010_load_test_indexes.sql`). Check with `EXPLAIN` on realistic data.
- **Pagination:** cursor pages, max 200 (`src/pagination.ts`).
- **Redis:** used for session revocation and shared rate-limit state with `skipOnError` — do not put Redis on a path where its outage blocks reads.
- **NATS/realtime:** event payloads carry ids only; keep them small.

## Memory

- Unsubscribe every `listenIpc` subscription and dispose Monaco models, xterm instances and Yjs docs when views close.
- Keep per-project caches bounded (pages, not full histories).
- Kill child process trees on run end (verified by the release smoke test's "no orphan processes" check).

## Reporting

State the metric, the environment (machine, signed/unsigned build, DB co-located or not), before/after numbers, and the command used. Numbers from a shared dev machine are indicative only (docs/ops/load-test.md).
