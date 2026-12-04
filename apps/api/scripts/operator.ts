/**
 * Operator CLI (launch-checklist.md C9). Dry run by default; `--apply` writes the change and
 * its audit record in one transaction. No HTTP surface: whoever runs it needs the database URLs.
 *
 *   cd apps/api   (in production: $DC exec api node --import tsx scripts/operator.ts …)
 *
 *   npx tsx scripts/operator.ts link-identity --user <usr_…|email> --issuer <url> --subject <sub>
 *       [--email <email>] [--relink] --operator <who> --reason "<why>" [--apply]
 *   npx tsx scripts/operator.ts force-handoff --run <run_…> [--note "<handoff note>"]
 *       --operator <who> --reason "<why>" [--apply]
 *
 * Connections (the same roles the API uses):
 *   DATABASE_URL         conflux_app: identity changes; the handoff, in the run's tenant scope (RLS).
 *   WORKER_DATABASE_URL  conflux_worker: finds a running run's organization (as the stale-run
 *                        sweeper does). Falls back to DATABASE_URL.
 */
import { createDb } from "@conflux/db";
import { forceHandoff, linkIdentity, OperatorError, type OperatorContext } from "../src/admin/operatorTools";

const FLAGS = new Set(["apply", "relink"]);
const VALUES = new Set(["user", "issuer", "subject", "email", "run", "note", "operator", "reason"]);

function parse(argv: string[]): { command: string | undefined; values: Map<string, string>; flags: Set<string> } {
  const [command, ...rest] = argv;
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    const name = arg.startsWith("--") ? arg.slice(2) : "";
    if (FLAGS.has(name)) flags.add(name);
    else if (VALUES.has(name) && rest[i + 1] !== undefined && !rest[i + 1]!.startsWith("--")) values.set(name, rest[(i += 1)]!);
    else throw new OperatorError(`Unexpected argument: ${arg}`);
  }
  return { command, values, flags };
}

function required(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (!value) throw new OperatorError(`--${name} is required`);
  return value;
}

function env(name: string, fallback?: string): string {
  const value = process.env[name] || fallback;
  if (!value) throw new OperatorError(`${name} is not set`);
  return value;
}

async function main(): Promise<number> {
  const { command, values, flags } = parse(process.argv.slice(2));
  if (command !== "link-identity" && command !== "force-handoff") {
    console.error("usage: operator.ts link-identity|force-handoff … --operator <who> --reason <why> [--apply]  (see the header of this file)");
    return 2;
  }
  const ctx: OperatorContext = { operator: required(values, "operator"), reason: required(values, "reason"), apply: flags.has("apply") };
  const app = createDb(env("DATABASE_URL"), { max: 1 });
  const worker = createDb(env("WORKER_DATABASE_URL", process.env["DATABASE_URL"]), { max: 1 });
  try {
    const result =
      command === "link-identity"
        ? await linkIdentity(
            app.db,
            {
              user: required(values, "user"),
              issuer: required(values, "issuer"),
              subject: required(values, "subject"),
              email: values.get("email"),
              relink: flags.has("relink"),
            },
            ctx,
          )
        : await forceHandoff(worker.db, app.db, { runId: required(values, "run"), note: values.get("note") }, ctx);
    console.log(JSON.stringify(result, null, 2));
    console.log(result.applied ? "\nApplied, and recorded in audit_logs." : "\nDry run: nothing was written. Re-run with --apply to make this change.");
    return 0;
  } finally {
    await app.close();
    await worker.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof OperatorError ? `error: ${error.message}` : error);
    process.exit(error instanceof OperatorError ? 2 : 1);
  },
);
