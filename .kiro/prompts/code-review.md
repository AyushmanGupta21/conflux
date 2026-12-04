# Prompt: Code review

Copy, fill the `<…>` fields, and send. Suggested agent: `code-reviewer`; add `security-auditor` when the change touches IPC, policy, filesystem, processes, secrets, auth, RLS, networking or changesets.

---

Review **<branch / commit range / list of files>** in CONFLUX.

**Purpose of the change:** <what it is meant to do; link to `.kiro/specs/<feature>/` if one exists>

Review the actual diff (`git diff <base>...<head>` or the files listed) — not a summary of it. Use [../skills/code-review/SKILL.md](../skills/code-review/SKILL.md) and judge against the steering in `.kiro/steering/`.

Check, in priority order:

1. **Correctness:** does it do what the purpose says? Edge cases, error paths (`IpcResult` handled, `ApiError` codes correct), races, ordering, idempotency, reconnect, restart.
2. **Security** ([../steering/security.md](../steering/security.md), [../skills/security-review/SKILL.md](../skills/security-review/SKILL.md)): validate → authorize → policy → approve → execute → audit → verify for every privileged path; `withTenant` + permission on every API query; untrusted content (model, tool, repo, teammate) never treated as instructions; no secrets in logs, events or idempotency records; no new renderer capabilities.
3. **End-to-end completeness:** every affected layer connected (UI → state → IPC/API → domain service → persistence → events → audit → tests). New channel present in `channels.ts`, Rust registry, policy, `confluxApi.ts`, contract test. New route registered in `server.ts` and `testing/harness.ts`. Migration has RLS.
4. **Contracts and conventions** ([../steering/api-conventions.md](../steering/api-conventions.md), [../steering/frontend-standards.md](../steering/frontend-standards.md)): envelope shape, naming, design-system use, all UI states, `data-testid`/`aria-*` preserved, accessibility and reduced motion.
5. **Tests** ([../steering/testing-standards.md](../steering/testing-standards.md)): do tests cover the behaviour and the negative paths? Are any tests skipped, loosened or deleted?
6. **Scope and hygiene:** unrelated changes, accidental lockfile edits, new dependencies without justification, leftover debug code.
7. **Performance** where relevant ([../steering/performance.md](../steering/performance.md)).

Output:

- Findings ordered by severity: **Blocker / Major / Minor / Nit**, each with `path:line`, what is wrong, why it matters, and a concrete fix.
- Explicitly list what you could not verify (e.g. tests not run, files not read).
- Do not report style preferences as defects; do not invent problems to fill the list. "No blocking issues found" is a valid result.
- Do not modify files unless I ask for fixes.
