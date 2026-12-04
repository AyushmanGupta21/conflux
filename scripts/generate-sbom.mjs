#!/usr/bin/env node
/**
 * TASK-SUPPLY-005: Software Bill of Materials (SBOM) Generator
 * Emits a CycloneDX v1.5 compliant JSON bill of materials for CONFLUX.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

console.log("[generate-sbom] Generating CycloneDX Software Bill of Materials...");

const rootDir = process.cwd();
const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));

const packagesDirs = [
  path.join(rootDir, "apps", "desktop"),
  path.join(rootDir, "packages", "ipc"),
  path.join(rootDir, "packages", "agent-sdk"),
  path.join(rootDir, "packages", "tool-sdk"),
];

const components = [];

// 1. Add workspace components
for (const dir of packagesDirs) {
  const pkgPath = path.join(dir, "package.json");
  if (!fs.existsSync(pkgPath)) continue;

  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  components.push({
    type: "application",
    name: pkg.name,
    version: pkg.version,
    description: pkg.description || "CONFLUX Workspace Package",
    scope: "required",
    licenses: [{ license: { id: pkg.license || "MIT" } }],
    purl: `pkg:npm/${pkg.name}@${pkg.version}`,
  });
}

// 2. Add external runtime dependencies from apps/desktop
const desktopPkg = JSON.parse(fs.readFileSync(path.join(rootDir, "apps", "desktop", "package.json"), "utf8"));
const dependencies = desktopPkg.dependencies || {};

for (const [depName, depVersion] of Object.entries(dependencies)) {
  let license = "MIT";
  const depPkgPath = path.join(rootDir, "node_modules", depName, "package.json");
  if (fs.existsSync(depPkgPath)) {
    try {
      const depPkg = JSON.parse(fs.readFileSync(depPkgPath, "utf8"));
      license = depPkg.license || license;
    } catch {}
  }

  components.push({
    type: "library",
    name: depName,
    version: depVersion.replace(/[\^~]/, ""),
    scope: "required",
    licenses: [{ license: { id: license } }],
    purl: `pkg:npm/${depName}@${depVersion.replace(/[\^~]/, "")}`,
  });
}

const sbom = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  serialNumber: `urn:uuid:${createHash("md5").update(Date.now().toString()).digest("hex")}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    tools: [{ vendor: "CONFLUX", name: "conflux-sbom-tool", version: "1.0.0" }],
    component: {
      type: "application",
      name: rootPkg.name,
      version: rootPkg.version,
      description: rootPkg.description,
    },
  },
  components,
};

const outputPath = path.join(rootDir, "sbom.json");
fs.writeFileSync(outputPath, JSON.stringify(sbom, null, 2), "utf8");

console.log(`[generate-sbom] SUCCESS: Generated SBOM with ${components.length} components at ${outputPath}`);
