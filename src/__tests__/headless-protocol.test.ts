import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCliArgs } from "../cli-args.js";
import { headlessInputs, runHeadless } from "../headless.js";
import type { TaskState } from "../session-memory.js";
import type { ContentBlock, Message, ModelCaller, ToolContext } from "../types.js";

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
    expect(diagnostics.at(-1)).toMatchObject({ event_count: 2, outcome: "done:stop" });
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
    argv: ["-p", "hi", "--output-format", "stream-json"],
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
  expect(result).toMatchObject({ is_error: false, result: "ok" });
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
  expect(JSON.parse(emitted.at(-1) ?? "{}")).toMatchObject({ type: "result", is_error: false });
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
  const doc = JSON.parse(emitted[0]!);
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
  const doc = JSON.parse(emitted[0]!);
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
  expect(JSON.parse(emitted.at(-1)!)).toMatchObject({ type: "result", is_error: true });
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
});
