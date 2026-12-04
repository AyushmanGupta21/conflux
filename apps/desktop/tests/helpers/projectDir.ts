import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trackTempDir } from "./tempCleanup";

// Module-level tracking is safe because playwright.config.ts runs with
// workers: 1 — each test's afterEach cleanup completes before the next
// test's beforeEach reset runs.
let projectDirs: string[] = [];

export function resetProjectDirs(): void {
  projectDirs = [];
}

export async function createProjectDir(): Promise<string> {
  const dir = trackTempDir(await mkdtemp(join(tmpdir(), "conflux-e2e-project-")));
  projectDirs.push(dir);
  return dir;
}

export async function cleanupProjectDirs(): Promise<void> {
  await Promise.all(projectDirs.map((dir) => rm(dir, { recursive: true, force: true })));
}
