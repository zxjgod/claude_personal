// ============================================================
// Tests: Fork mode — Agent tool with explicit "fork" type forks the agent
// ============================================================
// Kernel §6 mechanism A + 拍板 a (official 2.1.202): subagent_name "fork"
// forks the CURRENT agent — it inherits the parent's message history, reuses
// the parent's base system prompt and model, then adds its own turn budget
// after the shared cache boundary,
// and returns ONLY its own final text (the seeded parent history is sliced
// off before extraction). Omitting the name launches the default typed agent
// (general), NOT a fork.
//
// We mock the model caller to capture what (messages, systemPrompt) the forked
// sub-loop is invoked with, and to emit a canned final answer.

import { beforeEach, describe, expect, it, vi } from "vitest";

// Capture the args the sub-loop's model caller sees, across calls.
const captured: { messages: any[]; systemPrompt?: string }[] = [];

vi.mock("../llm-adapter.js", () => ({
  createModelCaller: () =>
    async function* (messages: any[], _tools: any, systemPrompt?: string) {
      captured.push({ messages: messages.map((m) => ({ ...m })), systemPrompt });
      yield { type: "text_delta", delta: "fork final answer" };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    },
}));

import { formatSystemForAnthropic } from "../anthropic-adapter.js";
import { DYNAMIC_BOUNDARY } from "../system-prompt.js";
import { AgentTool } from "../tools/extended/agent.js";
import { TaskTool } from "../tools/extended/task.js";
import type { Message, ModelConfig, ToolContext, UserMessage } from "../types.js";

const modelConfig: ModelConfig = { provider: "deepseek", model: "deepseek-chat", apiKey: "k" };

const PARENT_HISTORY: Message[] = [
  { role: "user", content: [{ type: "text", text: "earlier user turn" }] },
  { role: "assistant", content: "earlier assistant answer" },
];

function forkCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspaceRoot: process.cwd(),
    sessionId: "fork-sess",
    permissionMode: "default",
    modelConfig,
    getParentMessages: () => PARENT_HISTORY.map((m) => ({ ...m })),
    parentSystemPrompt: "PARENT-SYSTEM-PROMPT",
    ...overrides,
  };
}

beforeEach(() => {
  captured.length = 0;
});

it.each([
  { tool: AgentTool, agentType: { subagent_type: "fork" } },
  { tool: TaskTool, agentType: { subagent_name: "fork" } },
])("gives $tool.name its own Stop review while preserving the parent review text", async ({
  tool,
  agentType,
}) => {
  const review: UserMessage = {
    role: "user",
    content: [{ type: "text", text: "Finish the parent's review" }],
    synthetic: true,
    stopReviewPending: true,
  };
  const activeReviews: boolean[] = [];
  const result = await tool.call(
    { description: "f", prompt: "Independent fork task", ...agentType },
    forkCtx({
      getParentMessages: () => [...PARENT_HISTORY, review],
      hooks: {
        hasBlockingStopHook: () => true,
        runPre: async () => ({}),
        runPost: async () => ({}),
        runStop: async ({ stopHookActive }) => {
          activeReviews.push(stopHookActive);
          return {};
        },
      },
    }),
  );
  expect(result.error).toBeUndefined();
  expect(activeReviews).toEqual([false]);
  expect(captured[0]?.messages[2]).toMatchObject({
    content: review.content,
    stopReviewPending: false,
  });
  expect(review.stopReviewPending).toBe(true);
});

describe('TaskTool — fork mode (explicit subagent_name "fork")', () => {
  it("inherits the parent's message history and appends the fork task", async () => {
    await TaskTool.call(
      { description: "f", prompt: "the fork task", subagent_name: "fork" },
      forkCtx(),
    );
    expect(captured.length).toBeGreaterThanOrEqual(1);
    const seen = captured[0]!.messages;
    // Parent turns are seeded first…
    expect(seen[0].content[0].text).toBe("earlier user turn");
    expect(seen[1].content).toBe("earlier assistant answer");
    // …then the fork task is appended as the latest user turn.
    const last = seen[seen.length - 1];
    expect(last.role).toBe("user");
    expect(last.content[0].text).toBe("the fork task");
  });

  it.each([
    "",
    "\n\nParent session instructions.",
  ])("preserves the parent's cached prefix and puts the fork budget after the boundary (suffix %j)", async (parentSuffix) => {
    const stable = "PARENT-SYSTEM-PROMPT";
    const parentSystemPrompt = parentSuffix
      ? `${stable}\n\n${DYNAMIC_BOUNDARY}${parentSuffix}`
      : stable;
    await TaskTool.call(
      { description: "f", prompt: "task", subagent_name: "fork" },
      forkCtx({ parentSystemPrompt, allowedDirectories: ["/projects/parent-only-library"] }),
    );
    expect(formatSystemForAnthropic(captured[0]?.systemPrompt ?? "")).toEqual([
      { type: "text", text: stable, cache_control: expect.objectContaining({ type: "ephemeral" }) },
      {
        type: "text",
        text: `${DYNAMIC_BOUNDARY}${parentSuffix}\n\n[MODEL TURN BUDGET]\n200 model turns remain, including this turn.`,
      },
    ]);
  });

  it("returns only the fork's final text under a Fork header (no parent leak)", async () => {
    const r = await TaskTool.call(
      { description: "f", prompt: "task", subagent_name: "fork" },
      forkCtx(),
    );
    expect(r.error).toBeUndefined();
    expect(r.content).toContain("[Fork of current agent completed]");
    expect(r.content).toContain("fork final answer");
    // The seeded parent's assistant text must NOT be echoed back.
    expect(r.content).not.toContain("earlier assistant answer");
  });

  it("omitting the name launches the DEFAULT typed agent (general), not a fork", async () => {
    // 拍板 a = official 2.1.202: "If omitted, the general-purpose agent is
    // used." Fork context is available here but must be ignored without an
    // explicit "fork" name.
    const r = await TaskTool.call({ description: "f", prompt: "task" }, forkCtx());
    expect(r.error).toBeUndefined();
    expect(r.content).toContain('[Sub-agent "general" completed]');
    expect(r.content).not.toContain("Fork of current agent");
    // A typed sub-agent does NOT seed the parent history.
    expect(captured[0]!.messages[0].content[0].text).toBe("task");
    expect(captured[0]!.systemPrompt).not.toContain("PARENT-SYSTEM-PROMPT");
  });

  it("omitting the name without fork context still launches the general agent", async () => {
    const r = await TaskTool.call(
      { description: "f", prompt: "task" },
      { workspaceRoot: process.cwd(), sessionId: "s", permissionMode: "default", modelConfig },
    );
    expect(r.error).toBeUndefined();
    expect(r.content).toContain('[Sub-agent "general" completed]');
    expect(captured[0]!.messages[0].content[0].text).toBe("task");
  });

  it("a named subagent_type still takes the typed path even when fork is available", async () => {
    const r = await TaskTool.call(
      { description: "f", prompt: "task", subagent_name: "general" },
      forkCtx(),
    );
    expect(r.content).toContain('[Sub-agent "general" completed]');
    // Typed path uses its own sub-agent prompt, not the parent's.
    expect(captured[0]!.systemPrompt).not.toContain("PARENT-SYSTEM-PROMPT");
    // …and starts clean (no seeded parent history).
    expect(captured[0]!.messages[0].content[0].text).toBe("task");
  });
});
