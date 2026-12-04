import { rmSync } from "node:fs";

/**
 * Backstop for E2E temp folders. Specs remove their folders on close, but a test that fails
 * before closing, or a WebView2 process that still holds a file when the in-test `rm` gives up,
 * leaves a 20-40 MB profile behind in %TEMP% for every run. Every folder created through the
 * helpers is recorded here and removed (best effort) when the test worker exits.
 */
const created = new Set<string>();

process.once("exit", () => {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // still locked: nothing more to do from an exit hook
    }
  }
});

export function trackTempDir(dir: string): string {
  created.add(dir);
  return dir;
}
