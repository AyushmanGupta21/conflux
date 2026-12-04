// Lists bridge channels the renderer contract defines but the Rust core does not handle yet
// (and vice versa). Usage: node scripts/check-channel-parity.mjs [--strict]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const src = readFileSync(resolve(root, "../../packages/ipc/src/channels.ts"), "utf8");
const block = src.slice(src.indexOf("export const ipcChannels = {"));
const contract = new Set([...block.slice(0, block.indexOf("} as const")).matchAll(/^\s+"([^"]+)":\s*\{/gm)].map((m) => m[1]));
// The most recently built binary (dev or e2e build), so a stale one never reports false gaps.
const exe = ["src-tauri/target/debug", "src-tauri/target/e2e/debug"]
  .map((d) => resolve(root, d, "conflux_desktop.exe"))
  .filter((p) => existsSync(p))
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
if (!exe) throw new Error("No conflux_desktop.exe built yet: run cargo build or pnpm build:e2e.");
console.log(`binary: ${exe}`);
const rust = new Set(execFileSync(exe, ["--list-channels"], { encoding: "utf8" }).split(/\r?\n/).filter(Boolean));
const missing = [...contract].filter((c) => !rust.has(c)).sort();
const extra = [...rust].filter((c) => !contract.has(c)).sort();
console.log(`contract ${contract.size} · rust ${rust.size} · missing ${missing.length} · extra ${extra.length}`);
if (process.argv.includes("--list")) for (const c of missing) console.log(`  missing ${c}`);
for (const c of extra) console.log(`  extra   ${c}`);
if (process.argv.includes("--strict") && (missing.length || extra.length)) process.exit(1);
