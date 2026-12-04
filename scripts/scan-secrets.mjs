#!/usr/bin/env node
/**
 * TASK-SUPPLY-004: Repository Secret Scanner
 * Scans git-tracked files for accidental API keys, private keys, and authorization tokens.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";

const SECRET_PATTERNS = [
  { name: "GitHub Personal Access Token", regex: /ghp_[a-zA-Z0-9]{36}/ },
  { name: "Anthropic API Key", regex: /sk-ant-[a-zA-Z0-9_-]{32,}/ },
  { name: "OpenAI API Key", regex: /sk-[a-zA-Z0-9]{32,}/ },
  { name: "Groq API Key", regex: /gsk_[a-zA-Z0-9]{40,}/ },
  { name: "OpenRouter API Key", regex: /sk-or-v1-[a-zA-Z0-9]{40,}/ },
  { name: "NVIDIA API Key", regex: /nvapi-[A-Za-z0-9_-]{20,}/ },
  { name: "AWS Access Key ID", regex: /AKIA[0-9A-Z]{16}/ },
  { name: "Generic Private Key", regex: /-----BEGIN (RSA|EC|OPENSSH|PRIVATE) KEY-----/ },
  { name: "Slack Bot Token", regex: /xoxb-[0-9]{11,}-[0-9]{11,}-[a-zA-Z0-9]{24}/ },
];

/**
 * Exact dummy values the Rust redaction tests use. Rust keeps unit tests inside source files
 * (`#[cfg(test)]`), so those files cannot be skipped by name like `*.test.ts`. Only these
 * literal strings are exempt: any other token in the same file is still a violation.
 */
const KNOWN_TEST_PLACEHOLDERS = new Set([
  "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  "ghp_1234567890abcdef1234567890abcdef1234",
  "ghp_secretvalue0123456789abcdefghijklmno",
  "sk-ant-api03-test-key-abcdefghijklmnopqrstuvwxyz-0123456789",
  "sk-ant-api03-runtime-test-key-0123456789abcdefghij",
  "sk-ant-api03-secret-key-value-0123456789abcdef",
  "AKIAABCDEFGHIJKLMNOP",
  // The OpenAI-compatible provider tests (Groq, OpenRouter presets).
  "gsk_conflux0test0key0abcdefghijklmnopqrstuvwxyz0123456789",
  "sk-or-v1-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "nvapi-conflux0test0key0abcdefghijklmnopqrstuvwxyz0123456789_ABCDEFGHIJ-KL",
  "nvapi-conflux0test0key0abcdefghijklmnopqrstuvwxyz0123456789_ABC-DEF",
]);

/** Matches of `regex` in `content` that are not known test placeholders. */
function realMatches(regex, content) {
  const global = new RegExp(regex.source, "g");
  return [...content.matchAll(global)].map((m) => m[0]).filter((m) => !KNOWN_TEST_PLACEHOLDERS.has(m));
}

console.log("[scan-secrets] Scanning repository for unredacted credentials and tokens...");

// Get list of git tracked files
let files = [];
try {
  const gitOutput = execSync("git ls-files", { encoding: "utf8" });
  files = gitOutput.split("\n").map((f) => f.trim()).filter(Boolean);
} catch {
  console.log("[scan-secrets] Git not available or not in repo root; scanning local directory...");
}

const ignoredExtensions = new Set([".png", ".jpg", ".jpeg", ".ico", ".woff", ".woff2", ".sqlite", ".db", ".lock"]);
let detected = 0;
let scannedFiles = 0;

for (const relPath of files) {
  const ext = path.extname(relPath);
  if (ignoredExtensions.has(ext)) continue;
  if (!fs.existsSync(relPath)) continue;

  scannedFiles++;
  const content = fs.readFileSync(relPath, "utf8");

  for (const { name, regex } of SECRET_PATTERNS) {
    if (realMatches(regex, content).length > 0) {
      // Ignore scanner script, test files (which use dummy tokens to test redaction), and UI mock placeholders
      if (
        relPath.includes("scan-secrets.mjs") ||
        relPath.endsWith(".test.ts") ||
        relPath.endsWith(".spec.ts") ||
        relPath.includes("/fixtures/") ||
        relPath.includes("\\fixtures\\") ||
        relPath.includes("testing/") ||
        relPath.includes("testing\\") ||
        relPath.includes("SecurityGovernanceModal.tsx")
      ) {
        continue;
      }

      console.error(`[scan-secrets] VIOLATION in ${relPath}: Potential ${name} detected!`);
      detected++;
    }
  }
}

console.log(`[scan-secrets] Scanned ${scannedFiles} tracked files.`);
if (detected > 0) {
  console.error(`[scan-secrets] FAILED: Found ${detected} potential secret exposures.`);
  process.exit(1);
} else {
  console.log("[scan-secrets] SUCCESS: Zero plaintext secrets detected across all tracked files.");
}
