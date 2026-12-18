// ============================================================
// Tests: Team multi-agent layer (M10)
// ============================================================
// The pure state functions need no model. For runAgentTurn / tools, we mock
// the llm-adapter so a sub-agent loop yields a canned text + done, exercising
// history accumulation, status transitions, and the tool surface.
// ============================================================

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { required } from "./fixtures/required.js";

const modelState = vi.hoisted(() => ({ started: undefined as (() => void) | undefined })); // Mock the model caller: yields one text chunk then done (no tool calls).
vi.mock("../llm-adapter.js", () => ({
  createModelCaller: () =>
    async function* (
      messages: Message[],
      _tools: unknown,
      _prompt: string,
      _config: unknown,
      signal?: AbortSignal,
    ) {
      const latest = messages.at(-1);
      if (JSON.stringify(latest?.content).includes("EXHAUST")) {
        yield { type: "text_delta", delta: "partial team report" };
        modelState.started?.();
        if (!signal) throw new Error("team worker abort signal is required");
        await new Promise<never>((_resolve, reject) => {
          const abort = () => reject(new DOMException("The operation was aborted", "AbortError"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      yield { type: "text_delta", delta: "agent reply" };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    },
}));

import { restoreSessionRuntime, saveSessionRuntime } from "../session-runtime.js";
import {
  createAgents,
  getAgent,
  listAgents,
  resetTeams,
  runAgentTurn,
  stopAgent,
  type TeamRunContext,
} from "../team.js";
import {
  SendMessageTool,
  TaskGetTool,
  TaskListTool,
  TaskStopTool,
  TeamCreateTool,
} from "../tools/breadth/team.js";
import type { Message, ModelConfig, SubAgentProgress, ToolContext } from "../types.js";

const modelConfig: ModelConfig = { provider: "deepseek", model: "deepseek-chat", apiKey: "k" };

function ctx(): ToolContext {
  return {
    workspaceRoot: process.cwd(),
    sessionId: "team-sess",
    permissionMode: "default",
    modelConfig,
  };
}

function runContext(): TeamRunContext {
  return {
    modelConfig,
    workspaceRoot: process.cwd(),
    sessionId: "team-sess",
    permissionMode: "default",
  };
}

beforeEach(() => {
  resetTeams();
  vi.unstubAllEnvs();
  modelState.started = undefined;
});

describe("team manager state", () => {
  it("creates named agents with valid roles", () => {
    const r = createAgents("team-sess", [
      { role: "code-explorer", name: "Scout" },
      { role: "general" },
    ]);
    expect(r.created).toHaveLength(2);
    expect(getAgent("team-sess", "scout")).toBeDefined();
    expect(r.errors).toHaveLength(0);
  });

  it("rejects unknown roles", () => {
    const r = createAgents("team-sess", [{ role: "nonsense" }]);
    expect(r.created).toHaveLength(0);
    expect(r.errors[0]).toContain("Unknown role");
  });

  it("rejects duplicate ids", () => {
    createAgents("team-sess", [{ role: "general", name: "worker" }]);
    const r = createAgents("team-sess", [{ role: "general", name: "worker" }]);
    expect(r.errors[0]).toContain("already exists");
  });

  it("isolates teams by session", () => {
    createAgents("s1", [{ role: "general", name: "a" }]);
    createAgents("s2", [{ role: "general", name: "b" }]);
    expect(listAgents("s1").map((x) => x.id)).toEqual(["a"]);
    expect(listAgents("s2").map((x) => x.id)).toEqual(["b"]);
  });

  it("stopAgent marks an agent stopped", () => {
    createAgents("team-sess", [{ role: "general", name: "w" }]);
    expect(stopAgent("team-sess", "w")).toBe(true);
    expect(required(getAgent("team-sess", "w")).status).toBe("stopped");
    expect(stopAgent("team-sess", "missing")).toBe(false);
  });
});

describe("runAgentTurn", () => {
  it("runs a turn, accumulates history, sets done", async () => {
    createAgents("team-sess", [{ role: "general", name: "w" }]);
    const r = await runAgentTurn(runContext(), "w", "do something");
    expect(r.output).toBe("agent reply");
    const agent = required(getAgent("team-sess", "w"));
    expect(agent.status).toBe("done");
    expect(agent.lastOutput).toBe("agent reply");
    // user message + assistant reply now in history
    expect(agent.messages.length).toBeGreaterThanOrEqual(2);
  });

  it("continues the same conversation across turns", async () => {
    createAgents("team-sess", [{ role: "general", name: "w" }]);
    await runAgentTurn(runContext(), "w", "first");
    await runAgentTurn(runContext(), "w", "second");
    const agent = required(getAgent("team-sess", "w"));
    const userTexts = agent.messages
      .filter((m) => m.role === "user")
      .map((m) => (m as any).content[0].text);
    expect(userTexts).toEqual(["first", "second"]);
  });

  it("keeps budget exhaustion local and resumes the same team member after a snapshot restore", async () => {
    createAgents("team-sess", [
      { role: "general", name: "w" },
      { role: "general", name: "sibling" },
    ]);
    const parent = new AbortController();
    const progress: SubAgentProgress[] = [];
    const context: TeamRunContext = {
      ...runContext(),
      parentSignal: parent.signal,
      onProgress: (event) => progress.push(event),
    };
    await runAgentTurn(context, "w", "first");
    progress.length = 0;
    vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "200");
    vi.stubEnv("CCR_AGENT_PROGRESS_INTERVAL_MS", "10");
    vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 5000));
    let targetStarted = false;
    modelState.started = () => {
      targetStarted = true;
    };
    const guard = setTimeout(() => parent.abort("Team budget test guard"), 1000);
    const [exhausted, sibling] = await Promise.all([
      runAgentTurn(context, "w", "EXHAUST"),
      runAgentTurn(context, "sibling", "continue normally"),
    ]).finally(() => clearTimeout(guard));
    expect(targetStarted).toBe(true);
    expect(exhausted).toMatchObject({
      timedOut: true,
      budgetExhausted: true,
      budgetMs: 200,
    });
    expect(exhausted.error).toContain("time budget exhausted");
    expect(sibling.error).toBeUndefined();
    expect(parent.signal.aborted).toBe(false);
    expect(getAgent("team-sess", "sibling")?.status).toBe("done");
    expect(getAgent("team-sess", "w")).toMatchObject({ status: "stopped" });
    expect(getAgent("team-sess", "w")?.error).toContain("time budget exhausted");
    const targetProgress = progress.filter((event) => event.subagentName === "w");
    expect(targetProgress[0]).toMatchObject({
      phase: "started",
      agentId: "w",
      resumed: true,
      budgetMs: 200,
    });
    expect(targetProgress.some((event) => event.phase === "progress")).toBe(true);
    expect(targetProgress.at(-1)).toMatchObject({
      phase: "done",
      reason: "budget_exhausted",
      budgetExhausted: true,
    });

    const savedMessages = getAgent("team-sess", "w")?.messages.length;
    const savedProgress = progress.length;
    vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() - 1));
    const noBudget = await runAgentTurn(context, "w", "NO_BUDGET");
    expect(noBudget.error).toContain("no invocation budget remains");
    expect(noBudget).toMatchObject({ timedOut: true, budgetExhausted: true, budgetMs: 0 });
    expect(getAgent("team-sess", "w")?.messages.length).toBe(savedMessages);
    expect(progress.length).toBe(savedProgress);

    const snapshotRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-team-budget-"));
    try {
      saveSessionRuntime(snapshotRoot, "team-sess");
      resetTeams();
      restoreSessionRuntime(snapshotRoot, "team-sess");
      expect(getAgent("team-sess", "w")).toMatchObject({ status: "stopped" });
      expect(getAgent("team-sess", "w")?.error).toContain("time budget exhausted");
      expect(getAgent("team-sess", "w")?.messages.length).toBe(savedMessages);
      expect(getAgent("team-sess", "sibling")?.status).toBe("done");

      vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "2000");
      vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 10000));
      const recovered = await runAgentTurn(context, "w", "FINISH");
      expect(recovered.error).toBeUndefined();
      expect(recovered.output).toBe("agent reply");
      expect(getAgent("team-sess", "w")?.status).toBe("done");
      const users = getAgent("team-sess", "w")
        ?.messages.filter((message) => message.role === "user")
        .map((message) => JSON.stringify(message.content));
      expect(users).toEqual(
        ["first", "EXHAUST", "FINISH"].map((text) => JSON.stringify([{ type: "text", text }])),
      );
    } finally {
      fs.rmSync(snapshotRoot, { recursive: true, force: true });
    }
  });

  it("errors for an unknown agent", async () => {
    const r = await runAgentTurn(runContext(), "ghost", "hi");
    expect(r.error).toContain("No agent");
  });
});

describe("team tools", () => {
  it("team_create reports created agents", async () => {
    const r = await TeamCreateTool.call(
      { agents: [{ role: "code-explorer", name: "scout" }] },
      ctx(),
    );
    expect(r.error).toBeUndefined();
    expect(r.content).toContain("scout");
  });

  it("team_create errors when all roles invalid", async () => {
    const r = await TeamCreateTool.call({ agents: [{ role: "bogus" }] }, ctx());
    expect(r.error).toContain("No agents created");
  });

  it("send_message returns the agent reply", async () => {
    await TeamCreateTool.call({ agents: [{ role: "general", name: "w" }] }, ctx());
    const r = await SendMessageTool.call({ agent_id: "w", message: "go" }, ctx());
    expect(r.content).toContain("agent reply");
  });

  it("send_message background returns immediately and task_get polls", async () => {
    await TeamCreateTool.call({ agents: [{ role: "general", name: "bg" }] }, ctx());
    const r = await SendMessageTool.call(
      { agent_id: "bg", message: "go", background: true },
      ctx(),
    );
    expect(r.content).toContain("background");
    // Let the fire-and-forget turn settle.
    await new Promise((res) => setTimeout(res, 20));
    const got = await TaskGetTool.call({ agent_id: "bg" }, ctx());
    expect(got.content).toContain("agent reply");
  });

  it("send_message exposes budget exhaustion without aborting the parent", async () => {
    await TeamCreateTool.call({ agents: [{ role: "general", name: "bounded" }] }, ctx());
    const parent = new AbortController();
    vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "200");
    vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 5000));
    const guard = setTimeout(() => parent.abort("Team tool budget test guard"), 1000);
    const result = await SendMessageTool.call(
      { agent_id: "bounded", message: "EXHAUST" },
      { ...ctx(), abortSignal: parent.signal },
    ).finally(() => clearTimeout(guard));
    expect(result.error).toContain("time budget exhausted");
    expect(result.metadata).toMatchObject({
      agentId: "bounded",
      incomplete: true,
      timedOut: true,
      budgetExhausted: true,
      budgetMs: 200,
    });
    expect(parent.signal.aborted).toBe(false);
    expect(getAgent("team-sess", "bounded")?.status).toBe("stopped");
  });

  it("send_message errors for unknown agent", async () => {
    const r = await SendMessageTool.call({ agent_id: "nope", message: "x" }, ctx());
    expect(r.error).toContain("No agent");
  });

  it("task_list shows team members", async () => {
    await TeamCreateTool.call({ agents: [{ role: "general", name: "w" }] }, ctx());
    const r = await TaskListTool.call({}, ctx());
    expect(r.content).toContain("w");
    expect(r.content).toContain("general");
  });

  it("task_stop stops an agent", async () => {
    await TeamCreateTool.call({ agents: [{ role: "general", name: "w" }] }, ctx());
    const r = await TaskStopTool.call({ agent_id: "w" }, ctx());
    expect(r.content).toContain("stopped");
    expect(required(getAgent("team-sess", "w")).status).toBe("stopped");
  });
});

describe("team_delete + parent-signal cascade (M35)", () => {
  it("deleteAgent removes an agent and its history", async () => {
    const { deleteAgent } = await import("../team.js");
    createAgents("team-sess", [{ role: "general", name: "w" }]);
    expect(getAgent("team-sess", "w")).toBeDefined();
    expect(deleteAgent("team-sess", "w")).toBe(true);
    expect(getAgent("team-sess", "w")).toBeUndefined();
    // Deleting a missing agent returns false.
    expect(deleteAgent("team-sess", "w")).toBe(false);
  });

  it("TeamDeleteTool deletes via the tool surface", async () => {
    const { TeamDeleteTool } = await import("../tools/breadth/team.js");
    createAgents("team-sess", [{ role: "general", name: "w" }]);
    const r = await TeamDeleteTool.call({ agent_id: "w" }, ctx());
    expect(r.content).toContain("deleted");
    expect(getAgent("team-sess", "w")).toBeUndefined();
  });

  it("a parent signal abort cascades into a running agent turn", async () => {
    createAgents("team-sess", [{ role: "general", name: "w" }]);
    const parent = new AbortController();
    // Abort the parent before the turn runs: the agent's forked scope is born
    // aborted, so the loop stops immediately and the turn yields no output.
    parent.abort("parent gone");
    const res = await runAgentTurn(
      { ...runContext(), parentSignal: parent.signal },
      "w",
      "do work",
    );
    expect(res.output).toBe("");
  });
});

describe("runAgentTurn — notifyResults (M41)", () => {
  it("pushes a task notification when the turn was requested as a background handoff", async () => {
    const { drainNotifications, resetNotifications } = await import("../tools/notifications.js");
    resetNotifications("team-sess");
    createAgents("team-sess", [{ role: "general", name: "w" }]);
    const r = await runAgentTurn({ ...runContext(), notifyResults: true }, "w", "do something");
    expect(r.output).toBe("agent reply");
    const drained = drainNotifications("team-sess");
    expect(drained).toHaveLength(1);
    expect(drained[0]).toContain("<task_id>team-w</task_id>");
    expect(drained[0]).toContain("<kind>team</kind>");
    expect(drained[0]).toContain("<status>done</status>");
    expect(drained[0]).toContain("agent reply");
  });

  it("pushes nothing for a synchronous turn (notifyResults off)", async () => {
    const { drainNotifications, resetNotifications } = await import("../tools/notifications.js");
    resetNotifications("team-sess");
    createAgents("team-sess", [{ role: "general", name: "w" }]);
    await runAgentTurn(runContext(), "w", "do something");
    expect(drainNotifications("team-sess")).toEqual([]);
  });

  it("background send_message reports its completion through the notification queue", async () => {
    const { drainNotifications, resetNotifications } = await import("../tools/notifications.js");
    resetNotifications("team-sess");
    await TeamCreateTool.call({ agents: [{ role: "general", name: "bg" }] }, ctx());
    await SendMessageTool.call({ agent_id: "bg", message: "go", background: true }, ctx());
    // Let the fire-and-forget turn settle.
    await new Promise((res) => setTimeout(res, 20));
    const drained = drainNotifications("team-sess");
    expect(drained).toHaveLength(1);
    expect(drained[0]).toContain("<task_id>team-bg</task_id>");
    expect(drained[0]).toContain("<status>done</status>");
  });
});
