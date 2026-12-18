// ============================================================
// Tests: Native Anthropic adapter
// ============================================================

import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import {
  anthropicCaller,
  convertMessagesToAnthropic,
  formatSystemForAnthropic,
  formatToolsForAnthropic,
} from "../anthropic-adapter.js";
import { createModelCaller } from "../llm-adapter.js";
import { buildSystemPrompt, DYNAMIC_BOUNDARY, renderSystemPrompt } from "../system-prompt.js";
import type { Message, ModelConfig, Tool } from "../types.js";

const testTool: Tool = {
  name: "read",
  description: "Read",
  promptDescription: "Read a file",
  inputSchema: {
    type: "object",
    properties: {
      filePath: { type: "string", description: "Path" },
    },
    required: ["filePath"],
  },
  isEnabled: () => true,
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  call: async () => ({ content: "ok" }),
  checkPermissions: async () => ({ allowed: true }),
  formatResult: (r) => r.content,
};

const anthropicConfig: ModelConfig = {
  provider: "anthropic",
  model: "claude-opus-4-8",
  apiKey: "test-key",
};

const openaiConfig: ModelConfig = {
  provider: "openai",
  model: "gpt-4o",
  apiKey: "test-key",
};

it("keeps an omitted stop reason distinguishable from a completed text response", async () => {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    const events = [
      {
        type: "message_start",
        message: {
          id: "summary",
          role: "assistant",
          type: "message",
          content: [],
          model: "fixture",
          stop_reason: null,
          usage: { input_tokens: 4, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Early notes" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_stop" },
    ];
    response.end(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const config = {
      ...anthropicConfig,
      baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    };
    const output = [];
    for await (const event of anthropicCaller(
      [],
      [],
      "Summarize",
      config,
      AbortSignal.timeout(5_000),
    )) {
      output.push(event);
    }
    expect(output).toContainEqual({ type: "text_delta", delta: "Early notes" });
    expect(output.at(-1)).toMatchObject({ type: "done", finish_reason: "unknown" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("Anthropic stream tool arguments at the output limit", () => {
  it.each([
    { stopReason: "max_tokens", closeTail: true, fallback: false },
    { stopReason: "max_tokens", closeTail: false, fallback: false },
    { stopReason: "tool_use", closeTail: true, fallback: true },
  ])("handles the partial last tool with stop_reason=$stopReason and block_stop=$closeTail", async ({
    stopReason,
    closeTail,
    fallback,
  }) => {
    const complete = [
      {
        id: "toolu_complete",
        chunks: ['{"filePa', 'th":"first.txt"}'],
        input: { filePath: "first.txt" },
      },
      { id: "toolu_empty", name: "empty_fixture", chunks: ["{}"], input: {} },
      { id: "toolu_empty_relay", name: "empty_fixture", chunks: [], input: {} },
      { id: "toolu_schema_invalid", chunks: ['{"other":false}'], input: { other: false } },
      { id: "toolu_relay", chunks: [], input: { filePath: "relay.txt" } },
    ];
    const initialTool = {
      type: "tool_use",
      id: "toolu_initial",
      name: "read",
      input: { filePath: "initial.txt" },
    };
    let responseReady!: (finish: () => void) => void;
    const ready = new Promise<() => void>((resolve) => (responseReady = resolve));
    const server = createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (type: string, fields: Record<string, unknown> = {}) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      const toolBlock = (
        index: number,
        id: string,
        chunks: string[],
        input = {},
        name = "read",
      ) => {
        send("content_block_start", {
          index,
          content_block: { type: "tool_use", id, name, input },
        });
        for (const partial_json of chunks)
          send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json } });
      };
      send("message_start", {
        message: {
          id: "msg_fixture",
          type: "message",
          role: "assistant",
          model: anthropicConfig.model,
          content: [initialTool, { ...initialTool, id: "toolu_initial_partial" }],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 7, output_tokens: 0 },
        },
      });
      send("content_block_delta", {
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"filePath":"initial-replaced.txt"' },
      });
      for (const [index, { id, chunks, input, name }] of complete.entries()) {
        toolBlock(index + 2, id, chunks, chunks.length ? {} : input, name);
        send("content_block_stop", { index: index + 2 });
      }
      const unclosed = complete.length + 2;
      toolBlock(unclosed, "toolu_unclosed_complete", ['{"filePath":"whole.txt"}']);
      const index = unclosed + 1;
      // Missing the final brace. The official SDK can still produce { filePath: ... }.
      toolBlock(index, "toolu_partial", ['{"filePath":"tail.txt"']);
      if (closeTail) send("content_block_stop", { index });
      responseReady(() => {
        if (response.writableEnded) return;
        send("message_delta", {
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: { output_tokens: 40 },
        });
        send("message_stop");
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const config = {
      ...anthropicConfig,
      baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    };
    const stream = anthropicCaller(
      [{ role: "user", content: [{ type: "text", text: "Inspect the source files." }] }],
      [
        testTool,
        {
          ...testTool,
          name: "empty_fixture",
          inputSchema: { type: "object", properties: {}, required: [] },
        },
      ],
      "Read the requested files.",
      config,
      AbortSignal.timeout(5_000),
    );
    try {
      const first = stream.next();
      const finish = await ready;
      finish();
      const remaining = [(await first).value];
      for await (const event of stream) remaining.push(event);
      const last = remaining.at(-1);
      expect(last?.type === "done" ? last.incompleteToolInputBytes : undefined).toBe(
        fallback
          ? undefined
          : Buffer.byteLength('{"filePath":"initial-replaced.txt"') +
              Buffer.byteLength('{"filePath":"tail.txt"'),
      );
      const terminal = expect.objectContaining({
        type: "done",
        finish_reason: stopReason === "max_tokens" ? "length" : "tool_use",
        usage: expect.objectContaining({ input_tokens: 7, output_tokens: 40 }),
      });
      expect(remaining).toEqual([
        initialTool,
        ...(fallback
          ? [
              {
                ...initialTool,
                id: "toolu_initial_partial",
                input: { filePath: "initial-replaced.txt" },
              },
            ]
          : []),
        ...complete.map(({ id, input, name = "read" }) => ({ type: "tool_use", id, name, input })),
        { ...initialTool, id: "toolu_unclosed_complete", input: { filePath: "whole.txt" } },
        ...(fallback
          ? [{ ...initialTool, id: "toolu_partial", input: { filePath: "tail.txt" } }]
          : []),
        terminal,
      ]);
    } finally {
      await stream.return(undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

it("streams completed tool blocks in request order before the message stops", async () => {
  let finish: (() => void) | undefined;
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, fields: Record<string, unknown> = {}) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    send("message_start", {
      message: {
        id: "msg_ordered",
        role: "assistant",
        type: "message",
        content: [],
        model: anthropicConfig.model,
        stop_reason: null,
        usage: { input_tokens: 2, output_tokens: 0 },
      },
    });
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (const [index, name] of ["Edit", "Read"].entries()) {
      send("content_block_start", {
        index: index + 1,
        content_block: { type: "tool_use", id: `toolu_${index}`, name, input: {} },
      });
    }
    send("content_block_stop", { index: 2 });
    send("content_block_stop", { index: 1 });
    send("content_block_stop", { index: 0 });
    finish = () => {
      send("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } });
      send("message_stop");
      response.end();
    };
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = {
    ...anthropicConfig,
    baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
  };
  const stream = anthropicCaller([], [], "Edit then read.", config, AbortSignal.timeout(5_000));
  try {
    expect((await stream.next()).value).toMatchObject({ type: "tool_use", name: "Edit" });
    expect((await stream.next()).value).toMatchObject({ type: "tool_use", name: "Read" });
    if (!finish) throw new Error("Missing local SSE response");
    finish();
    expect((await stream.next()).value).toMatchObject({ type: "done", finish_reason: "tool_use" });
  } finally {
    await stream.return(undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("formatSystemForAnthropic", () => {
  it("splits stable and dynamic sections and caches only the stable prefix", () => {
    const prompt = `stable instructions\n\n${DYNAMIC_BOUNDARY}\nvolatile workspace`;
    const system = formatSystemForAnthropic(prompt) as any[];

    expect(Array.isArray(system)).toBe(true);
    expect(system).toHaveLength(2);
    expect(system[0]).toEqual({
      type: "text",
      text: "stable instructions",
      cache_control: { type: "ephemeral" },
    });
    expect(system[1]).toEqual({
      type: "text",
      text: `${DYNAMIC_BOUNDARY}\nvolatile workspace`,
    });
  });

  it("adds cache_control when no dynamic boundary exists", () => {
    const system = formatSystemForAnthropic("all stable") as any[];
    expect(system).toEqual([
      {
        type: "text",
        text: "all stable",
        cache_control: { type: "ephemeral" },
      },
    ]);
  });

  it("works with the real system prompt builder", () => {
    const prompt = renderSystemPrompt(
      buildSystemPrompt({ workspaceRoot: "/tmp/project", tools: [] }),
    );
    const system = formatSystemForAnthropic(prompt) as any[];
    expect(system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(system[0].text).not.toContain(DYNAMIC_BOUNDARY);
    expect(system[1].text).toContain(DYNAMIC_BOUNDARY);
  });
});

describe("convertMessagesToAnthropic", () => {
  it("converts user text/image content", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "abc",
            },
          },
        ],
      },
    ];

    expect(convertMessagesToAnthropic(messages)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "abc" },
          },
        ],
      },
    ]);
  });

  it("converts assistant tool_calls to tool_use blocks", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: "I'll read it.",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "read", arguments: '{"filePath":"a.txt"}' },
          },
        ],
      },
    ];

    expect(convertMessagesToAnthropic(messages)).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "I'll read it." },
          {
            type: "tool_use",
            id: "call_1",
            name: "read",
            input: { filePath: "a.txt" },
          },
        ],
      },
    ]);
  });

  it("degrades malformed tool-call arguments to an empty input instead of throwing", () => {
    // Regression: a truncated/garbled arguments string (rare but possible
    // mid-stream / after a provider hiccup) must not crash the adapter.
    const messages: Message[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_bad",
            type: "function",
            function: { name: "read", arguments: "{not valid json" },
          },
        ],
      },
    ];

    const converted = convertMessagesToAnthropic(messages) as any[];
    expect(converted).toHaveLength(1);
    const block = converted[0].content[0];
    expect(block.type).toBe("tool_use");
    expect(block.id).toBe("call_bad");
    expect(block.name).toBe("read");
    expect(block.input).toEqual({});
  });

  it("treats empty tool-call arguments as an empty input", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_empty",
            type: "function",
            function: { name: "read", arguments: "" },
          },
        ],
      },
    ];

    const converted = convertMessagesToAnthropic(messages) as any[];
    expect(converted[0].content[0].input).toEqual({});
  });

  it("converts tool results to user tool_result blocks", () => {
    const messages: Message[] = [
      {
        role: "tool",
        tool_call_id: "call_1",
        name: "read",
        content: "file contents",
      },
    ];

    expect(convertMessagesToAnthropic(messages)).toEqual([
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "file contents",
          },
        ],
      },
    ]);
  });

  it("sends Anthropic failure flags for persisted and legacy results without mistaking literal output for failure", () => {
    const wrapped = "<tool_use_error>Error: nonzero exit\nactual: 3\nexpected: 4</tool_use_error>";
    const cases = [
      { id: "legacy-failure", state: { content: wrapped }, failed: true },
      { id: "literal-success", state: { content: wrapped, isError: false }, failed: false },
      {
        id: "partial-tag",
        state: { content: "<tool_use_error> comes from source" },
        failed: false,
      },
      {
        id: "archived-failure",
        state: { content: "Archived exit status", isError: true },
        failed: true,
      },
      {
        id: "unknown",
        state: { content: "Check the side effect", outcomeUnknown: true },
        failed: true,
      },
      {
        id: "pending-success",
        state: { content: wrapped, isError: false, outputPending: true },
        failed: false,
      },
      {
        id: "pending-failure",
        state: { content: "Failed before the post hook", isError: true, outputPending: true },
        failed: true,
      },
    ] as const;
    const saved: Message[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: cases.map(({ id }) => ({
          id,
          type: "function",
          function: { name: "bash", arguments: "{}" },
        })),
      },
      ...cases.map(({ id, state }) => ({
        role: "tool" as const,
        name: "bash",
        tool_call_id: id,
        ...state,
      })),
    ];
    const [, message] = convertMessagesToAnthropic(JSON.parse(JSON.stringify(saved)));
    expect(message.content).toEqual(
      cases.map(({ id, state, failed }) => ({
        type: "tool_result",
        tool_use_id: id,
        content: state.content,
        ...(failed && { is_error: true }),
      })),
    );
  });

  it("merges adjacent same-role messages for Anthropic", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "user", content: [{ type: "text", text: "two" }] },
    ];

    expect(convertMessagesToAnthropic(messages)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "one" },
          { type: "text", text: "two" },
        ],
      },
    ]);
  });

  it("converts base64 PDFs to document blocks, images to image blocks", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "application/pdf", data: "pdfdata" },
          },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "pngdata" },
          },
        ],
      },
    ];

    const [msg] = convertMessagesToAnthropic(messages) as any[];
    expect(msg.content[0].type).toBe("document");
    expect(msg.content[0].source.media_type).toBe("application/pdf");
    expect(msg.content[1].type).toBe("image");
    expect(msg.content[1].source.media_type).toBe("image/png");
  });
});

describe("formatToolsForAnthropic", () => {
  it("uses input_schema and prompt description", () => {
    expect(formatToolsForAnthropic([testTool])).toEqual([
      {
        name: "read",
        description: "Read a file",
        input_schema: testTool.inputSchema,
        // 12.3: the last (here only) tool carries a cache breakpoint.
        cache_control: { type: "ephemeral" },
      },
    ]);
  });
});

describe("createModelCaller routing", () => {
  it("returns different callers for anthropic and openai-compatible providers", () => {
    expect(createModelCaller(anthropicConfig)).not.toBe(createModelCaller(openaiConfig));
  });
});

// ============================================================
// Top10 follow-ups: cache breakpoints (A7①) + TTL switch (A7②)
// ============================================================

import { withMessageCacheBreakpoint } from "../anthropic-adapter.js";

function msg(role: "user" | "assistant", blocks: number): any {
  return {
    role,
    content: Array.from({ length: blocks }, (_, i) => ({ type: "text", text: `b${i}` })),
  };
}

function countBreakpoints(messages: any[]): number {
  let n = 0;
  for (const m of messages) {
    const blocks = typeof m.content === "string" ? [{ cache_control: undefined }] : m.content;
    for (const b of blocks) if (b?.cache_control) n++;
  }
  return n;
}

describe("withMessageCacheBreakpoint (A7)", () => {
  it("places exactly one breakpoint on short histories", () => {
    const out = withMessageCacheBreakpoint([msg("user", 2), msg("assistant", 2)]);
    expect(countBreakpoints(out)).toBe(1);
    const last: any = out[out.length - 1];
    expect(last.content[last.content.length - 1].cache_control).toMatchObject({
      type: "ephemeral",
    });
  });

  it("adds ONE mid breakpoint (15 blocks back) on long histories — total stays 2", () => {
    // 10 messages × 4 blocks = 40 blocks > 20 → mid breakpoint at ordinal 25.
    const msgs = Array.from({ length: 10 }, (_, i) => msg(i % 2 === 0 ? "user" : "assistant", 4));
    const out = withMessageCacheBreakpoint(msgs as any);
    expect(countBreakpoints(out)).toBe(2); // tail + mid — never more (4-cap budget)
    // The mid breakpoint is NOT on the final block.
    const last: any = out[out.length - 1];
    const midInLast = last.content.slice(0, -1).filter((b: any) => b.cache_control).length;
    const midElsewhere = countBreakpoints(out.slice(0, -1)) > 0 || midInLast > 0;
    expect(midElsewhere).toBe(true);
  });

  it("never mutates the input array", () => {
    const msgs = [msg("user", 3)];
    const before = JSON.stringify(msgs);
    withMessageCacheBreakpoint(msgs as any);
    expect(JSON.stringify(msgs)).toBe(before);
  });

  it("never mutates the input on the MID-breakpoint path either (#R4)", () => {
    // The mid branch used to write mBlocks[bi] in place — and toContentBlocks
    // hands back the ORIGINAL array for array content, so the caller's own
    // message block gained a cache_control. The main path only escaped this
    // because convertMessagesToAnthropic builds fresh arrays.
    const msgs = Array.from({ length: 10 }, (_, i) => msg(i % 2 === 0 ? "user" : "assistant", 4));
    const before = JSON.stringify(msgs);
    withMessageCacheBreakpoint(msgs as any);
    expect(JSON.stringify(msgs)).toBe(before);
  });

  it("CCR_CACHE_TTL_1H=1 upgrades breakpoints to the 1h TTL; default has none", () => {
    const out5m = withMessageCacheBreakpoint([msg("user", 1)]);
    const cc = (out5m[0] as any).content[0].cache_control;
    expect(cc).toEqual({ type: "ephemeral" });

    process.env.CCR_CACHE_TTL_1H = "1";
    try {
      const out1h = withMessageCacheBreakpoint([msg("user", 1)]);
      expect((out1h[0] as any).content[0].cache_control).toEqual({
        type: "ephemeral",
        ttl: "1h",
      });
    } finally {
      delete process.env.CCR_CACHE_TTL_1H;
    }
  });
});
