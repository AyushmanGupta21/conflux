// Opens a folder in the running Tauri app through the bridge, then reloads so the UI restores it.
// Usage: node tests/helpers/tauriOpen.mjs <absolute folder>
import { chromium } from "@playwright/test";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith("devtools://"));
const res = await page.evaluate((p) => window.conflux.workspace.openFolder({ path: p }), process.argv[2]);
console.log(JSON.stringify(res).slice(0, 300));
await page.reload();
await page.waitForTimeout(3000);
process.exit(0);
