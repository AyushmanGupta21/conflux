// Screenshots the running Tauri app through WebView2's DevTools port.
// Start the app with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222.
// Usage: node tests/helpers/tauriShot.mjs <out.png> [--eval "<js>"] [--wait <ms>]
import { chromium } from "@playwright/test";

const args = process.argv.slice(2);
const out = args[0] ?? "shot.png";
const evalIdx = args.indexOf("--eval");
const waitIdx = args.indexOf("--wait");
const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith("devtools://"));
if (!page) throw new Error("no app page");
const errors = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
if (evalIdx >= 0) console.log(JSON.stringify(await page.evaluate(args[evalIdx + 1])));
await page.waitForTimeout(waitIdx >= 0 ? Number(args[waitIdx + 1]) : 500);
await page.screenshot({ path: out });
console.log(`saved ${out} (${page.url()})`);
if (errors.length) console.log("console errors:\n" + errors.slice(0, 20).join("\n"));
process.exit(0); // disconnect only: never close the app
