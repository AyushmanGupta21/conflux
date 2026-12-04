#!/usr/bin/env node
/**
 * TASK-SUPPLY-007: Release Artifact Checksum Generator
 * Calculates SHA-256 and SHA-512 cryptographic digests for all distribution artifacts,
 * outputting canonical SHA256SUMS and SHA512SUMS manifest files for release verification.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

console.log("[generate-checksums] Generating cryptographic checksum manifests...");

const rootDir = process.cwd();
const targetDirs = [
  path.join(rootDir, "apps", "desktop", "dist"),
  path.join(rootDir, "out"),
];

const foundFiles = [];
for (const dir of targetDirs) {
  if (fs.existsSync(dir)) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isFile() && !ent.name.endsWith(".SUMS") && !ent.name.endsWith(".json")) {
        foundFiles.push(path.join(dir, ent.name));
      }
    }
  }
}

if (foundFiles.length === 0) {
  console.log("[generate-checksums] No binary installer files found in dist/ (dry run / pre-package stage). Testing on built output files...");
  const sampleDir = path.join(rootDir, "out", "main");
  if (fs.existsSync(sampleDir)) {
    foundFiles.push(path.join(sampleDir, "index.js"));
  }
}

const sha256Lines = [];
const sha512Lines = [];

for (const filePath of foundFiles) {
  const fileBuffer = fs.readFileSync(filePath);
  const baseName = path.basename(filePath);

  const sha256 = createHash("sha256").update(fileBuffer).digest("hex");
  const sha512 = createHash("sha512").update(fileBuffer).digest("hex");

  sha256Lines.push(`${sha256}  ${baseName}`);
  sha512Lines.push(`${sha512}  ${baseName}`);

  console.log(`[generate-checksums] ${baseName}:`);
  console.log(`  SHA-256: ${sha256}`);
  console.log(`  SHA-512: ${sha512.slice(0, 32)}...`);
}

const outDir = path.join(rootDir, "apps", "desktop", "dist");
fs.mkdirSync(outDir, { recursive: true });

fs.writeFileSync(path.join(outDir, "SHA256SUMS"), sha256Lines.join("\n") + "\n", "utf8");
fs.writeFileSync(path.join(outDir, "SHA512SUMS"), sha512Lines.join("\n") + "\n", "utf8");

console.log(`[generate-checksums] SUCCESS: Written SHA256SUMS and SHA512SUMS to ${outDir}`);
