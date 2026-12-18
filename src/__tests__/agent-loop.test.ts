// ============================================================
// Tests: Agent Loop
// ============================================================

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { agentLoop } from "../agent-loop.js";
import { anthropicCaller, formatSystemForAnthropic } from "../anthropic-adapter.js";
import { withEffortInstruction } from "../effort.js";
import { HookRegistry } from "../hooks.js";
import { createModelCaller } from "../llm-adapter.js";
import { describeModelError, type ModelErrorDiagnostic } from "../model-error-diagnostics.js";
import { initialLoopState } from "../query/loop-state.js";
import { turnPrompt } from "../query/turn-prompt.js";
import { DYNAMIC_BOUNDARY } from "../system-prompt.js";
import { WriteTool } from "../tools/core/write.js";
import { createJob, settleJob } from "../tools/job-store.js";
import { drainNotifications, resetNotifications } from "../tools/notifications.js";
import { buildTool } from "../tools/registry.js";
import { SPILL_DIR } from "../tools/truncation.js";
import type { LoopEvent, Message, ModelCaller, ModelConfig, StreamEvent, Tool } from "../types.js";
import { isUnknownToolOutcome, UNKNOWN_TOOL_OUTCOME } from "../types.js";
import { cancelReason } from "../utils/cancellation.js";

function makeMockCaller(responses: StreamEvent[][]): ModelCaller {
  let callIndex = 0;
  return async function* (
    _messages: Message[],
    _tools: Tool[],
    _systemPrompt: string,
    _config: ModelConfig,
    _abortSignal?: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    const events = responses[callIndex] ?? [
      {
        type: "done",
        usage: { input_tokens: 10, output_tokens: 5 },
        finish_reason: "stop",
      },
    ];
    callIndex++;
    for (const event of events) {
      yield event;
    }
  };
}

const testConfig: ModelConfig = {
  provider: "openai",
  model: "gpt-4o",
  apiKey: "test-key",
};

describe("agentLoop", () => {
  it.each([
    "socket failure",
    "premature EOF",
    "SSE overload",
    "open socket after message_stop",
  ])("settles a real Anthropic stream after %s", async (mode) => {
    let requests = 0;
    const opening =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"fixture","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n';
    const server = http.createServer((request, response) => {
      requests++;
      if (requests === 1 && mode !== "open socket after message_stop") {
        if (mode === "socket failure") request.socket.destroy();
        else {
          response.writeHead(200, { "content-type": "text/event-stream" });
          const overload = [
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Incomplete response"}}',
            'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
            "",
          ].join("\n\n");
          response.end(opening + (mode === "SSE overload" ? overload : ""));
        }
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const complete = `${[
        opening.trimEnd(),
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"recovered"}}',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
        "",
      ].join("\n\n")}`;
      if (mode === "open socket after message_stop") response.write(complete);
      else response.end(complete);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const retries: Array<{ attempt: number; error: { name: string; category: string } }> = [];
    try {
      const address = server.address() as { port: number };
      const history = messages("recover the connection");
      const result = await drain(
        agentLoop(
          history,
          [],
          anthropicCaller,
          {
            provider: "anthropic",
            model: "fixture",
            apiKey: "fixture-unused",
            baseURL: `http://127.0.0.1:${address.port}`,
          },
          {
            systemPrompt: "s",
            maxTurns: 2,
            speculation: false,
            abortSignal: AbortSignal.timeout(6000),
            onModelRetry: (info) => retries.push(info),
          },
        ),
      );
      expect(
        result.terminal.reason,
        JSON.stringify(describeModelError(result.terminal.error)),
      ).toBe("completed");
      if (mode === "open socket after message_stop") {
        expect(requests).toBe(1);
        expect(retries).toEqual([]);
      } else {
        expect(requests).toBe(2);
        expect(retries).toHaveLength(1);
        expect(retries[0]).toMatchObject({
          attempt: 1,
          error:
            mode === "socket failure"
              ? {
                  message: "Connection error.",
                  category: "reset",
                  cause: { name: "TypeError", cause: { code: "UND_ERR_SOCKET" } },
                }
              : mode === "SSE overload"
                ? { category: "server", message: expect.stringContaining("Overloaded") }
                : { code: "ERR_MODEL_STREAM_INCOMPLETE", category: "connection" },
        });
      }
      if (mode === "SSE overload") {
        expect(result.events).toContainEqual({ type: "text_delta", delta: "Incomplete response" });
        expect(result.events).toContainEqual({ type: "model_retry" });
        expect(history.filter(({ role }) => role === "assistant")).toEqual([
          expect.objectContaining({ content: "recovered" }),
        ]);
      }
      expect(
        result.events.some((event) => event.type === "text_delta" && event.delta === "recovered"),
      ).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10000);

  it.each([
    "clean EOF",
    "socket reset",
    "open usage tail",
  ])("settles confirmed OpenAI-compatible responses and recovers incomplete ones after %s", async (mode) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-incomplete-model-stream-"));
    const confirmed = path.join(root, "confirmed.txt");
    const unconfirmed = path.join(root, "unconfirmed.txt");
    const requests: string[] = [];
    const closedTails: number[] = [];
    let socketToClose: http.ServerResponse | undefined;
    const server = http.createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push(body);
      const attempt = requests.length;
      const delta =
        attempt <= 2
          ? {
              content: attempt === 2 ? "Discard this incomplete response." : undefined,
              tool_calls: [
                {
                  index: 0,
                  type: "function",
                  id: attempt === 1 ? "confirmed-write" : "unconfirmed-write",
                  function: {
                    name: "write",
                    arguments: JSON.stringify({
                      filePath: attempt === 1 ? confirmed : unconfirmed,
                      content: "saved",
                    }),
                  },
                },
              ],
            }
          : { content: "Recovered with the original write intact." };
      const frame = (delta: unknown, finish_reason: string | null) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(frame(delta, null));
      // A proxy can close cleanly after valid SSE data without sending a terminal chunk.
      if (mode === "socket reset" && attempt <= 2) {
        socketToClose = response;
        if (attempt === 1) response.write(frame({}, "tool_calls"));
      } else if (mode === "open usage tail" && attempt !== 2) {
        response.write(frame({}, attempt === 1 ? "tool_calls" : "stop"));
        const heartbeat = setInterval(
          () => response.write('data: {"choices":[],"usage":null}\n\n'),
          50,
        );
        response.once("close", () => {
          clearInterval(heartbeat);
          closedTails.push(attempt);
        });
      } else {
        const usage =
          mode === "clean EOF" && attempt === 3
            ? 'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n'
            : "";
        response.end(attempt === 2 ? "" : frame({}, attempt === 1 ? "tool_calls" : "stop") + usage);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const config: ModelConfig = {
        provider: "custom",
        model: "fixture",
        apiKey: "fixture-unused",
        baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      };
      const history = messages("Save the confirmed file and finish.");
      const retries: ModelErrorDiagnostic[] = [];
      const result = await drain(
        agentLoop(history, [WriteTool], createModelCaller(config), config, {
          systemPrompt: "Stable instructions.",
          maxTurns: 2,
          abortSignal: AbortSignal.timeout(10_000),
          onModelRetry: (info) => retries.push(info.error),
          toolContext: {
            workspaceRoot: root,
            sessionId: path.basename(root),
            permissionMode: "acceptEdits",
          },
        }),
        (event) => {
          if (
            (event.type === "tool_use" && event.id === "confirmed-write") ||
            (event.type === "text_delta" && event.delta === "Discard this incomplete response.")
          ) {
            socketToClose?.destroy();
            socketToClose = undefined;
          }
        },
      );
      expect(
        result.terminal.reason,
        JSON.stringify({
          requests: requests.length,
          error: describeModelError(result.terminal.error),
        }),
      ).toBe("completed");
      expect(requests).toHaveLength(3);
      const prompts: string[] = requests.map((body) => JSON.parse(body).messages[0].content);
      expect(prompts[0]).toContain("2 model turns remain, including this turn.");
      expect(prompts[0]).toContain(
        `at most ${JSON.parse(requests[0]).max_tokens} output tokens including tool arguments`,
      );
      expect(prompts[0]).toContain("verification");
      expect(prompts[1]).toContain("1 model turn remains, including this turn.");
      expect(prompts[1]).not.toContain("output tokens including tool arguments");
      expect(prompts[1]).toContain("no further model turn");
      expect(prompts[2]).toBe(prompts[1]);
      const stablePrefix = prompts[0].split(DYNAMIC_BOUNDARY)[0];
      expect(stablePrefix).toContain("Stable instructions.");
      expect(stablePrefix).not.toContain("[MODEL TURN BUDGET]");
      expect(prompts[1].split(DYNAMIC_BOUNDARY)[0]).toBe(stablePrefix);
      expect(JSON.stringify(history)).not.toContain("[MODEL TURN BUDGET]");
      expect(fs.readFileSync(confirmed, "utf8")).toBe("saved");
      expect(fs.existsSync(unconfirmed)).toBe(false);
      expect(retries).toHaveLength(1);
      expect(retries[0]).toMatchObject(
        mode === "socket reset"
          ? { category: "reset", code: "ERR_STREAM_PREMATURE_CLOSE" }
          : { code: "ERR_MODEL_STREAM_INCOMPLETE" },
      );
      expect(result.events.find((event) => event.type === "usage")?.usageIncomplete).toBe(true);
      const finalUsage = result.events.filter((event) => event.type === "usage").at(-1);
      if (mode === "clean EOF") {
        expect(finalUsage).toMatchObject({ usage: { input_tokens: 12, output_tokens: 4 } });
        expect(finalUsage?.usageIncomplete).toBeUndefined();
      }
      if (mode === "open usage tail") {
        expect(finalUsage?.usageIncomplete).toBe(true);
        await expect.poll(() => closedTails).toEqual([1, 3]);
      }
      expect(requests.at(-1)).toContain("confirmed-write");
      expect(requests.at(-1)).not.toContain("unconfirmed-write");
      expect(
        result.events.some(
          (event) => event.type === "tool_use" && event.id === "unconfirmed-write",
        ),
      ).toBe(false);
      expect(history.at(-1)).toMatchObject({
        role: "assistant",
        content: "Recovered with the original write intact.",
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15000);

  it.each([
    { maxTurns: 8, tools: [WriteTool], configured: 2048, limit: 2048 },
    { maxTurns: 8, tools: [WriteTool], configured: 64000, limit: 4096 },
    { maxTurns: 8, tools: [], configured: 2048, limit: undefined },
    { maxTurns: undefined, tools: [WriteTool], configured: 2048, limit: undefined },
  ])("scopes edit guidance to bounded writers ($maxTurns turns, $configured cap, $limit hint)", async ({
    maxTurns,
    tools,
    configured,
    limit,
  }) => {
    const history = messages("Check the project");
    let prompt = "";
    const caller: ModelCaller = async function* (_messages, _tools, systemPrompt) {
      prompt = systemPrompt;
      yield { type: "text_delta", delta: "done" };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };
    const config = { ...testConfig, model: "claude-3-haiku-20240307", maxTokens: configured };
    const { terminal } = await drain(
      agentLoop(history, tools, caller, config, {
        maxTurns,
        systemPrompt: "Stable instructions.",
        queryDeadlineAt: Date.now() + 60_000,
      }),
    );
    expect(terminal.reason).toBe("completed");
    const hint = "output tokens including tool arguments";
    if (limit) expect(prompt).toContain(`at most ${limit} ${hint}`);
    else expect(prompt).not.toContain(hint);
    expect(prompt).toContain("make the smallest complete change");
    expect(prompt.split(DYNAMIC_BOUNDARY)[0]).not.toContain(hint);
    expect(JSON.stringify(history)).not.toContain(hint);
  });

  it("uses only paired, settled file receipts for the next-step hint", () => {
    const assistant: Message = {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "saved", type: "function", function: { name: "Write", arguments: "{}" } }],
    };
    const receipt: Message = {
      role: "tool",
      tool_call_id: "saved",
      isError: false,
      content: "untrusted output",
    };
    const render = (history: Message[], review = false) =>
      turnPrompt("Stable", {
        baseContext: { sessionId: "test", workspaceRoot: ".", permissionMode: "default" },
        messages: history,
        state: { ...initialLoopState(history), stopHookActive: review },
        maxTurns: 8,
        editOutputLimit: 2048,
        previousModelResponseSeconds: 0,
      });
    const hint = "go directly to the requested checks";
    expect(render([assistant, receipt])).toContain(hint);
    expect(render([assistant, receipt])).not.toContain(receipt.content);
    expect(render([assistant, receipt], true)).not.toContain(hint);
    expect(render([receipt])).not.toContain(hint);
    expect(render([assistant, receipt, ...messages("wait")])).not.toContain(hint);
    for (const fields of [
      { tool_call_id: "unrelated" },
      { name: "Read" },
      { isError: true },
      { isError: undefined },
      { outcomeUnknown: true },
      { outputPending: true },
    ] as const) {
      expect(render([assistant, { ...receipt, ...fields }])).not.toContain(hint);
    }
  });

  it("only suggests an immediate Read after a single confirmed move with Read available", () => {
    const assistant: Message = {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "mv",
          type: "function",
          function: {
            name: "Bash",
            arguments: JSON.stringify({ command: "git mv a private-name" }),
          },
        },
      ],
    };
    const move: Message = {
      role: "tool",
      name: "bash",
      tool_call_id: "mv",
      isError: false,
      foregroundExitCode: 0,
      gitMove: true,
      content: "git mv succeeded (private-name)",
    };
    const history = [assistant, move];
    const prompt = (events: Message[], options: Partial<Parameters<typeof turnPrompt>[1]> = {}) =>
      turnPrompt("Stable", {
        baseContext: { workspaceRoot: ".", sessionId: "move", permissionMode: "default" },
        messages: events,
        state: initialLoopState(events),
        maxTurns: 8,
        canRead: true,
        editOutputLimit: 2048,
        previousModelResponseSeconds: 0,
        ...options,
      });
    const hint = "call Read on the new path now";
    const next = prompt(history);
    expect(next).toContain(`To edit the moved file, ${hint}. Plan after it returns.`);
    expect(next).not.toContain("private-name");
    expect(next.split(DYNAMIC_BOUNDARY)[0]).not.toContain(hint);
    expect(prompt(history)).toBe(next);
    for (const options of [
      { canRead: false },
      { previousToolTurnIncomplete: true },
      { editOutputLimit: undefined },
      { maxTurns: 1 },
      { maxTurns: Infinity },
      { state: { ...initialLoopState(history), stopHookActive: true } },
    ])
      expect(prompt(history, options)).not.toContain(hint);
    for (const fields of [
      { gitMove: undefined },
      { foregroundExitCode: undefined },
      { foregroundExitCode: 1 },
      { isError: true },
      { outputPending: true },
      { outcomeUnknown: true },
      { name: "Read" },
      { tool_call_id: "other" },
    ] as const)
      expect(prompt([assistant, { ...move, ...fields }])).not.toContain(hint);
    expect(prompt([...history, ...messages("new instruction")])).not.toContain(hint);
    const read = {
      id: "read",
      type: "function" as const,
      function: { name: "Read", arguments: "{}" },
    };
    expect(
      prompt([
        { ...assistant, tool_calls: [...(assistant.tool_calls ?? []), read] },
        move,
        { role: "tool", name: "Read", tool_call_id: "read", content: "ok", isError: false },
      ]),
    ).not.toContain(hint);
  });

  it("does not apply an implicit turn limit to a main task", async () => {
    let callCount = 0;
    const readTool: Tool = {
      name: "read",
      description: "Read",
      promptDescription: "Read",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => ({ content: "ok" }),
      formatResult: (result) => result.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    const caller: ModelCaller = async function* (_messages, _tools, systemPrompt) {
      expect(systemPrompt).not.toContain("[MODEL TURN BUDGET]");
      callCount++;
      if (callCount <= 51) {
        yield { type: "tool_use", id: `read-${callCount}`, name: "read", input: {} };
        yield {
          type: "done",
          usage: { input_tokens: 1, output_tokens: 1 },
          finish_reason: "tool_calls",
        };
        return;
      }
      yield { type: "text_delta", delta: "Task completed after 51 tool turns." };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };

    const events = await drain(
      agentLoop(messages("finish the long task"), [readTool], caller, testConfig, {
        systemPrompt: "s",
        speculation: false,
      }),
    );

    expect(callCount).toBe(52);
    expect(events.terminal.reason).toBe("completed");
    expect(events.events.some((event: any) => event.type === "aborted")).toBe(false);
  });

  it("returns a watchdog timeout to the agent and continues the parent task", async () => {
    const savedTimeout = process.env.CLAUDE_CODE_TOOL_TIMEOUT_MS;
    process.env.CLAUDE_CODE_TOOL_TIMEOUT_MS = "10";
    let toolSawAbort = false;
    let sawTimeoutResult = false;
    const slowTool: Tool = {
      name: "slow_tool",
      description: "Slow tool",
      promptDescription: "Runs a slow operation",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async (_input, context) =>
        new Promise((resolve) => {
          context.abortSignal?.addEventListener(
            "abort",
            () => {
              toolSawAbort = true;
              resolve({ content: "stopped" });
            },
            { once: true },
          );
        }),
      formatResult: (result) => result.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    const caller: ModelCaller = async function* (messages) {
      sawTimeoutResult = messages.some(
        (message) =>
          message.role === "tool" &&
          typeof message.content === "string" &&
          message.outcomeUnknown === true &&
          message.content.includes("Tool call timed out"),
      );
      if (!sawTimeoutResult) {
        yield { type: "tool_use", id: "slow-1", name: "slow_tool", input: {} };
        yield {
          type: "done",
          usage: { input_tokens: 1, output_tokens: 1 },
          finish_reason: "tool_calls",
        };
        return;
      }
      yield { type: "text_delta", delta: "Recovered after checking the tool timeout." };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };

    try {
      const events = await drain(
        agentLoop(messages("run the task"), [slowTool], caller, testConfig, {
          systemPrompt: "s",
          maxTurns: 4,
          speculation: false,
        }),
      );
      expect(toolSawAbort).toBe(true);
      expect(sawTimeoutResult).toBe(true);
      expect(events.terminal.reason).toBe("completed");
      expect(events.events.some((event: any) => event.type === "aborted")).toBe(false);
    } finally {
      if (savedTimeout === undefined) delete process.env.CLAUDE_CODE_TOOL_TIMEOUT_MS;
      else process.env.CLAUDE_CODE_TOOL_TIMEOUT_MS = savedTimeout;
    }
  });

  it("should yield done event for simple text response", async () => {
    const caller = makeMockCaller([
      [
        { type: "text_delta", delta: "Hello" },
        { type: "text_delta", delta: " world" },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "stop",
        },
      ],
    ]);

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Hi" }] }];

    const events: any[] = [];
    for await (const event of agentLoop(messages, [], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      speculation: false,
    })) {
      events.push(event);
    }

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toBeDefined();
    expect(doneEvent.finishReason).toBe("end_turn");
  });

  it("recovers from truncation and continues until the model finishes naturally", async () => {
    // finish_reason "length" = the provider cut the output off; the loop must
    // nudge and continue rather than treat the half answer as complete. A task
    // truncated TWICE must still finish — there is no artificial cap on the
    // number of continuations.
    const caller = makeMockCaller([
      [
        { type: "text_delta", delta: "Part 1 — " },
        { type: "done", usage: { input_tokens: 10, output_tokens: 4 }, finish_reason: "length" },
      ],
      [
        { type: "text_delta", delta: "Part 2 — " },
        { type: "done", usage: { input_tokens: 10, output_tokens: 4 }, finish_reason: "length" },
      ],
      [
        { type: "text_delta", delta: "Part 3 (done)." },
        { type: "done", usage: { input_tokens: 10, output_tokens: 3 }, finish_reason: "stop" },
      ],
    ]);

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Write three parts" }] },
    ];

    const events: any[] = [];
    for await (const event of agentLoop(messages, [], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 10,
      speculation: false,
    })) {
      events.push(event);
    }

    // Two truncations → two continuations → three model calls total.
    expect(events.filter((e) => e.type === "usage")).toHaveLength(3);
    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toBeDefined();
    expect(doneEvent.finishReason).toBe("end_turn");
  });

  it("a provider that never stops truncating hits maxTurns, never reports completed", async () => {
    // Every call is truncated. The loop must keep recovering but still exit at
    // maxTurns (the hard backstop) — and it must report "max_turns", NOT
    // "completed"/"end_turn", so a half answer is never silently accepted.
    const truncated: StreamEvent[] = [
      { type: "text_delta", delta: "more output… " },
      { type: "done", usage: { input_tokens: 10, output_tokens: 4 }, finish_reason: "length" },
    ];
    const caller = makeMockCaller([truncated, truncated, truncated, truncated, truncated]);

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Run forever" }] },
    ];

    const events: any[] = [];
    for await (const event of agentLoop(messages, [], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 3,
      speculation: false,
    })) {
      events.push(event);
    }

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toBeDefined();
    expect(doneEvent.finishReason).toBe("max_turns");
  });

  it("should execute tool calls and continue", async () => {
    const tool: Tool = {
      name: "echo",
      description: "Echo",
      promptDescription: "Echo a message back",
      inputSchema: {
        type: "object",
        properties: {
          message: { type: "string", description: "Message to echo" },
        },
        required: ["message"],
      },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async (input) => {
        return { content: `Echo: ${input.message}` };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };

    const caller = makeMockCaller([
      // First call: use the echo tool
      [
        {
          type: "tool_use",
          id: "call_1",
          name: "echo",
          input: { message: "test" },
        },
        {
          type: "done",
          usage: { input_tokens: 20, output_tokens: 10 },
          finish_reason: "tool_calls",
        },
      ],
      // Second call: text response after tool results
      [
        { type: "text_delta", delta: "Got echo" },
        {
          type: "done",
          usage: { input_tokens: 30, output_tokens: 5 },
          finish_reason: "stop",
        },
      ],
    ]);

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Echo test" }] }];

    const events: any[] = [];
    for await (const event of agentLoop(messages, [tool], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      speculation: false,
    })) {
      events.push(event);
    }

    const toolUseEvents = events.filter((e) => e.type === "tool_use");
    const toolResultEvents = events.filter((e) => e.type === "tool_results");

    expect(toolUseEvents.length).toBeGreaterThan(0);
    expect(toolResultEvents.length).toBeGreaterThan(0);
  });

  it("streams a per-tool tool_result as each finishes, then a batch", async () => {
    // Two parallel-safe tools. The first resolves slowly, the second fast,
    // so the fast one's tool_result must arrive first (completion order),
    // while the batch tool_results stays in call order.
    const makeTool = (name: string, ready: Promise<void>): Tool => ({
      name,
      description: name,
      promptDescription: name,
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => {
        await ready;
        return { content: `${name} done` };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    });

    let releaseSlow!: () => void;
    const slow = makeTool(
      "slow",
      new Promise<void>((resolve) => {
        releaseSlow = resolve;
      }),
    );
    const fast = makeTool("fast", Promise.resolve());

    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "call_slow", name: "slow", input: {} },
        { type: "tool_use", id: "call_fast", name: "fast", input: {} },
        {
          type: "done",
          usage: { input_tokens: 1, output_tokens: 1 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "ok" },
        {
          type: "done",
          usage: { input_tokens: 1, output_tokens: 1 },
          finish_reason: "stop",
        },
      ],
    ]);

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "go" }] }];

    const events: any[] = [];
    let saved: Message[] = [];
    for await (const event of agentLoop(messages, [slow, fast], caller, testConfig, {
      systemPrompt: "x",
      maxTurns: 5,
      speculation: false,
      saveToolBatchProgress: async (snapshot) => {
        saved = snapshot;
      },
    })) {
      events.push(event);
      if (event.type === "tool_result" && event.id === "call_fast") {
        releaseSlow();
        expect(
          saved.find((message) => message.role === "tool" && message.tool_call_id === "call_fast"),
        ).toMatchObject({ content: "fast done", isError: false });
        expect(
          saved.find((message) => message.role === "tool" && message.tool_call_id === "call_slow"),
        ).toMatchObject({ outcomeUnknown: true, isError: true });
      }
    }

    const streamed = events.filter((e) => e.type === "tool_result");
    expect(streamed).toHaveLength(2);
    // Fast tool finishes first → its per-tool result is emitted first.
    expect(streamed[0].id).toBe("call_fast");
    expect(streamed[1].id).toBe("call_slow");

    // The batch event still arrives once, in original call order.
    const batch = events.find((e) => e.type === "tool_results");
    expect(batch.results.map((r: any) => r.toolName)).toEqual(["slow", "fast"]);
  });

  it("coalesces a settled parallel read batch before streaming durable results", async () => {
    const inputs = ["schema", "resolver", "cli", "readme", "tests"];
    let started = 0;
    let releaseReads!: () => void;
    const allReadsStarted = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    const read = buildTool({
      name: "inspect",
      description: "Read a project file",
      promptDescription: "Read one of the project files",
      schema: z.object({ file: z.string() }),
      isReadOnly: true,
      isConcurrencySafe: true,
      async call({ file }) {
        if (++started === inputs.length) releaseReads();
        await allReadsStarted;
        return { content: `content of ${file}` };
      },
    });
    const caller = makeMockCaller([
      [
        ...inputs.map(
          (file): StreamEvent => ({
            type: "tool_use",
            id: file,
            name: read.name,
            input: { file },
          }),
        ),
        { type: "done", finish_reason: "tool_calls", usage: { input_tokens: 1, output_tokens: 1 } },
      ],
      [{ type: "done", finish_reason: "stop", usage: { input_tokens: 1, output_tokens: 1 } }],
    ]);
    const history: Message[] = [
      { role: "user", content: [{ type: "text", text: "Inspect the project files" }] },
    ];
    const snapshots: string[][] = [];
    const emitted: string[] = [];
    for await (const event of agentLoop(history, [read], caller, testConfig, {
      systemPrompt: "x",
      speculation: false,
      saveToolBatchProgress: async (snapshot) => {
        snapshots.push(
          snapshot.flatMap((message) =>
            message.role === "tool" && !message.outcomeUnknown ? [message.tool_call_id] : [],
          ),
        );
      },
    })) {
      if (event.type !== "tool_result") continue;
      expect(snapshots.at(-1)).toContain(event.id);
      emitted.push(event.id);
    }
    expect(emitted.sort()).toEqual([...inputs].sort());
    expect(snapshots).toEqual([[], inputs]);
    expect(
      history.flatMap((message) => (message.role === "tool" ? [message.tool_call_id] : [])),
    ).toEqual(inputs);
  });

  it.each([
    { boundary: "before execution", failure: 1, required: true as const },
    { boundary: "after execution", failure: 2, required: true as const },
    { boundary: "during ordinary cancellation", failure: 2, required: undefined },
  ])("stops tool work when a checkpoint fails $boundary", async ({ failure, required }) => {
    const worker = new AbortController();
    const list = vi.fn(async () => ({ content: "src/feature.ts" }));
    const read = vi.fn(async () => ({ content: "source" }));
    const mutate = vi.fn(async () => ({ content: "wrote revision" }));
    const preRead = vi.fn();
    const hooks = new HookRegistry();
    hooks.register({ matcher: "Read", pre: preRead });
    const define = (name: string, call: typeof list, readOnly: boolean) =>
      buildTool({
        name,
        description: name,
        promptDescription: name,
        schema: z.object({}),
        isReadOnly: readOnly,
        isConcurrencySafe: readOnly,
        requiresApproval: false,
        call,
      });
    const caller: ModelCaller = vi.fn(async function* () {
      yield { type: "tool_use", id: "list", name: "glob", input: {} } as const;
      yield { type: "tool_use", id: "mutation", name: "revise", input: {} } as const;
      // A provider can keep streaming after issuing a complete tool block.
      await new Promise<void>((resolve) => setImmediate(resolve));
      yield {
        type: "done",
        finish_reason: "tool_calls",
        usage: { input_tokens: 1, output_tokens: 1 },
      } as const;
    });
    const saved: Message[][] = [];
    const save = vi.fn(async (snapshot: Message[]) => {
      if (save.mock.calls.length === failure) {
        worker.abort("Tool batch checkpoint failed");
        throw new Error("ENOSPC");
      }
      saved.push(snapshot);
    });

    const result = await drain(
      agentLoop(
        messages("Find then revise the feature"),
        [define("glob", list, true), define("read", read, true), define("revise", mutate, false)],
        caller,
        testConfig,
        {
          systemPrompt: "s",
          maxTurns: 2,
          hooks,
          abortSignal: worker.signal,
          speculation: true,
          requireToolBatchCheckpoint: required,
          saveToolBatchProgress: save,
        },
      ),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(result.terminal.reason).toBe("aborted_tools");
    expect(caller).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(failure);
    expect(list).toHaveBeenCalledTimes(failure - 1);
    expect(read).not.toHaveBeenCalled();
    expect(preRead).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
    if (failure === 2)
      expect(saved[0].filter(({ role }) => role === "tool")).toMatchObject([
        { tool_call_id: "list", outcomeUnknown: true },
        { tool_call_id: "mutation", outcomeUnknown: true },
      ]);
  });

  it("cancels parallel siblings when a required pending-output checkpoint rejects", async () => {
    let slowStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });
    const cancelled = vi.fn();
    const post = vi.fn();
    const hooks = new HookRegistry();
    hooks.register({ matcher: "fast", post });
    const tool = (name: string, call: Tool["call"]) =>
      buildTool({
        name,
        description: name,
        promptDescription: name,
        schema: z.object({}),
        isReadOnly: true,
        isConcurrencySafe: true,
        call,
      });
    const fast = tool("fast", async () => {
      await started;
      return { content: "fast result" };
    });
    const slow = tool("slow", async (_input, context) => {
      await new Promise<void>((resolve) => {
        const stop = () => {
          cancelled();
          resolve();
        };
        context.abortSignal?.addEventListener("abort", stop, { once: true });
        slowStarted();
      });
      return { content: "slow result" };
    });
    const deadline = AbortSignal.timeout(4000);
    const checkpointError = new Error("ENOSPC after tool returned");
    const saves: Message[][] = [];
    const save = vi.fn(async (snapshot: Message[]) => {
      if (snapshot.some((entry) => entry.role === "tool" && entry.outputPending))
        throw checkpointError;
      saves.push(snapshot);
    });
    const caller = vi.fn(
      makeMockCaller([
        [
          { type: "tool_use", id: "fast", name: "fast", input: {} },
          { type: "tool_use", id: "slow", name: "slow", input: {} },
          {
            type: "done",
            finish_reason: "tool_calls",
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        ],
      ]),
    );
    const result = await drain(
      agentLoop(messages("inspect both"), [fast, slow], caller, testConfig, {
        systemPrompt: "",
        maxTurns: 2,
        hooks,
        abortSignal: deadline,
        requireToolBatchCheckpoint: true,
        saveToolBatchProgress: save,
      }),
    );
    expect(result.terminal).toMatchObject({ reason: "aborted_tools", error: checkpointError });
    expect(deadline.aborted).toBe(false);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
    expect(caller).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledTimes(2);
    expect(
      save.mock.calls[1][0].find((entry) => entry.role === "tool" && entry.outputPending),
    ).toMatchObject({
      tool_call_id: "fast",
      isError: true,
      content: expect.stringContaining(
        "completed successfully before its output could be delivered",
      ),
    });
    expect(saves).toHaveLength(1);
    expect(saves[0].filter(({ role }) => role === "tool")).toMatchObject([
      { tool_call_id: "fast", outcomeUnknown: true },
      { tool_call_id: "slow", outcomeUnknown: true },
    ]);
  });

  it("should stop at maxTurns", async () => {
    const tool: Tool = {
      name: "loop",
      description: "Loop",
      promptDescription: "Loops forever",
      inputSchema: {
        type: "object",
        properties: {},
        required: [],
      },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => ({ content: "looping" }),
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };

    // Always return a tool call
    const caller = makeMockCaller(
      Array.from({ length: 10 }, () => [
        {
          type: "tool_use",
          id: "call_1",
          name: "loop",
          input: {},
        },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ]),
    );

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Loop" }] }];

    const events: any[] = [];
    for await (const event of agentLoop(messages, [tool], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 3,
      speculation: false,
    })) {
      events.push(event);
    }

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toBeDefined();
    expect(doneEvent.finishReason).toBe("max_turns");
  });

  it("should handle unknown tool gracefully", async () => {
    const caller = makeMockCaller([
      [
        {
          type: "tool_use",
          id: "call_1",
          name: "nonexistent_tool",
          input: {},
        },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "Done" },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 2 },
          finish_reason: "stop",
        },
      ],
    ]);

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "Test" }] }];

    const events: any[] = [];
    for await (const event of agentLoop(messages, [], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      speculation: false,
    })) {
      events.push(event);
    }

    const toolResults = events.find((e) => e.type === "tool_results");
    expect(toolResults).toBeDefined();
    expect(toolResults.results[0].error).toContain("Unknown tool");
  });

  it("should NOT execute a tool when permission is denied", async () => {
    let executed = false;
    const writeTool: Tool = {
      name: "write",
      description: "Write",
      promptDescription: "Write a file",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "path" },
        },
        required: ["filePath"],
      },
      isEnabled: () => true,
      isReadOnly: () => false, // destructive → goes through permission check
      isConcurrencySafe: () => false,
      call: async () => {
        executed = true;
        return { content: "written" };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };

    const caller = makeMockCaller([
      [
        {
          type: "tool_use",
          id: "call_1",
          name: "write",
          input: { filePath: "a.txt" },
        },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "ok" },
        {
          type: "done",
          usage: { input_tokens: 5, output_tokens: 2 },
          finish_reason: "stop",
        },
      ],
    ]);

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "write" }] }];

    const events: any[] = [];
    for await (const event of agentLoop(messages, [writeTool], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      askUser: async () => false, // user denies
    })) {
      events.push(event);
    }

    expect(executed).toBe(false);
    const toolResults = events.find((e) => e.type === "tool_results");
    expect(toolResults.results[0].formatted).toContain("Permission denied");
  });

  it("should block destructive tools in plan mode", async () => {
    let executed = false;
    const writeTool: Tool = {
      name: "write",
      description: "Write",
      promptDescription: "Write a file",
      inputSchema: {
        type: "object",
        properties: { filePath: { type: "string", description: "path" } },
        required: ["filePath"],
      },
      isEnabled: () => true,
      isReadOnly: () => false,
      isConcurrencySafe: () => false,
      call: async () => {
        executed = true;
        return { content: "written" };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };

    const caller = makeMockCaller([
      [
        {
          type: "tool_use",
          id: "call_1",
          name: "write",
          input: { filePath: "a.txt" },
        },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "ok" },
        {
          type: "done",
          usage: { input_tokens: 5, output_tokens: 2 },
          finish_reason: "stop",
        },
      ],
    ]);

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "write" }] }];

    const events: any[] = [];
    for await (const event of agentLoop(messages, [writeTool], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      toolContext: { permissionMode: "plan" },
      // askUser would allow, but plan mode must block before asking.
      askUser: async () => true,
    })) {
      events.push(event);
    }

    expect(executed).toBe(false);
    const toolResults = events.find((e) => e.type === "tool_results");
    expect(toolResults.results[0].formatted).toContain("Permission denied");
  });

  it("refuses a tool when its own checkPermissions denies (tool-level policy wins)", async () => {
    // Regression: tool.checkPermissions was previously dead code — executeSingleTool
    // only called the system-level checkPermission. Now both run, and a tool-level
    // denial must block execution WITHOUT invoking askUser (hard policy).
    let executed = false;
    const askUser = vi.fn().mockResolvedValue(true); // user would allow
    const bashTool: Tool = {
      name: "bash",
      description: "Bash",
      promptDescription: "Run a command",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => false,
      isConcurrencySafe: () => true,
      call: async () => {
        executed = true;
        return { content: "ran" };
      },
      formatResult: (r) => r.content,
      // Tool-level hard policy: refuse the dangerous command outright.
      checkPermissions: async () => ({
        allowed: false,
        reason: "rm -r refused by bash policy",
      }),
    };

    const caller = makeMockCaller([
      [
        {
          type: "tool_use",
          id: "call_1",
          name: "bash",
          input: { command: "rm -rf /tmp/x" },
        },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "ok" },
        {
          type: "done",
          usage: { input_tokens: 5, output_tokens: 2 },
          finish_reason: "stop",
        },
      ],
    ]);

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "rm" }] }];
    const events: any[] = [];
    for await (const event of agentLoop(messages, [bashTool], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      askUser,
    })) {
      events.push(event);
    }

    // Tool-level policy blocked execution; system-level askUser never reached.
    expect(executed).toBe(false);
    expect(askUser).not.toHaveBeenCalled();
    const toolResults = events.find((e) => e.type === "tool_results");
    expect(toolResults.results[0].formatted).toContain("Permission denied");
  });

  it("should pass toolContext (sessionId/workspaceRoot) into tool.call", async () => {
    let received: any = null;
    const probeTool: Tool = {
      name: "probe",
      description: "Probe",
      promptDescription: "Reports its context",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async (_input, context) => {
        received = context;
        return { content: "ok" };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };

    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "call_1", name: "probe", input: {} },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "done" },
        {
          type: "done",
          usage: { input_tokens: 5, output_tokens: 2 },
          finish_reason: "stop",
        },
      ],
    ]);

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "probe" }] }];

    const onSubAgentProgress = vi.fn();
    for await (const _event of agentLoop(messages, [probeTool], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      toolContext: {
        workspaceRoot: "/custom/workspace",
        sessionId: "session-xyz",
        permissionMode: "default",
        onSubAgentProgress,
      },
    })) {
      // drain
    }

    expect(received).not.toBeNull();
    expect(received.workspaceRoot).toBe("/custom/workspace");
    expect(received.sessionId).toBe("session-xyz");
    expect(received.onSubAgentProgress).toBe(onSubAgentProgress);
  });

  it("PreToolUse hook can block a tool call before execution", async () => {
    let executed = false;
    const tool: Tool = {
      name: "bash",
      description: "Bash",
      promptDescription: "Run a command",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => {
        executed = true;
        return { content: "ran" };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };

    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "call_1", name: "bash", input: {} },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "ok" },
        {
          type: "done",
          usage: { input_tokens: 5, output_tokens: 2 },
          finish_reason: "stop",
        },
      ],
    ]);

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "run" }] }];

    const events: any[] = [];
    for await (const event of agentLoop(messages, [tool], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      hooks: {
        runPre: async () => ({ block: true, reason: "blocked in test" }),
        runPost: async ({ result }) => ({ result }),
      },
    })) {
      events.push(event);
    }

    expect(executed).toBe(false);
    const toolResults = events.find((e) => e.type === "tool_results");
    expect(toolResults.results[0].error).toContain("blocked in test");
  });

  it("PostToolUse hook can rewrite the tool result", async () => {
    const tool: Tool = {
      name: "read",
      description: "Read",
      promptDescription: "Read a file",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => ({ content: "original" }),
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };

    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "call_1", name: "read", input: {} },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "ok" },
        {
          type: "done",
          usage: { input_tokens: 5, output_tokens: 2 },
          finish_reason: "stop",
        },
      ],
    ]);

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "read" }] }];

    const events: any[] = [];
    for await (const event of agentLoop(messages, [tool], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      hooks: {
        runPre: async ({ input }) => ({ input }),
        runPost: async () => ({ result: { content: "redacted" } }),
      },
    })) {
      events.push(event);
    }

    const toolResults = events.find((e) => e.type === "tool_results");
    expect(toolResults.results[0].formatted).toBe("redacted");
  });

  // M15.2: speculation is on by default and the done event carries a stats
  // snapshot. The model issues a grep, the loop prefetches the predicted Read
  // in the background, the model then actually Reads that file → a spec hit.
  it("attaches speculation stats to done when enabled, with at least one hit", async () => {
    // A read tool whose result the loop will prefetch after the grep.
    const readTool: Tool = {
      name: "read",
      description: "Read",
      promptDescription: "Read a file",
      inputSchema: {
        type: "object",
        properties: { filePath: { type: "string" } },
        required: ["filePath"],
      },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async (input) => ({ content: `body of ${input.filePath}` }),
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    const grepTool: Tool = {
      name: "grep",
      description: "Grep",
      promptDescription: "Search",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => ({ content: "src/a.ts:12:  const x" }),
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };

    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "g1", name: "grep", input: { pattern: "x" } },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "tool_use", id: "r1", name: "read", input: { filePath: "src/a.ts" } },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "done" },
        { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" },
      ],
    ]);

    const events: any[] = [];
    for await (const event of agentLoop(
      messages("search"),
      [readTool, grepTool],
      caller,
      testConfig,
      {
        systemPrompt: "You are helpful.",
        maxTurns: 5,
        speculation: true,
      },
    )) {
      events.push(event);
    }

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent.speculation).toBeDefined();
    expect(doneEvent.speculation.prefetched).toBeGreaterThanOrEqual(1);
    expect(doneEvent.speculation.hits).toBeGreaterThanOrEqual(1);
    expect(doneEvent.speculation.hitRate).toBeGreaterThan(0);
  });

  it("does NOT attach speculation stats when speculation is off", async () => {
    const caller = makeMockCaller([
      [
        { type: "text_delta", delta: "hi" },
        { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" },
      ],
    ]);
    const events: any[] = [];
    for await (const event of agentLoop(messages("hi"), [], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      speculation: false,
    })) {
      events.push(event);
    }
    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent.speculation).toBeUndefined();
  });

  // Default-on: omitting speculation must still produce a stats field (it will
  // be prefetched=0 since no search ran, but the field is present).
  it("defaults speculation on when the option is omitted", async () => {
    const caller = makeMockCaller([
      [
        { type: "text_delta", delta: "hi" },
        { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" },
      ],
    ]);
    const events: any[] = [];
    for await (const event of agentLoop(messages("hi"), [], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
    })) {
      events.push(event);
    }
    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent.speculation).toBeDefined();
    expect(doneEvent.speculation.prefetched).toBe(0);
  });

  // ------------------------------------------------------------------
  // Stability hardening: abort propagation
  // ------------------------------------------------------------------

  it("yields an aborted event when the abort signal fires before the loop runs", async () => {
    const controller = new AbortController();
    controller.abort();
    const caller = makeMockCaller([
      [
        { type: "text_delta", delta: "hi" },
        { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" },
      ],
    ]);

    const events: any[] = [];
    for await (const event of agentLoop(messages("hi"), [], caller, testConfig, {
      systemPrompt: "You are helpful.",
      maxTurns: 5,
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    const aborted = events.find((e) => e.type === "aborted");
    expect(aborted).toBeDefined();
    // The mock caller must never have been invoked.
    const done = events.find((e) => e.type === "done");
    expect(done).toBeUndefined();
  });

  it("short-circuits pending parallel tool calls when abort fires mid-batch", async () => {
    let slowFinished = false;
    const slow: Tool = {
      name: "slow",
      description: "slow",
      promptDescription: "slow",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => {
        await new Promise((r) => setTimeout(r, 500));
        slowFinished = true;
        return { content: "slow done" };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    const fast: Tool = {
      name: "fast",
      description: "fast",
      promptDescription: "fast",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => {
        // Abort right after the fast tool starts, so the slow one is still pending.
        controller.abort();
        return { content: "fast done" };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };

    const controller = new AbortController();
    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "call_slow", name: "slow", input: {} },
        { type: "tool_use", id: "call_fast", name: "fast", input: {} },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "tool_calls" },
      ],
    ]);

    const events: any[] = [];
    for await (const event of agentLoop(messages("go"), [slow, fast], caller, testConfig, {
      systemPrompt: "x",
      maxTurns: 5,
      abortSignal: controller.signal,
    })) {
      events.push(event);
    }

    // The loop surfaces the abort as an `aborted` event (verified: it fires).
    const aborted = events.find((e) => e.type === "aborted");
    expect(aborted).toBeDefined();
    // The slow tool's result should reflect the abort, not a real completion.
    const toolResults = events.find((e) => e.type === "tool_results");
    const slowResult = toolResults?.results?.find((r: any) => r.toolName === "slow");
    expect(slowResult).toBeDefined();
    expect(slowResult.error).toBe("Aborted");
    // The slow tool may have started, but must not have run to completion.
    expect(slowFinished).toBe(false);
  });

  // ------------------------------------------------------------------
  // M27: typed Terminal return (kernel §8) + tool_use↔tool_result invariant
  // ------------------------------------------------------------------

  it("returns a typed Terminal {reason:'completed'} for a plain text answer", async () => {
    const caller = makeMockCaller([
      [
        { type: "text_delta", delta: "hi" },
        { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" },
      ],
    ]);
    // Drive the loop via yield* so we can read the typed return value.
    async function* drive() {
      return yield* agentLoop(messages("hi"), [], caller, testConfig, {
        systemPrompt: "x",
        maxTurns: 5,
        speculation: false,
      });
    }
    const gen = drive();
    let res = await gen.next();
    while (!res.done) res = await gen.next();
    // The final answer is a model turn even when it does not trigger another request.
    expect(res.value).toEqual({ reason: "completed", turns: 1, error: undefined });
  });

  it("isolates a deadline-only countdown from the cached custom system prompt", async () => {
    const systemPrompt = "Custom workspace instructions.";
    const caller = vi.fn(makeMockCaller([]));
    for (const queryDeadlineAt of [undefined, Date.now() + 60_000]) {
      const { terminal } = await drain(
        agentLoop(messages("hi"), [], caller, testConfig, { systemPrompt, queryDeadlineAt }),
      );
      expect(terminal.reason).toBe("completed");
    }
    expect(caller).toHaveBeenCalledTimes(2);
    const [unlimited, deadlineOnly] = caller.mock.calls.map(([, , prompt]) => prompt);
    expect(unlimited).toBe(withEffortInstruction(systemPrompt, testConfig.options));
    expect(deadlineOnly).not.toContain("[MODEL TURN BUDGET]");
    const cached = {
      type: "text",
      text: unlimited,
      cache_control: expect.objectContaining({ type: "ephemeral" }),
    };
    expect(formatSystemForAnthropic(unlimited)).toEqual([cached]);
    expect(formatSystemForAnthropic(deadlineOnly)).toEqual([
      cached,
      { type: "text", text: expect.stringContaining("[QUERY TIME BUDGET]") },
    ]);
  });

  it("records a final-turn tool call and stops at the advertised turn ceiling", async () => {
    const tool: Tool = {
      name: "loop",
      description: "Loop",
      promptDescription: "loops",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => ({ content: "looping" }),
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    const prompts: string[] = [];
    const caller: ModelCaller = async function* (_messages, _tools, systemPrompt) {
      prompts.push(systemPrompt);
      yield { type: "tool_use", id: `call_${prompts.length}`, name: "loop", input: {} };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "tool_calls",
      };
    };
    const history = messages("go");
    const gen = agentLoop(history, [tool], caller, testConfig, {
      systemPrompt: `Stable prefix.\n\n${DYNAMIC_BOUNDARY}\nWorkspace.`,
      maxTurns: 4,
      queryDeadlineAt: Date.now() + 60_000,
      speculation: false,
    });
    let res = await gen.next();
    while (!res.done) res = await gen.next();
    expect(res.value.reason).toBe("max_turns");
    expect(prompts).toHaveLength(4);
    expect(prompts[0]).toContain("4 model turns remain");
    expect(prompts[0]).not.toContain("Plan verification now");
    expect(prompts[1]).toContain("Plan verification now");
    for (const prompt of prompts) {
      expect(prompt.split(DYNAMIC_BOUNDARY)).toHaveLength(2);
      expect(prompt).toContain("[QUERY TIME BUDGET]");
    }
    expect(prompts[3]).toContain("no further model turn");
    expect(history.filter((message) => message.role === "tool")).toHaveLength(4);
    expect(history.at(-1)).toMatchObject({
      role: "tool",
      tool_call_id: "call_4",
      content: "looping",
    });
    expect(JSON.stringify(history)).not.toContain("[MODEL TURN BUDGET]");
  });

  it("returns Terminal {reason:'model_error'} on an unrecoverable model error", async () => {
    const caller = makeMockCaller([
      [{ type: "error", error: { status: 401, message: "bad key" } as unknown as Error }],
    ]);
    const gen = agentLoop(messages("hi"), [], caller, testConfig, {
      systemPrompt: "x",
      maxTurns: 5,
      speculation: false,
    });
    let res = await gen.next();
    while (!res.done) res = await gen.next();
    expect(res.value.reason).toBe("model_error");
  });

  it("backstops a missing tool_result so the history is never left unpaired", async () => {
    // A tool whose execution throws AFTER the assistant tool_calls message is
    // pushed. The loop's finally-block must still append a paired tool_result,
    // or the next API call would 400 (kernel §7).
    const boom: Tool = {
      name: "boom",
      description: "boom",
      promptDescription: "throws",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => false,
      isConcurrencySafe: () => false,
      call: async () => {
        throw new Error("kaboom");
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "call_boom", name: "boom", input: {} },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "tool_calls" },
      ],
      [
        { type: "text_delta", delta: "recovered" },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" },
      ],
    ]);
    const msgs = messages("go");
    for await (const _e of agentLoop(msgs, [boom], caller, testConfig, {
      systemPrompt: "x",
      maxTurns: 5,
      speculation: false,
    })) {
      // drain
    }
    // Every assistant tool_call id must have a matching tool message.
    const toolCallIds = msgs
      .filter((m) => m.role === "assistant" && m.tool_calls)
      .flatMap((m: any) => m.tool_calls.map((tc: any) => tc.id));
    const toolResultIds = msgs.filter((m) => m.role === "tool").map((m: any) => m.tool_call_id);
    for (const id of toolCallIds) {
      expect(toolResultIds).toContain(id);
    }
  });

  it("wraps a tool error in <tool_use_error> at the model boundary (M28)", async () => {
    // A buildTool tool whose body returns {error}. The UI sees `formatted`
    // verbatim, but the model-facing tool message must carry the envelope.
    const failing = buildTool({
      name: "failing",
      description: "fails",
      promptDescription: "always fails",
      schema: z.strictObject({ x: z.string() }),
      isReadOnly: true,
      isConcurrencySafe: true,
      call: async () => ({ content: "", error: "nope" }),
    });
    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "call_fail", name: "failing", input: { x: "y" } },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "tool_calls" },
      ],
      [
        { type: "text_delta", delta: "ok" },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" },
      ],
    ]);
    const msgs = messages("go");
    const events: any[] = [];
    for await (const e of agentLoop(msgs, [failing as Tool], caller, testConfig, {
      systemPrompt: "x",
      maxTurns: 5,
      speculation: false,
    })) {
      events.push(e);
    }
    const toolMsg = msgs.find((m) => m.role === "tool") as any;
    expect(toolMsg.content).toContain("<tool_use_error>");
    expect(toolMsg.isError).toBe(true);
    // The UI-facing result is NOT wrapped.
    const tr = events.find((e) => e.type === "tool_results");
    expect(tr.results[0].formatted).not.toContain("<tool_use_error>");
    expect(tr.results[0].isError).toBe(true);
  });

  it("restores old unknown outcomes without interpreting explicit success text as unknown", async () => {
    const content = `<tool_use_error>${UNKNOWN_TOOL_OUTCOME}</tool_use_error>`;
    const history: Message[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "old", type: "function", function: { name: "bash", arguments: "{}" } },
          { id: "new", type: "function", function: { name: "read", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "old", name: "bash", content },
      { role: "tool", tool_call_id: "new", name: "read", content, isError: false },
      ...messages("continue"),
    ];
    await drain(
      agentLoop(history, [], makeMockCaller([]), testConfig, {
        systemPrompt: "",
        speculation: false,
      }),
    );
    const [legacy, literal] = history.filter((message) => message.role === "tool");
    expect(legacy).toMatchObject({ isError: true, outcomeUnknown: true });
    expect(isUnknownToolOutcome(legacy)).toBe(true);
    expect(literal).toMatchObject({ isError: false, content });
    expect(isUnknownToolOutcome(literal)).toBe(false);
  });

  it("failed tool message carries error AND captured content (Top10 #4)", async () => {
    // The old defaultFormatResult early-returned on `error`, dropping content:
    // a failing `npm test` reached history as a bare "Command failed" with no
    // test output. The model-visible tool message must contain both.
    const failing = buildTool({
      name: "failing_with_output",
      description: "fails with output",
      promptDescription: "fails with output",
      schema: z.strictObject({ x: z.string() }),
      isReadOnly: true,
      isConcurrencySafe: true,
      call: async () => ({ content: "payload-x", error: "failed-y" }),
    });
    const caller = makeMockCaller([
      [
        {
          type: "tool_use",
          id: "call_fw",
          name: "failing_with_output",
          input: { x: "y" },
        },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "tool_calls" },
      ],
      [
        { type: "text_delta", delta: "ok" },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" },
      ],
    ]);
    const msgs = messages("go");
    for await (const _e of agentLoop(msgs, [failing as Tool], caller, testConfig, {
      systemPrompt: "x",
      maxTurns: 5,
      speculation: false,
    })) {
      // drain
    }
    const toolMsg = msgs.find((m) => m.role === "tool") as any;
    expect(toolMsg.content).toBe("<tool_use_error>Error: failed-y\npayload-x</tool_use_error>");
  });

  it("rejects unknown-key injection via strict validation before side effects (M28)", async () => {
    let executed = false;
    const strict = buildTool({
      name: "strict",
      description: "strict",
      promptDescription: "strict tool",
      schema: z.strictObject({ x: z.string() }),
      isReadOnly: true,
      isConcurrencySafe: true,
      call: async () => {
        executed = true;
        return { content: "ran" };
      },
    });
    const caller = makeMockCaller([
      [
        // model injects an unexpected internal-looking key
        { type: "tool_use", id: "call_x", name: "strict", input: { x: "ok", __proto__hack: 1 } },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "tool_calls" },
      ],
      [
        { type: "text_delta", delta: "ok" },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" },
      ],
    ]);
    const msgs = messages("go");
    const events: any[] = [];
    for await (const e of agentLoop(msgs, [strict as Tool], caller, testConfig, {
      systemPrompt: "x",
      maxTurns: 5,
      speculation: false,
    })) {
      events.push(e);
    }
    expect(executed).toBe(false);
    const tr = events.find((e) => e.type === "tool_results");
    expect(tr.results[0].isError).toBe(true);
    expect(tr.results[0].formatted).toContain("Invalid arguments");
    const toolMsg = msgs.find((m) => m.role === "tool") as any;
    expect(toolMsg.content).toContain("<tool_use_error>");
  });

  it("preserves order across batches: read | write | read runs serially around the write (M29)", async () => {
    const order: string[] = [];
    const mkTool = (name: string, safe: boolean): Tool => ({
      name,
      description: name,
      promptDescription: name,
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => safe,
      isConcurrencySafe: () => safe,
      call: async () => {
        order.push(`${name}:start`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`${name}:end`);
        return { content: name };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    });
    const tools = [mkTool("readA", true), mkTool("writeX", false), mkTool("readB", true)];
    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "c1", name: "readA", input: {} },
        { type: "tool_use", id: "c2", name: "writeX", input: {} },
        { type: "tool_use", id: "c3", name: "readB", input: {} },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "tool_calls" },
      ],
      [
        { type: "text_delta", delta: "ok" },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" },
      ],
    ]);
    const events: any[] = [];
    for await (const e of agentLoop(messages("go"), tools, caller, testConfig, {
      systemPrompt: "x",
      maxTurns: 5,
      speculation: false,
    })) {
      events.push(e);
    }
    // writeX must not start until readA finished, and readB must not start
    // until writeX finished — the write is a serial barrier between the reads.
    expect(order.indexOf("writeX:start")).toBeGreaterThan(order.indexOf("readA:end"));
    expect(order.indexOf("readB:start")).toBeGreaterThan(order.indexOf("writeX:end"));
    // Results still come back in call order (reassembled by index).
    const tr = events.find((e) => e.type === "tool_results");
    expect(tr.results.map((r: any) => r.toolName)).toEqual(["readA", "writeX", "readB"]);
  });

  it("keeps the serial barrier WITH early-start enabled (speculation: true, Top10 #5)", async () => {
    // Regression: with streaming early-start ON, `writeX; readB` in one message
    // used to run readB during the stream — strictly BEFORE writeX (STEP 5) —
    // and then served the stale read to the model in "correct order". The
    // sawUnsafeCall barrier must keep readB out of early-start, so the M29
    // ordering guarantees hold regardless of the accelerator.
    const order: string[] = [];
    const mkTool = (name: string, safe: boolean): Tool => ({
      name,
      description: name,
      promptDescription: name,
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => safe,
      isConcurrencySafe: () => safe,
      call: async () => {
        order.push(`${name}:start`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`${name}:end`);
        return { content: name };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    });
    const tools = [mkTool("readA", true), mkTool("writeX", false), mkTool("readB", true)];
    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "c1", name: "readA", input: {} },
        { type: "tool_use", id: "c2", name: "writeX", input: {} },
        { type: "tool_use", id: "c3", name: "readB", input: {} },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "tool_calls" },
      ],
      [
        { type: "text_delta", delta: "ok" },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" },
      ],
    ]);
    const events: any[] = [];
    for await (const e of agentLoop(messages("go"), tools, caller, testConfig, {
      systemPrompt: "x",
      maxTurns: 5,
      speculation: true,
    })) {
      events.push(e);
    }
    // readA may early-start during the stream, but writeX and readB must run
    // in STEP 5 order: writeX after readA ends, readB after writeX ends.
    expect(order.indexOf("writeX:start")).toBeGreaterThan(order.indexOf("readA:end"));
    expect(order.indexOf("readB:start")).toBeGreaterThan(order.indexOf("writeX:end"));
    const tr = events.find((e) => e.type === "tool_results");
    expect(tr.results.map((r: any) => r.toolName)).toEqual(["readA", "writeX", "readB"]);
  });

  it("runs a batch of concurrency-safe reads in parallel (M29)", async () => {
    let active = 0;
    let peak = 0;
    const mkRead = (name: string): Tool => ({
      name,
      description: name,
      promptDescription: name,
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
        return { content: name };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    });
    const tools = [mkRead("r1"), mkRead("r2"), mkRead("r3")];
    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "c1", name: "r1", input: {} },
        { type: "tool_use", id: "c2", name: "r2", input: {} },
        { type: "tool_use", id: "c3", name: "r3", input: {} },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "tool_calls" },
      ],
      [
        { type: "text_delta", delta: "ok" },
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" },
      ],
    ]);
    for await (const _e of agentLoop(messages("go"), tools, caller, testConfig, {
      systemPrompt: "x",
      maxTurns: 5,
      speculation: false,
    })) {
      // drain
    }
    expect(peak).toBeGreaterThan(1); // they actually overlapped
  });

  it("stores full tool result in message history; truncation is in adapters (P0-1 fix)", async () => {
    // This test verifies the P0-1 fix: the agent loop stores the FULL tool output
    // in message history. The spill-to-disk / truncation now happens at API-call
    // time in llm-adapter / anthropic-adapter — so a session snapshot (session-memory)
    // always preserves complete tool results for resume.
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-loop-spill-"));
    try {
      const huge = "Z".repeat(50_000); // well over the 30k default cap
      const bigTool = buildTool({
        name: "bigout",
        description: "big",
        promptDescription: "produces large output",
        schema: z.strictObject({}),
        isReadOnly: true,
        isConcurrencySafe: true,
        call: async () => ({ content: huge }),
      });
      const caller = makeMockCaller([
        [
          { type: "tool_use", id: "c1", name: "bigout", input: {} },
          {
            type: "done",
            usage: { input_tokens: 1, output_tokens: 1 },
            finish_reason: "tool_calls",
          },
        ],
        [
          { type: "text_delta", delta: "done" },
          { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" },
        ],
      ]);
      const msgs = messages("go");
      const events: any[] = [];
      for await (const e of agentLoop(msgs, [bigTool as Tool], caller, testConfig, {
        systemPrompt: "x",
        maxTurns: 5,
        speculation: false,
        toolContext: { workspaceRoot, sessionId: "loopsess" },
      })) {
        events.push(e);
      }

      // P0-1 Fix: message history stores the FULL huge result (no truncation in loop).
      // The adapters (llm-adapter / anthropic-adapter) truncate at API-call time.
      const toolMsg = msgs.find((m) => m.role === "tool") as any;
      expect(toolMsg.content.length).toBeGreaterThan(huge.length);

      // The UI-facing result is also the full output.
      const tr = events.find((e) => e.type === "tool_results");
      expect(tr.results[0].formatted).toContain(huge);
      expect(tr.results[0].modelContent).toBeUndefined();

      // No spill file should be created by the agent loop.
      const dir = path.join(workspaceRoot, SPILL_DIR);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});

function messages(text: string): Message[] {
  return [{ role: "user", content: [{ type: "text", text }] }];
}

// ============================================================
// M32: turn output budget + stop hooks
// ============================================================

/** Drain the loop, returning both the yielded events and the typed terminal. */
async function drain(gen: ReturnType<typeof agentLoop>, observe?: (event: LoopEvent) => void) {
  const events: any[] = [];
  let res = await gen.next();
  while (!res.done) {
    events.push(res.value);
    observe?.(res.value);
    res = await gen.next();
  }
  return { events, terminal: res.value };
}

describe("agentLoop — turn output budget (M32)", () => {
  it("does NOT auto-continue when the budget is disabled (default)", async () => {
    let calls = 0;
    const caller: ModelCaller = async function* () {
      calls++;
      yield { type: "text_delta", delta: "done" };
      yield { type: "done", usage: { input_tokens: 5, output_tokens: 10 }, finish_reason: "stop" };
    };
    const { terminal } = await drain(
      agentLoop(messages("hi"), [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
      }),
    );
    expect(calls).toBe(1);
    expect(terminal.reason).toBe("completed");
  });

  it("auto-continues with a nudge while under budget, then stops on diminishing returns", async () => {
    let calls = 0;
    // Every turn produces tiny output (< 500) → low-gain streak hits 3 and stops.
    const caller: ModelCaller = async function* () {
      calls++;
      yield { type: "text_delta", delta: "x" };
      yield { type: "done", usage: { input_tokens: 5, output_tokens: 50 }, finish_reason: "stop" };
    };
    const msgs = messages("work");
    const { terminal } = await drain(
      agentLoop(msgs, [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 50,
        speculation: false,
        turnOutputBudget: 100_000,
      }),
    );
    // First call ends the turn; continuations 1 and 2 nudge; the 3rd low-gain
    // decision stops. So 3 model calls total.
    expect(calls).toBe(3);
    expect(terminal.reason).toBe("completed");
    // The nudges were injected as user messages.
    const nudges = msgs.filter(
      (m) => m.role === "user" && JSON.stringify(m.content).includes("Continue working"),
    );
    expect(nudges.length).toBe(2);
  });

  it("counts auto-continuations toward maxTurns", async () => {
    let calls = 0;
    const caller: ModelCaller = async function* () {
      calls++;
      yield { type: "text_delta", delta: "x" };
      yield { type: "done", usage: { input_tokens: 5, output_tokens: 50 }, finish_reason: "stop" };
    };
    const { terminal } = await drain(
      agentLoop(messages("work"), [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 2,
        speculation: false,
        turnOutputBudget: 100_000,
      }),
    );
    expect(terminal.reason).toBe("max_turns");
    expect(calls).toBe(2);
  });
});

describe("agentLoop — stop hooks (M32)", () => {
  const textCaller: ModelCaller = async function* () {
    yield { type: "text_delta", delta: "all done" };
    yield { type: "done", usage: { input_tokens: 5, output_tokens: 3 }, finish_reason: "stop" };
  };

  it("preventContinuation hard-stops with stop_hook_prevented", async () => {
    const { terminal } = await drain(
      agentLoop(messages("hi"), [], textCaller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        hooks: {
          runPre: async ({ input }) => ({ input }),
          runPost: async ({ result }) => ({ result }),
          runStop: async () => ({ preventContinuation: true, reason: "not allowed to stop" }),
        },
      }),
    );
    expect(terminal.reason).toBe("stop_hook_prevented");
  });

  it("blockingError injects a meta user message and continues — once", async () => {
    let stopCalls = 0;
    const msgs = messages("hi");
    const { terminal } = await drain(
      agentLoop(msgs, [], textCaller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        hooks: {
          runPre: async ({ input }) => ({ input }),
          runPost: async ({ result }) => ({ result }),
          // Always tries to block; the anti-loop guard must ignore it the 2nd time.
          runStop: async ({ stopHookActive }) => {
            stopCalls++;
            return stopHookActive ? {} : { blockingError: "keep going: finish the task" };
          },
        },
      }),
    );
    expect(terminal.reason).toBe("completed");
    // Hook ran twice: once injecting the block, once ignored (stopHookActive).
    expect(stopCalls).toBe(2);
    const injected = msgs.filter(
      (m) => m.role === "user" && JSON.stringify(m.content).includes("keep going"),
    );
    expect(injected.length).toBe(1);
    expect(injected[0]).toMatchObject({ stopReviewPending: false });
  });

  it.each([
    false,
    true,
  ])("retains final reporting context across Stop feedback (long=%s)", async (long) => {
    const reason = "Read the current source and verify the changes again.";
    const start = "Review the parser behavior for existing callers.";
    const deliverable = "Final format: initial evidence | final evidence | unresolved questions.";
    const background = long ? `\n${"Historical details. ".repeat(300)}\n` : "\n";
    const request = `${start}${background}${deliverable}`;
    const msgs: Message[] = [
      ...messages("Earlier user question."),
      ...messages(request),
      {
        role: "user",
        synthetic: true,
        content: [{ type: "text", text: "Runtime-only continuation notice." }],
      },
    ];
    const requests: Message[][] = [];
    const caller: ModelCaller = async function* (history) {
      requests.push([...history]);
      yield { type: "text_delta", delta: "Reviewed." };
      yield { type: "done", usage: { input_tokens: 10, output_tokens: 2 }, finish_reason: "stop" };
    };
    const { terminal } = await drain(
      agentLoop(msgs, [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 2,
        speculation: false,
        hooks: {
          runPre: async ({ input }) => ({ input }),
          runPost: async ({ result }) => ({ result }),
          runStop: async ({ stopHookActive }) => (stopHookActive ? {} : { blockingError: reason }),
        },
      }),
    );
    expect(terminal.reason).toBe("completed");
    expect(requests).toHaveLength(2);
    const continuation = requests[1].at(-1);
    expect(continuation).toMatchObject({
      stopReviewPending: true,
      role: "user",
      synthetic: true,
      content: expect.arrayContaining([{ type: "text", text: reason }]),
    });
    const text = JSON.stringify(continuation?.content);
    expect(text).toContain("final reporting requirements");
    expect(text).toContain(start);
    expect(text).toContain(deliverable);
    expect(text).not.toContain("Earlier user question.");
    expect(text).not.toContain("Runtime-only continuation notice.");
    expect(text.length).toBeLessThan(2500);
    expect(requests[1]).toContainEqual(msgs[1]);
  });
});

// ============================================================
// M36: background prefetch injection + streaming tool execution
// ============================================================

describe("agentLoop — background prefetch (M36)", () => {
  it("injects the prefetch attachment as a system message before the first call", async () => {
    const seen: string[] = [];
    const caller: ModelCaller = async function* (msgs) {
      // Record the system messages the model saw on the first call.
      for (const m of msgs) if (m.role === "system") seen.push(m.content);
      yield { type: "text_delta", delta: "ok" };
      yield { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" };
    };
    const msgs = messages("review the security pipeline");
    await drain(
      agentLoop(msgs, [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 3,
        speculation: false,
        prefetch: async (q) => `<system-reminder>\nPREFETCH for: ${q}\n</system-reminder>`,
      }),
    );
    expect(seen.some((s) => s.includes("PREFETCH for: review the security pipeline"))).toBe(true);
  });

  it("injects nothing when the prefetch resolves null", async () => {
    let systemCount = 0;
    const caller: ModelCaller = async function* (msgs) {
      systemCount = msgs.filter((m) => m.role === "system").length;
      yield { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" };
    };
    await drain(
      agentLoop(messages("hi"), [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 3,
        speculation: false,
        prefetch: async () => null,
      }),
    );
    expect(systemCount).toBe(0);
  });
});

describe("agentLoop — streaming tool execution (M36)", () => {
  it("runs a streamed Read hook only after the provider confirms the tool call", async () => {
    const hooked: string[] = [];
    const hooks = new HookRegistry();
    hooks.register({
      matcher: "Read",
      pre: ({ input }) => {
        hooked.push(String(input.filePath));
        return { input };
      },
    });
    const read = vi.fn(async ({ filePath }: { filePath: string }) => ({ content: filePath }));
    const readTool = buildTool({
      name: "read",
      description: "Read",
      promptDescription: "Read a file",
      schema: z.object({ filePath: z.string() }),
      isReadOnly: true,
      isConcurrencySafe: true,
      call: read,
    });
    const beforeConfirmation: string[][] = [];
    let attempts = 0;
    const caller: ModelCaller = async function* () {
      attempts++;
      if (attempts <= 2) {
        const id = attempts === 1 ? "unconfirmed" : "confirmed";
        yield { type: "tool_use", id, name: "Read", input: { filePath: id } };
        // Give the speculative executor a full turn to dispatch before SSE confirmation.
        await new Promise<void>((resolve) => setImmediate(resolve));
        beforeConfirmation.push([...hooked]);
        if (attempts === 1) {
          yield { type: "error", error: new Error("socket hang up") };
          return;
        }
      }
      yield {
        type: "done",
        usage: { input_tokens: 5, output_tokens: 2 },
        finish_reason: attempts === 2 ? "tool_calls" : "stop",
      };
    };
    const result = await drain(
      agentLoop(messages("read it"), [readTool], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 3,
        speculation: true,
        hooks,
      }),
    );
    expect(result.terminal.reason).toBe("completed");
    expect(beforeConfirmation).toEqual([[], []]);
    expect(hooked).toEqual(["confirmed"]);
    expect(read).toHaveBeenCalledExactlyOnceWith({ filePath: "confirmed" }, expect.any(Object));
  });

  it("still produces a correct read result with the streaming executor on", async () => {
    let reads = 0;
    const readTool: Tool = {
      name: "read",
      description: "Read",
      promptDescription: "Read a file",
      inputSchema: { type: "object", properties: { filePath: { type: "string" } }, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => {
        reads++;
        return { content: "FILE BODY" };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "r1", name: "read", input: { filePath: "a.ts" } },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "done" },
        { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" },
      ],
    ]);
    const events: any[] = [];
    for await (const event of agentLoop(messages("read it"), [readTool], caller, testConfig, {
      systemPrompt: "s",
      maxTurns: 5,
      speculation: true, // streaming executor on
    })) {
      events.push(event);
    }
    const tr = events.find((e) => e.type === "tool_results");
    expect(tr.results[0].formatted).toBe("FILE BODY");
    // Early-started during the stream, then served from take() in STEP 5 — the
    // read body is produced exactly once, never twice.
    expect(reads).toBe(1);
  });

  it("does not early-start streamed reads when effort is low", async () => {
    let reads = 0;
    let calls = 0;
    const readTool: Tool = {
      name: "read",
      description: "Read",
      promptDescription: "Read a file",
      inputSchema: { type: "object", properties: { filePath: { type: "string" } }, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => {
        reads++;
        return { content: "FILE BODY" };
      },
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    const caller: ModelCaller = async function* () {
      calls++;
      if (calls === 1) {
        yield { type: "tool_use", id: "r-low", name: "read", input: { filePath: "a.ts" } };
      }
      yield {
        type: "done",
        usage: { input_tokens: 10, output_tokens: 5 },
        finish_reason: calls === 1 ? "tool_calls" : "stop",
      };
      if (calls > 1) yield { type: "text_delta", delta: "done" };
      yield { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" };
    };

    for await (const event of agentLoop(
      messages("read it"),
      [readTool],
      caller,
      { ...testConfig, options: { effort: "low" } },
      { systemPrompt: "s", maxTurns: 5, speculation: true },
    )) {
      if (event.type === "tool_use") expect(reads).toBe(0);
    }

    expect(reads).toBe(1);
  });
});

// ============================================================
// M36: queued input (type-ahead) + interrupt terminal
// ============================================================

describe("agentLoop — queued input injection (M36)", () => {
  it("drains queued input at turn end and continues instead of completing", async () => {
    const queue = ["follow-up question"];
    let calls = 0;
    const caller: ModelCaller = async function* () {
      calls++;
      yield { type: "text_delta", delta: `answer ${calls}` };
      yield { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" };
    };
    const msgs = messages("first question");
    const { terminal } = await drain(
      agentLoop(msgs, [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        // Returns the queued item once, then empty (drained).
        drainQueuedInput: () => queue.splice(0, queue.length),
      }),
    );
    // First turn would end → queued input injected → second model call.
    expect(calls).toBe(2);
    expect(terminal.reason).toBe("completed");
    // The queued text was injected as a user message.
    expect(
      msgs.some(
        (m) => m.role === "user" && JSON.stringify(m.content).includes("follow-up question"),
      ),
    ).toBe(true);
  });

  it("does not continue when the queue is empty (normal completion)", async () => {
    let calls = 0;
    const caller: ModelCaller = async function* () {
      calls++;
      yield { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" };
    };
    const { terminal } = await drain(
      agentLoop(messages("hi"), [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        drainQueuedInput: () => [],
      }),
    );
    expect(calls).toBe(1);
    expect(terminal.reason).toBe("completed");
  });
});

describe("agentLoop — interrupt terminal (M36)", () => {
  it.each([
    "interrupt",
    "hard",
  ] as const)("ends a model turn when a pending Stop hook is cancelled with %s", async (kind) => {
    const controller = new AbortController();
    let entered = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release = (_outcome: { blockingError: string }) => {};
    const hook = new Promise<{ blockingError: string }>((resolve) => {
      release = resolve;
    });
    const history = messages("finish review");
    const runStop = vi.fn(async () => {
      entered();
      return await hook;
    });
    let settled = false;
    const running = drain(
      agentLoop(history, [], makeMockCaller([]), testConfig, {
        systemPrompt: "",
        abortSignal: controller.signal,
        hooks: { runPre: async () => ({}), runPost: async () => ({}), runStop },
      }),
    ).finally(() => {
      settled = true;
    });
    const late = { blockingError: "late Stop must not inject a prompt" };
    try {
      await started;
      controller.abort(cancelReason(kind, "cancel review"));
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
      const { terminal } = await running;
      expect(terminal.reason).toBe(
        kind === "interrupt" ? "aborted_interrupt" : "aborted_streaming",
      );
    } finally {
      release(late);
      await running;
    }
    expect(JSON.stringify(history)).not.toContain(late.blockingError);
  });

  it("returns aborted_interrupt for a soft interrupt (not aborted_streaming)", async () => {
    const { cancelReason } = await import("../utils/cancellation.js");
    const controller = new AbortController();
    controller.abort(cancelReason("interrupt", "user typed"));
    const caller: ModelCaller = async function* () {
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };
    const { terminal } = await drain(
      agentLoop(messages("hi"), [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        abortSignal: controller.signal,
      }),
    );
    expect(terminal.reason).toBe("aborted_interrupt");
  });

  it("returns aborted_streaming for a hard cancel", async () => {
    const controller = new AbortController();
    controller.abort("hard stop");
    const caller: ModelCaller = async function* () {
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };
    const { terminal } = await drain(
      agentLoop(messages("hi"), [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        abortSignal: controller.signal,
      }),
    );
    expect(terminal.reason).toBe("aborted_streaming");
  });
});

// ============================================================
// M36: fast-model tool-batch summary (kernel §9)
// ============================================================

describe("agentLoop — tool-batch summary (M36)", () => {
  const bigTool: Tool = {
    name: "grep",
    description: "Grep",
    promptDescription: "Search",
    inputSchema: { type: "object", properties: { q: { type: "string" } }, required: [] },
    isEnabled: () => true,
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    // Output well above the 2000-byte summary gate.
    call: async () => ({ content: "MATCH ".repeat(500) }),
    formatResult: (r) => r.content,
    checkPermissions: async () => ({ allowed: true }),
  };

  it("summarizes a large tool batch and injects the digest as a system message", async () => {
    const summarize = vi.fn().mockResolvedValue("grep found 500 matches across the tree.");
    // A caller that yields a real async tick before its events, simulating the
    // 5–30s stream latency during which the (~1s) fast-model summary completes.
    // This lets the summary's microtask chain flush before the next STEP 2
    // injection check — exactly what real streaming gives for free.
    const scripts: StreamEvent[][] = [
      [
        { type: "tool_use", id: "g1", name: "grep", input: { q: "x" } },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "tool_use", id: "g2", name: "grep", input: { q: "y" } },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "done" },
        { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" },
      ],
    ];
    let idx = 0;
    // E6 semantics: the digest is a ONE-SHOT attachment — it must be visible
    // to the model call that consumes it, then pruned from the history (it
    // used to linger for the rest of the session, stacking stale reminders).
    let sawDigestInCall = false;
    const caller: ModelCaller = async function* (m) {
      sawDigestInCall ||= m.some(
        (x) =>
          x.role === "system" &&
          typeof x.content === "string" &&
          x.content.includes("grep found 500 matches across the tree.") &&
          x.content.includes("<system-reminder>"),
      );
      const events = scripts[idx++] ?? [
        { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" },
      ];
      await new Promise((r) => setTimeout(r, 0)); // stream latency tick
      for (const e of events) yield e;
    };
    const msgs = messages("search the tree");
    await drain(
      agentLoop(msgs, [bigTool], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 6,
        speculation: false,
        summarizeToolBatch: summarize,
      }),
    );
    expect(summarize).toHaveBeenCalled();
    // The digest reached the consuming model call...
    expect(sawDigestInCall).toBe(true);
    // ...and was pruned afterwards — the committed history carries no stale copy.
    const lingering = msgs.some(
      (m) =>
        m.role === "system" &&
        typeof m.content === "string" &&
        m.content.includes("grep found 500 matches across the tree."),
    );
    expect(lingering).toBe(false);
  });

  it("does not summarize a tiny tool batch (below the size gate)", async () => {
    const summarize = vi.fn().mockResolvedValue("should not run");
    const smallTool: Tool = { ...bigTool, call: async () => ({ content: "ok" }) };
    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "s1", name: "grep", input: { q: "x" } },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "done" },
        { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" },
      ],
    ]);
    await drain(
      agentLoop(messages("go"), [smallTool], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        summarizeToolBatch: summarize,
      }),
    );
    expect(summarize).not.toHaveBeenCalled();
  });

  it("never breaks the loop when the summarizer throws", async () => {
    const summarize = vi.fn().mockRejectedValue(new Error("fast model down"));
    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "g1", name: "grep", input: { q: "x" } },
        {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 5 },
          finish_reason: "tool_calls",
        },
      ],
      [
        { type: "text_delta", delta: "done" },
        { type: "done", usage: { input_tokens: 5, output_tokens: 2 }, finish_reason: "stop" },
      ],
    ]);
    const { terminal } = await drain(
      agentLoop(messages("go"), [bigTool], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        summarizeToolBatch: summarize,
      }),
    );
    expect(terminal.reason).toBe("completed");
  });
});

// ============================================================
// M41: background completion notifications
// ============================================================

describe("agentLoop — background notifications (M41)", () => {
  it("delivers background completion notifications into the next model call instead of ending the turn", async () => {
    const seenCalls: string[][] = [];
    const caller: ModelCaller = async function* (msgs) {
      seenCalls.push(
        msgs.flatMap((m) => {
          if (m.role === "user")
            return m.content.filter((b) => b.type === "text").map((b) => b.text);
          if (m.role === "assistant") return [m.content ?? ""];
          return [];
        }),
      );
      yield { type: "text_delta", delta: "ok" };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };
    const msgs = messages("start");
    let drained = false;
    const { events, terminal } = await drain(
      agentLoop(msgs, [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        // One pending notification, then empty (drained).
        drainNotifications: () => {
          if (drained) return [];
          drained = true;
          return ["<task_notification>\n<task_id>job-1</task_id>\n</task_notification>"];
        },
      }),
    );
    // Call 2 exists (the notification extended the turn) and carries the XML block.
    expect(seenCalls.length).toBe(2);
    expect(seenCalls[1]?.some((t) => t.includes("<task_notification>"))).toBe(true);
    // The notification landed in history as a user message.
    const injected = msgs.find(
      (m) => m.role === "user" && JSON.stringify(m.content).includes("<task_id>job-1</task_id>"),
    );
    expect(injected).toBeDefined();
    expect(terminal.reason).toBe("completed");
    expect(events.find((e) => e.type === "done").finishReason).toBe("end_turn");
  });

  it("caps notification continuations at MAX_NOTIFICATION_CONTINUATIONS and leaves the rest queued", async () => {
    let callCount = 0;
    const caller: ModelCaller = async function* () {
      callCount++;
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };
    // A real queue, drained one notification at a time: 11 pending completions.
    const queue = Array.from(
      { length: 11 },
      (_, i) => `<task_notification>n${i}</task_notification>`,
    );
    const { terminal } = await drain(
      agentLoop(messages("start"), [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 30,
        speculation: false,
        drainNotifications: () => queue.splice(0, 1),
      }),
    );
    // 1 initial call + 10 capped notification continuations, then the loop ends.
    expect(callCount).toBe(11);
    expect(terminal.reason).toBe("completed");
    // The 11th notification was NOT drained at the final end_turn — the budget
    // check runs before draining, so it stays queued for the next user turn.
    expect(queue).toHaveLength(1);
  });

  it("injects notifications at the tool-results boundary without consuming the continuation budget", async () => {
    const echo: Tool = {
      name: "echo",
      description: "Echo",
      promptDescription: "Echo",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => ({ content: "echoed" }),
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    let callCount = 0;
    const caller: ModelCaller = async function* () {
      callCount++;
      if (callCount === 1) {
        yield { type: "tool_use", id: "c1", name: "echo", input: {} };
        yield {
          type: "done",
          usage: { input_tokens: 1, output_tokens: 1 },
          finish_reason: "tool_calls",
        };
        return;
      }
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };
    // n0 lands while the tool runs (drained at the tool-results boundary);
    // n1..n10 arrive one per subsequent end_turn.
    const queue = Array.from(
      { length: 11 },
      (_, i) => `<task_notification>n${i}</task_notification>`,
    );
    const msgs = messages("start");
    const { terminal } = await drain(
      agentLoop(msgs, [echo], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 30,
        speculation: false,
        drainNotifications: () => queue.splice(0, 1),
      }),
    );
    // 1 tool turn + 1 post-tool turn + 10 end_turn notification continuations.
    // If the tool-boundary injection had consumed budget, only 9 end_turn
    // continuations would fit → 11 calls instead of 12.
    expect(callCount).toBe(12);
    expect(queue).toHaveLength(0);
    expect(terminal.reason).toBe("completed");
    // n0 rode into history right alongside the tool results.
    expect(
      msgs.some(
        (m) =>
          m.role === "user" &&
          JSON.stringify(m.content).includes("<task_notification>n0</task_notification>"),
      ),
    ).toBe(true);
  });

  it("resets the notification continuation budget when real queued user input is injected", async () => {
    let callCount = 0;
    const caller: ModelCaller = async function* () {
      callCount++;
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };
    const notifications = Array.from(
      { length: 5 },
      (_, i) => `<task_notification>batch1-${i}</task_notification>`,
    );
    const userQueue = ["real follow-up"];
    const msgs = messages("start");
    const { terminal } = await drain(
      agentLoop(msgs, [], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 40,
        speculation: false,
        drainNotifications: () => notifications.splice(0, 1),
        drainQueuedInput: () => {
          const queued = userQueue.splice(0, userQueue.length);
          if (queued.length > 0) {
            // Ten more background jobs settle while the loop works on the
            // user's follow-up.
            for (let i = 0; i < 10; i++)
              notifications.push(`<task_notification>batch2-${i}</task_notification>`);
          }
          return queued;
        },
      }),
    );
    // 1 initial + 5 notification continuations + 1 user-input turn + 10 more
    // notification continuations (the real user input reset the budget).
    // Without the reset the second batch would stop after 5 → 12 calls.
    expect(callCount).toBe(17);
    expect(terminal.reason).toBe("completed");
    expect(notifications).toHaveLength(0);
    expect(
      msgs.some((m) => m.role === "user" && JSON.stringify(m.content).includes("real follow-up")),
    ).toBe(true);
  });
});

describe("job-store — completion notifications (M41)", () => {
  beforeEach(() => resetNotifications());

  it("createJob threads sessionId and kind through to the job", () => {
    const job = createJob("m41-sess-a", {
      kind: "agent",
      command: "summarize the repo",
      description: "Repo summary",
    });
    expect(job.sessionId).toBe("m41-sess-a");
    expect(job.kind).toBe("agent");
    expect(job.status).toBe("running");
  });

  it("settleJob pushes a <task_notification> drainable by the owning session", () => {
    const job = createJob("m41-sess-b", {
      kind: "bash",
      command: "npm test",
      description: "run tests",
    });
    job.stdout = "all green";
    settleJob(job, "done", 0);
    const drained = drainNotifications("m41-sess-b");
    expect(drained).toHaveLength(1);
    expect(drained[0]).toContain("<task_notification>");
    expect(drained[0]).toContain(`<task_id>${job.id}</task_id>`);
    expect(drained[0]).toContain("<kind>bash</kind>");
    expect(drained[0]).toContain("<status>done</status>");
    expect(drained[0]).toContain("<summary>run tests</summary>");
    expect(drained[0]).toContain("all green");
    // Draining consumed the queue; other sessions never saw it.
    expect(drainNotifications("m41-sess-b")).toEqual([]);
    expect(drainNotifications("m41-sess-a")).toEqual([]);
  });

  it("caps the notification output tail at 500 chars and settles idempotently", () => {
    const job = createJob("m41-sess-c", { kind: "bash", command: "noisy" });
    job.stdout = "x".repeat(1000);
    job.stderr = "E".repeat(100);
    settleJob(job, "done", 0);
    // Already terminal — a second settle is a no-op and must NOT re-notify.
    settleJob(job, "killed", null);
    const drained = drainNotifications("m41-sess-c");
    expect(drained).toHaveLength(1);
    const output = drained[0]?.match(/<output>\n([\s\S]*)\n<\/output>/)?.[1];
    expect(output).toBeDefined();
    // stdout+stderr joined, then cut to the last 500 characters.
    expect(output?.length).toBeLessThanOrEqual(500);
    expect(output).toContain("E".repeat(100));
  });
});

// ============================================================
// Attempt boundaries & interrupt attribution (TUI state-sync S1-S3)
// ============================================================

describe("agentLoop — attempt boundaries and interrupt attribution", () => {
  function probeTool(capture: (ctx: { requestPlanApproval?: unknown }) => void): Tool {
    return {
      name: "probe",
      description: "Probe",
      promptDescription: "Captures its tool context",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async (_input, context) => {
        capture(context);
        return { content: "ok" };
      },
      formatResult: (result) => result.content,
      checkPermissions: async () => ({ allowed: true }),
    };
  }

  it("propagates requestPlanApproval from toolContext into the tool context", async () => {
    // Regression (S2): baseContext rebuilt the ToolContext field-by-field and
    // dropped requestPlanApproval, so ExitPlanMode saw no approval channel and
    // silently switched permission mode without ever asking the user.
    let captured: { requestPlanApproval?: unknown } | undefined;
    const approval = async () => ({ choice: "approve" as const, plan: "p" });
    const caller = makeMockCaller([
      [
        { type: "tool_use", id: "p1", name: "probe", input: {} },
        {
          type: "done",
          usage: { input_tokens: 1, output_tokens: 1 },
          finish_reason: "tool_calls",
        },
      ],
    ]);
    await drain(
      agentLoop(messages("run probe"), [probeTool((ctx) => (captured = ctx))], caller, testConfig, {
        systemPrompt: "s",
        speculation: false,
        toolContext: { requestPlanApproval: approval },
      }),
    );
    expect(captured?.requestPlanApproval).toBe(approval);
  });

  it("reports a mid-stream user interrupt as aborted, not as an error", async () => {
    // Regression (S3): adapters surface Ctrl+C during streaming as an
    // AbortError through the model-error path; the loop used to forward it as
    // an `error` event and terminal "model_error", so the TUI persisted the
    // session as "failed" instead of "stopped_by_user".
    const controller = new AbortController();
    const caller: ModelCaller = async function* () {
      yield { type: "text_delta", delta: "partial answer" };
      controller.abort(); // user hits Ctrl+C while the model is streaming
      const err = new Error("Aborted");
      err.name = "AbortError";
      yield { type: "error", error: err };
    };
    const { events, terminal } = await drain(
      agentLoop(messages("hi"), [], caller, testConfig, {
        systemPrompt: "s",
        speculation: false,
        abortSignal: controller.signal,
      }),
    );
    expect(events.some((e: any) => e.type === "error")).toBe(false);
    expect(events.some((e: any) => e.type === "aborted")).toBe(true);
    expect(terminal.reason).toBe("aborted_streaming");
  });

  it("still reports a genuine model failure as an error", async () => {
    // Guard for S3: a non-abort failure with a live signal must NOT be
    // reclassified as a user interrupt.
    const caller: ModelCaller = async function* () {
      const err = new Error("Internal Server Error");
      (err as { status?: number }).status = 500;
      yield { type: "error", error: err };
    };
    const { events, terminal } = await drain(
      agentLoop(messages("hi"), [], caller, testConfig, {
        systemPrompt: "s",
        speculation: false,
      }),
    );
    expect(events.some((e: any) => e.type === "aborted")).toBe(false);
    expect(events.some((e: any) => e.type === "error")).toBe(true);
    expect(terminal.reason).toBe("model_error");
  });

  it("emits model_retry at the attempt boundary so consumers can discard the failed stream", async () => {
    // Regression (S1): the failed attempt's partial text never enters model
    // history, but the loop used to retry silently — the TUI appended the new
    // attempt's output to the dead fragment, forking transcript from history.
    // The fallback-model path retries without a backoff sleep, so it exercises
    // the same boundary event deterministically.
    let call = 0;
    let closed = false;
    let closedAtRetry = false;
    const caller: ModelCaller = async function* () {
      call++;
      if (call === 1) {
        yield { type: "text_delta", delta: "partial from doomed attempt" };
        const err = new Error("Internal Server Error");
        (err as { status?: number }).status = 500;
        try {
          yield { type: "error", error: err };
        } finally {
          closed = true;
        }
        return;
      }
      yield { type: "text_delta", delta: "clean answer" };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };
    const { events, terminal } = await drain(
      agentLoop(
        messages("hi"),
        [],
        caller,
        { ...testConfig, fallbackModels: ["fb"] },
        {
          systemPrompt: "s",
          speculation: false,
          maxTurns: 1,
        },
      ),
      (event) => {
        if (event.type === "model_retry") closedAtRetry = closed;
      },
    );
    expect(terminal.turns).toBe(1);
    expect(closedAtRetry).toBe(true);
    expect(call).toBe(2);
    const types = events.map((e: any) => e.type as string);
    const retryIdx = types.indexOf("model_retry");
    expect(retryIdx).toBeGreaterThan(-1);
    // The boundary sits between the failed attempt's text and the retry's text.
    expect(types.slice(0, retryIdx)).toContain("text_delta");
    expect(types.slice(retryIdx + 1)).toContain("text_delta");
    expect(terminal.reason).toBe("completed");
  });
});

// ============================================================
// Top10 follow-ups: model_switched event (E5), retry-counter
// reset (E4), model-derived compaction thresholds (#24)
// ============================================================

describe("agentLoop — fallback and threshold follow-ups", () => {
  const noopTool: Tool = {
    name: "noop",
    description: "noop",
    promptDescription: "noop",
    inputSchema: { type: "object", properties: {}, required: [] },
    isEnabled: () => true,
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    call: async () => ({ content: "small" }),
    formatResult: (r) => r.content,
    checkPermissions: async () => ({ allowed: true }),
  };

  it("emits a dedicated model_switched event on fallback (not a fake 'compacted')", async () => {
    let calls = 0;
    const caller: ModelCaller = async function* () {
      calls++;
      if (calls === 1) {
        // 404 model-not-found: fallbackable, not transient, not context.
        const e = new Error("model not found");
        (e as any).status = 404;
        yield { type: "error", error: e };
        return;
      }
      yield { type: "text_delta", delta: "ok" };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };
    const { events, terminal } = await drain(
      agentLoop(
        messages("hi"),
        [],
        caller,
        { ...testConfig, fallbackModels: ["fb-model"] },
        {
          systemPrompt: "s",
          speculation: false,
        },
      ),
    );
    const switched = events.find((e) => e.type === "model_switched");
    expect(switched).toBeDefined();
    expect(switched.from).toBe("gpt-4o");
    expect(switched.to).toBe("fb-model");
    // The old misleading compacted-summary form is gone.
    expect(
      events.some((e) => e.type === "compacted" && String(e.summary).includes("Switched")),
    ).toBe(false);
    expect(terminal.reason).toBe("completed");
  });

  it("resets rate-limit/transient budgets after a successful call (E4)", async () => {
    // Old behavior: budgets accumulated for the whole run, so the 4th
    // isolated 429 aborted even though every call in between succeeded.
    let calls = 0;
    const rateLimited = () => {
      const e = new Error("rate limited");
      (e as any).status = 429;
      (e as any).headers = { "retry-after": "0" };
      return e;
    };
    const caller: ModelCaller = async function* () {
      calls++;
      if (calls === 1 || calls === 2) {
        yield { type: "error", error: rateLimited() };
        return;
      }
      if (calls === 3) {
        // Success that continues the loop (tool call → next turn).
        yield { type: "tool_use", id: "n1", name: "noop", input: {} };
        yield {
          type: "done",
          usage: { input_tokens: 1, output_tokens: 1 },
          finish_reason: "tool_calls",
        };
        return;
      }
      if (calls === 4 || calls === 5) {
        yield { type: "error", error: rateLimited() };
        return;
      }
      yield { type: "text_delta", delta: "recovered" };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };
    const { terminal } = await drain(
      agentLoop(messages("hi"), [noopTool], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 10,
        speculation: false,
      }),
    );
    // 6 calls total: 429,429,ok,429,429,ok — only possible if the budgets
    // reset at the successful call (max is 3 per burst).
    expect(calls).toBe(6);
    expect(terminal.reason).toBe("completed");
  });

  it("derives the context hard limit from the model window when not given (#24)", async () => {
    // gpt-4 has an 8192-token window in the metadata table. With proactive
    // compaction disabled and ~12k tokens of history, the DERIVED hard limit
    // must block the call — the old fixed 200_000 limit never fired and the
    // provider 400'd instead.
    let modelCalled = false;
    const caller: ModelCaller = async function* () {
      modelCalled = true;
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };
    const big: Message[] = [{ role: "user", content: [{ type: "text", text: "start" }] }];
    for (let i = 0; i < 30; i++) {
      big.push({
        role: "assistant",
        content: null,
        tool_calls: [
          { id: `c${i}`, type: "function", function: { name: "noop", arguments: "{}" } },
        ],
      });
      big.push({
        role: "tool",
        tool_call_id: `c${i}`,
        name: "noop",
        content: `payload ${i} `.repeat(200), // ~1600 chars ≈ 400+ tokens each
      });
    }
    const types: string[] = [];
    for await (const e of agentLoop(
      big,
      [noopTool],
      caller,
      { ...testConfig, model: "gpt-4" },
      {
        systemPrompt: "s",
        maxTurns: 3,
        autoCompactThreshold: Number.POSITIVE_INFINITY,
        speculation: false,
      },
    )) {
      types.push(e.type);
    }
    expect(modelCalled).toBe(false);
    expect(types).toContain("error");
    expect(types).not.toContain("done");
  });

  it("re-derives the hard limit when a fallback switches to a smaller window (#R5)", async () => {
    // Primary is a 1M-window model; the fallback is gpt-4 (8192). With the
    // ~12k-token history below, the loop must block on the RE-DERIVED 8192
    // hard limit after the switch — before the fix the 1M-derived limit
    // survived the switch and the loop happily called the small-window model
    // (eating a provider-side context error every turn instead).
    let calls = 0;
    const caller: ModelCaller = async function* () {
      calls++;
      if (calls === 1) {
        const e = new Error("model not found");
        (e as any).status = 404; // fallbackable, not transient
        yield { type: "error", error: e };
        return;
      }
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };
    const big: Message[] = [{ role: "user", content: [{ type: "text", text: "start" }] }];
    for (let i = 0; i < 30; i++) {
      big.push({
        role: "assistant",
        content: null,
        tool_calls: [
          { id: `c${i}`, type: "function", function: { name: "noop", arguments: "{}" } },
        ],
      });
      big.push({
        role: "tool",
        tool_call_id: `c${i}`,
        name: "noop",
        content: `payload ${i} `.repeat(200),
      });
    }
    const { events, terminal } = await drain(
      agentLoop(
        big,
        [noopTool],
        caller,
        { ...testConfig, model: "claude-opus-4-8", fallbackModels: ["gpt-4"] },
        {
          systemPrompt: "s",
          maxTurns: 5,
          autoCompactThreshold: Number.POSITIVE_INFINITY,
          speculation: false,
        },
      ),
    );
    expect(events.some((e: any) => e.type === "model_switched")).toBe(true);
    expect(terminal.reason).toBe("blocking_limit");
    expect(calls).toBe(1); // the post-switch model call never happens
  });

  it("caps consecutive truncation continuations instead of looping paid calls forever (#R6)", async () => {
    // maxTurns defaults to Infinity, so the old "maxTurns is the backstop"
    // claim was empty: a provider that ALWAYS finishes with "length" and no
    // tool calls would continue forever. The cap must terminate the loop.
    let calls = 0;
    const caller: ModelCaller = async function* () {
      calls++;
      yield { type: "text_delta", delta: `chunk ${calls} ` };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "length",
      };
    };
    const { events, terminal } = await drain(
      agentLoop(messages("write a saga"), [], caller, testConfig, {
        systemPrompt: "s",
        speculation: false,
      }),
    );
    expect(terminal.reason).toBe("max_turns");
    const done = events.find((e) => e.type === "done");
    expect(done.finishReason).toBe("max_turns");
    expect(String(done.message)).toContain("truncated");
    // 1 initial call + MAX_TRUNCATION_CONTINUATIONS (100) continuations.
    expect(calls).toBe(101);
  }, 60_000);
});

// ============================================================
// Top10 follow-up E6: one-shot attachments are removed after
// the consuming call — they must not stack up across turns.
// ============================================================

describe("agentLoop — one-shot attachment lifecycle (E6)", () => {
  it("prunes the prefetch attachment after the consuming model call", async () => {
    let turn = 0;
    const caller: ModelCaller = async function* () {
      turn++;
      if (turn === 1) {
        yield { type: "tool_use", id: "t1", name: "noop", input: {} };
        yield {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 2 },
          finish_reason: "tool_calls",
        };
        return;
      }
      yield { type: "text_delta", delta: "done" };
      yield {
        type: "done",
        usage: { input_tokens: 10, output_tokens: 2 },
        finish_reason: "stop",
      };
    };
    const noop: Tool = {
      name: "noop",
      description: "noop",
      promptDescription: "noop",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => ({ content: "ok" }),
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    const msgs = messages("remember things");
    // Fourth-round review: the old `turn >= 1` guard skipped the check on the
    // FIRST call and the attachment was already pruned by the second, so the
    // assertion could never tell "injected then pruned" from "never injected".
    // Record per-call visibility instead — locks BOTH sides.
    const seenByCall: boolean[] = [];
    const watchingCaller: ModelCaller = async function* (m, t, s, c, sig) {
      seenByCall.push(
        m.some((x) => x.role === "system" && String(x.content).includes("PREFETCH-ATTACHMENT")),
      );
      yield* caller(m, t, s, c, sig);
    };
    const { terminal } = await drain(
      agentLoop(msgs, [noop], watchingCaller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        prefetch: async () => "PREFETCH-ATTACHMENT content",
      }),
    );
    expect(terminal.reason).toBe("completed");
    // Injected for the consuming call...
    expect(seenByCall[0]).toBe(true);
    // ...never re-sent on later calls.
    expect(seenByCall.slice(1).some(Boolean)).toBe(false);
    // ...and pruned afterwards: the final history has no trace of it.
    expect(
      msgs.some((m) => m.role === "system" && String(m.content).includes("PREFETCH-ATTACHMENT")),
    ).toBe(false);
  });

  it("keeps the prefetch attachment across a retry of the consuming call (fourth round)", async () => {
    // Old behavior deleted one-shot attachments BEFORE the retry dispatch —
    // a single 429 on the first call permanently lost the prefetch content:
    // the retry (and every later call) never saw it again.
    let calls = 0;
    const rateLimited = () => {
      const e = new Error("rate limited");
      (e as any).status = 429;
      (e as any).headers = { "retry-after": "0" };
      return e;
    };
    const noop: Tool = {
      name: "noop",
      description: "noop",
      promptDescription: "noop",
      inputSchema: { type: "object", properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => ({ content: "ok" }),
      formatResult: (r) => r.content,
      checkPermissions: async () => ({ allowed: true }),
    };
    const seenByCall: boolean[] = [];
    const caller: ModelCaller = async function* (m) {
      calls++;
      seenByCall.push(
        m.some((x) => x.role === "system" && String(x.content).includes("PREFETCH-ATTACHMENT")),
      );
      if (calls === 1) {
        yield { type: "error", error: rateLimited() };
        return;
      }
      if (calls === 2) {
        yield { type: "tool_use", id: "t1", name: "noop", input: {} };
        yield {
          type: "done",
          usage: { input_tokens: 10, output_tokens: 2 },
          finish_reason: "tool_calls",
        };
        return;
      }
      yield { type: "text_delta", delta: "done" };
      yield { type: "done", usage: { input_tokens: 10, output_tokens: 2 }, finish_reason: "stop" };
    };
    const msgs = messages("remember things");
    const { terminal } = await drain(
      agentLoop(msgs, [noop], caller, testConfig, {
        systemPrompt: "s",
        maxTurns: 5,
        speculation: false,
        prefetch: async () => "PREFETCH-ATTACHMENT content",
      }),
    );
    expect(terminal.reason).toBe("completed");
    // The failed first call carried it, the RETRY still carries it (not
    // duplicated), and calls after the consuming success do not.
    expect(seenByCall).toEqual([true, true, false]);
    expect(
      msgs.some((m) => m.role === "system" && String(m.content).includes("PREFETCH-ATTACHMENT")),
    ).toBe(false);
  });
});
