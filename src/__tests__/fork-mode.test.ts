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

import { agentLoop } from "../agent-loop.js";
import { formatSystemForAnthropic } from "../anthropic-adapter.js";
import { DYNAMIC_BOUNDARY } from "../system-prompt.js";
import { AgentTool } from "../tools/extended/agent.js";
import { TaskTool } from "../tools/extended/task.js";
import type { Message, ModelCaller, ModelConfig, ToolContext, UserMessage } from "../types.js";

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
  false,
  true,
])("fork gets the completed parent prefix before a mixed tool batch (background %s)", async (background) => {
  const history: Message[] = [
    ...PARENT_HISTORY,
    { role: "user", content: [{ type: "text", text: "check this" }] },
  ];
  const prefix = history.slice();
  let calls = 0;
  const parent: ModelCaller = async function* () {
    if (++calls === 1) {
      yield {
        type: "tool_use",
        name: "agent",
        id: "fork1",
        input: {
          subagent_type: "fork",
          description: "check",
          prompt: "run independently",
          run_in_background: background,
        },
      };
      yield { type: "tool_use", name: "unavailable", id: "other", input: {} };
      yield {
        type: "done",
        usage: { input_tokens: 10, output_tokens: 10 },
        finish_reason: "tool_calls",
      };
    } else {
      yield { type: "text_delta", delta: "parent done" };
      yield { type: "done", usage: { input_tokens: 12, output_tokens: 5 }, finish_reason: "stop" };
    }
  };
  for await (const event of agentLoop(history, [AgentTool], parent, modelConfig, {
    systemPrompt: "sys",
    maxTurns: 3,
    toolContext: { sessionId: "fork-pair-" + background, permissionMode: "bypassPermissions" },
  })) {
    if (event.type === "error") throw event.error;
  }
  await vi.waitFor(() => expect(captured.length).toBeGreaterThan(0));
  expect(captured[0]?.messages).toEqual([
    ...prefix,
    { role: "user", content: [{ type: "text", text: "run independently" }] },
  ]);
  expect(history.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual([
    "fork1",
    "other",
  ]);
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
