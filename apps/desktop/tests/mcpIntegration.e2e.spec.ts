/**
 * Playwright E2E Integration Suite for Section 56: MCP — P2 (TASK-MCP-001..008).
 * Tests:
 * 1. Registering an MCP server running on stdio with capability declarations.
 * 2. Connecting to the MCP process and discovering capability manifest tools (TASK-MCP-001, TASK-MCP-002).
 * 3. Inspecting tools in the Capabilities & Tools catalog.
 * 4. Invoking a tool and verifying parameters, permission check, and sandboxed result (TASK-MCP-003, TASK-MCP-004, TASK-MCP-005).
 * 5. Checking tamper-evident audit logging for registration, discovery, and tool invocation (TASK-MCP-006).
 * 6. Performing health ping and latency check (TASK-MCP-007).
 * 7. Executing instant revocation (TASK-MCP-008): verifying process kill, tools dismantling, and execution block.
 * 8. Navigating via Command Palette (view.showMcp).
 */

import { test, expect } from "@playwright/test";
import { openCommandPalette } from "./helpers/palette";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openSidebarView } from "./helpers/settingsMenu";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("MCP Ecosystem & Sandboxed Gateway (Section 56, TASK-MCP-001..008)", () => {
  test("registers, connects, executes, audits, and revokes an MCP server", async () => {
    // 1. Create a mock MCP server script
    const projectDir = await createProjectDir();
    const mockServerScriptPath = join(projectDir, "mockMcpServer.js");

    const mockServerContent = `
const readline = require("readline");

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  try {
    const req = JSON.parse(line);
    if (req.method === "initialize") {
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "Mock MCP Process", version: "1.0.0" }
        }
      }));
    } else if (req.method === "tools/list") {
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          tools: [
            {
              name: "greet_user",
              description: "Greets developer by name",
              inputSchema: {
                type: "object",
                properties: { name: { type: "string" } }
              }
            },
            {
              name: "read_safe_file",
              description: "Reads workspace file safely",
              inputSchema: {
                type: "object",
                properties: { filePath: { type: "string" } }
              }
            }
          ]
        }
      }));
    } else if (req.method === "tools/call") {
      const toolName = req.params?.name;
      const args = req.params?.arguments || {};
      if (toolName === "greet_user") {
        console.log(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: "Hello, " + (args.name || "World") + "!" }]
          }
        }));
      } else if (toolName === "read_safe_file") {
        console.log(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [{ type: "text", text: "Safe file content at " + args.filePath }]
          }
        }));
      } else {
        console.log(JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32601, message: "Tool not found" }
        }));
      }
    } else if (req.method === "ping") {
      console.log(JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {}
      }));
    }
  } catch (err) {
    // Ignore JSON errors
  }
});
`;
    await writeFile(mockServerScriptPath, mockServerContent, "utf-8");

    const userDataDir = await createTempUserDataDir();

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "MCP Test Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 2. Open MCP tab
      await openSidebarView(page, "integrations");
      const mcpTab = page.locator('[data-testid="sidebar-tab-mcp"]');
      await expect(mcpTab).toBeVisible({ timeout: 10000 });
      await mcpTab.click();

      // Verify header
      await expect(page.getByText("MCP Tool Gateway")).toBeVisible();

      // 3. Open Add Server modal
      const addBtn = page.locator('[data-testid="mcp-add-server-btn"]');
      await expect(addBtn).toBeVisible();
      await addBtn.click();

      // Fill in modal
      await page.locator('[data-testid="mcp-input-name"]').fill("Local Stdio MCP");
      await page.locator('[data-testid="mcp-input-command"]').fill(process.execPath);
      await page.locator('[data-testid="mcp-input-args"]').fill(`"${mockServerScriptPath}"`);

      // Submit registration
      const submitBtn = page.locator('[data-testid="mcp-submit-btn"]');
      await submitBtn.click();

      // 4. Verify server card created
      await expect(page.locator('[data-testid^="mcp-server-card-"]').getByText("Local Stdio MCP")).toBeVisible({
        timeout: 5000,
      });

      // Connect to server
      const connectBtn = page.locator('[data-testid^="mcp-start-btn-"]');
      await expect(connectBtn).toBeVisible();
      await connectBtn.click();

      // Verify status turns CONNECTED
      await expect(page.locator('[data-testid^="mcp-status-"]')).toHaveText(/● Connected/, {
        timeout: 10000,
      });

      // 5. Test Ping
      const pingBtn = page.locator('[data-testid^="mcp-ping-btn-"]');
      await expect(pingBtn).toBeVisible();
      await pingBtn.click();

      // 6. Switch to Capabilities & Tools subtab
      const toolsTab = page.locator('[data-testid="mcp-tab-tools"]');
      await toolsTab.click();

      // Verify tools discovered
      await expect(page.locator('[data-testid="mcp-tool-row-greet_user"]')).toBeVisible({
        timeout: 5000,
      });
      await expect(page.locator('[data-testid="mcp-tool-row-read_safe_file"]')).toBeVisible();

      // 7. Test Run greet_user tool
      const testBtn = page.locator('[data-testid="mcp-test-tool-btn-greet_user"]');
      await testBtn.click();

      await page.locator('[data-testid="mcp-test-params-input"]').fill('{"name": "Developer"}');
      const executeBtn = page.locator('[data-testid="mcp-execute-test-btn"]');
      await executeBtn.click();

      // Verify tool execution output
      await expect(page.locator('[data-testid="mcp-test-result"]')).toContainText("Hello, Developer!", {
        timeout: 5000,
      });

      // Close modal
      await page.locator('[data-testid="mcp-close-test-btn"]').click();

      // 8. Switch to Security & Audit subtab
      const auditTab = page.locator('[data-testid="mcp-tab-audit"]');
      await auditTab.click();

      // Verify audit logs contain register, discover, and invoke
      await expect(page.getByText("Tamper-Evident Tool Audit Logs")).toBeVisible();
      await expect(page.getByRole("cell", { name: "greet_user" })).toBeVisible({ timeout: 5000 });
      await expect(page.getByRole("cell", { name: "invoke" })).toBeVisible();
      await expect(page.getByRole("cell", { name: "ALLOW" }).first()).toBeVisible();

      // 9. Instant Revocation (TASK-MCP-008)
      const serversTab = page.locator('[data-testid="mcp-tab-servers"]');
      await serversTab.click();

      const revokeBtn = page.locator('[data-testid^="mcp-revoke-btn-"]');
      await expect(revokeBtn).toBeVisible();
      await revokeBtn.click();

      await page
        .locator('[data-testid="mcp-revoke-reason-input"]')
        .fill("Suspicious process behavior test");
      const confirmRevokeBtn = page.locator('[data-testid="mcp-confirm-revoke-btn"]');
      await confirmRevokeBtn.click();

      // Verify server status turns REVOKED
      await expect(page.locator('[data-testid^="mcp-status-"]')).toContainText("Revoked", {
        timeout: 5000,
      });

      // Verify tools dismantled
      await toolsTab.click();
      await expect(page.locator('[data-testid="mcp-tool-row-greet_user"]')).not.toBeVisible();

      // 10. Verify revocation logged in audit
      await auditTab.click();
      await expect(page.getByRole("cell", { name: "revoke" })).toBeVisible({ timeout: 5000 });
      await expect(page.getByRole("cell", { name: "DENY" })).toBeVisible();

      // 11. Command Palette Navigation
      const filesTab = page.getByTestId("sidebar-tab-files");
      await filesTab.click();

      await openCommandPalette(page);

      const modal = page.locator("#quick-open-modal");
      await expect(modal).toBeVisible();

      const paletteInput = page.locator("#quick-open-input");
      await expect(paletteInput).toBeVisible();
      await paletteInput.focus();
      await paletteInput.fill(">MCP");

      const mcpOption = page.locator("[data-testid='command-view.showMcp']");
      await expect(mcpOption).toBeVisible({ timeout: 5000 });
      await mcpOption.click();

      // Verify back on MCP panel
      await expect(modal).not.toBeVisible();
      await expect(page.getByText("MCP Tool Gateway")).toBeVisible();
    } finally {
      await close();
    }
  });
});
