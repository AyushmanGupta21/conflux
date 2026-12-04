// Sends key presses to the running Tauri app and screenshots it.
// Usage: node tests/helpers/tauriKeys.mjs <out.png> <key> [<key> ...]   (keys: Playwright names; "type:text" types text)
import { chromium } from "@playwright/test";
const [out, ...keys] = process.argv.slice(2);
const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith("devtools://"));
await page.bringToFront();
for (const k of keys) {
  if (k.startsWith("type:")) await page.keyboard.type(k.slice(5), { delay: 20 });
  else if (k.startsWith("click:")) await page.click(k.slice(6));
  else await page.keyboard.press(k);
  await page.waitForTimeout(250);
}
await page.waitForTimeout(800);
await page.screenshot({ path: out });
console.log(`saved ${out}`);
process.exit(0);
