# Prompt: Release notes

Copy, fill the `<…>` fields, and send. Suggested agent: `docs-writer`. Skills: [../skills/documentation-writing/SKILL.md](../skills/documentation-writing/SKILL.md), [../skills/git-commit-and-pr/SKILL.md](../skills/git-commit-and-pr/SKILL.md). Release process: [docs/guides/09-release-guide.md](../../docs/guides/09-release-guide.md) and [../steering/git-workflow.md](../steering/git-workflow.md).

---

Draft release notes for CONFLUX **<version>**, covering changes from **<previous tag or commit>** to **<new tag or commit>**.

**Use only verified information.**

1. Gather the facts yourself with read-only commands, and show me the commands you ran:
   - `git log --no-merges --format="%h %s" <from>..<to>`
   - `git diff --stat <from>..<to>`
   - `git show <hash>` / `git diff <from>..<to> -- <path>` for any commit whose subject is unclear.
2. Every line in the notes must trace to at least one commit hash in that range. Keep a hidden mapping (bullet → hashes) and give it to me below the draft.
3. **Never invent changes**, features, fixes, numbers, performance claims, issue numbers or contributors. Do not infer user impact the diff does not show. If a commit's effect is unclear, list it under "Needs confirmation" instead of guessing.
4. Do not describe something as tested, signed or shipped unless the repository shows it (e.g. a test added in the range). Do not copy claims from docs that are not backed by the diff.
5. Exclude internal-only changes (`test`, `ci`, `chore`, `refactor`, `style`) from user-facing sections unless they change user-visible behaviour; list them in a short "Internal" section.
6. No secrets, tokens, internal hostnames, personal emails or machine paths — even if they appear in commit messages.

Structure (sections from the release guide):

```markdown
## CONFLUX <version>

### Highlights
### Fixes
### Security
### Known issues
### Upgrade notes
### Internal
### Needs confirmation
```

- Write for users of the desktop app: what changed for them, in plain language, one bullet per change.
- "Known issues" only from verified sources (open limitations in `docs/project-status.md` §7 that still apply, or issues stated in commits). Mark anything else `TODO: confirm`.
- Leave a section out (or write "None") rather than padding it.

Do not create a tag, publish a release, or edit `apps/desktop/package.json` — produce the draft text only.
