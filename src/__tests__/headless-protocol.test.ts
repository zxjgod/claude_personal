import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCliArgs } from "../cli-args.js";
import { headlessInputs, runHeadless } from "../headless.js";
import type { TaskState } from "../session-memory.js";
import { ReadTool } from "../tools/core/read.js";
import type { ContentBlock, Message, ModelCaller, ToolContext } from "../types.js";
import { required } from "./fixtures/required.js";

afterEach(() => {
  process.exitCode = 0;
});
it("delivers stream input before EOF and reports malformed input", async () => {
  const input = new PassThrough();
  const iterator = headlessInputs(parseCliArgs(["-p", "--input-format", "stream-json"]), input);
  const next = iterator.next();
  input.write(
    `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "live" }] } })}\n`,
  );
  expect(await next).toEqual({ done: false, value: "live" });
  input.end("malformed\n");
  await expect(iterator.next()).rejects.toThrow();
});
it("emits stable session results, validates structured output, and saves the conversation", async () => {
  const messages: Message[] = [];
  const emitted: string[] = [];
  const snapshots: Array<{ state: TaskState; roles: string[] }> = [];
  const save = async (saved: Message[], state: TaskState) => {
    snapshots.push({ state, roles: saved.map((message) => message.role) });
  };
  const caller: ModelCaller = async function* () {
    yield { type: "text_delta", delta: '{"count":2}' };
    yield { type: "done", usage: { input_tokens: 10, output_tokens: 5 }, finish_reason: "stop" };
  };
  await runHeadless({
    args: parseCliArgs([
      "-p",
      "fixture",
      "--output-format",
      "stream-json",
      "--json-schema",
      '{"type":"object","required":["count"],"properties":{"count":{"type":"integer"}}}',
    ]),
    input: Readable.from([]),
    emit: (value) => emitted.push(value),
    messages,
    tools: [],
    callModel: caller,
    config: { provider: "custom", model: "fixture", apiKey: "unused" },
    context: { workspaceRoot: process.cwd(), sessionId: "headless-probe", permissionMode: "plan" },
    save,
    systemPrompt: "",
  });
  const events = emitted.map((line) => JSON.parse(line));
  expect(events[0]).toMatchObject({ type: "system", subtype: "init" });
  expect(events.at(-1)).toMatchObject({
    type: "result",
    session_id: "headless-probe",
    is_error: false,
    num_turns: 1,
    structured_output: { count: 2 },
  });
  expect(snapshots).toEqual([
    { state: "waiting_for_model", roles: ["user"] },
    { state: "paused", roles: ["user", "assistant"] },
  ]);
  expect(messages.some((message) => message.role === "assistant")).toBe(true);
});

const okCaller: ModelCaller = async function* () {
  yield { type: "text_delta", delta: "ok" };
  yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
};

function headlessDeps(overrides: {
  argv: string[];
  input: NodeJS.ReadableStream;
  emitted: string[];
  save?: (messages: Message[]) => Promise<void>;
}) {
  const messages: Message[] = [];
  return {
    args: parseCliArgs(overrides.argv),
    input: overrides.input,
    emit: (value: string) => overrides.emitted.push(value),
    messages,
    tools: [],
    callModel: okCaller,
    config: { provider: "custom" as const, model: "fixture", apiKey: "unused" },
    context: {
      workspaceRoot: process.cwd(),
      sessionId: "headless-fix",
      permissionMode: "plan" as const,
    },
    save: overrides.save ?? (async () => {}),
    systemPrompt: "",
  };
}

it("reports the turn limit for a blocked final answer and accepts the next input", async () => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["--input-format", "stream-json", "--output-format", "stream-json", "--max-turns", "1"],
    input: Readable.from(
      ["first", "next"].map(
        (input_id) => `${JSON.stringify({ type: "user", input_id, content: "hi" })}\n`,
      ),
    ),
    emitted,
  });
  const callModel = vi.fn(okCaller);
  const runStop = vi
    .fn()
    .mockResolvedValueOnce({ blockingError: "verify the answer" })
    .mockResolvedValue({});
  await runHeadless({
    ...deps,
    callModel,
    hooks: { runPre: async () => ({}), runPost: async () => ({}), runStop },
  });
  expect(callModel).toHaveBeenCalledTimes(2);
  expect(
    emitted.map((line) => JSON.parse(line)).filter((frame) => frame.type === "result"),
  ).toEqual([
    expect.objectContaining({
      input_id: "first",
      session_id: deps.context.sessionId,
      subtype: "error_max_turns",
      is_error: true,
      errors: ["max_turns"],
      num_turns: 1,
      result: "ok",
    }),
    expect.objectContaining({
      input_id: "next",
      subtype: "success",
      is_error: false,
      result: "ok",
    }),
  ]);
});

it("keeps a hook exception with the exact text max_turns an execution error", async () => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["-p", "hi", "--output-format", "json", "--max-turns", "1"],
    input: Readable.from([]),
    emitted,
  });
  await runHeadless({
    ...deps,
    hooks: {
      runPre: async () => ({}),
      runPost: async () => ({}),
      runStop: vi.fn().mockRejectedValue("max_turns"),
    },
  });
  expect(JSON.parse(emitted[0] ?? "{}")).toMatchObject({
    subtype: "error_during_execution",
    is_error: true,
    errors: ["max_turns"],
    result: "ok",
  });
});

it("reviews completed responses and returns the full revised JSON after provider continuations", async () => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: [
      "-p",
      "report both checks",
      "--output-format",
      "json",
      "--json-schema",
      '{"type":"object","required":["initial","final"]}',
    ],
    input: Readable.from([]),
    emitted,
  });
  const responses = [
    { text: "discarded draft", reason: "length" },
    { text: " ending", reason: "stop" },
    { text: '{"initial":"failed",', reason: "pause_turn" },
    { text: '"final":', reason: "length" },
    { text: '"passed"}', reason: "stop" },
  ] as const;
  let requests = 0;
  const reviews: number[] = [];
  await runHeadless({
    ...deps,
    hooks: {
      runPre: async () => ({}),
      runPost: async () => ({}),
      runStop: async () => {
        reviews.push(requests);
        return reviews.length === 1 ? { blockingError: "Check the revision and return JSON." } : {};
      },
    },
    callModel: async function* () {
      const { text, reason } = responses[requests++];
      yield { type: "text_delta", delta: text };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: reason };
    },
  });
  expect(reviews).toEqual([2, 5]);
  expect(JSON.parse(emitted[0])).toMatchObject({
    is_error: false,
    result: '{"initial":"failed","final":"passed"}',
    structured_output: { initial: "failed", final: "passed" },
  });
});

it("keeps the provider truncation guard distinct from the query turn ceiling", async () => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["-p", "hi", "--output-format", "json", "--max-turns", "200"],
    input: Readable.from([]),
    emitted,
  });
  await runHeadless({
    ...deps,
    callModel: async function* () {
      yield { type: "text_delta", delta: "partial" };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "length" };
    },
  });
  const result = JSON.parse(emitted[0] ?? "{}");
  expect(result).toMatchObject({
    subtype: "error_during_execution",
    is_error: true,
    errors: ["max_turns"],
    result: "partial",
  });
  expect(result.num_turns).toBeLessThan(200);
});

it("routes an exact --print review and passes other review text through as user input", async () => {
  const print = headlessDeps({
    argv: ["-p", "/review", "--output-format", "stream-json"],
    input: Readable.from([]),
    emitted: [],
  });
  await runHeadless({
    ...print,
    callModel: async function* (messages, tools, ...args) {
      expect(tools).toEqual([]);
      yield* okCaller(messages, tools, ...args);
    },
  });
  expect(print.messages[0]).toMatchObject({
    role: "user",
    content: [{ type: "text", text: expect.stringContaining("Open relevant untracked files") }],
  });
  expect(print.messages[0]).toMatchObject({
    content: [
      { type: "text", text: expect.stringContaining("review the supplied patch and paths") },
    ],
  });

  const image: ContentBlock = {
    type: "image",
    source: { type: "base64", data: "eA==", media_type: "image/png" },
  };
  const literal = [
    [{ type: "text", text: " /review " }],
    [{ type: "text", text: "/review this file" }],
    [{ type: "text", text: "/review" }, image],
  ];
  const stream = headlessDeps({
    argv: ["-p", "--input-format", "stream-json", "--output-format", "stream-json"],
    input: Readable.from(
      literal.map((content) => `${JSON.stringify({ type: "user", content })}\n`),
    ),
    emitted: [],
  });
  await runHeadless(stream);
  expect(
    stream.messages.flatMap((message) => (message.role === "user" ? [message.content] : [])),
  ).toEqual(literal);
});

it("routes a single focused /compact input to the summary caller and commits before its result", async () => {
  const emitted: string[] = [];
  const focus = "Keep the loader's compatibility requirements.";
  const deps = headlessDeps({
    argv: ["-p", "--input-format", "stream-json", "--output-format", "stream-json"],
    input: Readable.from([
      `${JSON.stringify({
        type: "user",
        input_id: "focus-input",
        message: { role: "user", content: [{ type: "text", text: `/compact ${focus}` }] },
      })}\n`,
    ]),
    emitted,
  });
  for (let i = 0; i < 15; i++) {
    deps.messages.push(
      { role: "user", content: [{ type: "text", text: `Requirement ${i}` }] },
      { role: "assistant", content: `Acknowledged ${i}` },
    );
  }
  const callModel = vi.fn(okCaller);
  await runHeadless({ ...deps, callModel });
  expect(callModel).toHaveBeenCalledTimes(1);
  const [history, tools] = callModel.mock.calls[0];
  expect(tools).toEqual([]);
  expect(history.at(-1)).toMatchObject({
    role: "user",
    content: [
      {
        type: "text",
        text: expect.stringMatching(/Summarize the conversation so far[\s\S]*Keep the loader's/),
      },
    ],
  });
  expect(JSON.stringify(deps.messages)).not.toContain(focus);
  const frames = emitted.map((line) => JSON.parse(line));
  const boundary = frames.findIndex((frame) => frame.subtype === "compact_boundary");
  expect(boundary).toBeGreaterThan(-1);
  expect(frames[boundary]).toMatchObject({
    input_id: "focus-input",
    compact_metadata: { trigger: "manual", persisted: true },
  });
  expect(frames.at(-1)).toMatchObject({ type: "result", is_error: false, input_id: "focus-input" });
});

it.each([
  "save-failure",
  "memory-only",
] as const)("publishes a manual compaction boundary only after the requested commit (%s)", async (mode) => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: [
      "-p",
      "/compact",
      "--output-format",
      "stream-json",
      ...(mode === "memory-only" ? ["--no-session-persistence"] : []),
    ],
    input: Readable.from([]),
    emitted,
  });
  for (let index = 0; index < 14; index++) {
    deps.messages.push(
      { role: "user", content: [{ type: "text", text: `Change ${index}` }] },
      { role: "assistant", content: `Done ${index}` },
    );
  }
  const original = structuredClone(deps.messages);
  let liveAtSave: Message[] | undefined;
  let candidateAtSave: Message[] | undefined;
  const saveCompaction = vi.fn(async (candidate: Message[]) => {
    liveAtSave = structuredClone(deps.messages);
    candidateAtSave = structuredClone(candidate);
    throw new Error("ENOSPC writing compacted snapshot");
  });
  await runHeadless({ ...deps, saveCompaction });
  const frames = emitted.map((line) => JSON.parse(line));
  const boundary = frames.find((frame) => frame.subtype === "compact_boundary");
  const result = frames.at(-1);
  if (mode === "save-failure") {
    expect(saveCompaction).toHaveBeenCalledTimes(1);
    expect(liveAtSave).toEqual(original);
    expect(candidateAtSave?.[0]?.content).toEqual(
      expect.stringContaining("[CONVERSATION SUMMARY]"),
    );
    expect(boundary).toBeUndefined();
    expect(result).toMatchObject({ type: "result", is_error: true, session_save_failed: true });
    expect(result.errors.join(" ")).toContain("ENOSPC");
    expect(deps.messages).toEqual(original);
  } else {
    expect(saveCompaction).not.toHaveBeenCalled();
    expect(boundary).toMatchObject({
      type: "system",
      compact_metadata: {
        trigger: "manual",
        persisted: false,
        pre_messages: original.length,
        post_messages: deps.messages.length,
      },
    });
    expect(deps.messages[0]?.content).toEqual(expect.stringContaining("[CONVERSATION SUMMARY]"));
    expect(result).toMatchObject({ type: "result", is_error: false });
  }
});

it("reports a pending batch save and a storage failure without claiming a successful save", async () => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: [
      "-p",
      "Inspect the project",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
    ],
    input: Readable.from([]),
    emitted,
  });
  let notifyStarted!: () => void;
  let release!: () => void;
  const checkpointStarted = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const caller: ModelCaller = async function* (...args) {
    if (args[0].some((message) => message.role === "tool")) yield* okCaller(...args);
    else {
      yield {
        type: "tool_use",
        id: "read-project",
        name: "read",
        input: { file_path: "package.json" },
      };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "tool_calls",
      };
    }
  };
  let firstToolSave = true;
  const progress = () =>
    emitted
      .map((line) => JSON.parse(line))
      .filter((event) => event.subtype === "tool_batch_progress")
      .map((event) => event.tool_batch);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const running = runHeadless({
    ...deps,
    tools: [ReadTool],
    callModel: caller,
    async save(_messages, state) {
      if (state !== "waiting_for_tool" || !firstToolSave) return;
      firstToolSave = false;
      notifyStarted();
      await held;
      throw new Error("fixture storage unavailable");
    },
  });
  try {
    await Promise.race([checkpointStarted, running]);
    expect(progress().map((batch) => batch.phase)).toEqual(["started", "save_started"]);
    expect(progress().at(-1)).toMatchObject({
      checkpoint_count: 1,
      checkpoint_state: "waiting_for_tool",
    });
  } finally {
    release();
    await running;
    log.mockRestore();
  }
  expect(progress()[2]).toMatchObject({ phase: "save_finished", checkpoint_failures: 1 });
  expect(progress().at(-1)).toMatchObject({ phase: "finished", checkpoint_failures: 1 });
  expect(JSON.parse(required(emitted.at(-1)))).toMatchObject({ type: "result", is_error: false });
});

it("passes the remaining query time to the model and skips a retry past the deadline", async () => {
  const emitted: string[] = [];
  const prompts: string[] = [];
  const retryError = Object.assign(new Error("provider rate limited"), {
    status: 429,
    headers: { "retry-after": "120" },
  });
  const deps = headlessDeps({
    argv: ["-p", "finish the task", "--output-format", "stream-json", "--include-partial-messages"],
    input: Readable.from([]),
    emitted,
  });
  deps.callModel = async function* (_messages, _tools, systemPrompt) {
    prompts.push(systemPrompt);
    if (prompts.length === 1) yield { type: "error", error: retryError };
    else yield* okCaller(_messages, _tools, systemPrompt, deps.config);
  };
  vi.useFakeTimers();
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 45_000));
  try {
    const running = runHeadless(deps);
    await vi.advanceTimersByTimeAsync(180_000);
    await running;
    expect(prompts).toEqual([expect.stringContaining("45 seconds remain")]);
    const events = emitted.map((line) => JSON.parse(line));
    expect(events.some((event) => event.subtype === "model_retry")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "result",
      is_error: true,
      errors: [expect.stringContaining("provider rate limited")],
    });
    expect(deps.messages).toEqual([expect.objectContaining({ role: "user" })]);
  } finally {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

it("completes when a Stop hook allows within the query deadline", async () => {
  vi.useFakeTimers();
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 250));
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["-p", "finish the task", "--output-format", "stream-json"],
    input: Readable.from([]),
    emitted,
  });
  const runStop = vi.fn(async () => ({}));
  try {
    await runHeadless({
      ...deps,
      hooks: { runPre: async () => ({}), runPost: async () => ({}), runStop },
    });
    expect(runStop).toHaveBeenCalledOnce();
    expect(JSON.parse(required(emitted.at(-1)))).toMatchObject({ type: "result", is_error: false });
  } finally {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

it.each([
  { name: "allow", outcome: {} },
  { name: "block", outcome: { blockingError: "late review must not enter history" } },
])("ends a headless query at its deadline before a Stop hook can $name", async ({ outcome }) => {
  vi.useFakeTimers();
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 250));
  let announceHook = () => {};
  const entered = new Promise<void>((resolve) => {
    announceHook = resolve;
  });
  let releaseHook = (_outcome: typeof outcome) => {};
  const pending = new Promise<typeof outcome>((resolve) => {
    releaseHook = resolve;
  });
  const runStop = vi.fn(() => {
    announceHook();
    return pending;
  });
  const emitted: string[] = [];
  const saved: Message[][] = [];
  const deps = headlessDeps({
    argv: ["-p", "finish the task", "--output-format", "stream-json"],
    input: Readable.from([]),
    emitted,
    save: async (messages) => {
      saved.push(structuredClone(messages));
    },
  });
  const results = () => emitted.map((line) => JSON.parse(line)).filter((f) => f.type === "result");
  const running = runHeadless({
    ...deps,
    hooks: { runPre: async () => ({}), runPost: async () => ({}), runStop },
  });
  try {
    await entered;
    await vi.advanceTimersByTimeAsync(250);
    const visibleAtDeadline = results();
    releaseHook(outcome);
    await running;

    expect(visibleAtDeadline).toEqual([
      expect.objectContaining({
        type: "result",
        is_error: true,
        errors: [expect.stringContaining("query deadline has elapsed")],
      }),
    ]);
    expect(results()).toEqual(visibleAtDeadline);
    expect(JSON.stringify([deps.messages, saved])).not.toContain("late review");
    expect(runStop).toHaveBeenCalledOnce();
  } finally {
    releaseHook(outcome);
    await running;
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

it.each([
  "text",
  "stream-json",
])("reports a deadline after a failed tool and a stalled follow-up in %s output", async (format) => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["-p", "Check the project", "--output-format", format],
    input: Readable.from([]),
    emitted,
  });
  const prompts: string[] = [];
  const callModel: ModelCaller = async function* (messages, _tools, prompt, _config, signal) {
    prompts.push(prompt);
    if (prompts.length === 1) {
      yield { type: "text_delta", delta: "Checking the project." };
      yield {
        type: "tool_use",
        id: "read-missing",
        name: "read",
        input: { file_path: "missing-headless-deadline-test-file" },
      };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "tool_calls",
      };
    } else {
      expect(messages.at(-1)).toMatchObject({
        role: "tool",
        tool_call_id: "read-missing",
        content: expect.stringContaining("File not found"),
      });
      await new Promise<void>((resolve) =>
        signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      yield { type: "error", error: new Error("Request was aborted.") };
    }
  };
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers();
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 20_000));
  try {
    // Charge time to the completed batch, as real file operations and saves do.
    const run = runHeadless({
      ...deps,
      callModel,
      tools: [ReadTool],
      save: async (_history, state) => {
        if (state === "waiting_for_model" && prompts.length === 1) {
          vi.setSystemTime(Date.now() + 5_000);
        }
      },
    });
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(20_000);
    await run;
    expect(prompts[0]).toContain("20 seconds remain");
    expect(prompts[1]).toContain("15 seconds remain");
    if (format === "text") {
      expect(emitted.join("")).toContain("Checking the project.");
      expect(log).toHaveBeenCalledWith(expect.stringContaining("The query deadline has elapsed"));
      expect(process.exitCode).toBe(1);
    } else {
      expect(JSON.parse(emitted.at(-1) ?? "{}")).toMatchObject({
        is_error: true,
        errors: [expect.stringContaining("The query deadline has elapsed")],
      });
      expect(process.exitCode ?? 0).toBe(0);
    }
  } finally {
    log.mockRestore();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it("returns an error without a model request when the query has already expired", async () => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["-p", "finish the task", "--output-format", "stream-json"],
    input: Readable.from([]),
    emitted,
  });
  const callModel = vi.fn(okCaller);
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() - 1_000));
  try {
    await runHeadless({ ...deps, callModel });
    expect(callModel).not.toHaveBeenCalled();
    expect(JSON.parse(emitted.at(-1) ?? "{}")).toMatchObject({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [expect.stringContaining("The query deadline has elapsed")],
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("cancels a stalled prompt suggestion at the deadline while keeping the completed result", async () => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["-p", "give an answer", "--output-format", "stream-json", "--prompt-suggestions"],
    input: Readable.from([]),
    emitted,
  });
  let calls = 0;
  let suggestionAborted = false;
  deps.callModel = async function* (...args) {
    if (++calls === 1) {
      yield* okCaller(...args);
      return;
    }
    const signal = args[4];
    await new Promise<void>((resolve) => {
      const fallback = setTimeout(resolve, 60_000);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(fallback);
          suggestionAborted = true;
          resolve();
        },
        { once: true },
      );
    });
    if (!suggestionAborted) yield { type: "text_delta", delta: "too late" };
  };
  vi.useFakeTimers();
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 5_000));
  try {
    const running = runHeadless(deps);
    await vi.advanceTimersByTimeAsync(60_000);
    await running;
    const events = emitted.map((line) => JSON.parse(line));
    expect(calls).toBe(2);
    expect(suggestionAborted).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "result", is_error: false, result: "ok" });
  } finally {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});

it.each([
  "json",
  "stream-json",
])("preserves ordered image blocks in %s headless output mode", async (format) => {
  const content = [
    { type: "text", text: "Match this screenshot." },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "cG5n" } },
    { type: "text", text: "Keep the public exports." },
    {
      type: "image",
      source: { type: "url", media_type: "image/png", url: "https://example.invalid/sample.png" },
    },
  ];
  const emitted: string[] = [];
  const snapshots: Message[][] = [];
  const deps = headlessDeps({
    argv: ["--input-format", "stream-json", "--output-format", format],
    input: Readable.from([
      `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`,
    ]),
    emitted,
    save: async (messages) => {
      snapshots.push(structuredClone(messages));
    },
  });
  const observed: Message[][] = [];
  deps.callModel = async function* (...args) {
    observed.push(structuredClone(args[0]));
    yield* okCaller(...args);
  };
  await runHeadless(deps);
  expect(observed[0]?.find((message) => message.role === "user")?.content).toEqual(content);
  expect(snapshots.at(-1)?.[0].content).toEqual(content);
});

it("sends /compact to the model when the same input includes an image", async () => {
  const content = [
    { type: "text", text: "/compact" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "cG5n" } },
  ];
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["--input-format", "stream-json", "--output-format", "stream-json"],
    input: Readable.from([
      `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`,
    ]),
    emitted,
  });
  await runHeadless(deps);
  expect(deps.messages[0]).toMatchObject({ role: "user", content });
  expect(JSON.parse(emitted.at(-1) ?? "{}")).toMatchObject({ type: "result", result: "ok" });
});

it("terminates a malformed image request without calling the model", async () => {
  const emitted: string[] = [];
  const content = [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "A==" } },
  ];
  const deps = headlessDeps({
    argv: ["--input-format", "stream-json", "--output-format", "stream-json"],
    input: Readable.from([`${JSON.stringify({ type: "user", content })}\n`]),
    emitted,
  });
  let calls = 0;
  deps.callModel = async function* (...args) {
    calls++;
    yield* okCaller(...args);
  };
  await runHeadless(deps);
  expect(calls).toBe(0);
  expect(JSON.parse(emitted.at(-1) ?? "{}")).toMatchObject({
    type: "result",
    error_scope: "session",
    is_error: true,
    errors: [expect.stringContaining("Invalid stream-json image source")],
  });
});

it.each([
  false,
  true,
])("gates partial text and content-free model diagnostics (enabled=%s)", async (enabled) => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: [
      "-p",
      "hi",
      "--output-format",
      "stream-json",
      ...(enabled ? ["--include-partial-messages"] : []),
    ],
    input: Readable.from([]),
    emitted,
  });
  const caller = deps.callModel;
  const wrapped: ModelCaller = async function* (...args) {
    (deps.context as ToolContext).onSubAgentProgress?.({
      subagentName: "worker",
      phase: "started",
      agentId: "worker-1",
      resumed: true,
      input: { secret: "must not leak" },
    });
    yield* caller(...args);
  };
  deps.callModel = wrapped;
  await runHeadless(deps);
  const events = emitted.map((line) => JSON.parse(line));
  const diagnostics = events.filter((event) =>
    ["model_attempt_started", "model_attempt_activity", "model_attempt_finished"].includes(
      event.subtype,
    ),
  );
  const partial = events.filter((event) => event.type === "stream_event");
  const workerProgress = events.filter((event) => event.subtype === "subagent_progress");
  if (enabled) {
    expect(diagnostics.map((event) => event.subtype)).toEqual([
      "model_attempt_started",
      "model_attempt_activity",
      "model_attempt_activity",
      "model_attempt_finished",
    ]);
    expect(diagnostics[1]).toMatchObject({ event_type: "text_delta", event_count: 1 });
    expect(diagnostics.at(-1)).toMatchObject({
      event_count: 2,
      event_type: "done",
      last_event_at: expect.any(String),
      outcome: "done:stop",
      output_metrics: {
        first_text_ms: expect.any(Number),
        text_bytes: 2,
        thinking_bytes: 0,
        tool_calls: 0,
        output_tokens: 1,
      },
    });
    expect(partial).toHaveLength(1);
    expect(partial[0].event.delta).toEqual({ type: "text_delta", text: "ok" });
    expect(JSON.stringify(diagnostics)).not.toContain('"ok"');
    expect(workerProgress).toHaveLength(1);
    expect(workerProgress[0]).toMatchObject({
      agent_id: "worker-1",
      subagent_name: "worker",
      phase: "started",
      resumed: true,
    });
    expect(JSON.stringify(workerProgress)).not.toContain("must not leak");
  } else {
    expect(diagnostics).toEqual([]);
    expect(partial).toEqual([]);
    expect(workerProgress).toEqual([]);
  }
});

it("times the first visible text separately from reasoning and later answer chunks", async () => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["-p", "hi", "--output-format", "stream-json", "--include-partial-messages"],
    input: Readable.from([]),
    emitted,
  });
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  deps.callModel = async function* () {
    elapsed = 120;
    yield { type: "thinking", delta: "内部" };
    yield { type: "text_delta", delta: "" };
    elapsed = 360;
    yield { type: "text_delta", delta: "修复" };
    elapsed = 480;
    yield { type: "text_delta", delta: "完成" };
    yield { type: "done", usage: { input_tokens: 10, output_tokens: 8 }, finish_reason: "stop" };
  };
  try {
    await runHeadless(deps);
    const finished = emitted
      .map((line) => JSON.parse(line))
      .find((event) => event.subtype === "model_attempt_finished");
    expect(finished.output_metrics).toMatchObject({
      first_text_ms: 360,
      text_bytes: Buffer.byteLength("修复完成"),
      thinking_bytes: Buffer.byteLength("内部"),
      output_tokens: 8,
    });
    expect(JSON.stringify(finished)).not.toMatch(/内部|修复|完成/);
  } finally {
    clock.mockRestore();
  }
});

it("records the last model event before a late stream error without treating the error as progress", async () => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["-p", "hi", "--output-format", "stream-json", "--include-partial-messages"],
    input: Readable.from([]),
    emitted,
  });
  const started = new Date("2026-12-05T12:00:00.000Z");
  const lastEvent = new Date(started.getTime() + 100);
  deps.callModel = async function* () {
    yield { type: "thinking", delta: "private thinking text" };
    vi.setSystemTime(lastEvent);
    yield { type: "thinking", delta: "second private delta" };
    vi.setSystemTime(started.getTime() + 20_000);
    yield { type: "error", error: Object.assign(new Error("invalid response"), { status: 400 }) };
  };
  vi.useFakeTimers();
  vi.setSystemTime(started);
  try {
    await runHeadless(deps);
    const messages = emitted.map((line) => JSON.parse(line));
    const diagnostics = messages.filter((event) => event.subtype?.startsWith("model_attempt_"));
    expect(diagnostics.filter((event) => event.subtype === "model_attempt_activity")).toHaveLength(
      1,
    );
    expect(diagnostics.at(-1)).toMatchObject({
      subtype: "model_attempt_finished",
      event_count: 2,
      event_type: "thinking",
      last_event_at: lastEvent.toISOString(),
      outcome: "error",
      output_metrics: {
        thinking_bytes: Buffer.byteLength("private thinking textsecond private delta"),
        text_bytes: 0,
      },
    });
    expect(diagnostics.at(-1).output_metrics).not.toHaveProperty("output_tokens");
    expect(diagnostics.at(-1).output_metrics).not.toHaveProperty("first_text_ms");
    expect(JSON.stringify(diagnostics)).not.toContain("private");
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  "recovered",
  "",
])("discards failed stream text before the retried response %j", async (answer) => {
  const emitted: string[] = [];
  let calls = 0;
  const deps = headlessDeps({
    argv: ["-p", "hi", "--output-format", "stream-json", "--include-partial-messages"],
    input: Readable.from([]),
    emitted,
  });
  deps.callModel = async function* () {
    calls++;
    if (calls === 1) {
      yield { type: "text_delta", delta: "partial text from the failed attempt" };
      yield {
        type: "error",
        error: Object.assign(new Error("Connection error."), {
          name: "APIConnectionError",
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        }),
      };
      return;
    }
    if (answer) yield { type: "text_delta", delta: answer };
    yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
  };
  await runHeadless(deps);
  const events = emitted.map((line) => JSON.parse(line));
  const retry = events.find((event) => event.subtype === "model_retry");
  expect(retry).toMatchObject({
    kind: "transient",
    retry_attempt: 1,
    max_retries: 3,
    error: {
      name: "APIConnectionError",
      category: "reset",
      cause: { code: "ECONNRESET" },
    },
  });
  expect(retry.delay_ms).toBeGreaterThan(0);
  const discard = events.find((event) => event.event?.type === "model_attempt_discarded");
  expect(discard?.event).toEqual({
    type: "model_attempt_discarded",
    discarded_chars: "partial text from the failed attempt".length,
  });
  expect(events.indexOf(discard)).toBeGreaterThan(events.indexOf(retry));
  expect(events.indexOf(discard)).toBeLessThan(
    events.findIndex((event) => event.type === "result"),
  );
  expect(
    events.some(
      (event) =>
        event.subtype === "model_attempt_finished" && event.error?.name === "APIConnectionError",
    ),
  ).toBe(true);
  expect(events.find((event) => event.type === "result")).toMatchObject({
    is_error: false,
    result: answer,
  });
}, 5000);

it("reports missing provider usage without declaring a zero-cost turn", async () => {
  const emitted: string[] = [];
  const deps = headlessDeps({
    argv: ["-p", "hi", "--output-format", "stream-json", "--include-partial-messages"],
    input: Readable.from([]),
    emitted,
  });
  deps.config.model = "gpt-4o";
  deps.callModel = async function* () {
    yield { type: "text_delta", delta: "completed" };
    yield {
      type: "done",
      usage: { input_tokens: 0, output_tokens: 0 },
      usageIncomplete: true,
      finish_reason: "stop",
    };
  };
  await runHeadless(deps);
  const finished = emitted
    .map((line) => JSON.parse(line))
    .find((event) => event.subtype === "model_attempt_finished");
  expect(finished.output_metrics).not.toHaveProperty("output_tokens");
  expect(JSON.parse(emitted.at(-1) ?? "{}")).toMatchObject({
    type: "result",
    is_error: false,
    result: "completed",
    usage_incomplete: true,
    total_cost_usd: null,
  });
});

it("still emits the result frame when the session save fails", async () => {
  const emitted: string[] = [];
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await runHeadless(
      headlessDeps({
        argv: ["-p", "hi", "--output-format", "stream-json"],
        input: Readable.from([]),
        emitted,
        save: async () => {
          throw new Error("disk full");
        },
      }),
    );
  } finally {
    errSpy.mockRestore();
  }
  const result = emitted.map((l) => JSON.parse(l)).find((e) => e.type === "result");
  expect(result).toMatchObject({ is_error: false, result: "ok", session_save_failed: true });
  expect(process.exitCode ?? 0).toBe(0);
});

it("skips both intermediate and final saves when session persistence is disabled", async () => {
  const emitted: string[] = [];
  const save = vi.fn(async () => {});
  await runHeadless(
    headlessDeps({
      argv: ["-p", "hi", "--output-format", "stream-json", "--no-session-persistence"],
      input: Readable.from([]),
      emitted,
      save,
    }),
  );
  expect(save).not.toHaveBeenCalled();
  const result = JSON.parse(emitted.at(-1) ?? "{}");
  expect(result).toMatchObject({ type: "result", is_error: false });
  expect(result).not.toHaveProperty("session_save_failed");
});

it("emits a terminal error result frame for a malformed stream-json input line", async () => {
  const emitted: string[] = [];
  const input = new PassThrough();
  const run = runHeadless(
    headlessDeps({
      argv: ["-p", "hi", "--input-format", "stream-json", "--output-format", "stream-json"],
      input,
      emitted,
    }),
  );
  input.end("not-json\n");
  await run; // must NOT reject — the protocol terminates with an error frame
  // The "-p hi" prompt ran first (success frame); the malformed line's frame
  // is the ERROR one.
  const frames = emitted.map((l) => JSON.parse(l)).filter((e) => e.type === "result");
  const errorFrame = frames.find((e) => e.is_error);
  expect(errorFrame).toMatchObject({ subtype: "error_during_execution", error_scope: "session" });
  expect(process.exitCode).toBe(1);
});

it("reports a duplicate input id as a session error without executing that input twice", async () => {
  const emitted: string[] = [];
  const input = new PassThrough();
  const run = runHeadless(
    headlessDeps({
      argv: ["--input-format", "stream-json", "--output-format", "stream-json"],
      input,
      emitted,
    }),
  );
  const line = `${JSON.stringify({ type: "user", input_id: "same-input", message: { role: "user", content: "hi" } })}\n`;
  input.end(line + line);
  await run;
  const frames = emitted.map((value) => JSON.parse(value));
  expect(frames[0]).toMatchObject({ capabilities: { result_input_id: true } });
  expect(frames.filter((frame) => frame.type === "result")).toEqual([
    expect.objectContaining({ input_id: "same-input", is_error: false }),
    expect.objectContaining({
      error_scope: "session",
      is_error: true,
      errors: ["Duplicate stream-json input_id"],
    }),
  ]);
});

it.each([
  "interrupt",
  "shutdown",
])("%s cancels the input being checked against persisted history", async (subtype) => {
  const emitted: string[] = [];
  const input = new PassThrough();
  const userContents = (messages: Message[]) =>
    messages.filter(({ role }) => role === "user").map(({ content }) => content);
  const savedInputs: Message["content"][][] = [];
  const deps = headlessDeps({
    argv: ["--input-format", "stream-json", "--output-format", "stream-json"],
    input,
    emitted,
    save: async (messages) => {
      savedInputs.push(userContents(messages));
    },
  });
  let releaseHistory = () => {};
  const history = new Promise<void>((resolve) => {
    releaseHistory = resolve;
  });
  const assertCurrentHistory = vi.fn().mockImplementationOnce(() => history);
  const modelInputs: Message["content"][][] = [];
  const callModel: ModelCaller = async function* (...args) {
    modelInputs.push(userContents(args[0]));
    yield* okCaller(...args);
  };
  const submittedPrompts: unknown[] = [];
  const run = runHeadless({
    ...deps,
    assertCurrentHistory,
    callModel,
    hooks: {
      runPre: async () => ({}),
      runPost: async () => ({}),
      runEvent: async (event, payload) => {
        if (event === "UserPromptSubmit") submittedPrompts.push(payload.prompt);
      },
    },
  });
  const send = (value: unknown) => input.write(`${JSON.stringify(value)}\n`);
  const frames = () => emitted.map((value) => JSON.parse(value));
  try {
    send({ type: "user", input_id: "first", message: { role: "user", content: "First task" } });
    await vi.waitFor(() => expect(assertCurrentHistory).toHaveBeenCalledOnce());
    send({ type: "user", input_id: "next", message: { role: "user", content: "Follow-up" } });
    send({ type: "control_request", request_id: subtype, request: { subtype } });
    await vi.waitFor(() =>
      expect(frames()).toContainEqual(
        expect.objectContaining({
          type: "control_response",
          response: expect.objectContaining({ request_id: subtype, subtype: "success" }),
        }),
      ),
    );
  } finally {
    releaseHistory();
    input.end();
    await run;
  }

  const results = [
    expect.objectContaining({
      input_id: "first",
      subtype: "error_during_execution",
      is_error: true,
    }),
  ];
  if (subtype === "interrupt") {
    results.push(expect.objectContaining({ input_id: "next", is_error: false, result: "ok" }));
  }
  expect(frames().filter(({ type }) => type === "result")).toEqual(results);
  const followUp = [[{ type: "text", text: "Follow-up" }]];
  const interrupted = subtype === "interrupt";
  expect(modelInputs).toEqual(interrupted ? [followUp] : []);
  expect(savedInputs).toEqual(interrupted ? [followUp, followUp] : []);
  expect(submittedPrompts).toEqual(interrupted ? ["Follow-up"] : []);
  expect(process.exitCode ?? 0).toBe(0);
});

it("json output mode emits ONE document even with multiple prompts", async () => {
  const emitted: string[] = [];
  // Multi-prompt input: two stream-json user lines (text-mode stdin is only
  // read when -p is absent, and even then it's a single prompt).
  const line = (text: string) =>
    `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })}\n`;
  await runHeadless(
    headlessDeps({
      argv: ["--input-format", "stream-json", "--output-format", "json"],
      input: Readable.from([`${line("first")}${line("second")}`]),
      emitted,
    }),
  );
  expect(emitted.length).toBe(1);
  const doc = JSON.parse(emitted[0]);
  expect(Array.isArray(doc)).toBe(true);
  expect(doc).toHaveLength(2);
  expect(doc[0]).toMatchObject({ type: "result", is_error: false });
});

it("json output mode with a single prompt stays a bare object", async () => {
  const emitted: string[] = [];
  await runHeadless(
    headlessDeps({
      argv: ["-p", "only", "--output-format", "json"],
      input: Readable.from([]),
      emitted,
    }),
  );
  expect(emitted.length).toBe(1);
  const doc = JSON.parse(emitted[0]);
  expect(doc).toMatchObject({ type: "result", is_error: false, result: "ok" });
});

it("a malformed --json-schema still terminates the stream-json protocol", async () => {
  // Pre-flight flag validation used to throw before the guarded section, so the
  // process died with a stack trace and a consumer reading frames waited for a
  // result that never came.
  const emitted: string[] = [];
  await expect(
    runHeadless(
      headlessDeps({
        argv: ["-p", "x", "--output-format", "stream-json", "--json-schema", "{not json"],
        input: Readable.from([]),
        emitted,
      }),
    ),
  ).rejects.toThrow();
  const frames = emitted.map((line) => JSON.parse(line));
  expect(frames.at(-1)).toMatchObject({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
  });
  expect(process.exitCode).toBe(1);
});

it("a non-positive --max-budget-usd still terminates the protocol", async () => {
  const emitted: string[] = [];
  await expect(
    runHeadless(
      headlessDeps({
        argv: ["-p", "x", "--output-format", "stream-json", "--max-budget-usd", "0"],
        input: Readable.from([]),
        emitted,
      }),
    ),
  ).rejects.toThrow(/max-budget-usd/);
  expect(JSON.parse(emitted.at(-1) ?? "{}")).toMatchObject({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
  });
});

describe("headlessInputs — text stdin with a -p prompt (review fix)", () => {
  it("merges piped stdin with the prompt into ONE message", async () => {
    const args = parseCliArgs(["-p", "summarize this diff"]);
    const values: Array<string | ContentBlock[]> = [];
    for await (const value of headlessInputs(args, Readable.from(["DIFF CONTENT\n"])))
      values.push(value);
    expect(values).toEqual([`summarize this diff\n\nDIFF CONTENT`]);
  });

  it("gives up on an idle, never-closed stdin pipe instead of hanging", async () => {
    const args = parseCliArgs(["-p", "just the prompt"]);
    // A pipe that never emits and never ends — the execFile parent pattern.
    const idle = new PassThrough();
    const values: Array<string | ContentBlock[]> = [];
    for await (const value of headlessInputs(args, idle)) values.push(value);
    expect(values).toEqual(["just the prompt"]);
  });

  it("prompt-less text mode still reads stdin to EOF", async () => {
    const args = parseCliArgs(["-p"]);
    const values: Array<string | ContentBlock[]> = [];
    for await (const value of headlessInputs(args, Readable.from(["full body"])))
      values.push(value);
    expect(values).toEqual(["full body"]);
  });

  it.each([
    ["/compact\r\n", "/compact"],
    ["  /compact \r\n", "  /compact \r\n"],
    ["/compact\n\n", "/compact\n\n"],
    ["/compact keep the edit\r\n", "/compact keep the edit"],
    [" /compact keep the edit\n", " /compact keep the edit\n"],
    ["/compact keep the edit\n\n", "/compact keep the edit\n\n"],
    ["/review\n", "/review"],
    [" /review \n", " /review \n"],
  ])("preserves literal whitespace around piped command text %j", async (piped, expected) => {
    const inputs = headlessInputs(parseCliArgs(["-p"]), Readable.from([piped]));
    expect(await inputs.next()).toEqual({ value: expected, done: false });
    expect((await inputs.next()).done).toBe(true);
  });
});

it("reports the configured environment ceiling when no explicit cap was supplied", async () => {
  vi.stubEnv("CCR_MAX_TURNS", "1");
  try {
    const emitted: string[] = [];
    const deps = headlessDeps({
      argv: ["-p", "hi", "--output-format", "json"],
      emitted,
      input: Readable.from([]),
    });
    const callModel = vi.fn(okCaller);
    await runHeadless({
      ...deps,
      callModel,
      hooks: {
        runPre: async () => ({}),
        runPost: async () => ({}),
        runStop: vi.fn().mockResolvedValueOnce({ blockingError: "continue" }).mockResolvedValue({}),
      },
    });
    expect(callModel).toHaveBeenCalledTimes(1);
    expect(JSON.parse(emitted.join(""))).toMatchObject({
      is_error: true,
      subtype: "error_max_turns",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
