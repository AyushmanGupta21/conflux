# Checklist — before handing off

The sending agent completes this before ending its response. Template: [HANDOFF_TEMPLATE.md](HANDOFF_TEMPLATE.md).

## Content

- [ ] All 16 sections of the template are present, in order; empty ones say `n/a` or `TODO: confirm`.
- [ ] Objective and acceptance criteria are copied from the brief (or spec), not paraphrased into something weaker.
- [ ] "Work Completed" lists facts only; plans go to "Pending Work" or "Required Next Actions".
- [ ] "Files Modified" lists every file touched, each with a reason. Read-only agents say `none (read-only agent)`.
- [ ] Every path is repo-relative (e.g. `apps/api/src/tasks/taskRoutes.ts`), never an absolute machine path.

## Verification honesty

- [ ] Every command in "Tests and Verification" is marked run/not run.
- [ ] Each "run" entry quotes the result summary or exit status from this session.
- [ ] Nothing is described as passing, fixed or safe without that evidence.
- [ ] Commands needing prerequisites name them (`pnpm infra:up` + migrated test DB for `pnpm test:integration`; `pnpm --filter @conflux/desktop build:e2e` + `CONFLUX_E2E_EXE` for `pnpm test:e2e`; `CONFLUX_E2E_BACKEND=1` for backend E2E specs).

## Scope and safety

- [ ] No file outside the brief's scope changed without a stated reason.
- [ ] No secrets, tokens, personal data or hostnames appear in code, logs or the handoff.
- [ ] No test, auth check, policy or security control was disabled or weakened.
- [ ] No git commit/push/reset or destructive command was run.
- [ ] Security-relevant changes (auth, permissions, `withTenant`/RLS, IPC, shell/process, filesystem paths, secrets, migrations, dependencies) are flagged for `security-auditor` in "Risks and Blockers".

## Contracts and docs

- [ ] If an IPC channel changed: `packages/ipc` schema, Tauri handler and renderer bridge are consistent, and `node apps/desktop/scripts/check-channel-parity.mjs --strict` is listed.
- [ ] If an API route changed: envelope `{data, request_id, trace_id}`, `ApiError` codes, zod validation, permissions and `withTenant` are addressed.
- [ ] If the schema changed: a new numbered migration in `packages/db/migrations/` exists; no applied migration was edited.
- [ ] Docs needing updates (`docs/api.md`, `docs/guides/03-ipc-guide.md`, `docs/database.md`, others) are listed.

## Routing

- [ ] "Receiving Agent" is named and justified per [AGENT_ROUTING.md](AGENT_ROUTING.md).
- [ ] "Required Next Actions" are ordered, concrete and include verification commands.
- [ ] "Final Status" is one of `complete` / `complete with follow-ups` / `partial` / `blocked`, with a reason.
