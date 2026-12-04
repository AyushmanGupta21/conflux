// Diagnoses terminal plumbing: creates a session via the bridge, writes a command, collects output.
import { chromium } from "@playwright/test";
const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
const page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith("devtools://"));
const result = await page.evaluate(async () => {
  const ws = (await window.conflux.workspace.getActive()).data.workspace;
  const out = [];
  const events = window.conflux.events ?? window.conflux.app;
  const off = (window.conflux.events?.onTerminalData ?? window.conflux.terminal?.onData)?.((p) => out.push(p.data));
  const shells = await window.conflux.terminal.listShells({ workspaceId: ws.workspaceId });
  const created = await window.conflux.terminal.create({ workspaceId: ws.workspaceId, cols: 100, rows: 30 });
  if (!created.ok) return { shells, created };
  const id = created.data.session?.id ?? created.data.id;
  await new Promise((r) => setTimeout(r, 2500));
  await window.conflux.terminal.write({ workspaceId: ws.workspaceId, sessionId: id, data: "echo PROBE-OK\r" });
  await new Promise((r) => setTimeout(r, 2500));
  off?.();
  await window.conflux.terminal.dispose({ workspaceId: ws.workspaceId, sessionId: id });
  return { shells: shells.ok ? shells.data : shells, created: created.ok, chunks: out.length, text: out.join("").slice(-600) };
});
console.log(JSON.stringify(result, null, 1).slice(0, 2500));
process.exit(0);
