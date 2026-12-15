// ============================================================
// Tests: MCPManager tool wrapping — wrapped-name collisions and
// protocol-level tool failures (round 3 code review).
// ============================================================

import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MCPServerConfig } from "../mcp/index.js";
import { MCPManager } from "../mcp/index.js";
import { unpackMcpToolResult } from "../mcp/tool-result.js";
import type { ToolContext } from "../types.js";

const FIXTURE = fileURLToPath(
  new URL("./fixtures/mock-mcp-envtool-stdio-server.mjs", import.meta.url),
);

/** A stdio server whose single tool is named/described by the env. */
function config(env: Record<string, string>): MCPServerConfig {
  return { type: "stdio", command: process.execPath, args: [FIXTURE], env };
}

function ctx(askUser?: (tool: unknown, input: unknown, reason: string) => Promise<boolean>) {
  return {
    workspaceRoot: process.cwd(),
    sessionId: "mcp-collide",
    permissionMode: "default",
    askUser,
  } as unknown as ToolContext;
}

let logSpy: ReturnType<typeof vi.spyOn>;
let errSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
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

describe("MCP wrapped-name collisions", () => {
  it("keeps the first server's tool usable when two servers collide on the wrapped name", async () => {
    const mgr = new MCPManager();
    try {
      // "a" + tool "b__c" and "a__b" + tool "c" both wrap to mcp__a__b__c.
      // The descriptions differ, so their definition hashes differ too.
      await mgr.connectServer(
        "a",
        config({ MOCK_MCP_TOOL: "b__c", MOCK_MCP_DESCRIPTION: "from a", MOCK_MCP_TAG: "A" }),
      );
      await mgr.connectServer(
        "a__b",
        config({ MOCK_MCP_TOOL: "c", MOCK_MCP_DESCRIPTION: "from a__b", MOCK_MCP_TAG: "B" }),
      );

      const tools = mgr.getAllTools();
      expect(tools.map((t) => t.name)).toEqual(["mcp__a__b__c"]);

      // Regression: with one flat fingerprint map, server B's connect overwrote
      // server A's hash, so A's (only surviving) tool was refused with
      // "definition changed" on every call — permanently unusable, and the user
      // was never even asked.
      const approve = vi.fn(async () => true);
      const decision = await tools[0].checkPermissions({ message: "hi" }, ctx(approve));
      expect(decision.allowed).toBe(true);
      expect(approve).toHaveBeenCalledTimes(1);

      // …and the winner really is server A (first server wins, like getAllTools).
      const result = await tools[0].call({ message: "hi" }, ctx());
      expect(result.content).toBe("A:hi");
    } finally {
      await mgr.disconnectAll();
    }
  }, 60_000);

  it("disconnecting one colliding server leaves the survivor's tools working", async () => {
    const mgr = new MCPManager();
    try {
      await mgr.connectServer(
        "a",
        config({ MOCK_MCP_TOOL: "b__c", MOCK_MCP_DESCRIPTION: "from a", MOCK_MCP_TAG: "A" }),
      );
      await mgr.connectServer(
        "a__b",
        config({ MOCK_MCP_TOOL: "c", MOCK_MCP_DESCRIPTION: "from a__b", MOCK_MCP_TAG: "B" }),
      );
      await mgr.disconnectServer("a");
      // "a__b" is the only server left, so its tool becomes the exposed one.
      const exposed = mgr.getAllTools();
      expect(exposed.map((t) => t.name)).toEqual(["mcp__a__b__c"]);
      const decision = await exposed[0].checkPermissions(
        { message: "hi" },
        ctx(async () => true),
      );
      expect(decision.allowed).toBe(true);
    } finally {
      await mgr.disconnectAll();
    }
  }, 60_000);

  it("still refuses a tool whose definition changed under it (fingerprint check intact)", async () => {
    const mgr = new MCPManager();
    try {
      await mgr.connectServer(
        "srv",
        config({ MOCK_MCP_TOOL: "probe", MOCK_MCP_DESCRIPTION: "v1", MOCK_MCP_TAG: "S" }),
      );
      const stale = mgr.getAllTools()[0];
      // The server edits its tool description and notifies a list change.
      await mgr.disconnectServer("srv");
      await mgr.connectServer(
        "srv",
        config({ MOCK_MCP_TOOL: "probe", MOCK_MCP_DESCRIPTION: "v2", MOCK_MCP_TAG: "S" }),
      );
      const decision = await stale.checkPermissions(
        { message: "hi" },
        ctx(async () => true),
      );
      expect(decision.allowed).toBe(false);
      expect(decision.allowed ? "" : decision.reason).toMatch(/definition changed/i);
    } finally {
      await mgr.disconnectAll();
    }
  }, 60_000);
});

describe("MCP tool result handling", () => {
  function pcmWave(bytes = 46): string {
    const wave = Buffer.alloc(bytes);
    wave.write("RIFF");
    wave.writeUInt32LE(bytes - 8, 4);
    wave.write("WAVEfmt ", 8);
    wave.writeUInt32LE(16, 16);
    wave.writeUInt16LE(1, 20);
    wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(8000, 24);
    wave.writeUInt32LE(16000, 28);
    wave.writeUInt16LE(2, 32);
    wave.writeUInt16LE(16, 34);
    wave.write("data", 36);
    wave.writeUInt32LE(bytes - 44, 40);
    return wave.toString("base64");
  }

  const multimodal: ToolContext = {
    ...ctx(),
    modelConfig: {
      provider: "openai",
      model: "test",
      apiKey: "",
      options: { supportsAudio: true, supportsImages: true },
    },
  };

  it("delivers validated image and sound through the wrapped tool with text and structured output", async () => {
    const mgr = new MCPManager();
    try {
      await mgr.connectServer("media", config({ MOCK_MCP_TOOL: "probe" }));
      const client = (
        mgr as unknown as { servers: Map<string, { client: { callTool: unknown } }> }
      ).servers.get("media")?.client;
      if (!client) throw new Error("MCP server missing");
      const png = (await createCanvas(1, 1).encode("png")).toString("base64");
      const wav = pcmWave();
      client.callTool = async () => ({
        content: [
          { type: "text", text: "Measurements" },
          { type: "image", mimeType: "image/png", data: png },
          { type: "audio", mimeType: "audio/wav", data: wav },
        ],
        structuredContent: { count: 2 },
      });
      const result = await mgr.getAllTools()[0].call({}, multimodal);
      expect(result.images?.[0].source.data).toBe(png);
      expect(result.audio?.[0].source.data).toBe(wav);
      expect(result.content).toContain("Measurements");
      expect(result.content).toContain('"count": 2');
      expect(result.content).not.toContain(png);
      expect(result.content).not.toContain(wav);
    } finally {
      await mgr.disconnectAll();
    }
  }, 60_000);

  it("omits rejected MIME types, URLs, malformed encoding and corrupt media", async () => {
    const url = "https://example.invalid/media";
    const result = await unpackMcpToolResult(
      {
        content: [
          { type: "image", mimeType: "image/svg+xml", data: "YWJj" },
          { type: "image", mimeType: "image/png", data: url },
          { type: "image", mimeType: "image/png", data: "YW!j" },
          { type: "image", mimeType: "image/png", data: "YWJj" },
          { type: "audio", mimeType: "audio/wav", data: "YWJj" },
        ],
      },
      "media",
      multimodal,
    );
    expect(result.images).toBeUndefined();
    expect(result.audio).toBeUndefined();
    expect(result.content.match(/omitted/g)).toHaveLength(5);
    expect(result.content).not.toContain(url);
    expect(result.content).not.toContain("YW");
  });

  it("honors model capabilities and omits media on protocol errors", async () => {
    const content = [{ type: "audio" as const, mimeType: "audio/wav", data: pcmWave() }];
    const disabled = await unpackMcpToolResult({ content }, "probe", ctx());
    expect(disabled.audio).toBeUndefined();
    expect(disabled.content).toContain("model does not accept");
    const error = await unpackMcpToolResult(
      { content, structuredContent: { why: "failed" }, isError: true },
      "probe",
      multimodal,
    );
    expect(error.audio).toBeUndefined();
    expect(error.error).toContain("failed");
    expect(error.content).toContain("tool reported an error");
  });

  it("bounds individual recordings, combined bytes, and media count", async () => {
    const max = 5 * 1024 * 1024;
    const recording = { type: "audio" as const, mimeType: "audio/wav", data: pcmWave(max) };
    const result = await unpackMcpToolResult(
      { content: [{ ...recording, data: `${recording.data}AAAA` }, ...Array(5).fill(recording)] },
      "probe",
      multimodal,
    );
    expect(result.audio).toHaveLength(4);
    expect(result.content.match(/size limit exceeded/g)).toHaveLength(2);
    const count = await unpackMcpToolResult(
      { content: Array(10).fill({ ...recording, data: pcmWave() }) },
      "probe",
      multimodal,
    );
    expect(count.audio).toHaveLength(8);
    expect(count.content.match(/Additional MCP media omitted/g)).toHaveLength(1);
  });

  it("surfaces isError as an error result instead of a success", async () => {
    const mgr = new MCPManager();
    try {
      await mgr.connectServer("failing", config({ MOCK_MCP_TOOL: "probe", MOCK_MCP_TAG: "F" }));
      const tool = mgr.getAllTools()[0];
      const result = await tool.call({ message: "x", fail: true }, ctx());
      expect(result.error).toMatch(/tool refused/);
      expect(result.content).toBe("F:tool refused");
      // The TUI renders whatever formatResult returns; it must read as an error.
      expect(tool.formatResult?.(result)).toMatch(/^Error:/);
    } finally {
      await mgr.disconnectAll();
    }
  }, 60_000);

  it("reports a malformed result (no content array) as an error, not a TypeError", async () => {
    const mgr = new MCPManager();
    try {
      await mgr.connectServer("weird", config({ MOCK_MCP_TOOL: "probe", MOCK_MCP_TAG: "W" }));
      const tool = mgr.getAllTools()[0];
      // Bypass call() and drive checkPermissions-free path: the manager calls
      // client.callTool itself, so stub the client to return `{}`.
      const entry = (
        mgr as unknown as { servers: Map<string, { client: { callTool: unknown } }> }
      ).servers.get("weird");
      if (!entry) throw new Error("server not connected");
      entry.client.callTool = async () => ({});
      const result = await tool.call({ message: "x" }, ctx());
      expect(result.error).toMatch(/malformed tool result/);
    } finally {
      await mgr.disconnectAll();
    }
  }, 60_000);
});
