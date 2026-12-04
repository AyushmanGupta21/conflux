---
name: frontend-testing
description: Tests CONFLUX desktop renderer work — Vitest unit tests for pure <feature>Model.ts logic and zustand stores with a mocked window.conflux bridge (node environment, no DOM rendering), typecheck, and Playwright E2E specs (apps/desktop/tests/*.e2e.spec.ts) that launch the real Tauri build via helpers/launchApp.ts and, for team features, a local API via helpers/backend.ts (CONFLUX_E2E_BACKEND=1). Use when adding tests for a renderer change, deciding which layer to test at, debugging a failing spec, or reporting what was verified.
---

# Frontend testing

## Purpose

Prove renderer behaviour at the cheapest layer that can catch the bug, and report exactly what ran.
Logic → Vitest; integration with the native core, keyboard, focus and real IPC → Playwright E2E against
the built app.

## When to use

- Any renderer change (at minimum: typecheck + unit tests for new logic).
- A new screen/state/interaction that a person could break (add or extend an E2E spec).
- A failing spec needs diagnosis.

## Inputs needed

- The changed files and the `data-testid`s they expose.
- Existing specs touching the area: `grep -rl "<testid>" apps/desktop/tests`.
- Whether the flow needs the backend (sign-in, shared projects, chat, invitations) — then it needs
  `pnpm infra:up` and `CONFLUX_E2E_BACKEND=1`.

## Step-by-step procedure

1. **Unit-test pure logic** in a colocated `<feature>Model.test.ts` (Vitest, `describe/it/expect`), like
   [chat/chatModel.test.ts](../../../apps/desktop/src/renderer/src/chat/chatModel.test.ts): small builders for
   fixtures (`msg(n, user)`), real ULID-shaped ids, edge cases (empty, caps, ordering, day boundaries).
2. **Test stores** with a mocked bridge, like
   [shared/invitationsStore.test.ts](../../../apps/desktop/src/renderer/src/shared/invitationsStore.test.ts):
   `vi.hoisted` + `vi.mock("../components/ui/toaster", …)`, assign `globalThis.window = { conflux: { … vi.fn() } }`
   in `beforeEach`, reset with `useXStore.setState(...)`, then assert state and calls. Return
   `{ ok: false, error: { code, message } }` from mocks to cover failure paths.
3. **Know the environment:** [vitest.config.ts](../../../apps/desktop/vitest.config.ts) uses `environment: "node"`
   and includes `src/**/*.test.ts` and `tests/**/*.test.ts`. There is no jsdom/testing-library; component
   rendering is covered by E2E. Don't add a DOM test stack without agreement.
4. **Run:** `pnpm --filter @conflux/desktop test` and `pnpm --filter @conflux/desktop typecheck`
   (`tsc` for `tsconfig.web.json` and `tsconfig.tests.json`).
5. **E2E spec** in `apps/desktop/tests/<feature>.e2e.spec.ts` (see
   [palette.e2e.spec.ts](../../../apps/desktop/tests/palette.e2e.spec.ts)):
   `resetProjectDirs()`/`cleanupProjectDirs()` in hooks; `createTempUserDataDir()`; optionally
   `seedWorkspaceInDb(userDataDir, { localPath, workspaceName, gitRoot })`; `const { app, close } = await launchApp([], userDataDir)`;
   `const window = await app.firstWindow()`; navigate with `openSidebarView(page, view)` / `openCommandPalette(window)`;
   assert with `getByTestId`, `toBeVisible`, `toBeFocused`, `toHaveAttribute`; always `await close()` in `finally`.
6. **Backend specs** (pattern: [teamChatInvites.e2e.spec.ts](../../../apps/desktop/tests/teamChatInvites.e2e.spec.ts)):
   `test.skip(!BACKEND_ENABLED, "…")`, `startApi(PORT)` in `beforeAll`, `api.stop()` in `afterAll`,
   `signInThroughUi(...)` for the app user and `signInProgrammatically(api.url, BOB)` for a second participant
   making REST calls (send an `idempotency-key` on creates). Cover two humans, live update, and reconnect where relevant.
7. **Build and run E2E:** `pnpm --filter @conflux/desktop build:e2e` (renderer + Rust with `custom-protocol`),
   then `pnpm --filter @conflux/desktop exec playwright test tests/<feature>.e2e.spec.ts` (all specs:
   `pnpm test:e2e`). The binary defaults to
   `src-tauri/target/e2e/debug/conflux_desktop.exe`; override with `CONFLUX_E2E_EXE`. Playwright runs with
   `workers: 1`. Rebuild after renderer changes — specs run the embedded build, not the dev server.
8. **Report honestly**: list commands run with pass/fail counts, and specs not run with the reason.

## Project-specific conventions

- `data-testid` is the contract between UI and specs; renaming one means updating every spec that uses it.
- Specs assert user-visible outcomes (text, focus, roles), not implementation details.
- Use helpers in `tests/helpers/` before writing new launch/sign-in code; never hard-code credentials in
  new specs — import the helper's test users.
- Reduced motion, accessibility and visual checks have dedicated specs: `motionSystem.e2e.spec.ts`,
  `accessibility.e2e.spec.ts`, `visualRegression.e2e.spec.ts` (snapshots in `visualRegression.e2e.spec.ts-snapshots/`).
- Steering: [testing-standards](../../steering/testing-standards.md), [frontend-standards](../../steering/frontend-standards.md).

## Examples

Real pure test (from `chatModel.test.ts`):

```ts
it("counts teammates' messages after the last read one; your own never count", () => {
  const list = [msg(1, "me"), msg(2, "deb"), msg(3, "me"), msg(4, "deb")];
  expect(unreadCount(list, null, "me")).toBe(2);
});
```

Illustrative (hypothetical) E2E skeleton for a new view:

```ts
test("shows the empty state, then a release", async () => {
  const userDataDir = await createTempUserDataDir();
  const { app, close } = await launchApp([], userDataDir);
  try {
    const window = await app.firstWindow();
    await openSidebarView(window, "releases");
    await expect(window.getByTestId("releases-empty")).toBeVisible();
  } finally { await close(); }
});
```

## Checklist

- [ ] New pure logic has unit tests (happy path, edges, failure).
- [ ] Store changes tested with a mocked bridge including `ok: false`.
- [ ] Typecheck clean for web and tests configs.
- [ ] E2E covers the visible states touched (loading/empty/error/success, keyboard).
- [ ] App rebuilt with `build:e2e` before running E2E.
- [ ] Backend-dependent specs gated by `BACKEND_ENABLED`.
- [ ] Handoff lists exactly what ran and what didn't.

## Common pitfalls

- Running E2E against a stale `build:e2e` binary and "confirming" old behaviour.
- Touching `window.conflux` at module import time so store tests can't install the mock first.
- Fixed sleeps instead of `expect(...).toBeVisible({ timeout })`.
- Leaving the app process or temp dirs behind (always `close()`; use the cleanup helpers).
- Testing styling details that the visual-regression spec already covers.

## Handoff notes

Paste commands and results (counts), specs added/changed, and any skipped/flaky specs with reasons.
Use [HANDOFF_TEMPLATE.md](../../handoff/HANDOFF_TEMPLATE.md) per [handoff-protocol](../../steering/handoff-protocol.md).
