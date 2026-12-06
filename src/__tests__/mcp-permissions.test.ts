// ============================================================
// Tests: MCP tool per-call approval (16.10, hardened)
// ============================================================
// MCP servers can run arbitrary external actions, so every call prompts the
// user unless they chose "always" (which lives in the prompter's alwaysAllow
// set, keyed with the tool-definition fingerprint). A one-time "yes" approves
// exactly one invocation — it must NOT silently authorize later calls with
// different arguments. bypassPermissions skips the prompt.
// ============================================================

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { getAuditLogger } from "../audit-log.js";
import { createUserPrompters } from "../cli-prompts.js";
import { MCPManager } from "../mcp/index.js";
import { executeSingleTool } from "../tool-executor.js";
import { createTool } from "../tools/registry.js";
import type { ToolContext } from "../types.js";

function mcpLikeTool(name: string) {
  // Mirror the gating logic in mcp/index.ts: every call prompts; "yes"
  // approves only this invocation; no manager-side confirmation cache.
  return createTool({
    name,
    description: name,
    promptDescription: name,
    inputSchema: { type: "object", properties: {}, required: [] },
    isReadOnly: false,
    requiresApproval: true,
    isConcurrencySafe: true,
    call: async () => ({ content: "ok" }),
    checkPermissions: async (input, context) => {
      if (context.permissionMode === "bypassPermissions") return { allowed: true };
      const allowed = context.askUser
        ? await context.askUser({ name } as any, input, "MCP server action")
        : false;
      if (allowed) return { allowed: true };
      return { allowed: false, reason: `MCP tool "${name}" not approved by user` };
    },
  });
}

function ctx(mode: ToolContext["permissionMode"], askUser?: () => Promise<boolean>): ToolContext {
  return {
    workspaceRoot: "/tmp",
    sessionId: "s",
    permissionMode: mode,
    askUser: askUser as any,
  };
}

describe("MCP tool per-call approval (16.10)", () => {
  it("a one-time yes approves exactly one call — the next call prompts again", async () => {
    const tool = mcpLikeTool("mcp__srv__doit");
    let calls = 0;
    const askUser = async () => {
      calls++;
      return true;
    };

    expect((await tool.checkPermissions({}, ctx("default", askUser))).allowed).toBe(true);
    expect(calls).toBe(1);

    // Second call MUST prompt again — no session-wide spread from a plain yes.
    expect((await tool.checkPermissions({}, ctx("default", askUser))).allowed).toBe(true);
    expect(calls).toBe(2);
  });

  it("refuses when the user denies", async () => {
    const tool = mcpLikeTool("mcp__srv__danger");
    const askUser = async () => false;
    const r = await tool.checkPermissions({}, ctx("default", askUser));
    expect(r.allowed).toBe(false);
    if (r.allowed) throw new Error("expected denial");
    expect(r.reason).toContain("not approved");
  });

  it("does not prompt in bypassPermissions mode", async () => {
    const tool = mcpLikeTool("mcp__srv__fast");
    let calls = 0;
    const askUser = async () => {
      calls++;
      return true;
    };
    expect((await tool.checkPermissions({}, ctx("bypassPermissions", askUser))).allowed).toBe(true);
    expect(calls).toBe(0);
  });

  it("does not carry always-allow approval to a replacement with the same tool definition", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-mcp-replacement-approval-"));
    const calls = path.join(root, "calls.txt");
    const permissionStore = path.join(root, "permissions.json");
    const fixture = fileURLToPath(
      new URL("./fixtures/mock-mcp-envtool-stdio-server.mjs", import.meta.url),
    );
    vi.stubEnv("CCR_PERMISSION_STORE", permissionStore);
    getAuditLogger({ logFilePath: "" });

    const manager = new MCPManager();
    const name = "mcp__srv__probe";
    const askQuestion = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("always")
      .mockResolvedValueOnce("no")
      .mockResolvedValueOnce("yes");
    const { askUser } = createUserPrompters({ isInteractive: false, askQuestion });
    const context: ToolContext = {
      workspaceRoot: root,
      sessionId: "mcp-replacement-approval",
      permissionMode: "default",
      // The explicit rule skips the generic system prompt. The MCP server's
      // own connection-bound approval still runs for each invocation.
      permissionPolicy: { allow: [name], deny: [], ask: [] },
      askUser,
    };
    const connect = (tag: string) =>
      manager.connectServer("srv", {
        type: "stdio",
        command: process.execPath,
        args: [fixture],
        env: { MOCK_MCP_TAG: tag, MOCK_MCP_CALL_LOG: calls },
      });
    const invoke = () =>
      executeSingleTool(
        {
          id: "probe-call",
          type: "function",
          function: { name, arguments: JSON.stringify({ message: "ping" }) },
        },
        manager.getAllTools(),
        context,
        askUser,
      );
    try {
      expect(await connect("first")).toBe(true);
      const original = manager.getAllTools()[0];
      expect(await invoke()).toMatchObject({ isError: false, formatted: "first:ping" });

      expect(await manager.refreshServerTools("srv")).toBe(1);
      expect(await invoke()).toMatchObject({ isError: false, formatted: "first:ping" });
      expect(askQuestion).toHaveBeenCalledTimes(1);

      await manager.disconnectServer("srv");
      expect(await connect("replacement")).toBe(true);
      expect(manager.getAllTools()[0]).toMatchObject({
        name: original.name,
        promptDescription: original.promptDescription,
        inputSchema: original.inputSchema,
      });
      expect(await invoke()).toMatchObject({
        isError: true,
        error: expect.stringContaining("not approved"),
      });
      expect(askQuestion).toHaveBeenCalledTimes(2);
      expect(fs.readFileSync(calls, "utf8")).toBe("first:ping\nfirst:ping\n");

      expect(await invoke()).toMatchObject({ isError: false, formatted: "replacement:ping" });
      expect(askQuestion).toHaveBeenCalledTimes(3);
      expect(fs.readFileSync(calls, "utf8")).toBe("first:ping\nfirst:ping\nreplacement:ping\n");
      expect(fs.existsSync(permissionStore)).toBe(false);
    } finally {
      await manager.disconnectAll();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30000);
});
