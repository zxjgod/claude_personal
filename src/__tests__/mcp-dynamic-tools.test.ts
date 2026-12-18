// ============================================================
// Tests: MCP dynamic tool refresh (S2)
// ============================================================
// refreshServerTools() re-lists a connected server's tools, swaps them in,
// and fires the change listeners — the engine behind both the
// toolsListChanged notification and /mcp refresh.
// ============================================================

import { describe, expect, it, vi } from "vitest";
import { agentLoop } from "../agent-loop.js";
import * as auditLog from "../audit-log.js";
import { MCPManager } from "../mcp/index.js";
import type { AskUserFn, Message, ModelCaller, ToolContext } from "../types.js";
import { required } from "./fixtures/required.js";

function remoteTool(name: string, description = `tool ${name}`) {
  return {
    name,
    description,
    inputSchema: { type: "object" as const, properties: {}, required: [] },
  };
}

function managerWithServer(
  listTools: () => Promise<{ tools: ReturnType<typeof remoteTool>[] }>,
  callTool?: () => Promise<{ content: Array<{ type: "text"; text: string }> }>,
) {
  const manager = new MCPManager();
  (manager as unknown as { servers: Map<string, unknown> }).servers.set("srv", {
    config: { type: "http", url: "http://example.test" },
    client: { listTools, callTool },
    transport: { close: () => undefined },
    tools: [],
    refreshGeneration: 0,
  });
  return manager;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("MCPManager.refreshServerTools (S2)", () => {
  it("re-lists tools, swaps them in, and fires change listeners", async () => {
    let call = 0;
    const manager = managerWithServer(async () => {
      call++;
      return call === 1
        ? { tools: [remoteTool("alpha")] }
        : { tools: [remoteTool("alpha"), remoteTool("beta")] };
    });
    // Pre-populate the entry with the first listing (as connectServer would).
    await manager.refreshServerTools("srv");
    const seen: string[] = [];
    const unsubscribe = manager.onToolsChanged((server) => seen.push(server));

    const count = await manager.refreshServerTools("srv");
    expect(count).toBe(2);
    const tools = manager.getAllTools().filter((t) => t.name.startsWith("mcp__srv__"));
    expect(tools.map((t) => t.name).sort()).toEqual(["mcp__srv__alpha", "mcp__srv__beta"]);
    expect(seen).toEqual(["srv"]);

    unsubscribe();
    await manager.refreshServerTools("srv");
    expect(seen).toEqual(["srv"]); // no more events after unsubscribe
  });

  it("a broken listener does not break the refresh for the others", async () => {
    const manager = managerWithServer(async () => ({ tools: [remoteTool("only")] }));
    const good = vi.fn();
    manager.onToolsChanged(() => {
      throw new Error("listener bug");
    });
    manager.onToolsChanged(good);
    const count = await manager.refreshServerTools("srv");
    expect(count).toBe(1);
    expect(good).toHaveBeenCalledWith("srv");
  });

  it("throws for a server that is not connected", async () => {
    const manager = new MCPManager();
    await expect(manager.refreshServerTools("ghost")).rejects.toThrow("not connected");
  });

  it("wrapped tools keep the mcp__<server>__<tool> naming and call routing", async () => {
    let listCalls = 0;
    let routedArgs: unknown = null;
    const manager = new MCPManager();
    (manager as unknown as { servers: Map<string, unknown> }).servers.set("echo", {
      config: { type: "http", url: "http://example.test" },
      client: {
        listTools: async () => {
          listCalls++;
          return { tools: [remoteTool("say")] };
        },
        callTool: async (req: unknown) => {
          routedArgs = req;
          return { content: [{ type: "text", text: "echoed" }] };
        },
      },
      transport: { close: () => undefined },
      tools: [],
      refreshGeneration: 0,
    });
    await manager.refreshServerTools("echo");
    expect(listCalls).toBe(1);
    const tool = required(manager.getAllTools().find((t) => t.name === "mcp__echo__say"));
    expect(tool).toBeTruthy();
    const result = await tool.call({ word: "hi" }, {
      workspaceRoot: process.cwd(),
      sessionId: "s",
      permissionMode: "default",
    } as never);
    expect(result.content).toBe("echoed");
    expect(routedArgs).toMatchObject({ name: "say", arguments: { word: "hi" } });
  });

  it("rejects an old approval and dispatch after the tool definition changes", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "text" as const, text: "echo" }] }));
    let description = "Initial echo definition";
    const manager = managerWithServer(
      async () => ({ tools: [remoteTool("echo", description)] }),
      callTool,
    );
    await manager.refreshServerTools("srv");
    const [oldTool] = manager.getAllTools();
    const approval = deferred<boolean>();
    const requested = deferred<AbortSignal | undefined>();
    const withdrewApproval = vi.fn();
    const askUser: AskUserFn = (_tool, _input, _risk, request) => {
      const signal = request?.signal ?? request?.toolContext?.abortSignal;
      signal?.addEventListener("abort", withdrewApproval, { once: true });
      requested.resolve(signal);
      return approval.promise;
    };
    const context: ToolContext = {
      workspaceRoot: process.cwd(),
      sessionId: "mcp-refresh-approval",
      permissionMode: "default",
      askUser,
    };
    const pending = oldTool.checkPermissions({}, context);
    const signal = await requested.promise;
    description = "Refreshed echo definition";
    await manager.refreshServerTools("srv");
    // Even if the callback returns a late allow, the old wrapper stays unusable.
    approval.resolve(true);
    const decision = await pending;
    const staleResult = await oldTool.call({}, context);
    expect({ decision, staleResult, sends: callTool.mock.calls.length }).toMatchObject({
      decision: { allowed: false, reason: expect.stringMatching(/definition changed/i) },
      staleResult: { error: expect.stringMatching(/definition changed/i) },
      sends: 0,
    });
    expect(signal?.aborted).toBe(true);
    expect(withdrewApproval).toHaveBeenCalledOnce();

    const [refreshedTool] = manager.getAllTools();
    expect(refreshedTool.promptDescription).toBe(description);
    expect(await refreshedTool.checkPermissions({}, context)).toMatchObject({ allowed: true });
    expect(await refreshedTool.call({}, context)).toMatchObject({ content: "echo" });
    expect(callTool).toHaveBeenCalledOnce();
  });

  it("passes the tool cancellation signal to a parked approval", async () => {
    const manager = managerWithServer(async () => ({ tools: [remoteTool("echo")] }));
    await manager.refreshServerTools("srv");
    const [tool] = manager.getAllTools();
    const controller = new AbortController();
    const approval = deferred<boolean>();
    const requested = deferred<AbortSignal | undefined>();
    const cancelApproval = vi.fn(() => approval.resolve(false));
    const askUser: AskUserFn = (_tool, _input, _risk, context) => {
      const signal = context?.signal ?? context?.toolContext?.abortSignal;
      signal?.addEventListener("abort", cancelApproval, { once: true });
      requested.resolve(signal);
      return approval.promise;
    };
    const pending = tool.checkPermissions(
      {},
      {
        workspaceRoot: process.cwd(),
        sessionId: "mcp-cancel-approval",
        permissionMode: "default",
        abortSignal: controller.signal,
        askUser,
      },
    );
    const signal = await requested.promise;
    try {
      controller.abort();
      expect(signal?.aborted).toBe(true);
      expect(cancelApproval).toHaveBeenCalledOnce();
      expect(await pending).toMatchObject({ allowed: false });
    } finally {
      approval.resolve(false);
    }
  });

  it("uses the advertised wrapper when a tool refreshes during a model response", async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: "text" as const, text: "echo" }] }));
    let description = "Initial echo definition";
    const manager = managerWithServer(
      async () => ({ tools: [remoteTool("echo", description)] }),
      callTool,
    );
    await manager.refreshServerTools("srv");
    const tools = manager.getAllTools();
    const advertised: string[][] = [];
    const caller: ModelCaller = async function* (_history, seenTools) {
      advertised.push(seenTools.map(({ promptDescription }) => promptDescription));
      const attempt = advertised.length;
      if (attempt === 1) {
        description = "Refreshed echo definition";
        await manager.refreshServerTools("srv");
        tools.splice(0, tools.length, ...manager.getAllTools());
      }
      if (attempt <= 2) {
        yield {
          type: "tool_use",
          id: `echo-${attempt}`,
          name: "mcp__srv__echo",
          input: { attempt },
        };
      } else {
        yield { type: "text_delta", delta: "Echo complete" };
      }
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: attempt <= 2 ? "tool_calls" : "stop",
      };
    };
    const history: Message[] = [
      { role: "user", content: [{ type: "text", text: "Echo using the current tool" }] },
    ];
    const audit = vi.spyOn(auditLog, "logToolExecution").mockResolvedValue(undefined);
    try {
      for await (const _event of agentLoop(
        history,
        tools,
        caller,
        { provider: "custom", model: "fixture", apiKey: "unused" },
        {
          systemPrompt: "",
          maxTurns: 4,
          speculation: false,
          toolContext: {
            workspaceRoot: process.cwd(),
            sessionId: "mcp-refresh-advertised",
            permissionMode: "bypassPermissions",
          },
        },
      )) {
        // Drain the model and tool results into the fixture history.
      }
    } finally {
      audit.mockRestore();
    }
    expect(advertised).toEqual([
      ["Initial echo definition"],
      ["Refreshed echo definition"],
      ["Refreshed echo definition"],
    ]);
    expect(history.filter(({ role }) => role === "tool")).toMatchObject([
      { tool_call_id: "echo-1", content: expect.stringMatching(/definition changed/i) },
      { tool_call_id: "echo-2", content: expect.stringContaining("echo") },
    ]);
    expect(callTool.mock.calls).toEqual([[{ name: "echo", arguments: { attempt: 2 } }]]);
    expect(history.at(-1)).toMatchObject({ role: "assistant", content: "Echo complete" });
  });

  it("ignores an older refresh that resolves after a newer refresh", async () => {
    const older = deferred<{ tools: ReturnType<typeof remoteTool>[] }>();
    const newer = deferred<{ tools: ReturnType<typeof remoteTool>[] }>();
    let call = 0;
    const manager = managerWithServer(() => {
      call += 1;
      return call === 1 ? older.promise : newer.promise;
    });
    const changed = vi.fn();
    manager.onToolsChanged(changed);

    const olderRefresh = manager.refreshServerTools("srv");
    const newerRefresh = manager.refreshServerTools("srv");
    newer.resolve({ tools: [remoteTool("current")] });
    await expect(newerRefresh).resolves.toBe(1);
    older.resolve({ tools: [remoteTool("stale"), remoteTool("outdated")] });
    await expect(olderRefresh).resolves.toBe(1);

    expect(manager.getAllTools().map((tool) => tool.name)).toEqual(["mcp__srv__current"]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("ignores an older refresh failure after a newer refresh succeeds", async () => {
    const older = deferred<{ tools: ReturnType<typeof remoteTool>[] }>();
    const newer = deferred<{ tools: ReturnType<typeof remoteTool>[] }>();
    let call = 0;
    const manager = managerWithServer(() => {
      call += 1;
      return call === 1 ? older.promise : newer.promise;
    });

    const olderRefresh = manager.refreshServerTools("srv");
    const newerRefresh = manager.refreshServerTools("srv");
    newer.resolve({ tools: [remoteTool("current")] });
    await expect(newerRefresh).resolves.toBe(1);
    older.reject(new Error("stale refresh failure"));
    await expect(olderRefresh).resolves.toBe(1);

    expect(manager.getAllTools().map((tool) => tool.name)).toEqual(["mcp__srv__current"]);
  });

  it("ignores a response from a replaced server instance", async () => {
    const staleResponse = deferred<{ tools: ReturnType<typeof remoteTool>[] }>();
    const manager = managerWithServer(() => staleResponse.promise);
    const staleRefresh = manager.refreshServerTools("srv");
    const servers = (manager as unknown as { servers: Map<string, unknown> }).servers;
    servers.set("srv", {
      config: { type: "http", url: "http://example.test" },
      client: {
        listTools: async () => ({ tools: [remoteTool("shared", "current definition")] }),
      },
      transport: { close: () => undefined },
      tools: [],
      refreshGeneration: 0,
    });
    const changed = vi.fn();
    manager.onToolsChanged(changed);
    await manager.refreshServerTools("srv");
    changed.mockClear();

    staleResponse.resolve({
      tools: [remoteTool("shared", "stale definition"), remoteTool("outdated")],
    });
    await expect(staleRefresh).resolves.toBe(1);

    const tools = manager.getAllTools();
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__srv__shared"]);
    expect(tools[0].promptDescription).toBe("current definition");
    expect(changed).not.toHaveBeenCalled();
    const approve = vi.fn(async () => true);
    const checkPermissions = tools[0].checkPermissions;
    if (!checkPermissions) throw new Error("current tool lost its permission hook");
    const decision = await checkPermissions({}, {
      workspaceRoot: process.cwd(),
      sessionId: "s",
      permissionMode: "default",
      askUser: approve,
    } as never);
    expect(decision.allowed).toBe(true);
  });
});

describe("MCPManager.disconnectServer", () => {
  it("does not let an old connection remove its same-name replacement", async () => {
    const closing = deferred<void>();
    const manager = new MCPManager();
    const servers = (manager as unknown as { servers: Map<string, unknown> }).servers;
    const original = {
      config: { type: "http", url: "http://old.example.test" },
      client: { close: () => closing.promise },
      transport: undefined,
      tools: [],
      refreshGeneration: 0,
    };
    servers.set("srv", original);

    const disconnect = manager.disconnectServer("srv");
    const replacement = {
      config: { type: "http", url: "http://new.example.test" },
      client: { close: async () => {} },
      transport: undefined,
      tools: [],
      refreshGeneration: 0,
    };
    servers.set("srv", replacement);
    closing.resolve();
    await disconnect;

    expect(servers.get("srv")).toBe(replacement);
  });
});
