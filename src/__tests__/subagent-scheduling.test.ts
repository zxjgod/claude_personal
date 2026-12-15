import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentLoop } from "../agent-loop.js";
import { loadAgentsDir } from "../agents/loadAgentsDir.js";
import { formatSystemForAnthropic } from "../anthropic-adapter.js";
import { latestUserText } from "../auto-compact.js";
import { parseCliArgs } from "../cli-args.js";
import { WorkerBudget } from "../delegation-budget.js";
import { runHeadless } from "../headless.js";
import { withModelBudget } from "../model-budget.js";
import { loadRun } from "../subagent-store.js";
import { setCoreToolsForSubagents } from "../subagents.js";
import { executeSingleTool } from "../tool-executor.js";
import { SendMessageTool, TaskStopTool } from "../tools/breadth/team.js";
import { ReadTool } from "../tools/core/read.js";
import { AgentTool } from "../tools/extended/agent.js";
import { TaskTool } from "../tools/extended/task.js";
import { TodoTool } from "../tools/extended/todo.js";
import { getJob, killRunningJobs, listJobs } from "../tools/job-store.js";
import { drainNotifications } from "../tools/notifications.js";
import { TuiStore } from "../tui/store.js";
import type {
  ModelCaller,
  ModelConfig,
  StreamEvent,
  SubAgentProgress,
  ToolContext,
} from "../types.js";

const model = vi.hoisted(() => vi.fn<ModelCaller>());
vi.mock("../llm-adapter.js", () => ({ createModelCaller: () => model }));

const config: ModelConfig = { provider: "custom", model: "fixture", apiKey: "unused" };
const usage = { input_tokens: 1, output_tokens: 1 };
const stop: StreamEvent = { type: "done", usage, finish_reason: "stop" };
const approve = async () => true;
let root: string;
let context: ToolContext;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-delegation-"));
  context = {
    workspaceRoot: root,
    sessionId: path.basename(root),
    permissionMode: "default",
    modelConfig: config,
    askUser: approve,
  };
  vi.stubEnv("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", "20");
  vi.stubEnv("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH", "3");
  vi.stubEnv("CLAUDE_CODE_DISABLE_SUBAGENT_OUTPUT_SCAN", "1");
  vi.stubEnv("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "0");
  vi.stubEnv("CLAUDE_CODE_FORK_SUBAGENT", "1");
  setCoreToolsForSubagents([AgentTool, SendMessageTool, TaskStopTool]);
  model.mockImplementation(async function* () {
    yield { type: "text_delta", delta: "fixture result" };
    yield stop;
  });
});

afterEach(async () => {
  await killRunningJobs(context.sessionId);
  drainNotifications(context.sessionId);
  vi.unstubAllEnvs();
  model.mockReset();
  const target = fs.realpathSync(root);
  expect(path.dirname(target)).toBe(fs.realpathSync(os.tmpdir()));
  fs.rmSync(target, { recursive: true, force: true });
});

function execute(name: string, input: object, ctx = context, signal?: AbortSignal) {
  return executeSingleTool(
    { id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(input) } },
    [AgentTool, SendMessageTool, TaskStopTool],
    ctx,
    approve,
    undefined,
    undefined,
    undefined,
    signal,
  );
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

it("returns the retained partial work when a worker consumes the last shared call", async () => {
  vi.stubEnv("CCR_AGENT_MAX_CALLS", "1");
  setCoreToolsForSubagents([ReadTool]);
  fs.writeFileSync(path.join(root, "read-me.txt"), "evidence");
  model.mockImplementationOnce(async function* () {
    yield { type: "text_delta", delta: "identified the candidate" };
    yield { type: "tool_use", id: "r", name: "read", input: { file_path: "read-me.txt" } };
    yield { type: "done", usage, finish_reason: "tool_calls" };
  });
  const result = await AgentTool.call(
    { prompt: "find evidence", subagent_type: "code-reviewer", run_in_background: false },
    context,
  );
  expect(model).toHaveBeenCalledTimes(1);
  expect(result.error).toMatch(/shared agent budget/i);
  expect(result.metadata).toMatchObject({ incomplete: true, budgetExhausted: true });
  expect(result.metadata?.timedOut).not.toBe(true);
  const id = String(result.metadata?.agentId);
  expect(loadRun(root, context.sessionId, id)).toMatchObject({
    status: "interrupted",
    usage: { remainingCalls: 0 },
  });
  const resumed = await AgentTool.call(
    { resume: id, prompt: "verify", run_in_background: false },
    context,
  );
  expect(resumed.error).toBeUndefined();
  expect(model).toHaveBeenCalledTimes(2);
});

it("reserves tokens across simultaneous invocations and counts reported cached input once", async () => {
  const budget = new WorkerBudget({ CCR_AGENT_MAX_TOKENS: "2300" });
  const release = gate();
  const called = gate();
  const run = budget.guard(
    async function* (_messages, _tools, _prompt, config) {
      expect(config.maxTokens).toBeLessThan(2300);
      called.resolve();
      await release.promise;
      yield {
        type: "done",
        finish_reason: "stop",
        usage: { input_tokens: 30, cache_read_input_tokens: 20, output_tokens: 10 },
      };
    },
    () => {},
  );
  const request = async () => {
    const events: string[] = [];
    for await (const e of run([], [], "sys", { ...config, provider: "anthropic", maxTokens: 5000 }))
      events.push(e.type);
    return events;
  };
  const first = request();
  await called.promise;
  expect(await request()).toEqual(["error"]);
  release.resolve();
  expect(await first).toEqual(["done"]);
  expect(budget.remaining()).toEqual({ remainingTokens: 2240 });
});

it("tracks the most repeatedly requested paths in the worker's usage", async () => {
  setCoreToolsForSubagents([ReadTool]);
  fs.writeFileSync(path.join(root, "evidence.ts"), "const ok = true;");
  for (const id of ["one", "two"])
    model.mockImplementationOnce(async function* () {
      yield { type: "tool_use", id, name: "Read", input: { file_path: "evidence.ts" } };
      yield { type: "done", usage, finish_reason: "tool_calls" };
    });
  const result = await AgentTool.call(
    { prompt: "verify both references", run_in_background: false, subagent_type: "code-reviewer" },
    context,
  );
  const saved = loadRun(root, context.sessionId, String(result.metadata?.agentId));
  expect(saved?.usage?.repeatedReads).toEqual([{ path: "evidence.ts", count: 2 }]);
});

it("shares worker calls across siblings and leaves the parent able to verify the result", async () => {
  vi.stubEnv("CCR_AGENT_MAX_CALLS", "1");
  let parentCalls = 0;
  const parent: ModelCaller = async function* () {
    if (++parentCalls === 1) {
      for (const id of ["first", "second"])
        yield {
          type: "tool_use",
          id,
          name: "Agent",
          input: {
            description: id,
            prompt: id,
            subagent_type: "code-reviewer",
            run_in_background: false,
          },
        };
      yield { type: "done", usage, finish_reason: "tool_calls" };
    } else {
      yield { type: "text_delta", delta: "review complete" };
      yield stop;
    }
  };
  const progress: SubAgentProgress[] = [];
  const history: import("../types.js").Message[] = [
    { role: "user", content: [{ type: "text", text: "review two areas" }] },
  ];
  for await (const e of agentLoop(history, [AgentTool], parent, config, {
    systemPrompt: "sys",
    maxTurns: 3,
    toolContext: {
      ...context,
      permissionMode: "bypassPermissions",
      onSubAgentProgress: (event) => progress.push(event),
    },
  })) {
    if (e.type === "error") throw e.error;
  }
  expect(parentCalls).toBe(2);
  expect(model).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(history)).toMatch(/shared agent budget/i);
  expect(progress.filter((e) => e.phase === "done" && e.reason === "end_turn")).toHaveLength(1);
});

function requireJob(id: unknown) {
  const job = getJob(context.sessionId, String(id));
  if (!job) throw new Error(`Missing test job ${String(id)}`);
  return job;
}

it("shares the role and project cache prefix across independently assigned Agent tasks", async () => {
  fs.writeFileSync(path.join(root, "CLAUDE.md"), "Shared review guidance");
  const assignments = [
    { description: "Review CLI changes", prompt: "Check the command parser" },
    { description: "Review TUI changes", prompt: "Check the terminal renderer" },
  ];
  for (const task of assignments) {
    const result = await AgentTool.call({ ...task, subagent_type: "general" }, context);
    expect(result.error).toBeUndefined();
  }
  expect(model).toHaveBeenCalledTimes(2);
  const cached = model.mock.calls.map(([messages, , prompt], i) => {
    const blocks = formatSystemForAnthropic(prompt);
    if (!Array.isArray(blocks)) throw new Error("Expected separate system blocks");
    const [shared, invocation] = blocks;
    expect(shared?.cache_control?.type).toBe("ephemeral");
    expect(shared?.text).toContain("Shared review guidance");
    expect(shared?.text).not.toContain(assignments[i].description);
    expect(invocation?.text).toContain(assignments[i].description);
    expect(latestUserText(messages)).toBe(assignments[i].prompt);
    return shared?.text;
  });
  expect(cached[0]).toBe(cached[1]);
});

it("keeps the reviewer system prompt stable until the final countdown and pages large reads", async () => {
  setCoreToolsForSubagents([ReadTool]);
  const file = path.join(root, "review.txt");
  fs.writeFileSync(file, Array.from({ length: 320 }, (_, i) => `row-${i + 1}`).join("\r\n"));
  const prompts: string[] = [];
  const results: string[] = [];
  model.mockImplementation(async function* (messages, _tools, system) {
    prompts.push(system);
    const last = messages.at(-1);
    if (last?.role === "tool") results.push(last.content);
    if (prompts.length === 12) {
      yield { type: "text_delta", delta: "review complete" };
      yield stop;
      return;
    }
    const page = prompts.length;
    const input =
      page === 1 ? {} : page === 2 ? { offset: 101, limit: 900 } : { offset: 301, limit: 20 };
    yield {
      type: "tool_use",
      id: `read-${page}`,
      name: "Read",
      input: { file_path: file, ...input },
    };
    yield { type: "done", usage, finish_reason: "tool_calls" };
  });
  const run = await AgentTool.call({ subagent_type: "code-reviewer", prompt: "review" }, context);
  expect(run.error).toBeUndefined();
  expect(results[0]).toContain(" 100: row-100\n[Use offset 101 to continue.]");
  expect(results[1]).toContain(" 101: row-101");
  expect(results[1]).toContain(" 300: row-300\n[Use offset 301 to continue.]");
  expect(results[2]).toContain(" 320: row-320");
  expect(results[2]).not.toContain("Use offset");
  expect(new Set(prompts.slice(0, 9)).size).toBe(1);
  expect(prompts[0]).toContain("up to 12 model turns");
  expect(prompts[9]).toContain("3 model turns remain");
  expect(prompts[10]).toContain("2 model turns remain");
  expect(prompts[11]).toContain("1 model turn remains");
});

it("shares capacity between entry points and rejects saturated or invalid background starts immediately", async () => {
  vi.stubEnv("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", "1");
  const release = gate();
  model.mockImplementation(async function* () {
    await release.promise;
    yield { type: "text_delta", delta: "done" };
    yield stop;
  });
  const start = await AgentTool.call({ prompt: "hold", run_in_background: true }, context);
  const job = requireJob(start.metadata?.jobId);
  const otherSession = { ...context, sessionId: `${context.sessionId}-other` };
  try {
    expect(start.metadata?.agentId).toMatch(/^general-/);
    expect(
      await TaskTool.call({ prompt: "blocked", description: "blocked" }, context),
    ).toMatchObject({ error: expect.stringContaining("Concurrent subagent limit reached") });
    expect(
      await AgentTool.call({ prompt: "blocked", run_in_background: true }, context),
    ).toMatchObject({ error: expect.stringContaining("Concurrent subagent limit reached") });
    expect(
      await AgentTool.call(
        { prompt: "invalid", subagent_type: "unknown", run_in_background: true },
        context,
      ),
    ).toMatchObject({ error: expect.stringContaining("Unknown subagent type") });
    expect(listJobs(context.sessionId)).toHaveLength(1);
    const other = await AgentTool.call(
      { prompt: "independent", run_in_background: true },
      otherSession,
    );
    expect(other.error).toBeUndefined();
  } finally {
    release.resolve();
    await Promise.all([
      job.settled,
      ...listJobs(otherSession.sessionId).map((entry) => entry.settled),
    ]);
    drainNotifications(otherSession.sessionId);
  }
  expect(
    await TaskTool.call({ prompt: "now admitted", description: "now admitted" }, context),
  ).toMatchObject({ content: expect.stringContaining("done") });
});

it("admits a saved conversation only after a slot is released, while live messages need no new slot", async () => {
  vi.stubEnv("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", "1");
  const original = await AgentTool.call({ prompt: "initial review", name: "reviewer" }, context);
  const id = String(original.metadata?.agentId);
  const saved = loadRun(root, context.sessionId, id);
  expect(saved?.status).toBe("completed");

  const entered = gate();
  const release = gate();
  model.mockImplementationOnce(async function* () {
    entered.resolve();
    await release.promise;
    yield stop;
  });
  const live = await AgentTool.call(
    { prompt: "hold", name: "holder", run_in_background: true },
    context,
  );
  const holder = requireJob(live.metadata?.jobId);
  try {
    await entered.promise;
    const calls = model.mock.calls.length;
    const blocked = await execute("SendMessage", { to: "reviewer", message: "blocked follow-up" });
    expect(blocked.isError).toBe(true);
    expect(blocked.formatted).toContain("Concurrent subagent limit reached (1/1)");
    expect(
      (await AgentTool.call({ resume: id, prompt: "direct resume" }, context)).error,
    ).toContain("Concurrent subagent limit reached (1/1)");
    const queued = await execute("SendMessage", { to: "holder", message: "finish your report" });
    expect(queued.formatted).toContain("Message queued");
    expect(listJobs(context.sessionId).map((job) => job.id)).toEqual([holder.id]);
    expect(model).toHaveBeenCalledTimes(calls);
    expect(loadRun(root, context.sessionId, id)).toEqual(saved);
  } finally {
    release.resolve();
    await holder.settled;
  }

  const resumed = await execute("SendMessage", { to: id, message: "resume after release" });
  expect(resumed.result?.metadata?.agentId).toBe(id);
  await requireJob(resumed.result?.metadata?.jobId).settled;
  expect(JSON.stringify(loadRun(root, context.sessionId, id)?.messages)).toContain(
    "resume after release",
  );
});

it("steers a running named agent and resumes the same conversation using SendMessage", async () => {
  const entered = gate();
  const release = gate();
  const received: string[] = [];
  model.mockImplementation(async function* (messages) {
    const prompt = latestUserText(messages);
    received.push(prompt);
    if (prompt === "initial assignment") {
      entered.resolve();
      await release.promise;
    }
    yield { type: "text_delta", delta: `answered ${prompt}` };
    yield stop;
  });
  const start = await execute("Agent", {
    name: "reviewer",
    prompt: "initial assignment",
    run_in_background: true,
  });
  const id = String(start.result?.metadata?.agentId);
  const job = requireJob(start.result?.metadata?.jobId);
  try {
    await entered.promise;
    expect(
      (
        await execute(
          "SendMessage",
          { to: "reviewer", message: "check the edge case" },
          { ...context, sessionId: "other-session" },
        )
      ).isError,
    ).toBe(true);
    expect(
      (await execute("SendMessage", { to: "reviewer", message: "check the edge case" })).formatted,
    ).toContain(`Message queued for agent "${id}"`);
  } finally {
    release.resolve();
    await job.settled;
  }
  expect(job.stdout).toContain("answered check the edge case");
  expect(drainNotifications(context.sessionId).join("\n")).toContain(`<agent_id>${id}</agent_id>`);

  const resumed = await execute("SendMessage", { to: "reviewer", message: "verify again" });
  expect(resumed.result?.metadata?.agentId).toBe(id);
  const continuation = requireJob(resumed.result?.metadata?.jobId);
  await continuation.settled;
  expect(received).toEqual(["initial assignment", "check the edge case", "verify again"]);
  const saved = loadRun(root, context.sessionId, id);
  expect(saved).toMatchObject({ name: "reviewer", status: "completed" });
  expect(JSON.stringify(saved?.messages)).toContain("answered check the edge case");
  expect(JSON.stringify(saved?.messages)).toContain("answered verify again");
});

it.each([
  { provider: "anthropic", expectedInput: 183 },
  { provider: "openai", expectedInput: 123 },
] as const)("accounts for $provider usage across worker calls and scopes history to the latest invocation", async ({
  provider,
  expectedInput,
}) => {
  setCoreToolsForSubagents([TodoTool]);
  const progress: SubAgentProgress[] = [];
  const ctx: ToolContext = {
    ...context,
    modelConfig: { ...config, provider },
    interactiveSubagents: true,
    onSubAgentProgress: (event) => progress.push(event),
  };
  const measured = [
    {
      input_tokens: 106,
      output_tokens: 7,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 4,
    },
    { input_tokens: 17, output_tokens: 9, cache_read_input_tokens: 6 },
  ];
  for (const [i, usage] of measured.entries()) {
    model.mockImplementationOnce(async function* () {
      yield { type: "tool_use", id: `todo-${i}`, name: "todo", input: { todos: [] } };
      yield { type: "done", usage, finish_reason: "tool_calls" };
    });
  }
  model.mockImplementation(async function* () {
    yield { type: "text_delta", delta: "finished" };
    yield {
      type: "done",
      finish_reason: "stop",
      usage: { input_tokens: 0, output_tokens: 0 },
      usageIncomplete: true,
    };
  });
  const first = await AgentTool.call({ prompt: "review", run_in_background: false }, ctx);
  expect(first.error).toBeUndefined();
  const id = String(first.metadata?.agentId);
  const expected = {
    calls: 3,
    unreported: 1,
    input: expectedInput,
    output: 16,
    cacheRead: 56,
    cacheWrite: 4,
  };
  const snapshots = progress.filter((e) => e.phase === "progress" && e.usage);
  expect(snapshots.map((e) => e.usage?.calls)).toEqual([1, 2, 3]);
  expect(snapshots.at(-1)).toMatchObject({ usage: expected, tokens: expectedInput + 16 });
  const saved = loadRun(root, context.sessionId, id);
  if (!saved) throw new Error("Missing completed worker record");
  const history = new TuiStore("model");
  history.loadSubagentHistory(context.sessionId, [saved]);
  expect(history.getSnapshot().subagents[0]?.usage).toEqual(expected);

  progress.length = 0;
  const resumed = await AgentTool.call(
    { resume: id, prompt: "verify", run_in_background: false },
    ctx,
  );
  expect(resumed.error).toBeUndefined();
  const unavailable = { calls: 1, unreported: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const update = progress.find((e) => e.phase === "progress" && e.usage);
  expect(update?.usage).toEqual(unavailable);
  expect(update?.tokens).toBeUndefined();
  expect(loadRun(root, context.sessionId, id)?.usage).toEqual(unavailable);
});

it("honors definition background mode, interactive defaults, explicit foreground, and the global disable flag", async () => {
  const agents = path.join(root, ".claude", "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(
    path.join(agents, "async-fixture.md"),
    "---\nname: async-fixture\ndescription: Background fixture\nbackground: true\n---\nRespond with evidence.",
  );
  expect(loadAgentsDir(root, { roots: [agents] })).toEqual(["async-fixture"]);
  const definition = await AgentTool.call({ prompt: "p", subagent_type: "async-fixture" }, context);
  expect(definition.metadata?.jobId).toBeDefined();
  await requireJob(definition.metadata?.jobId).settled;
  const interactive = { ...context, interactiveSubagents: true };
  const automatic = await AgentTool.call({ prompt: "automatic" }, interactive);
  expect(automatic.metadata?.jobId).toBeDefined();
  await requireJob(automatic.metadata?.jobId).settled;
  const foreground = await AgentTool.call(
    { prompt: "foreground", run_in_background: false },
    interactive,
  );
  expect(foreground.content).toContain("fixture result");
  expect(foreground.metadata?.jobId).toBeUndefined();
  vi.stubEnv("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS", "1");
  const disabled = await AgentTool.call(
    { prompt: "disabled", run_in_background: true },
    interactive,
  );
  expect(disabled.content).toContain("fixture result");
  expect(disabled.metadata?.jobId).toBeUndefined();
});

it("routes a nested background report back to its interactive launcher before it finishes", async () => {
  model.mockImplementation(async function* (messages) {
    const text = latestUserText(messages);
    if (text === "coordinate" && !messages.some((message) => message.role === "tool")) {
      yield {
        type: "tool_use",
        id: "child",
        name: "Agent",
        input: { prompt: "leaf", run_in_background: true },
      };
      yield { type: "done", usage, finish_reason: "tool_calls" };
      return;
    }
    if (text === "leaf") {
      yield { type: "text_delta", delta: "leaf findings" };
    } else {
      yield {
        type: "text_delta",
        delta: text.includes("leaf findings") ? "verified child report" : "waiting",
      };
    }
    yield stop;
  });
  const start = await AgentTool.call(
    { prompt: "coordinate" },
    { ...context, interactiveSubagents: true },
  );
  const parent = requireJob(start.metadata?.jobId);
  await parent.settled;
  expect(parent.status).toBe("done");
  expect(parent.stdout).toContain("verified child report");
  const notes = drainNotifications(context.sessionId);
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain("verified child report");
});

it("charges a worker's cache writes once in the SDK session and reports its own usage separately", async () => {
  vi.stubEnv("CCR_CACHE_TTL_1H", "0");
  const frames: string[] = [];
  model.mockImplementation(
    withModelBudget(async function* () {
      yield { type: "text_delta", delta: "evidence" };
      yield {
        type: "done",
        finish_reason: "stop",
        usage: { input_tokens: 1, output_tokens: 10, cache_creation_input_tokens: 10_000 },
      };
    }),
  );
  const callModel: ModelCaller = async function* (messages) {
    if (!messages.some((message) => message.role === "tool")) {
      yield {
        type: "tool_use",
        id: "worker",
        name: "Agent",
        input: { prompt: "inspect", subagent_type: "general", run_in_background: false },
      };
      yield { type: "done", usage, finish_reason: "tool_calls" };
      return;
    }
    yield { type: "text_delta", delta: "verified" };
    yield stop;
  };
  await runHeadless({
    args: parseCliArgs([
      "--print",
      "delegate",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--max-budget-usd",
      "1",
    ]),
    input: Readable.from([]),
    emit: (frame) => frames.push(frame),
    messages: [],
    tools: [AgentTool],
    callModel,
    config: { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "test" },
    context,
    systemPrompt: "",
    save: async () => {},
  });
  const events = frames.map((line) => JSON.parse(line));
  const worker = events.find((e) => e.subtype === "subagent_progress" && e.phase === "done");
  expect(worker?.usage).toMatchObject({ calls: 1, input: 10_001, output: 10, cacheWrite: 10_000 });
  expect(worker?.usage.costUsd).toBeCloseTo(0.037653, 10);
  const result = events.find((e) => e.type === "result");
  expect(result).toMatchObject({
    is_error: false,
    usage: { input_tokens: 3, output_tokens: 12, cache_creation_input_tokens: 10_000 },
    prompt_tokens: 10_003,
  });
  expect(result.total_cost_usd).toBeCloseTo(0.037653 + 2 * 0.000018, 10);
  expect(result.budget_remaining_usd).toBeCloseTo(1 - result.total_cost_usd, 10);
});

it("finishes a headless query after presenting a background completion to the main model", async () => {
  const frames: string[] = [];
  let sawResult = false;
  const callModel: ModelCaller = async function* (messages) {
    if (!messages.some((message) => message.role === "tool")) {
      yield {
        type: "tool_use",
        id: "delegate",
        name: "Agent",
        input: { prompt: "inspect", run_in_background: true },
      };
      yield { type: "done", usage, finish_reason: "tool_calls" };
      return;
    }
    sawResult ||= latestUserText(messages).includes("fixture result");
    yield {
      type: "text_delta",
      delta: sawResult ? "main summarized the result" : "awaiting evidence",
    };
    yield stop;
  };
  await runHeadless({
    args: parseCliArgs([
      "ccr",
      "--print",
      "delegate and summarize",
      "--output-format",
      "stream-json",
    ]),
    input: Readable.from([]),
    emit: (frame) => frames.push(frame),
    messages: [],
    tools: [AgentTool],
    callModel,
    config,
    context,
    systemPrompt: "",
    save: async () => {},
  });
  expect(sawResult).toBe(true);
  expect(
    frames.map((frame) => JSON.parse(frame)).find((frame) => frame.type === "result")?.result,
  ).toContain("main summarized the result");
});

it("restricts nested delegation by role and withholds spawn tools at the configured depth", async () => {
  const agents = path.join(root, ".claude", "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(
    path.join(agents, "coordinator-fixture.md"),
    "---\nname: coordinator-fixture\ndescription: Coordinate\ntools: Agent(Explore, code-reviewer), SendMessage\n---\nCoordinate.",
  );
  expect(loadAgentsDir(root, { roots: [agents] })).toEqual(["coordinator-fixture"]);
  let names: string[] = [];
  let denied = false;
  model.mockImplementation(async function* (messages, tools) {
    names = tools.map((tool) => tool.name);
    const result = messages.find((message) => message.role === "tool");
    if (!result && names.includes("Agent")) {
      yield {
        type: "tool_use",
        id: "legacy",
        name: "task",
        input: {
          description: "try unlisted role",
          prompt: "child",
          subagent_name: "general",
        },
      };
      yield { type: "done", usage, finish_reason: "tool_calls" };
      return;
    }
    denied ||= result?.content.includes("tool allowlist") === true;
    yield { type: "text_delta", delta: "summary" };
    yield stop;
  });
  const type = "coordinator-fixture";
  await AgentTool.call({ prompt: "coordinate", subagent_type: type }, context);
  expect(names).toContain("Agent");
  expect(denied).toBe(true);
  vi.stubEnv("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH", "1");
  await AgentTool.call({ prompt: "coordinate", subagent_type: type }, context);
  expect(names).not.toContain("Agent");
  expect(names).not.toContain("task");
});

it("can delegate a Plan in plan mode while denying general agent calls", async () => {
  const plan = { ...context, permissionMode: "plan" as const };
  expect(
    await execute("Agent", { prompt: "implementation plan", subagent_type: "Plan" }, plan),
  ).toMatchObject({ isError: false, formatted: expect.stringContaining("fixture result") });
  expect(await execute("Agent", { prompt: "general work" }, plan)).toMatchObject({ isError: true });
});

it("resolves legacy Task calls and applies the same permissions to both spellings", async () => {
  const allowed = await execute("Task", {
    prompt: "inspect",
    description: "inspect",
    subagent_name: "Explore",
  });
  expect(allowed).toMatchObject({ toolName: "Agent", isError: false });
  const preferred = { ...context, permissionPolicy: { allow: [], ask: [], deny: ["Task"] } };
  expect(
    await execute("Agent", { prompt: "inspect", subagent_type: "Explore" }, preferred),
  ).toMatchObject({ isError: true });
  expect(
    await execute("task", { prompt: "inspect", description: "inspect" }, preferred),
  ).toMatchObject({ isError: true });
  const scoped = { ...context, permissionPolicy: { allow: [], ask: [], deny: ["Agent(Explore)"] } };
  expect(
    await execute(
      "task",
      {
        prompt: "inspect",
        description: "inspect",
        subagent_name: "code-explorer",
      },
      scoped,
    ),
  ).toMatchObject({ isError: true });
});

it.each([
  "turn abort",
  "TaskStop",
])("cancels a launched agent through %s after the tool's watchdog has cleared", async (source) => {
  const controller = new AbortController();
  const entered = gate();
  model.mockImplementation(async function* (_messages, _tools, _prompt, _config, signal) {
    const stopped = gate();
    if (signal?.aborted) stopped.resolve();
    else signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
    entered.resolve();
    await stopped.promise;
  });
  const start = await execute(
    "Agent",
    { prompt: "wait for cancellation", run_in_background: true },
    context,
    controller.signal,
  );
  const job = requireJob(start.result?.metadata?.jobId);
  await entered.promise;
  if (source === "turn abort") controller.abort();
  else expect((await execute("TaskStop", { task_id: job.agentId })).isError).toBe(false);
  await job.settled;
  expect(job.status).toBe("killed");
  expect(loadRun(root, context.sessionId, String(job.agentId))?.status).toBe("interrupted");
});

it("provides a foreground stop action that leaves sibling agents running", async () => {
  const parent = new AbortController();
  const firstReady = gate();
  const secondReady = gate();
  const finish = gate();
  const progress: SubAgentProgress[] = [];
  model.mockImplementation(async function* (messages, _tools, _prompt, _config, signal) {
    if (latestUserText(messages) === "stop this worker") {
      const stopped = gate();
      if (signal?.aborted) stopped.resolve();
      else signal?.addEventListener("abort", () => stopped.resolve(), { once: true });
      firstReady.resolve();
      await stopped.promise;
      return;
    }
    secondReady.resolve();
    await finish.promise;
    yield { type: "text_delta", delta: "sibling report" };
    yield stop;
  });
  const ctx: ToolContext = {
    ...context,
    interactiveSubagents: true,
    abortSignal: parent.signal,
    onSubAgentProgress: (event) => progress.push(event),
  };
  const first = AgentTool.call(
    { prompt: "stop this worker", name: "first", run_in_background: false },
    ctx,
  );
  const second = AgentTool.call(
    { prompt: "finish this worker", name: "second", run_in_background: false },
    ctx,
  );
  try {
    await Promise.all([firstReady.promise, secondReady.promise]);
    const action = progress.find(
      (event) => event.phase === "starting" && event.name === "first",
    )?.stop;
    if (!action) throw new Error("Expected a stop action for the foreground worker");
    action();
    expect((await first).error).toContain("aborted");
    expect(parent.signal.aborted).toBe(false);
    expect(
      progress.find((event) => event.name === "second" && event.phase === "done"),
    ).toBeUndefined();
    finish.resolve();
    expect((await second).content).toContain("sibling report");
    expect(
      progress.find((event) => event.name === "second" && event.tokens !== undefined),
    ).toMatchObject({
      phase: "progress",
      tokens: usage.input_tokens + usage.output_tokens,
    });
    expect(
      progress.find((event) => event.name === "second" && event.phase === "done")?.report,
    ).toBe("sibling report");
  } finally {
    parent.abort();
    finish.resolve();
    await Promise.allSettled([first, second]);
  }
});
