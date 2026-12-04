---
name: auth-and-session
description: Change or review CONFLUX sign-in, sessions and token handling end to end - OIDC via openid-client (Keycloak locally, WorkOS planned for production), API-minted ES256 access tokens (jose), refresh-token rotation with family revocation, the `authenticate` gate, realtime session checks, and the desktop's system-browser + conflux://auth/callback flow with DPAPI-encrypted refresh tokens. Use when touching apps/api/src/auth, apps/desktop/src-tauri/src/domains/auth, protected routes, realtime connect authorization, or any AUTH_/OIDC_ configuration.
---

# Auth and session

## Purpose

Keep the CONFLUX identity chain intact while changing it: IdP sign-in in the user's own browser, a CONFLUX session bound to a device, short-lived access tokens that carry identifiers only, and authority that is always re-derived from the database. Read [security steering](../../steering/security.md) and [API conventions](../../steering/api-conventions.md) first.

## When to use

- Adding or changing a route under `apps/api/src/auth/` or the `authenticate` pre-handler.
- Changing session lifetime, rotation, revocation or device binding (`sessionService.ts`, `tokens.ts`, `stores.ts`).
- Changing the desktop sign-in, refresh or sign-out flow (`apps/desktop/src-tauri/src/domains/auth/`).
- Changing how the realtime gateway accepts or re-checks a connection.
- Switching or configuring the IdP (Keycloak locally, WorkOS for production).

## Inputs needed

- The behaviour change, stated as EARS requirements (see [spec-writing](../spec-writing/SKILL.md)).
- Which side(s) change: API, desktop Rust core, renderer UI, realtime, config.
- Relevant docs: [docs/guides/13-backend-and-auth.md](../../../docs/guides/13-backend-and-auth.md), [docs/security.md](../../../docs/security.md), [docs/threat-model.md](../../../docs/threat-model.md), [docs/ops/env-reference.md](../../../docs/ops/env-reference.md), [docs/ops/workos-switch.md](../../../docs/ops/workos-switch.md).

## Step-by-step procedure

1. **Map the current flow** before editing:
   - Desktop: system browser -> IdP -> `conflux://auth/callback` -> validate `state` -> API exchanges the code (PKCE verifier + nonce) -> CONFLUX session (header of `apps/desktop/src-tauri/src/domains/auth/service.rs`).
   - API routes in [authRoutes.ts](../../../apps/api/src/auth/authRoutes.ts): `GET /auth/config`, `POST /auth/sessions`, `POST /auth/sessions/refresh`, `DELETE /auth/sessions/current`, `GET /auth/sessions`, `DELETE /auth/sessions/:sessionId`, `GET /me` (all under the `/api/v1` prefix).
   - Tokens in [tokens.ts](../../../apps/api/src/auth/tokens.ts): ES256 JWT, issuer `conflux-api`, claims `userId`/`sessionId`/`deviceId` only.
2. **Decide the error codes** from [errors.ts](../../../apps/api/src/errors.ts): `AUTH_REQUIRED` (no/invalid bearer), `AUTH_EXPIRED` (session no longer active), `FORBIDDEN`, `RATE_LIMITED`. Do not add a code without updating `API_ERROR_CODES` and `HTTP_STATUS_FOR_CODE`.
3. **Protect routes** with `preHandler: api.authenticate`, then `requireTenant` and `requireProjectAccess(tx, tenant, projectId, "<permission>")` from [authz/access.ts](../../../apps/api/src/authz/access.ts). Non-members get `404`, not `403`, as on every project route.
4. **Rate-limit credential endpoints** with the per-route `config.rateLimit` pattern already used on sign-in and refresh.
5. **Keep tokens out of everything observable**: no token in a log line, event, URL, `AuthState`, or IPC payload. The Fastify logger already redacts `authorization`, `cookie`, `*.access_token`, `*.refresh_token`, `*.code_verifier`, `*.client_secret`, `*.token` (see `apps/api/src/app.ts`); extend that list if you add a new secret-bearing field.
6. **Desktop side**: the refresh token stays in Rust and in the DPAPI secret store under `REFRESH_SECRET_KEY` (`auth.refreshToken`); the access token is memory-only. Never return either across `window.conflux`.
7. **Realtime**: the gateway calls `sessions.isActive(claims.sessionId)` on connect and when a token is refreshed on an open connection (`apps/api/src/realtime/realtimeServer.ts`). Any new long-lived channel must do the same.
8. **Config**: new settings go through the zod schema in `packages/config/src/index.ts` and get a row in `docs/ops/env-reference.md`. Production-only rules (https issuer, `AUTH_SIGNING_JWK` set) live in the schema's `superRefine`.
9. **Test** (see Checklist), then audit and report.

## Project-specific conventions

- Passwords are never collected in CONFLUX; sign-in happens in the user's browser.
- `OIDC_REDIRECT_URI` stays `conflux://auth/callback`; the desktop rejects any other value.
- First sign-in needs a verified email (`email` scope); see `sessionService.ts`.
- Without `AUTH_SIGNING_JWK` the API generates a throw-away key per process: development only, and all instances must share one key in production.
- The integration harness ([harness.ts](../../../apps/api/src/testing/harness.ts)) provisions users through the real `SessionService` path and skips only the IdP leg; Keycloak has its own tests.
- Local IdP: Keycloak realm imported from `infra/compose/keycloak/`; test users are defined there.

## Examples

Illustrative: a new protected route follows the existing shape.

```ts
r.get("/projects/:projectId/thing", { preHandler: api.authenticate }, async (request, reply) => {
  const tenant = requireTenant(request);
  return withTenant(/* ... */ async (tx) => {
    const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "chat.read");
    return ok(request, reply, /* dto */);
  });
});
```

Real gate behaviour (`authRoutes.ts`): a missing or malformed `Authorization: Bearer` header throws `new ApiError("AUTH_REQUIRED")`; an inactive session throws `new ApiError("AUTH_EXPIRED")`.

## Checklist

- [ ] Every new protected route uses `api.authenticate` and a permission check; cross-org access returns 404.
- [ ] Integration test covers: no token, expired/revoked session, wrong org, wrong role, happy path (`*.int.test.ts`, `pnpm test:integration`).
- [ ] Refresh rotation and reuse-detection behaviour unchanged or explicitly re-tested.
- [ ] Rust tests updated in `domains/auth/tests.rs` (stub server in `domains/auth/testing.rs`); `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`.
- [ ] Backend E2E sign-in still passes (`signInThroughUi` / `signInProgrammatically` in `apps/desktop/tests/helpers/backend.ts`) with `CONFLUX_E2E_BACKEND=1`.
- [ ] No token/secret reachable from logs, events, URLs or IPC; logger redaction paths extended if needed.
- [ ] Env changes documented in `docs/ops/env-reference.md`.
- [ ] Security review done ([security-review](../security-review/SKILL.md)).

## Common pitfalls

- Treating JWT claims as authority. Roles and membership are always read from the database.
- Returning 403 for a project the caller cannot see (leaks existence); use the existing 404 behaviour.
- Logging the full request body of `/auth/sessions` or `/auth/sessions/refresh`.
- Adding a new realtime path that verifies the JWT but never checks `isActive`, so revoked sessions keep streaming.
- Pointing integration tests at a non-test database: `resetTestDatabase` refuses anything but `conflux_test`; never work around that guard.
- Assuming WorkOS is live: production IdP switch is documented in `docs/ops/workos-switch.md`; current status TODO: confirm.

## Handoff notes

Hand off to `security-auditor` for any change to token issuance, rotation, revocation, redirect handling or secret storage, and to `test-engineer` for missing negative-path tests. Use [handoff-writing](../handoff-writing/SKILL.md) and the [handoff template](../../handoff/HANDOFF_TEMPLATE.md); list every auth-relevant env var touched under Technical Decisions.
