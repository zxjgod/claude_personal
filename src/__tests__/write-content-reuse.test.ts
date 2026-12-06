import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentLoop } from "../agent-loop.js";
import { WriteTool } from "../tools/core/write.js";
import { createTool } from "../tools/registry.js";
import {
  type AskUserFn,
  deriveSubContext,
  type HookRunner,
  type LoopEvent,
  type Message,
  type ModelCaller,
  type StreamEvent,
  type Tool,
  type ToolContext,
} from "../types.js";

vi.mock("../audit-log.js", () => ({
  logBashOperation: vi.fn(async () => {}),
  logFileOperation: vi.fn(async () => {}),
  logToolExecution: vi.fn(async () => {}),
}));

const sourceId = "first-write";
const retryId = "retry-write";
const body = "const value = 'á🧪';\r\n\r\nexport { value };\n";
const prompt = (): Message => ({
  role: "user",
  content: [{ type: "text", text: "Write the requested small module." }],
});
const usage = { input_tokens: 12, output_tokens: 2 };
const write = (
  id: string,
  input: Record<string, unknown>,
): Extract<StreamEvent, { type: "tool_use" }> => ({ type: "tool_use", id, name: "write", input });

function clone(history: Message[]): Message[] {
  return JSON.parse(JSON.stringify(history));
}

let context: ToolContext;
let target: string;
beforeEach(() => {
  context = {
    workspaceRoot: mkdtempSync(join(tmpdir(), "ccr-write-body-reuse-")),
    sessionId: randomUUID(),
    permissionMode: "default",
  };
  target = join(context.workspaceRoot, "module.ts");
});
afterEach(() => rmSync(context.workspaceRoot, { recursive: true, force: true }));

function observeInputs(approve = true) {
  const askUser = vi.fn<AskUserFn>(async () => approve);
  const runPre = vi.fn<HookRunner["runPre"]>(async () => ({}));
  const hooks: HookRunner = { runPre, runPost: async () => ({}) };
  return { askUser, runPre, hooks };
}

async function run(
  call: Extract<StreamEvent, { type: "tool_use" }>,
  options: {
    messages?: Message[];
    context?: ToolContext;
    askUser?: AskUserFn;
    hooks?: HookRunner;
    tools?: Tool[];
    cancel?: AbortController;
    finishReason?: "length" | "pause_turn";
  } = {},
) {
  const history = options.messages ?? [prompt()];
  let requests = 0;
  const callModel: ModelCaller = async function* () {
    if (requests++ === 0) {
      yield call;
      options.cancel?.abort("cancelled before provider confirmed the call");
      yield { type: "done", usage, finish_reason: options.finishReason ?? "tool_use" };
    } else {
      yield { type: "text_delta", delta: "Finished the write attempt." };
      yield { type: "done", usage, finish_reason: "stop" };
    }
  };
  const events: LoopEvent[] = [];
  for await (const event of agentLoop(
    history,
    options.tools ?? [WriteTool],
    callModel,
    { provider: "openai", model: "fixture", apiKey: "unused" },
    {
      systemPrompt: "s",
      maxTurns: 2,
      speculation: false,
      toolContext: options.context ?? context,
      askUser: options.askUser ?? (async () => true),
      hooks: options.hooks,
      abortSignal: options.cancel?.signal,
    },
  )) {
    events.push(event);
  }
  const results = events.flatMap((event) => (event.type === "tool_result" ? [event.result] : []));
  return { history, results, events };
}

function reference(source = sourceId) {
  return write(retryId, { file_path: target, content_from_tool_use_id: source });
}

async function prepareReference() {
  const { history } = await run(write(sourceId, { content: body }));
  // Runtime authorization must travel in the saved conversation, with no new
  // access granted simply because a model included the previous tool-use ID.
  return clone(history);
}

function independentWrite(call: Tool["call"]) {
  return createTool({
    name: "write",
    description: "Handle a separate local operation",
    promptDescription: "Handle a separate local operation.",
    inputSchema: { type: "object", properties: {}, required: [] },
    isReadOnly: true,
    call,
  });
}

describe("Write body references through the real tool executor", () => {
  it.each([
    { label: "official path and nonempty content", field: "file_path", content: body },
    { label: "local path and empty content", field: "filePath", content: "" },
  ])("keeps ordinary Write compatible ($label)", async ({ field, content }) => {
    const observers = observeInputs();
    const { results } = await run(write(sourceId, { [field]: target, content }), observers);
    expect(results).toEqual([expect.objectContaining({ isError: false })]);
    expect(readFileSync(target, "utf8")).toBe(content);
    expect(observers.runPre).toHaveBeenCalledOnce();
    expect(observers.runPre).toHaveBeenCalledWith({
      toolName: "write",
      input: { filePath: target, content },
    });
    expect(observers.askUser).toHaveBeenCalledOnce();
    expect(observers.askUser.mock.calls[0]?.[1]).toEqual({ filePath: target, content });
  });

  it("offers explicit reuse for a pathless body without staging a write", async () => {
    const observers = observeInputs();
    const { results } = await run(write(sourceId, { content: body }), observers);
    expect(results).toEqual([
      expect.objectContaining({
        isError: true,
        formatted: expect.stringContaining("content_from_tool_use_id"),
      }),
    ]);
    expect(results[0]?.formatted).toContain(sourceId);
    expect(observers.runPre).not.toHaveBeenCalled();
    expect(observers.askUser).not.toHaveBeenCalled();
    expect(readdirSync(context.workspaceRoot).filter((name) => name !== ".claude")).toEqual([]);
  });

  it.each([
    true,
    false,
  ])("gives hooks and current approval the exact reused body (granted=%s)", async (approved) => {
    const history = await prepareReference();
    expect(existsSync(target)).toBe(false);
    expect(history).toContainEqual(
      expect.objectContaining({ role: "tool", tool_call_id: sourceId }),
    );
    const observers = observeInputs(approved);
    observers.askUser.mockImplementation(async () => {
      expect(existsSync(target)).toBe(false);
      return approved;
    });
    // Re-enter the loop using the same session identity and a serialized copy.
    const { results } = await run(reference(), { ...observers, messages: history });
    expect(results).toEqual([expect.objectContaining({ isError: !approved })]);
    expect(observers.runPre).toHaveBeenCalledExactlyOnceWith({
      toolName: "write",
      input: { filePath: target, content: body },
    });
    expect(observers.askUser).toHaveBeenCalledOnce();
    expect(observers.askUser.mock.calls[0]?.[1]).toEqual({ filePath: target, content: body });
    if (approved) expect(readFileSync(target, "utf8")).toBe(body);
    else expect(existsSync(target)).toBe(false);
  });

  it.each([
    "both inputs",
    "no destination",
    "unknown ID",
    "different session",
    "forked worker",
  ])("rejects a retry with %s before hooks or approval", async (scenario) => {
    const history = await prepareReference();
    const observers = observeInputs();
    let attempt = reference();
    if (scenario === "both inputs")
      attempt = write(retryId, { ...attempt.input, content: "new explicit content" });
    if (scenario === "no destination")
      attempt = write(retryId, { content_from_tool_use_id: sourceId });
    if (scenario === "unknown ID") attempt = reference("no-such-tool-use");
    const scope =
      scenario === "different session"
        ? { ...context, sessionId: randomUUID() }
        : scenario === "forked worker"
          ? deriveSubContext(context, { subagentDepth: 1 })
          : context;
    const { results } = await run(attempt, { ...observers, messages: history, context: scope });
    expect(results).toEqual([expect.objectContaining({ isError: true })]);
    expect(observers.runPre).not.toHaveBeenCalled();
    expect(observers.askUser).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });

  it.each([
    "unmarked",
    "changed body",
    "duplicate call",
    "duplicate result",
    "unknown outcome",
    "pending output",
  ])("rejects a retry from %s in the saved transcript", async (scenario) => {
    const history = await prepareReference();
    const assistant = history.find(
      (message) =>
        message.role === "assistant" && message.tool_calls?.some((call) => call.id === sourceId),
    );
    const resultIndex = history.findIndex(
      (message) => message.role === "tool" && message.tool_call_id === sourceId,
    );
    const original = history[resultIndex];
    if (assistant?.role !== "assistant" || original?.role !== "tool")
      throw new Error("Fixture did not retain the failed call and result");
    const source = assistant.tool_calls?.[0];
    if (!source) throw new Error("Fixture did not retain the source call");
    if (scenario === "unmarked")
      history[resultIndex] = {
        role: "tool",
        name: original.name,
        tool_call_id: sourceId,
        content: original.content,
      };
    if (scenario === "changed body")
      source.function.arguments = JSON.stringify({ content: "changed" });
    if (scenario === "duplicate call") assistant.tool_calls?.push(structuredClone(source));
    if (scenario === "duplicate result") history.splice(resultIndex, 0, { ...original });
    if (scenario === "unknown outcome") original.outcomeUnknown = true;
    if (scenario === "pending output") original.outputPending = true;
    const observers = observeInputs();
    const { results } = await run(reference(), { ...observers, messages: history });
    expect(results).toEqual([expect.objectContaining({ isError: true })]);
    expect(observers.runPre).not.toHaveBeenCalled();
    expect(observers.askUser).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });

  it.each([
    "missing result",
    "unknown result",
    "pending output",
  ])("requires reconciliation before retrying a short Write with %s", async (state) => {
    const history = await prepareReference();
    const attempt = reference();
    history.push({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "earlier-retry",
          type: "function",
          function: { name: attempt.name, arguments: JSON.stringify(attempt.input) },
        },
      ],
    });
    if (state !== "missing result")
      history.push({
        role: "tool",
        name: "write",
        tool_call_id: "earlier-retry",
        content: "Inspect the prior write before retrying.",
        ...(state === "unknown result" ? { outcomeUnknown: true } : { outputPending: true }),
      });
    const observers = observeInputs();
    const { results } = await run(attempt, { ...observers, messages: history });
    expect(results).toEqual([expect.objectContaining({ isError: true })]);
    expect(observers.runPre).not.toHaveBeenCalled();
    expect(observers.askUser).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });

  it.each([
    "completed",
    "denied",
    "interrupted",
  ])("does not reuse an ordinary %s Write", async (state) => {
    const originalTarget = join(context.workspaceRoot, "original.ts");
    const original = await run(
      write(
        sourceId,
        state === "interrupted" ? { content: body } : { file_path: originalTarget, content: body },
      ),
      {
        askUser: async () => state !== "denied",
        ...(state === "interrupted" && { cancel: new AbortController() }),
      },
    );

    expect(existsSync(originalTarget)).toBe(state === "completed");
    if (state === "interrupted")
      expect(original.events.some(({ type }) => type === "aborted")).toBe(true);
    else expect(original.results[0]?.isError).toBe(state === "denied");
    const observers = observeInputs();
    const { results } = await run(reference(), { ...observers, messages: clone(original.history) });
    expect(results).toEqual([expect.objectContaining({ isError: true })]);
    expect(observers.runPre).not.toHaveBeenCalled();
    expect(observers.askUser).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });

  it("rejects the same-session reference in another workspace before approval", async () => {
    const history = await prepareReference();
    const workspaceRoot = mkdtempSync(join(context.workspaceRoot, "another-workspace-"));
    const destination = join(workspaceRoot, "module.ts");
    const observers = observeInputs();
    const { results } = await run(
      write(retryId, { file_path: destination, content_from_tool_use_id: sourceId }),
      { ...observers, messages: history, context: { ...context, workspaceRoot } },
    );
    expect(results).toEqual([expect.objectContaining({ isError: true })]);
    expect(observers.runPre).not.toHaveBeenCalled();
    expect(observers.askUser).not.toHaveBeenCalled();
    expect(existsSync(destination)).toBe(false);
  });

  it("accepts the same saved worker scope after its transient session id changes", async () => {
    const worker = (sessionId: string) =>
      deriveSubContext(context, { sessionId, jobScopeKey: "saved-delegation", subagentDepth: 1 });
    const original = await run(write(sourceId, { content: body }), {
      context: worker("worker-before"),
    });
    const observers = observeInputs();
    const { results } = await run(reference(), {
      ...observers,
      messages: clone(original.history),
      context: worker("worker-after"),
    });
    expect(results).toEqual([expect.objectContaining({ isError: false })]);
    expect(observers.askUser).toHaveBeenCalledOnce();
    expect(observers.askUser.mock.calls[0]?.[1]).toEqual({ filePath: target, content: body });
    expect(readFileSync(target, "utf8")).toBe(body);
  });

  it("passes the original input to a separate tool registered as write", async () => {
    const customCall = vi.fn(async (_input: Record<string, unknown>) => ({
      content: "Custom result",
    }));
    const customWrite = independentWrite(customCall);
    const history = await prepareReference();
    const attempt = reference();
    const { results } = await run(attempt, { tools: [customWrite], messages: history });
    expect(results).toEqual([expect.objectContaining({ isError: false })]);
    expect(customCall).toHaveBeenCalledOnce();
    expect(customCall.mock.calls[0]?.[0]).toEqual(attempt.input);
    expect(existsSync(target)).toBe(false);
  });

  it.each([
    "length",
    "pause_turn",
  ] as const)("does not offer a pathless body from a %s model turn for reuse", async (finishReason) => {
    const original = await run(write(sourceId, { content: body }), { finishReason });
    expect(original.results).toEqual([expect.objectContaining({ isError: true })]);
    expect(original.results[0]?.formatted).not.toContain("content_from_tool_use_id");
    const observers = observeInputs();
    const { results } = await run(reference(), { ...observers, messages: clone(original.history) });
    expect(results).toEqual([expect.objectContaining({ isError: true })]);
    expect(observers.runPre).not.toHaveBeenCalled();
    expect(observers.askUser).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });

  it("cannot source a retry from a separate tool registered as write", async () => {
    const customCall = vi.fn(async (_input: Record<string, unknown>) => ({
      content: `See content_from_tool_use_id: ${sourceId}`,
      error: "No destination for custom operation",
    }));
    const customWrite = independentWrite(customCall);
    const original = await run(write(sourceId, { content: body }), { tools: [customWrite] });
    expect(customCall.mock.calls[0]?.[0]).toEqual({ content: body });
    expect(original.results).toEqual([expect.objectContaining({ isError: true })]);
    const observers = observeInputs();
    const { results } = await run(reference(), { ...observers, messages: clone(original.history) });
    expect(results).toEqual([expect.objectContaining({ isError: true })]);
    expect(observers.runPre).not.toHaveBeenCalled();
    expect(observers.askUser).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });
});
