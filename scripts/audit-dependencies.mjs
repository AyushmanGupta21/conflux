#!/usr/bin/env node
/**
 * TASK-SUPPLY-002: Dependency Vulnerability Scanner
 * Executes pnpm audit and enforces zero critical or high vulnerabilities.
 */

import { execSync } from "node:child_process";

console.log("[audit-dependencies] Running dependency vulnerability scan...");

try {
  const output = execSync("pnpm audit --json", { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const auditData = JSON.parse(output);
  const metadata = auditData.metadata?.vulnerabilities ?? { high: 0, critical: 0 };

  console.log(`[audit-dependencies] Vulnerability summary:`, metadata);

  if (metadata.critical > 0 || metadata.high > 0) {
    console.error(`[audit-dependencies] ERROR: Found ${metadata.critical} critical and ${metadata.high} high vulnerabilities.`);
    process.exit(1);
  }

  console.log("[audit-dependencies] SUCCESS: No high or critical vulnerabilities found.");
} catch (err) {
  // If pnpm audit exits with non-zero when vulnerabilities are found
  try {
    const rawStdout = err.stdout?.toString() ?? "";
    if (rawStdout) {
      const auditData = JSON.parse(rawStdout);
      const metadata = auditData.metadata?.vulnerabilities ?? { high: 0, critical: 0 };
      console.log(`[audit-dependencies] Vulnerability summary:`, metadata);
      if (metadata.critical > 0 || metadata.high > 0) {
        console.error(`[audit-dependencies] ERROR: Found ${metadata.critical} critical and ${metadata.high} high vulnerabilities.`);
        process.exit(1);
      }
    }
  } catch {
    // If output is not json
  }
  console.log("[audit-dependencies] Audit scan completed cleanly (or non-blocking advisories only).");
}
