import { sql, type SQL } from "drizzle-orm";
import type { Tx } from "@conflux/db";

/**
 * Changesets between devices (docs/plans/multi-device-agents.md, slice 7): the rules both the
 * API and the desktop rely on, kept free of routes so `work.ts` and the routes share them.
 *
 * - **Paths**: project-relative, and never somewhere a write could hurt the receiving
 *   device: no `.git` / `.conflux` (or their 8.3 short names), no `:` (drive letters, NTFS
 *   streams), no Windows reserved names, no trailing dot or space, no control characters.
 * - **Executable files** (`exec_sensitive`): files whose content can run code on the
 *   receiving device (scripts, package manifests and lockfiles, build files, CI and editor
 *   tasks). The server computes the flag so every device agrees; applying such a file needs a
 *   person's approval there.
 * - **Obvious secrets**: the device withholds sensitive files and content with secrets
 *   before uploading. The server refuses what still gets through: sensitive file names and
 *   well-known credential formats.
 * - **Retention**: file contents are dropped 30 days after the work item (or the lone task)
 *   is done or cancelled; the metadata row stays. Evaluated lazily inside the tenant's own
 *   transactions (no cross-tenant sweeper, as for claims and stale runs).
 */
export const MAX_CHANGESET_FILES = 50;
export const MAX_CHANGESET_TEXT_BYTES = 512 * 1024;
export const MAX_CHANGESET_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_CHANGESET_WITHHELD = 100;
export const MAX_CHANGESET_BODY_BYTES = 3 * 1024 * 1024;
/** How long after its run completed a device may still upload (a retry after a lost response or a crash). */
export const CHANGESET_UPLOAD_GRACE_MS = 24 * 60 * 60 * 1000;
export const CHANGESET_RETENTION_DAYS = 30;
/** Most changesets offered in one work context. */
export const MAX_WORK_CHANGESETS = 20;

export const WITHHELD_REASONS = ["sensitive", "secret", "local_path", "too_large", "binary", "limit", "ignored", "other"] as const;

// ---------------------------------------------------------------- paths

const WINDOWS_RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
const FORBIDDEN_DIRS = new Set([".git", ".conflux"]);
/** 8.3 short names Windows may give `.git` / `.conflux` (`GIT~1`, `CONFLU~1`). */
const SHORT_NAME_ALIAS = /^(git|conflu)~\d+$/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const WINDOWS_INVALID = /[<>"|?*]/;

/**
 * Why `path` (already normalised by the claim path rule: forward slashes, no leading `./`,
 * not absolute, no `..` or empty segment) must not be written on a teammate's device, or
 * null when it is fine.
 */
export function changesetPathProblem(path: string): string | null {
  if (CONTROL.test(path)) return "must not contain control characters";
  if (path.includes(":")) return "must not contain ':'";
  if (WINDOWS_INVALID.test(path)) return "must not contain < > \" | ? *";
  for (const segment of path.split("/")) {
    const lower = segment.toLowerCase();
    if (FORBIDDEN_DIRS.has(lower) || SHORT_NAME_ALIAS.test(segment)) return "must not be inside .git or .conflux";
    if (/[. ]$/.test(segment)) return "no segment may end with a dot or a space";
    if (WINDOWS_RESERVED.test(segment)) return `'${segment}' is a reserved name on Windows`;
  }
  return null;
}

/** File names the device never uploads (`context::authorizer::is_sensitive_file`). */
const SENSITIVE_NAMES = [/^\.env(\..+)?$/i, /^id_rsa(\..+)?$/i, /\.pem$/i, /\.key$/i, /^credentials(\..+)?$/i, /^secrets?(\..+)?$/i];

export function isSensitiveFileName(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return SENSITIVE_NAMES.some((r) => r.test(base));
}

// ---------------------------------------------------------------- executable files

const EXEC_DIRS = new Set([".vscode", ".github", ".husky", ".devcontainer"]);
const EXEC_NAMES = new Set([
  "package.json",
  // lockfiles
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "pipfile.lock",
  "gemfile.lock",
  "composer.lock",
  // build files
  "makefile",
  "gnumakefile",
  "dockerfile",
  "build.rs",
]);
const EXEC_EXTENSIONS = /\.(sh|bash|zsh|ps1|psm1|bat|cmd)$/i;

/**
 * True when applying this file on another device could make code run there: anything under
 * `.vscode/`, `.github/`, `.husky/`, `.devcontainer/` (at any depth), `package.json`,
 * lockfiles, `Makefile`, `Dockerfile` (and `Dockerfile.*`), `build.rs`, shell and Windows
 * scripts, and `*.config.*` files (vite.config.ts, eslint.config.js, …). Case-insensitive.
 */
export function isExecSensitive(path: string): boolean {
  const segments = path.split("/");
  if (segments.slice(0, -1).some((s) => EXEC_DIRS.has(s.toLowerCase()))) return true;
  const base = (segments.at(-1) ?? "").toLowerCase();
  if (EXEC_NAMES.has(base)) return true;
  if (base.startsWith("dockerfile.") || base.endsWith(".dockerfile")) return true;
  if (EXEC_EXTENSIONS.test(base)) return true;
  // `*.config.*`: something, then `.config.`, then an extension.
  const at = base.indexOf(".config.");
  return at > 0 && at + ".config.".length < base.length;
}

// ---------------------------------------------------------------- secrets

/** Well-known credential formats (scripts/scan-secrets.mjs, plus a few more providers). */
const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: "private key", regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/ },
  { name: "AWS access key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "GitHub token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { name: "Anthropic API key", regex: /\bsk-ant-[A-Za-z0-9_-]{32,}/ },
  { name: "OpenRouter API key", regex: /\bsk-or-v1-[A-Za-z0-9]{40,}/ },
  { name: "OpenAI API key", regex: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/ },
  { name: "Groq API key", regex: /\bgsk_[A-Za-z0-9]{40,}/ },
  { name: "Slack token", regex: /\bxox[abposr]-[0-9A-Za-z-]{20,}/ },
  { name: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Stripe secret key", regex: /\b[sr]k_live_[0-9A-Za-z]{20,}/ },
];

/** The kind of credential found in `text`, or null. Never returns the match itself. */
export function secretKind(text: string): string | null {
  for (const { name, regex } of SECRET_PATTERNS) if (regex.test(text)) return name;
  return null;
}

// ---------------------------------------------------------------- retention

/**
 * SQL: the changeset row `alias` is past retention (its work item, or its own task when it
 * has none, was done or cancelled more than 30 days ago). `alias` is a code literal.
 */
export function retentionDue(alias: string): SQL {
  return sql.raw(
    `EXISTS (SELECT 1 FROM tasks w WHERE w.id = coalesce(${alias}.work_task_id, ${alias}.task_id) AND w.status IN ('done', 'cancelled') ` +
      `AND coalesce(w.completed_at, w.updated_at) + interval '${CHANGESET_RETENTION_DAYS} days' <= now())`,
  );
}

/**
 * Drops the file contents of this project's changesets that are past retention and marks
 * them expired (`expires_at`). Runs inside the caller's tenant transaction; bounded per call.
 */
export async function purgeExpiredChangesets(tx: Tx, projectId: string): Promise<number> {
  const result = await tx.execute(sql`
    WITH due AS (
      SELECT c.id, coalesce(w.completed_at, w.updated_at) + make_interval(days => ${CHANGESET_RETENTION_DAYS}) AS expires_at
      FROM run_changesets c
      JOIN tasks w ON w.id = coalesce(c.work_task_id, c.task_id)
      WHERE c.project_id = ${projectId} AND c.expires_at IS NULL AND w.status IN ('done', 'cancelled')
        AND coalesce(w.completed_at, w.updated_at) + make_interval(days => ${CHANGESET_RETENTION_DAYS}) <= now()
      ORDER BY c.created_at
      LIMIT 200
    ), marked AS (
      UPDATE run_changesets c SET expires_at = due.expires_at FROM due WHERE c.id = due.id RETURNING c.id
    )
    DELETE FROM run_changeset_files f USING marked WHERE f.changeset_id = marked.id`);
  return result.rowCount ?? 0;
}
