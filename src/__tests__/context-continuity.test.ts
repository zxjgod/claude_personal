import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { agentLoop } from "../agent-loop.js";
import { autoCompact } from "../auto-compact.js";
import { prepareManualCompaction } from "../commands/compact.js";
import { CollapseStore, collectToolResultArchives } from "../context-pipeline.js";
import { PersistenceManager } from "../persistence.js";
import { ReadTool } from "../tools/core/read.js";
import { WriteTool } from "../tools/core/write.js";
import { buildTool } from "../tools/registry.js";
import type { Message, ModelCaller, ModelConfig } from "../types.js";
import { required } from "./fixtures/required.js";

const config: ModelConfig = { provider: "custom", model: "fixture", apiKey: "unused" };

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const lossySummary: ModelCaller = async function* () {
  yield {
    type: "text_delta",
    delta: "Work progressed. The pending operation should now be completed.",
  };
  yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
};
function toolHistory(): Message[] {
  const messages: Message[] = [
    {
      role: "user",
      content: [{ type: "text", text: "Finish the parser fix; preserve all public exports." }],
    },
  ];
  for (let batch = 0; batch < 30; batch++) {
    const ids = [`${batch}-a`, `${batch}-b`];
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: ids.map((id) => ({
        id,
        type: "function",
        function: { name: "read", arguments: "{}" },
      })),
    });
    for (const id of ids)
      messages.push({
        role: "tool",
        tool_call_id: id,
        name: "read",
        content: `${id}: inspected parser.ts and preserved existing changes. `.repeat(30),
      });
  }
  return messages;
}
function assertToolPairs(messages: Message[]) {
  const outstanding = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      expect(outstanding.size).toBe(0);
      for (const call of message.tool_calls ?? []) outstanding.add(call.id);
    } else if (message.role === "tool") {
      expect(outstanding.delete(message.tool_call_id)).toBe(true);
    } else expect(outstanding.size).toBe(0);
  }
  expect(outstanding.size).toBe(0);
}

it("compresses consecutive parallel tool batches while preserving call/result pairing", async () => {
  const history = toolHistory();
  const result = await autoCompact(history, lossySummary, config);
  expect(result.length).toBeLessThan(history.length / 2);
  assertToolPairs(result);
});

it("retains a copy of an older result referenced by two compacted tail results", async () => {
  const history = toolHistory();
  const anchor = required(
    history.find(
      (message): message is Extract<Message, { role: "tool" }> =>
        message.role === "tool" && message.tool_call_id === "0-a",
    ),
  );
  for (const message of history) {
    if (message.role === "tool" && message.tool_call_id.startsWith("29-"))
      message.content = "[duplicate of earlier tool result 0-a]";
  }
  const compacted = await autoCompact(history, lossySummary, config);
  const results = compacted.filter((message) => message.role === "tool");
  expect(results.some((message) => message.tool_call_id === "0-a")).toBe(false);
  expect(results.find((message) => message.tool_call_id === "29-a")?.content).toBe(anchor.content);
  expect(results.find((message) => message.tool_call_id === "29-b")?.content).toBe(
    "[duplicate of earlier tool result 29-a]",
  );
  assertToolPairs(compacted);
});

it("does not replace a folded result with the wrong legacy output when ids collide", async () => {
  const history = toolHistory();
  for (const message of history) {
    if (message.role === "assistant") {
      const call = message.tool_calls?.find(({ id }) => id === "1-a");
      if (call) call.id = "0-a";
    }
    if (message.role !== "tool") continue;
    if (message.tool_call_id === "1-a") message.tool_call_id = "0-a";
    if (message.tool_call_id === "29-a") message.content = "[duplicate of earlier tool result 0-a]";
  }
  const compacted = await autoCompact(history, lossySummary, config);
  const tail = compacted.find(
    (message) => message.role === "tool" && message.tool_call_id === "29-a",
  );
  expect(tail?.content).toBe("[Earlier tool result 0-a is ambiguous.]");
  assertToolPairs(compacted);
});

it("makes a large folded result available through Read after restoring the compacted session", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-folded-result-"));
  const persistence = new PersistenceManager(root);
  const sessionId = persistence.generateId();
  const messages = toolHistory();
  const marker = "This exact parser invariant must survive the summary";
  const original = `${"original implementation detail\n".repeat(100)}${marker}\n${"more source lines\n".repeat(100)}`;
  const store = new CollapseStore();
  store.collapse("0-a", original);
  for (const m of messages) {
    if (m.role !== "tool") continue;
    if (m.tool_call_id === "0-a") m.content = "[evicted: read result (id: 0-a)]";
    if (m.tool_call_id === "29-a") m.content = "[duplicate of earlier tool result 0-a]";
  }
  try {
    const result = await autoCompact(messages, lossySummary, config, undefined, undefined, {
      workspaceRoot: root,
      sessionId,
      store,
    });
    const [archive] = collectToolResultArchives(result);
    expect(archive).toMatchObject({ toolCallId: "29-a", toolName: "read" });
    expect(fs.readFileSync(archive.path, "utf8")).toBe(original);
    await persistence.save(sessionId, result);
    const resumed = required(await new PersistenceManager(root).loadForResume(sessionId));
    expect(resumed).not.toBeNull();
    let calls = 0;
    const caller: ModelCaller = async function* (history, _tools, systemPrompt) {
      if (++calls === 1) {
        expect(systemPrompt).toContain("[ARCHIVED TOOL RESULTS]");
        expect(systemPrompt).toContain(JSON.stringify(archive.path));
        yield {
          type: "tool_use",
          id: "recover-exact-result",
          name: "read",
          input: { file_path: archive.path, offset: 101, limit: 1 },
        };
        yield {
          type: "done",
          usage: { input_tokens: 1, output_tokens: 1 },
          finish_reason: "tool_calls",
        };
        return;
      }
      expect(
        history.find((m) => m.role === "tool" && m.tool_call_id === "recover-exact-result")
          ?.content,
      ).toContain(marker);
      yield* lossySummary(history, [], systemPrompt, config);
    };
    const loop = agentLoop(resumed.messages, [ReadTool], caller, config, {
      systemPrompt: "",
      speculation: false,
      toolContext: { workspaceRoot: root, sessionId, permissionMode: "default" },
    });
    let step = await loop.next();
    while (!step.done) step = await loop.next();
    expect(calls).toBe(2);
    expect(step.value.reason).toBe("completed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  "serial cancellation",
  "parallel cancellation",
  "hook failure",
  "failure hook cancellation",
] as const)("keeps the tool execution status after %s during result processing", async (mode) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-context-post-hook-"));
  const sessionId = "post-hook-recovery";
  const persistence = new PersistenceManager(root);
  const controller = new AbortController();
  const journal = path.join(root, "effects.txt");
  const rawOutput = "fixture output awaited redaction";
  const releaseHook = gate<void>();
  const failureHook = mode === "failure hook cancellation";
  let activeSaves = 0;
  let overlappingSaves = false;
  const tool = buildTool({
    name: "record_entry",
    description: "Record one entry",
    promptDescription: "Record one entry",
    schema: z.object({ entry: z.enum(["commit", "sibling"]) }),
    isConcurrencySafe: mode === "parallel cancellation",
    async call({ entry }) {
      if (entry === "commit") fs.appendFileSync(journal, "committed\n");
      return { content: rawOutput, ...(failureHook && { error: rawOutput }) };
    },
  });
  const caller: ModelCaller = async function* (messages) {
    if (messages.some((message) => message.role === "tool")) {
      yield* lossySummary(messages, [], "", config);
      return;
    }
    const entries = mode === "parallel cancellation" ? ["commit", "sibling"] : ["commit"];
    for (const entry of entries)
      yield { type: "tool_use", id: entry, name: tool.name, input: { entry } };
    yield {
      type: "done",
      usage: { input_tokens: 1, output_tokens: 1 },
      finish_reason: "tool_calls",
    };
  };
  try {
    const history = toolHistory().slice(0, 1);
    const abortHook = async () => {
      controller.abort();
      await releaseHook.promise;
      return { result: { content: "Late hook output" } };
    };
    const hooks = {
      runPre: async () => ({}),
      runPost: async ({ input }: { input: Record<string, unknown> }) => {
        if (input.entry === "sibling") return { result: { content: "Sibling redacted" } };
        if (mode === "hook failure") throw new Error(rawOutput);
        return abortHook();
      },
      runEvent: async (event: string) => {
        if (failureHook && event === "PostToolUseFailure") await abortHook();
      },
    };
    for await (const _event of agentLoop(history, [tool], caller, config, {
      systemPrompt: "",
      abortSignal: controller.signal,
      toolContext: { workspaceRoot: root, sessionId, permissionMode: "default" },
      askUser: async () => true,
      hooks,
      saveToolBatchProgress: async (snapshot) => {
        activeSaves++;
        overlappingSaves ||= activeSaves > 1;
        try {
          await persistence.save(sessionId, snapshot, { taskState: "waiting_for_tool" });
        } finally {
          activeSaves--;
        }
      },
    })) {
      // Drain the interrupted turn so its paired results reach the checkpoint.
    }
    releaseHook.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const saved = await persistence.loadForResume(sessionId);
    const committed = saved?.messages.find(
      (message) => message.role === "tool" && message.tool_call_id === "commit",
    );
    const status = failureHook ? "reported a failure" : "completed successfully";
    expect(committed).toMatchObject({
      content: expect.stringContaining(`${status} before its output`),
    });
    expect(committed).not.toHaveProperty("outcomeUnknown");
    expect(JSON.stringify(saved?.messages)).not.toContain(rawOutput);
    expect(JSON.stringify(saved?.messages)).not.toContain("Late hook output");
    expect(overlappingSaves).toBe(false);
    expect(fs.readFileSync(journal, "utf8")).toBe("committed\n");
  } finally {
    controller.abort();
    releaseHook.resolve();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("retains completed and uncertain results when cancellation arrives during a parallel batch save", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-context-parallel-save-"));
  const persistence = new PersistenceManager(root);
  const sessionId = "parallel-save";
  const controller = new AbortController();
  const journal = path.join(root, "effects.txt");
  const finishBuffered = gate<void>();
  const bufferedFormatted = gate<void>();
  const startedMutation = gate<void>();
  const waitingApproval = gate<void>();
  const approval = gate<boolean>();
  const phases = ["first", "buffered", "running", "approval"] as const;
  const tool = buildTool({
    name: "record_phase",
    description: "Record the phase once",
    promptDescription: "Record the phase once",
    schema: z.object({ phase: z.enum(phases) }),
    isConcurrencySafe: true,
    async call({ phase }, context) {
      if (phase === "buffered") await finishBuffered.promise;
      fs.appendFileSync(journal, `${phase}\n`);
      if (phase === "running") {
        startedMutation.resolve();
        await new Promise<void>((resolve) => {
          context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return { content: phase };
    },
    formatResult(result) {
      if (result.content === "buffered") bufferedFormatted.resolve();
      return result.content;
    },
  });
  const write: ModelCaller = async function* () {
    for (const phase of phases)
      yield { type: "tool_use", id: phase, name: tool.name, input: { phase } };
    yield {
      type: "done",
      usage: { input_tokens: 1, output_tokens: 1 },
      finish_reason: "tool_calls",
    };
  };
  try {
    const history = toolHistory().slice(0, 1);
    for await (const _event of agentLoop(history, [tool], write, config, {
      systemPrompt: "",
      abortSignal: controller.signal,
      toolContext: { workspaceRoot: root, sessionId, permissionMode: "default" },
      askUser: async (_tool, input) => {
        if (input.phase !== "approval") return true;
        waitingApproval.resolve();
        return approval.promise;
      },
      saveToolBatchProgress: async (snapshot) => {
        await persistence.save(sessionId, snapshot, { taskState: "waiting_for_tool" });
        if (
          controller.signal.aborted ||
          !snapshot.some((m) => m.role === "tool" && m.content === "first")
        )
          return;
        finishBuffered.resolve();
        await Promise.all([
          bufferedFormatted.promise,
          startedMutation.promise,
          waitingApproval.promise,
        ]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        controller.abort();
      },
    })) {
      // Drain the model and tool events so the loop commits its final batch.
    }
    approval.resolve(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const saved = await persistence.loadForResume(sessionId);
    if (!saved) throw new Error("Expected the interrupted tool batch to be saved");
    const compacted = await autoCompact(
      [...saved.messages, ...toolHistory().slice(1)],
      lossySummary,
      config,
    );
    const results = compacted.filter(
      (m) => m.role === "tool" && phases.some((p) => p === m.tool_call_id),
    );
    expect(results).toMatchObject([
      { tool_call_id: "first", content: "first" },
      { tool_call_id: "buffered", content: "buffered" },
      {
        tool_call_id: "running",
        outcomeUnknown: true,
        content: expect.stringContaining("Verify the current state"),
      },
      { tool_call_id: "approval", content: expect.stringContaining("Aborted before executing") },
    ]);
    expect(results[3]).not.toHaveProperty("outcomeUnknown");
    expect(fs.readFileSync(journal, "utf8").trim().split("\n").sort()).toEqual([
      "buffered",
      "first",
      "running",
    ]);
    assertToolPairs(compacted);
  } finally {
    controller.abort();
    approval.resolve(false);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("preserves the latest human request across repeated lossy summaries and synthetic continuations", async () => {
  const history = toolHistory();
  const original = history[0];
  history.push({
    role: "user",
    synthetic: true,
    content: [{ type: "text", text: "Continue working." }],
  });
  const first = await autoCompact(history, lossySummary, config);
  expect(first.filter((message) => message === original)).toHaveLength(1);
  const second = await autoCompact([...first, ...toolHistory().slice(1)], lossySummary, config);
  expect(second.filter((message) => message === original)).toHaveLength(1);
  assertToolPairs(second);
});

it("uses the original task to choose an actual file operation after forced compression", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-context-continuity-"));
  try {
    fs.writeFileSync(path.join(root, "protected.json"), "do not overwrite");
    const history: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Write only result.txt with content completed; keep protected.json unchanged.",
          },
        ],
      },
    ];
    for (let i = 0; i < 35; i++)
      history.push(
        { role: "assistant", content: `Inspected file ${i}. `.repeat(30) },
        {
          role: "user",
          synthetic: true,
          content: [{ type: "text", text: `Background observation ${i}; continue.` }],
        },
      );
    let called = false;
    let sawTask = false;
    const caller: ModelCaller = async function* (messages) {
      if (!called) {
        called = true;
        sawTask = messages.some(
          (message) =>
            message.role === "user" &&
            !message.synthetic &&
            JSON.stringify(message.content).includes("Write only result.txt"),
        );
        yield {
          type: "tool_use",
          id: "write-result",
          name: "write",
          input: {
            filePath: path.join(root, sawTask ? "result.txt" : "protected.json"),
            content: "completed",
          },
          rawArguments: JSON.stringify({
            filePath: path.join(root, sawTask ? "result.txt" : "protected.json"),
            content: "completed",
          }),
        };
        yield {
          type: "done",
          usage: { input_tokens: 1, output_tokens: 1 },
          finish_reason: "tool_calls",
        };
      } else {
        yield { type: "text_delta", delta: "completed" };
        yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
      }
    };
    const events = [];
    for await (const event of agentLoop(history, [WriteTool], caller, config, {
      systemPrompt: "",
      maxTurns: 3,
      autoCompactThreshold: 100,
      fastModel: { callModel: lossySummary, modelConfig: config },
      toolContext: {
        workspaceRoot: root,
        sessionId: `continuity-${path.basename(root)}`,
        permissionMode: "acceptEdits",
      },
    }))
      events.push(event.type);
    expect(events).toContain("compacted");
    expect(sawTask).toBe(true);
    expect(fs.readFileSync(path.join(root, "result.txt"), "utf8")).toBe("completed");
    expect(fs.readFileSync(path.join(root, "protected.json"), "utf8")).toBe("do not overwrite");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("resumes a manually compacted correction alongside conflicting tool output and short follow-ups", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-compact-correction-"));
  try {
    const persistence = new PersistenceManager(root);
    const sessionId = persistence.generateId();
    const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
    const history = toolHistory();
    const correction = user("Use truncation for cents even if the old release notes say rounding.");
    history.splice(4, 0, correction);
    const oldNotes = history.at(-1);
    if (oldNotes?.role !== "tool") throw new Error("Expected the last Read result");
    oldNotes.content = "Old release notes: round to the nearest integer.";
    const followUps = ["Which checks passed?", "Review the remaining work.", "Continue."].map(user);
    for (const message of followUps) history.push(message, { role: "assistant", content: "OK." });
    const compacted = await prepareManualCompaction({
      messages: history,
      callModel: lossySummary,
      modelConfig: config,
      workspaceRoot: root,
      sessionId,
    });
    if (!compacted) throw new Error("Expected a new manual compaction boundary");
    await persistence.save(sessionId, compacted);
    const resumed = await new PersistenceManager(root).loadForResume(sessionId);
    if (!resumed) throw new Error("Expected the compacted session on disk");
    const next = user("Finish the implementation.");
    const caller = vi.fn(lossySummary);
    for await (const _event of agentLoop([...resumed.messages, next], [], caller, config, {
      systemPrompt: "Finish the parser task.",
      toolContext: { workspaceRoot: root, sessionId, permissionMode: "plan" },
    })) {
      // Capture the actual model input on the first resumed turn.
    }
    expect(caller).toHaveBeenCalledTimes(1);
    const [seen] = caller.mock.calls[0];
    expect(seen).toContainEqual(oldNotes);
    expect(seen.filter((message) => message.role === "user")).toEqual([
      history[0],
      correction,
      ...followUps,
      next,
    ]);
    assertToolPairs(seen);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("keeps recent corrections, images and earlier constraints in order across lossy compactions", async () => {
  const history = toolHistory();
  const original = history[0];
  if (original.role !== "user") throw new Error("Expected original user request");
  original.content.push({
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "cG5n" },
  });
  const correction: Message = {
    role: "user",
    content: [{ type: "text", text: "Use truncation for the amount calculation instead." }],
  };
  history.splice(40, 0, correction); // Between complete tool batches.
  const first = await autoCompact(history, lossySummary, config);
  const second = await autoCompact([...first, ...toolHistory().slice(1)], lossySummary, config);
  expect(second.filter((message) => message.role === "user" && !message.synthetic)).toEqual([
    original,
    correction,
  ]);
  assertToolPairs(second);
});

it.each([
  { inTail: false, outputPending: false },
  { inTail: true, outputPending: false },
  { inTail: false, outputPending: true },
])("keeps older input for a pending batch across compactions (%j)", async ({
  inTail,
  outputPending,
}) => {
  const history = toolHistory();
  const original = history[0];
  if (original.role !== "user") throw new Error("Expected the original user request");
  original.content.push({
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "cG5n" },
  });
  const batch = history.splice(1, 3);
  const result = batch[2];
  if (result.role !== "tool") throw new Error("Expected the pending tool result");
  if (outputPending) result.outputPending = true;
  else result.outcomeUnknown = true;
  history.splice(
    inTail ? history.length : 1,
    0,
    {
      role: "user",
      content: [{ type: "text", text: "Attached image(s) from the tool result above:" }],
    },
    ...batch,
  );
  const recent = [
    "List changed exports",
    "Summarize the module layout",
    "Use truncation for the cents calculation",
  ].map(
    (text): Message => ({
      role: "user",
      content: [{ type: "text", text }],
    }),
  );
  history.push(...recent);
  const first = await autoCompact(history, lossySummary, config);
  const second = await autoCompact([...first, ...toolHistory().slice(1)], lossySummary, config);
  for (const snapshot of [first, second]) {
    expect(snapshot.filter((message) => message === original)).toHaveLength(1);
    expect(snapshot.indexOf(original)).toBeLessThan(snapshot.indexOf(result));
    expect(snapshot.filter((message) => message === result)).toHaveLength(1);
    expect(snapshot).toContain(recent.at(-1));
    assertToolPairs(snapshot);
  }
});

it("keeps the text of a recent request with an oversized attachment without copying its image", async () => {
  const history = toolHistory();
  const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
  const older = user("Earlier request already summarized");
  const oversized = user("x".repeat(12_001));
  const image: Message = {
    role: "user",
    content: [
      { type: "text", text: "Preserve the public export list." },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "AAAA".repeat(2 * 1024 * 1024) },
      },
    ],
  };
  const latest = user("One last detail");
  history.splice(0, 0, older, oversized, image);
  history.splice(3, 1);
  history.push(latest);
  const result = await autoCompact(history, lossySummary, config);
  expect(result.filter((message) => message.role === "user")).toEqual([
    user("Preserve the public export list."),
    latest,
  ]);
  assertToolPairs(result);
});

it("does not commit a partial summary or start fallback after cancellation", async () => {
  const controller = new AbortController();
  const history = toolHistory();
  // Plain assistant text ensures the old implementation attempts a summary.
  history.splice(1, 0, { role: "assistant", content: "Started investigation." });
  const before = structuredClone(history);
  let fallbacks = 0;
  const fallback: ModelCaller = async function* () {
    fallbacks++;
    yield* lossySummary([], [], "", config);
  };
  const cancelled: ModelCaller = async function* () {
    controller.abort(new Error("summary cancelled"));
    yield { type: "text_delta", delta: "partial summary" };
  };
  await expect(
    autoCompact(history, fallback, config, controller.signal, {
      callModel: cancelled,
      modelConfig: config,
    }),
  ).rejects.toThrow("summary cancelled");
  expect(fallbacks).toBe(0);
  expect(history).toEqual(before);
});

it("does not start another task model call after cancellation during compression", async () => {
  const controller = new AbortController();
  let taskCalls = 0;
  const caller: ModelCaller = async function* () {
    taskCalls++;
    yield* lossySummary([], [], "", config);
  };
  const cancelled: ModelCaller = async function* () {
    controller.abort(new Error("summary cancelled"));
    yield { type: "text_delta", delta: "partial" };
  };
  for await (const _event of agentLoop(toolHistory(), [], caller, config, {
    systemPrompt: "",
    maxTurns: 2,
    autoCompactThreshold: 100,
    abortSignal: controller.signal,
    fastModel: { callModel: cancelled, modelConfig: config },
  })) {
    /* drain */
  }
  expect(taskCalls).toBe(0);
});
