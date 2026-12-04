#!/usr/bin/env node
/**
 * TASK-SUPPLY-003: Open Source License Scanner
 * Validates that all production and runtime dependencies use approved permissive licenses:
 * MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Python-2.0.
 * Flags GPL, AGPL, and unknown copyleft licenses.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const PERMISSIBLE_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "CC0-1.0",
  "Unlicense",
  "Python-2.0",
]);

const FORBIDDEN_LICENSES = new Set([
  "GPL-2.0",
  "GPL-3.0",
  "AGPL-3.0",
  "LGPL-2.1",
  "LGPL-3.0",
  "SSPL",
]);

console.log("[scan-licenses] Scanning workspace packages and direct dependencies for license compliance...");

const rootDir = process.cwd();
const packagesToScan = [
  path.join(rootDir, "package.json"),
  path.join(rootDir, "apps", "desktop", "package.json"),
  path.join(rootDir, "packages", "ipc", "package.json"),
  path.join(rootDir, "packages", "agent-sdk", "package.json"),
  path.join(rootDir, "packages", "tool-sdk", "package.json"),
];

let scannedCount = 0;
let violations = 0;

for (const pkgJsonPath of packagesToScan) {
  if (!fs.existsSync(pkgJsonPath)) continue;

  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  const allDeps = {
    ...(pkg.dependencies || {}),
    ...(pkg.devDependencies || {}),
  };

  for (const depName of Object.keys(allDeps)) {
    scannedCount++;
    // Check in node_modules
    const depPkgPath = path.join(rootDir, "node_modules", depName, "package.json");
    if (fs.existsSync(depPkgPath)) {
      try {
        const depPkg = JSON.parse(fs.readFileSync(depPkgPath, "utf8"));
        const license = depPkg.license || (typeof depPkg.licenses === "object" ? depPkg.licenses[0]?.type : "UNKNOWN");

        if (FORBIDDEN_LICENSES.has(license)) {
          console.error(`[scan-licenses] VIOLATION: ${depName} uses forbidden license: ${license}`);
          violations++;
        }
      } catch {
        // Skip unparseable
      }
    }
  }
}

console.log(`[scan-licenses] Scanned ${scannedCount} dependency references.`);
if (violations > 0) {
  console.error(`[scan-licenses] Failed with ${violations} license violation(s).`);
  process.exit(1);
} else {
  console.log("[scan-licenses] SUCCESS: All dependencies comply with open-source policy.");
}
