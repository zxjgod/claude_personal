// ============================================================
// Integration tests: MCP multi-transport connection (M21.4)
// ============================================================
// Drives the real @modelcontextprotocol/sdk end-to-end against mock servers:
//   - stdio: a child-process server (fixtures/mock-mcp-stdio-server.mjs). Full
//     lifecycle — connect → discover tools/resources → wrap as native Tools →
//     round-trip a call → first-call approval gating → disconnect.
//   - http: an in-process StreamableHTTP MCP server on an ephemeral localhost
//     port (stateless + JSON responses), proving the http transport path.
//   - routing / failure: sse/ws/http config branches and graceful degradation
//     when a server is unreachable, disabled, or misconfigured (MCP is optional;
//     a bad server must never crash the agent).
//
// No network beyond loopback; the http server binds 127.0.0.1:0.
// ============================================================

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTools } from "../cli-tools.js";
import type { MCPServerConfig } from "../mcp/index.js";
import { discoverMCPConfigs, MCPManager } from "../mcp/index.js";
import type { ToolContext } from "../types.js";
import { required } from "./fixtures/required.js";

const STDIO_FIXTURE = fileURLToPath(
  new URL("./fixtures/mock-mcp-stdio-server.mjs", import.meta.url),
);

const STDIO_CONFIG: MCPServerConfig = {
  type: "stdio",
  command: process.execPath, // node
  args: [STDIO_FIXTURE],
};

function ctx(mode: ToolContext["permissionMode"], askUser?: any): ToolContext {
  return { workspaceRoot: process.cwd(), sessionId: "mcp-int", permissionMode: mode, askUser };
}

// Silence the manager's connect/disconnect chatter (and intentional error logs
// in the failure suite) so the test output stays readable.
let logSpy: any;
let errSpy: any;
let warnSpy: any;
beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
  warnSpy.mockRestore();
});

// ============================================================
// stdio transport — real child-process round-trip
// ============================================================

describe("MCP stdio transport (real child server)", () => {
  let mgr: MCPManager;

  beforeAll(async () => {
    mgr = new MCPManager();
    await mgr.connectServer("mock", STDIO_CONFIG);
  }, 30_000);

  afterAll(async () => {
    await mgr.disconnectAll();
  });

  it("connects and counts the server", () => {
    expect(mgr.serverCount).toBe(1);
  });

  it("discovers and namespaces the remote tools", () => {
    const names = mgr
      .getAllTools()
      .map((t) => t.name)
      .sort();
    expect(names).toEqual(["mcp__mock__add", "mcp__mock__echo"]);
  });

  it("wraps tools with conservative, prompt-on-first-use semantics", () => {
    const echo = required(mgr.getAllTools().find((t) => t.name === "mcp__mock__echo"));
    expect(echo.isReadOnly()).toBe(false); // assume destructive
    // Review fix: destructive-by-assumption also means NOT concurrency-safe —
    // "separate process" says nothing about side-effect isolation, and `true`
    // let a destructive MCP call run inside a parallel batch.
    expect(echo.isConcurrencySafe()).toBe(false);
    expect(echo.requiresApproval?.()).toBe(true);
    expect(echo.isEnabled()).toBe(true);
    // The remote description survives onto the prompt-facing field.
    expect(echo.promptDescription).toContain("Echo back");
    expect(echo.inputSchema.properties).toHaveProperty("message");
  });

  it("round-trips a tool call through the SDK and returns text content", async () => {
    const echo = required(mgr.getAllTools().find((t) => t.name === "mcp__mock__echo"));
    const r = await echo.call({ message: "hi there" }, ctx("bypassPermissions"));
    expect(r.error).toBeUndefined();
    expect(r.content).toBe("echo: hi there");
  });

  it("passes typed arguments through to the server", async () => {
    const add = required(mgr.getAllTools().find((t) => t.name === "mcp__mock__add"));
    const r = await add.call({ a: 2, b: 5 }, ctx("bypassPermissions"));
    expect(r.content).toBe("7");
  });

  it("a one-time yes approves one call; the next call prompts again", async () => {
    const echo = required(mgr.getAllTools().find((t) => t.name === "mcp__mock__echo"));
    let asks = 0;
    const askUser = async () => {
      asks++;
      return true;
    };
    const first = await echo.checkPermissions({ message: "x" }, ctx("default", askUser));
    expect(first.allowed).toBe(true);
    expect(asks).toBe(1);
    // A plain "yes" must NOT spread: a later call (possibly with different,
    // dangerous arguments) prompts again. Sticky trust requires the explicit
    // "always" grant, which lives in the prompter's alwaysAllow set.
    const second = await echo.checkPermissions({ message: "y" }, ctx("default", askUser));
    expect(second.allowed).toBe(true);
    expect(asks).toBe(2);
  });

  it("denies when the user rejects the first call (add, not yet confirmed)", async () => {
    const add = required(mgr.getAllTools().find((t) => t.name === "mcp__mock__add"));
    const r = await add.checkPermissions(
      { a: 1, b: 1 },
      ctx("default", async () => false),
    );
    expect(r.allowed).toBe(false);
  });

  it("lists resources tagged by server name", async () => {
    const resources = await mgr.listResources();
    const greeting = required(resources.find((r) => r.uri === "mock://greeting"));
    expect(greeting).toBeDefined();
    expect(greeting.server).toBe("mock");
    expect(greeting.name).toBe("greeting");
  });

  it("reads a resource's text content by URI", async () => {
    const text = await mgr.readResource("mock://greeting");
    expect(text).toBe("hello from mock resource");
  });

  it("returns null for an unknown resource URI", async () => {
    expect(await mgr.readResource("mock://does-not-exist")).toBeNull();
  });

  it("warns and does not double-connect the same server name", async () => {
    await mgr.connectServer("mock", STDIO_CONFIG);
    expect(mgr.serverCount).toBe(1); // unchanged
  });

  it("disconnects a single server by name", async () => {
    const solo = new MCPManager();
    await solo.connectServer("mock2", STDIO_CONFIG);
    expect(solo.serverCount).toBe(1);
    await solo.disconnectServer("mock2");
    expect(solo.serverCount).toBe(0);
  }, 30_000);
});

// ============================================================
// http transport — in-process StreamableHTTP mock server
// ============================================================

/** Build a fresh low-level MCP server exposing one `ping` tool. */
function buildHttpMcpServer(): Server {
  const server = new Server(
    { name: "mock-http", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "ping",
        description: "Return pong",
        inputSchema: { type: "object", properties: {}, required: [] },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [{ type: "text", text: "pong" }],
  }));
  return server;
}

/** Start a stateless StreamableHTTP MCP server on an ephemeral loopback port. */
async function startHttpMcp(): Promise<{ url: string; close: () => Promise<void> }> {
  const httpServer = http.createServer(async (req, res) => {
    // Stateless pattern: a fresh server + transport per request.
    const server = buildHttpMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      }),
  };
}

describe("MCP http transport (in-process mock server)", () => {
  let srv: { url: string; close: () => Promise<void> };
  let mgr: MCPManager;

  beforeAll(async () => {
    srv = await startHttpMcp();
    mgr = new MCPManager();
    await mgr.connectServer("web", { type: "http", url: srv.url });
  }, 30_000);

  afterAll(async () => {
    await mgr.disconnectAll();
    await srv.close();
  });

  it("connects over http and discovers the tool", () => {
    expect(mgr.serverCount).toBe(1);
    expect(mgr.getAllTools().map((t) => t.name)).toEqual(["mcp__web__ping"]);
  });

  it("round-trips a call over http", async () => {
    const ping = required(mgr.getAllTools().find((t) => t.name === "mcp__web__ping"));
    const r = await ping.call({}, ctx("bypassPermissions"));
    expect(r.content).toBe("pong");
  });
});

// ============================================================
// transport routing + graceful degradation
// ============================================================

describe("MCP transport routing + failure handling", () => {
  it("skips a disabled server in loadConfig (writes a config file)", async () => {
    const mgr = new MCPManager();
    // loadConfig over a non-existent path is a no-op; build config inline instead
    // by connecting directly — disabled servers are filtered in loadConfig, so
    // we assert the filter via a temp config file.
    const tmp = fileURLToPath(new URL("./fixtures/disabled.mcp.json", import.meta.url));
    const fs = await import("node:fs");
    fs.writeFileSync(
      tmp,
      JSON.stringify({ mcpServers: { off: { type: "stdio", command: "node", disabled: true } } }),
    );
    try {
      await mgr.loadConfig(tmp);
      expect(mgr.serverCount).toBe(0);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });

  it("loadConfig on a missing file is a silent no-op", async () => {
    const mgr = new MCPManager();
    await expect(mgr.loadConfig("/no/such/mcp.json")).resolves.toBeUndefined();
    expect(mgr.serverCount).toBe(0);
  });

  it("disabledServers (settings disabledMcpjsonServers) skips connect AND the trust prompt", async () => {
    const fs = await import("node:fs");
    const tmp = fileURLToPath(new URL("./fixtures/named-off.mcp.json", import.meta.url));
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        mcpServers: {
          blocked: { type: "stdio", command: "node", args: ["-e", ""] },
        },
      }),
    );
    const confirm = vi.fn(async () => true);
    try {
      const mgr = new MCPManager();
      await mgr.loadConfig(tmp, {
        requireTrust: true,
        confirm,
        disabledServers: new Set(["blocked"]),
      });
      expect(mgr.serverCount).toBe(0);
      expect(confirm).not.toHaveBeenCalled(); // disabled server must not prompt
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });

  it("loadConfig tolerates malformed JSON without throwing", async () => {
    const tmp = fileURLToPath(new URL("./fixtures/bad.mcp.json", import.meta.url));
    const fs = await import("node:fs");
    fs.writeFileSync(tmp, "{ not valid json");
    try {
      await expect(new MCPManager().loadConfig(tmp)).resolves.toBeUndefined();
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });

  it("stdio config without a command is rejected gracefully", async () => {
    const mgr = new MCPManager();
    await mgr.connectServer("nocmd", { type: "stdio" });
    expect(mgr.serverCount).toBe(0);
  });

  it("http/sse config without a url is rejected gracefully", async () => {
    const mgr = new MCPManager();
    await mgr.connectServer("nourl-http", { type: "http" });
    await mgr.connectServer("nourl-sse", { type: "sse" });
    expect(mgr.serverCount).toBe(0);
  });

  it("an unknown transport type is rejected gracefully", async () => {
    const mgr = new MCPManager();
    await mgr.connectServer("weird", { type: "carrier-pigeon" } as any);
    expect(mgr.serverCount).toBe(0);
  });

  it("a refused http endpoint degrades to zero servers, no throw", async () => {
    const mgr = new MCPManager();
    // Port 1 on loopback refuses immediately (ECONNREFUSED), no 30s hang.
    // connectServer reports the failure as `false` instead of throwing
    // (review fix: agent-scoped callers branch on the return value).
    await expect(
      mgr.connectServer("dead-http", { type: "http", url: "http://127.0.0.1:1/mcp" }),
    ).resolves.toBe(false);
    expect(mgr.serverCount).toBe(0);
  }, 35_000);

  it("a refused ws endpoint degrades to zero servers, no throw", async () => {
    const mgr = new MCPManager();
    await expect(
      mgr.connectServer("dead-ws", { type: "ws", url: "ws://127.0.0.1:1/mcp" }),
    ).resolves.toBe(false);
    expect(mgr.serverCount).toBe(0);
  }, 35_000);

  it("getAllTools is empty before any connection", () => {
    expect(new MCPManager().getAllTools()).toEqual([]);
  });
});

// ============================================================
// project MCP trust gate — persist across launches
// ============================================================

describe("project MCP trust gate persists", () => {
  it("prompts once, then trusts the unchanged config without re-prompting", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-mcp-trust-"));
    const configPath = path.join(tmp, ".mcp.json");
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { mock: STDIO_CONFIG } }));
    const prevStore = process.env.CCR_TRUST_STORE_MCP;
    process.env.CCR_TRUST_STORE_MCP = path.join(tmp, "trusted-mcp.json");

    let prompts = 0;
    const confirm = vi.fn(async () => {
      prompts += 1;
      return true;
    });

    try {
      // First launch: untrusted → prompt once, connect, persist.
      const first = new MCPManager();
      await first.loadConfig(configPath, { requireTrust: true, confirm });
      expect(prompts).toBe(1);
      expect(first.serverCount).toBe(1);
      await first.disconnectAll();

      // Second launch, identical config: already trusted → no prompt, still connects.
      const second = new MCPManager();
      await second.loadConfig(configPath, { requireTrust: true, confirm });
      expect(prompts).toBe(1);
      expect(second.serverCount).toBe(1);
      await second.disconnectAll();

      // An edited config changes the fingerprint → prompts again.
      fs.writeFileSync(
        configPath,
        JSON.stringify({ mcpServers: { mock: STDIO_CONFIG }, _note: "edited" }),
      );
      const third = new MCPManager();
      await third.loadConfig(configPath, { requireTrust: true, confirm });
      expect(prompts).toBe(2);
      expect(third.serverCount).toBe(1);
      await third.disconnectAll();
    } finally {
      if (prevStore === undefined) delete process.env.CCR_TRUST_STORE_MCP;
      else process.env.CCR_TRUST_STORE_MCP = prevStore;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});

// ============================================================
// Top10 #1 — discovery scopes + full-chain trust gate
// The old wiring compared against `<root>/.mcp.json` while discovery scans
// `<root>/.claude/mcp.json`, so `requireTrust` was ALWAYS false: a cloned
// repo's project config spawned arbitrary stdio commands without consent.
// These tests walk the real assembly path (discoverMCPConfigs → setupTools →
// loadConfig) so the wiring itself is under test, not just the gate.
// ============================================================

function writeProjectMcpConfig(root: string, raw: string): string {
  const dir = path.join(root, ".claude");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "mcp.json");
  fs.writeFileSync(file, raw);
  return file;
}

function writePluginMcpConfig(root: string, pluginName: string, raw: string): string {
  const dir = path.join(root, ".claude", "plugins", pluginName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "plugin.json"),
    JSON.stringify({ name: pluginName, version: "1.0.0" }),
  );
  const file = path.join(dir, "mcp.json");
  fs.writeFileSync(file, raw);
  return file;
}

describe("discoverMCPConfigs scopes", () => {
  it("labels project vs plugin configs and never scans official .mcp.json", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-mcp-scope-"));
    try {
      const projectCfg = writeProjectMcpConfig(tmp, JSON.stringify({ mcpServers: {} }));
      // Official Claude Code location — must NOT be discovered (CCR-only paths).
      fs.writeFileSync(path.join(tmp, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
      const pluginCfg = writePluginMcpConfig(tmp, "testplug", JSON.stringify({ mcpServers: {} }));

      const found = discoverMCPConfigs(tmp);
      expect(found).toEqual([
        { path: projectCfg, scope: "project" },
        { path: pluginCfg, scope: "plugin", pluginDir: path.dirname(pluginCfg) },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("project MCP trust gate — full assembly chain", () => {
  function useTempTrustStore(tmp: string): () => void {
    const prev = process.env.CCR_TRUST_STORE_MCP;
    process.env.CCR_TRUST_STORE_MCP = path.join(tmp, "trusted-mcp.json");
    return () => {
      if (prev === undefined) delete process.env.CCR_TRUST_STORE_MCP;
      else process.env.CCR_TRUST_STORE_MCP = prev;
    };
  }

  it("untrusted project config spawns nothing; trusted fingerprint loads", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-mcp-chain-"));
    const restore = useTempTrustStore(tmp);
    try {
      const raw = JSON.stringify({ mcpServers: { mock: STDIO_CONFIG } });
      const configPath = writeProjectMcpConfig(tmp, raw);

      // Untrusted + non-TTY (vitest): fail-closed, zero servers spawned.
      const untrusted = await setupTools({ workspaceRoot: tmp, verbose: false });
      expect(untrusted.mcpManager.serverCount).toBe(0);
      await untrusted.mcpManager.disconnectAll();

      // Pre-seed the fingerprint (simulates a prior interactive "yes").
      const fingerprint = crypto.createHash("sha256").update(raw).digest("hex");
      fs.writeFileSync(
        path.join(tmp, "trusted-mcp.json"),
        JSON.stringify({ [path.resolve(configPath)]: fingerprint }),
      );
      const trusted = await setupTools({ workspaceRoot: tmp, verbose: false });
      expect(trusted.mcpManager.serverCount).toBe(1);
      await trusted.mcpManager.disconnectAll();
    } finally {
      restore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 90_000);

  it("plugin mcp.json loads without trust confirmation (install-is-trust)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-mcp-plugin-"));
    const restore = useTempTrustStore(tmp);
    try {
      // Empty trust store — plugin configs must not consult it at all.
      writePluginMcpConfig(tmp, "testplug", JSON.stringify({ mcpServers: { mock: STDIO_CONFIG } }));
      const setup = await setupTools({ workspaceRoot: tmp, verbose: false });
      expect(setup.mcpManager.serverCount).toBe(1);
      expect(fs.existsSync(path.join(tmp, "trusted-mcp.json"))).toBe(false);
      await setup.mcpManager.disconnectAll();
    } finally {
      restore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 90_000);
});
