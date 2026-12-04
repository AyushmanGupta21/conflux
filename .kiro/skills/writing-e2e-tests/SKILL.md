---
name: writing-e2e-tests
description: Write Playwright E2E specs for the real CONFLUX Tauri desktop app - apps/desktop/tests/*.e2e.spec.ts attaching over CDP to WebView2 via helpers/launchApp.ts, with isolated data dirs, optional local backend (CONFLUX_E2E_BACKEND=1, startApi on a per-spec port, Keycloak test users, signInThroughUi / signInProgrammatically), and data-testid selectors. Use when a feature needs proof through the real UI, IPC and Rust core, or a multi-user/realtime flow must be verified end to end.
---

# Writing E2E tests

## Purpose

Prove a user-visible behaviour through the shipped stack: React renderer -> `window.conflux` -> typed IPC -> Rust core -> (optionally) the local API, Postgres and realtime. Follow [testing standards](../../steering/testing-standards.md) and [accessibility](../../steering/accessibility.md); unit-level logic belongs in [writing-unit-tests](../writing-unit-tests/SKILL.md).

## When to use

- A new screen or flow, or a change to one, that users perform.
- Collaborative behaviour: two people, an agent and a person, reconnect/offline, ordering, authorization.
- A regression that only reproduces in the real app.

## Inputs needed

- The acceptance criteria (EARS) for the flow.
- Which `data-testid`s exist or must be added to the UI.
- Whether the flow needs the backend (sign-in, shared projects, chat, realtime) or is local-only.

## Step-by-step procedure

1. **Find a neighbour spec** in `apps/desktop/tests/` covering a similar area and copy its structure (e.g. `teamChatInvites.e2e.spec.ts` for backend + two participants, `workspace.e2e.spec.ts` or `editor.e2e.spec.ts` for local-only flows).
2. **Launch in isolation**: `const a = await launchApp([], await createTempUserDataDir()); const w = await a.app.firstWindow();` Each launch gets its own `CONFLUX_DATA_DIR` and WebView2 profile; close it at the end (`a.close()`).
3. **Backend specs**:
   - Gate the suite: `test.skip(!BACKEND_ENABLED, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)")`.
   - Start the API in `beforeAll` with `startApi(PORT)` on a port no other spec uses; stop it in `afterAll`.
   - Sign in the app user with `signInThroughUi(app, userDataDir, window, api.url, ALICE)`; drive the other participant over REST with `signInProgrammatically(api.url, BOB)` and `participant.request(method, path, body, headers)`; use `joinRealtime` for raw realtime checks.
   - Prerequisites: `pnpm infra:up` and `pnpm db:migrate` against the local (non-production) database.
4. **Select by role or test id**: `getByTestId("shared-invitation-accept")`, `getByRole("option", { name })`. Add `data-testid` in the component when no accessible role/name is stable.
5. **Wait on conditions, not time**: `await expect(locator).toBeVisible(...)`, `toContainText`, `expect.poll(...)`. Use a named timeout constant for server round trips (e.g. `const SERVER = { timeout: 90_000 }`).
6. **Assert both sides** for collaboration: what the app shows and what the server returns (e.g. a 404 before an invitation is accepted, then the role after).
7. **Build and run**: `pnpm --filter @conflux/desktop build:e2e` then `pnpm test:e2e` (all specs) - for a single spec, TODO: confirm (`pnpm --filter @conflux/desktop exec playwright test tests/<spec>`).
8. **Typecheck** the spec: `pnpm --filter @conflux/desktop typecheck` covers `tsconfig.tests.json`.

## Project-specific conventions

- Config (`apps/desktop/playwright.config.ts`): `testMatch: "**/*.e2e.spec.ts"`, `workers: 1`, not fully parallel, timeout 45s locally / 60s on CI, expect timeout 10s, trace on first retry, screenshot on failure. Long multi-user tests call `test.setTimeout(...)` explicitly.
- The binary under test is `src-tauri/target/e2e/debug/conflux_desktop.exe` unless `CONFLUX_E2E_EXE` is set; Windows only (WebView2).
- `launchApp` sets `CONFLUX_E2E_ALLOW_LOOPBACK=1` so the app may call the local API; a spec that checks the shipped SSRF policy passes `CONFLUX_E2E_ALLOW_LOOPBACK: "0"` in the env argument.
- External browser opens are written to `<data dir>/opened-urls.txt` (`CONFLUX_E2E_OPEN_EXTERNAL_LOG`), read with `lastOpened` - no real browser is launched.
- Use unique names per run (`` `Chat ${Date.now()}` ``) and idempotency keys (`` `op_e2e_..._${Date.now()}` ``) so reruns do not collide.
- Test users come from the local Keycloak realm (`ALICE`, `BOB` in `helpers/backend.ts`); never use real accounts or production URLs.
- CI `e2e` job runs on `windows-latest` after `build` and `desktop`; no workflow sets `CONFLUX_E2E_BACKEND`, so backend specs are skipped in CI and must be run locally against the infra stack.
- Visual baselines live in `visualRegression.e2e.spec.ts-snapshots/`; update them only for intended UI changes.

## Examples

Real skeleton (`apps/desktop/tests/teamChatInvites.e2e.spec.ts`, trimmed):

```ts
const PORT = 4131;
test.describe("invitations and team chat", () => {
  test.skip(!BACKEND_ENABLED, "requires the local backend stack (set CONFLUX_E2E_BACKEND=1)");
  let api: ApiProcess;
  test.beforeAll(async () => { api = await startApi(PORT); });
  test.afterAll(async () => { await api?.stop(); });
  test("...", async () => {
    const a = await launchApp([], await createTempUserDataDir());
    const aw = await a.app.firstWindow();
    await signInThroughUi(a.app, a.userDataDir, aw, api.url, ALICE);
    // ...
  });
});
```

## Checklist

- [ ] Spec named `<area>.e2e.spec.ts`; unique API port if it starts one.
- [ ] Isolated data dir per launched app; every app and API closed.
- [ ] Backend specs gated on `BACKEND_ENABLED`.
- [ ] No fixed sleeps; waits on visible state or polled server state.
- [ ] Covers normal + at least one error/empty/permission path; keyboard path where relevant.
- [ ] `build:e2e` rebuilt before running; results reported with counts and skipped specs named.

## Common pitfalls

- Running against a stale `e2e` binary after Rust or renderer changes.
- Two specs using the same API port.
- An editor-hosted shell exporting `ELECTRON_RUN_AS_NODE`: unset it before launching Playwright tooling.
- Asserting on transient toasts instead of durable state.
- Pointing `CONFLUX_E2E_API_URL` or database env at anything other than a local test stack.

## Handoff notes

Report in the [handoff](../../handoff/HANDOFF_TEMPLATE.md): specs added, exact commands, pass/skip/fail counts, whether `CONFLUX_E2E_BACKEND=1` was set, and any new `data-testid`s so `ui-implementer` keeps them stable.
