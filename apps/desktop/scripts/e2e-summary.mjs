// Summarises a Playwright JSON report: totals plus one line per failing test.
// Usage: node scripts/e2e-summary.mjs <report.json>
import { readFileSync } from "node:fs";

const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
const strip = (s) => (s ?? "").replace(/\x1b\[[0-9;]*m/g, "");
for (const e of report.errors ?? []) console.log("COLLECTION ERROR:", strip(e.message).split("\n")[0]);
const s = report.stats;
console.log(`passed ${s.expected} · failed ${s.unexpected} · flaky ${s.flaky} · skipped ${s.skipped} · ${(s.duration / 60000).toFixed(1)} min`);
const walk = (suite, file) => {
  for (const spec of suite.specs ?? []) {
    for (const t of spec.tests) {
      if (t.status !== "unexpected") continue;
      const msg = strip(t.results.at(-1)?.error?.message).split("\n").find((l) => l.trim()) ?? "";
      console.log(`✘ ${suite.file ?? file} › ${spec.title.slice(0, 80)}\n    ${msg.slice(0, 220)}`);
    }
  }
  for (const child of suite.suites ?? []) walk(child, suite.file ?? file);
};
for (const suite of report.suites ?? []) walk(suite, suite.file);
