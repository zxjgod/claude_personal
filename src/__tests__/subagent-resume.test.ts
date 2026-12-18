// ============================================================
// Tests: Resume subsystem (拍板 #19, official 2.1.202 parity)
// ============================================================
// Typed sub-agent runs persist a full record (messages + status + report) to
// .claude/sessions/subagents-<sid>/<agentId>.json; task/agent `resume:"<id>"`
// reloads the stored conversation and continues it. Orphans (records stuck in
// "running" after a crash) are reported as "interrupted" by listRuns.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { required } from "./fixtures/required.js";

const captured: { messages: any[]; tools: string[]; systemPrompt: string }[] = [];
let reply = "canned answer";

vi.mock("../llm-adapter.js", () => ({
  createModelCaller: () =>
    async function* (messages: any[], tools: Tool[], systemPrompt: string) {
      captured.push({
        messages: messages.map((m) => ({ ...m })),
        tools: tools.map((tool) => tool.name),
        systemPrompt,
      });
      yield { type: "text_delta", delta: reply };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    },
}));

import { registerInlineAgents } from "../agents/inlineAgents.js";
import {
  claimRun,
  createRun,
  deleteRunsInDir,
  findLegacySubagentRuns,
  isRunActive,
  listRuns,
  loadRun,
  loadSubagentRunForResume,
  releaseRun,
  saveClaimedRun,
  saveRun,
  subagentWorkerSessionId,
} from "../subagent-store.js";
import { removeCustomSubagentTypes } from "../subagents.js";
import { AgentTool } from "../tools/extended/agent.js";
import { TaskTool } from "../tools/extended/task.js";
import type { ModelConfig, Tool, ToolContext } from "../types.js";
import * as fileLock from "../utils/file-lock.js";

const modelConfig: ModelConfig = { provider: "deepseek", model: "deepseek-chat", apiKey: "k" };

let workspaceRoot: string;
const sessionId = `resume-test-${process.pid}`;

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspaceRoot,
    sessionId,
    permissionMode: "default",
    modelConfig,
    ...overrides,
  };
}

beforeEach(() => {
  captured.length = 0;
  reply = "canned answer";
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "resume-test-"));
});

afterEach(() => {
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("subagent-store — record lifecycle", () => {
  it("createRun + saveRun + loadRun round-trips a record", () => {
    const run = createRun(workspaceRoot, sessionId, "general", "desc", "the prompt");
    expect(run.agentId).toMatch(/^general-/);
    run.status = "completed";
    run.report = "done";
    run.messages = [{ role: "user", content: [{ type: "text", text: "hi" }] } as any];
    saveRun(workspaceRoot, run);
    const loaded = loadRun(workspaceRoot, sessionId, run.agentId);
    expect(loaded?.status).toBe("completed");
    expect(loaded?.report).toBe("done");
    expect(loaded?.messages).toHaveLength(1);
    expect(loaded?.prompt).toBe("the prompt");
  });

  it("loadRun returns undefined for unknown/corrupt records", () => {
    expect(loadRun(workspaceRoot, sessionId, "nope-123")).toBeUndefined();
    const run = createRun(workspaceRoot, sessionId, "general", "d", "p");
    saveRun(workspaceRoot, run);
    const file = path.join(
      workspaceRoot,
      ".claude",
      "sessions",
      `subagents-${sessionId}`,
      `${run.agentId}.json`,
    );
    const otherSession = { ...run, sessionId: "another-session" };
    fs.writeFileSync(file, JSON.stringify(otherSession), "utf-8");
    expect(loadRun(workspaceRoot, sessionId, run.agentId)).toBeUndefined();
    fs.writeFileSync(file, "{not json", "utf-8");
    expect(loadRun(workspaceRoot, sessionId, run.agentId)).toBeUndefined();
  });

  it("retains only the worker's generated or shared scope from a saved record", () => {
    const run = createRun(workspaceRoot, sessionId, "general", "d", "p");
    const privateSession = `${sessionId}-agent-${run.agentId}`;
    expect(subagentWorkerSessionId({ ...run, workerSessionId: privateSession }, true)).toBe(
      privateSession,
    );
    expect(subagentWorkerSessionId({ ...run, workerSessionId: sessionId })).toBe(sessionId);
    const invalidScope = { ...run, workerSessionId: "another-session" };
    expect(subagentWorkerSessionId(invalidScope)).toBe(privateSession);
    expect(subagentWorkerSessionId(invalidScope, true)).toBe(sessionId);
  });

  it("links only unambiguous legacy child checkpoints to the pending delegation", () => {
    const parent = createRun(workspaceRoot, sessionId, "general", "parent", "start");
    const currentSession = subagentWorkerSessionId(parent);
    parent.workerSessionId = currentSession;
    const invocationId = "saved-delegation";
    parent.messages = [
      {
        role: "tool",
        name: "Task",
        tool_call_id: "call-task",
        content: "Unknown outcome",
        outcomeUnknown: true,
        toolInvocationId: invocationId,
      },
    ];
    const legacySession = `${sessionId}-agent-1234`;
    const child = createRun(workspaceRoot, legacySession, "general", "child", "write");
    saveRun(workspaceRoot, { ...child, toolInvocationIds: [invocationId] });
    const unrelated = createRun(workspaceRoot, legacySession, "general", "other", "write");
    saveRun(workspaceRoot, { ...unrelated, toolInvocationIds: ["another-delegation"] });
    const anotherOwner = createRun(
      workspaceRoot,
      "another-session-agent-1234",
      "general",
      "other owner",
      "write",
    );
    saveRun(workspaceRoot, { ...anotherOwner, toolInvocationIds: [invocationId] });

    const legacySubagentRuns = findLegacySubagentRuns(workspaceRoot, parent);
    expect(legacySubagentRuns?.links).toEqual([
      { agentId: child.agentId, sessionId: legacySession, invocationId },
    ]);
    const lookup = ctx({ sessionId: currentSession, legacySubagentRuns });
    expect(loadSubagentRunForResume(lookup, child.agentId)?.sessionId).toBe(legacySession);
    expect(loadSubagentRunForResume(lookup, unrelated.agentId)).toBeUndefined();
    expect(loadSubagentRunForResume(lookup, anotherOwner.agentId)).toBeUndefined();

    const duplicateSession = `${sessionId}-agent-5678`;
    saveRun(workspaceRoot, {
      ...child,
      sessionId: duplicateSession,
      toolInvocationIds: [invocationId],
    });
    expect(findLegacySubagentRuns(workspaceRoot, parent)).toBeUndefined();
    fs.rmSync(
      path.join(
        workspaceRoot,
        ".claude",
        "sessions",
        `subagents-${duplicateSession}`,
        `${child.agentId}.json`,
      ),
    );
    saveRun(workspaceRoot, {
      ...child,
      sessionId: currentSession,
      toolInvocationIds: ["another-delegation"],
    });
    expect(findLegacySubagentRuns(workspaceRoot, parent)).toBeUndefined();
  });

  it('listRuns reports crash-leftover "running" records as interrupted (orphan)', () => {
    const orphan = createRun(workspaceRoot, sessionId, "general", "crashed", "p");
    saveRun(workspaceRoot, orphan); // status stays "running" — process died
    const done = createRun(workspaceRoot, sessionId, "general", "ok", "p");
    done.status = "completed";
    saveRun(workspaceRoot, done);
    const runs = listRuns(workspaceRoot, sessionId);
    const byId = new Map(runs.map((r) => [r.agentId, r.status]));
    expect(byId.get(orphan.agentId)).toBe("interrupted");
    expect(byId.get(done.agentId)).toBe("completed");
  });

  it("active-run markers guard in-process runs", () => {
    expect(isRunActive(workspaceRoot, sessionId, "a-1")).toBe(false);
    expect(claimRun(workspaceRoot, sessionId, "a-1")).toBe("claimed");
    expect(isRunActive(workspaceRoot, sessionId, "a-1")).toBe(true);
    releaseRun(workspaceRoot, sessionId, "a-1");
    expect(isRunActive(workspaceRoot, sessionId, "a-1")).toBe(false);
  });
});

describe("TaskTool — resume (拍板 #19)", () => {
  it("a typed run persists a record and returns its agent id", async () => {
    const r = await TaskTool.call({ description: "d", prompt: "first task" }, ctx());
    expect(r.error).toBeUndefined();
    const agentId = r.metadata?.agentId as string;
    expect(agentId).toMatch(/^general-/);
    expect(r.content).toContain(`Agent id: ${agentId}`);
    const stored = loadRun(workspaceRoot, sessionId, agentId);
    expect(stored?.status).toBe("completed");
    expect(stored?.report).toBe("canned answer");
    // user prompt + assistant reply persisted as the resume seed
    expect(stored?.messages.length).toBeGreaterThanOrEqual(2);
  });

  it("resume reloads the stored conversation and appends the new prompt", async () => {
    const r1 = await TaskTool.call({ description: "d", prompt: "first task" }, ctx());
    const agentId = r1.metadata?.agentId as string;
    const first = loadRun(workspaceRoot, sessionId, agentId);
    if (!first) throw new Error("Missing first run");
    // Simulate an older persisted invocation, including records from before timing was tracked.
    first.createdAt = "2020-01-01T00:00:00.000Z";
    delete first.invocationStartedAt;
    saveRun(workspaceRoot, first);
    captured.length = 0;
    reply = "follow-up answer";
    const resumedAt = Date.now();
    const r2 = await TaskTool.call(
      { description: "d2", prompt: "follow up", resume: agentId },
      ctx(),
    );
    expect(r2.error).toBeUndefined();
    expect(r2.metadata?.agentId).toBe(agentId); // same record continued
    const stored = loadRun(workspaceRoot, sessionId, agentId);
    expect(stored?.createdAt).toBe(first.createdAt);
    expect(Date.parse(stored?.invocationStartedAt ?? "")).toBeGreaterThanOrEqual(resumedAt);
    const seen = captured[0].messages;
    const texts = seen.map((m) =>
      typeof m.content === "string" ? m.content : m.content?.[0]?.text,
    );
    expect(texts[0]).toBe("first task"); // stored history leads
    expect(texts).toContain("canned answer"); // first run's reply
    expect(texts[texts.length - 1]).toBe("follow up"); // new prompt appended last
    expect(r2.content).toContain("follow-up answer");
  });

  it("resume of an unknown id fails with a clear error", async () => {
    const r = await TaskTool.call(
      { description: "d", prompt: "p", resume: "general-nope-000" },
      ctx(),
    );
    expect(r.error).toContain("No stored sub-agent run");
  });

  it("resume cannot be combined with fork", async () => {
    const r = await TaskTool.call(
      { description: "d", prompt: "p", subagent_name: "fork", resume: "x-1" },
      ctx({ getParentMessages: () => [], parentSystemPrompt: "P" }),
    );
    expect(r.error).toContain("fork");
  });

  it("resume rejects a type mismatch against the stored record", async () => {
    const run = createRun(workspaceRoot, sessionId, "custom-x", "d", "p");
    run.status = "completed";
    saveRun(workspaceRoot, run);
    const r = await TaskTool.call(
      { description: "d", prompt: "p", subagent_name: "general", resume: run.agentId },
      ctx(),
    );
    expect(r.error).toContain('"custom-x"');
  });

  it("resume of an in-process running record is rejected", async () => {
    const run = createRun(workspaceRoot, sessionId, "general", "d", "p");
    run.status = "interrupted"; // disk state not "running"…
    saveRun(workspaceRoot, run);
    expect(
      claimRun(
        workspaceRoot,
        sessionId,
        run.agentId,
        loadRun(workspaceRoot, sessionId, run.agentId),
      ),
    ).toBe("claimed");
    try {
      const r = await TaskTool.call({ description: "d", prompt: "p", resume: run.agentId }, ctx());
      expect(r.error).toContain("still running");
    } finally {
      releaseRun(workspaceRoot, sessionId, run.agentId);
    }
  });

  it("an interrupted orphan record can be resumed", async () => {
    const orphan = createRun(workspaceRoot, sessionId, "general", "orphan", "original task");
    orphan.messages = [{ role: "user", content: [{ type: "text", text: "original task" }] } as any];
    saveRun(workspaceRoot, orphan); // "running" on disk == crashed
    const r = await TaskTool.call(
      { description: "d", prompt: "continue", resume: orphan.agentId },
      ctx(),
    );
    expect(r.error).toBeUndefined();
    const stored = loadRun(workspaceRoot, sessionId, orphan.agentId);
    expect(stored?.status).toBe("completed");
    expect(captured[0].messages[0].content[0].text).toBe("original task");
  });
});

it.each([
  { name: "Agent", tool: AgentTool },
  { name: "Task", tool: TaskTool },
])("$name resumes the original prompt from a legacy run with empty messages", async ({ tool }) => {
  const original = "Inspect the parser and keep its current API.";
  const followUp = "Continue after interruption and rerun the parser test.";
  const run = createRun(workspaceRoot, sessionId, "general", "legacy run", original);
  saveRun(workspaceRoot, { ...run, messages: [] });

  const result = await tool.call(
    { description: "resume work", prompt: followUp, resume: run.agentId },
    ctx(),
  );
  expect(result.error).toBeUndefined();
  expect(result.metadata?.agentId).toBe(run.agentId);
  expect(captured[0]?.messages.filter(({ role }) => role === "user")).toEqual([
    { role: "user", content: [{ type: "text", text: original }] },
    { role: "user", content: [{ type: "text", text: followUp }] },
  ]);
});

describe.each([
  { name: "Agent", tool: AgentTool },
  { name: "Task", tool: TaskTool },
])("$name checkpoint failures", ({ tool }) => {
  it.each([
    "initial",
    "terminal",
  ])("returns an incomplete result for a failed %s save", async (phase) => {
    let failedId = "";
    let failedReport: string | undefined;
    const write = fileLock.atomicWriteFile;
    const fault = vi.spyOn(fileLock, "atomicWriteFile").mockImplementation((file, data) => {
      if (
        !failedId &&
        path.basename(path.dirname(file)) === `subagents-${sessionId}` &&
        file.endsWith(".json")
      ) {
        const record = JSON.parse(data);
        if (record.status === (phase === "initial" ? "running" : "completed")) {
          failedId = record.agentId;
          failedReport = record.report;
          throw Object.assign(new Error("ENOSPC: simulated checkpoint failure"), {
            code: "ENOSPC",
          });
        }
      }
      write(file, data);
    });
    try {
      const result = await tool.call({ description: "d", prompt: "write a report" }, ctx());
      expect(failedId).toMatch(/^general-/);
      expect(result.error).toMatch(/checkpoint.*ENOSPC/i);
      expect(result.metadata?.incomplete).toBe(true);
      expect(isRunActive(workspaceRoot, sessionId, failedId)).toBe(false);

      const saved = loadRun(workspaceRoot, sessionId, failedId);
      if (phase === "initial") {
        expect(captured).toHaveLength(0);
        expect(saved).toBeUndefined();
        expect(result.metadata?.agentId).toBeUndefined();
        expect(result.content).not.toMatch(/resume with agent id|resume:"/i);
      } else {
        expect(captured.length).toBeGreaterThan(0);
        expect(result.metadata?.agentId).toBe(failedId);
        expect(failedReport).toBe(reply);
        expect(saved?.messages).toEqual([
          { role: "user", content: [{ type: "text", text: "write a report" }] },
        ]);
        expect(listRuns(workspaceRoot, sessionId)[0]?.status).toBe("interrupted");
      }
    } finally {
      fault.mockRestore();
    }
  });
});

it("includes the custom Agent system prompt and its tool limits on a new run and resume", async () => {
  const type = "inventory-review";
  const constraint = "Inventory audit: preserve the original reconciliation records.";
  const options = registerInlineAgents(
    JSON.stringify({
      [type]: { description: "Review stock reconciliation", prompt: constraint, tools: ["Read"] },
    }),
  );
  expect(options.errors).toEqual([]);
  try {
    const first = await AgentTool.call(
      { subagent_type: type, description: "Check the first draft", prompt: "Inspect the draft" },
      ctx(),
    );
    expect(first.error).toBeUndefined();
    const id = first.metadata?.agentId as string;
    const resumed = await AgentTool.call(
      { resume: id, description: "Verify remaining discrepancies", prompt: "Continue the review" },
      ctx(),
    );
    expect(resumed.error).toBeUndefined();
    expect(resumed.metadata?.agentId).toBe(id);
    const turns = captured.filter(({ systemPrompt }) => systemPrompt);
    expect(turns.map(({ tools }) => tools)).toEqual([["read"], ["read"]]);
    expect(turns.map(({ systemPrompt }) => systemPrompt.includes(constraint))).toEqual([
      true,
      true,
    ]);
    expect(turns[0]?.systemPrompt).toContain("Check the first draft");
    expect(turns[1]?.systemPrompt).toContain("Verify remaining discrepancies");
    expect(turns[1]?.messages.filter(({ role }) => role === "user")).toEqual([
      { role: "user", content: [{ type: "text", text: "Inspect the draft" }] },
      { role: "user", content: [{ type: "text", text: "Continue the review" }] },
    ]);
  } finally {
    removeCustomSubagentTypes();
  }
});

it("keeps the parent system prompt prefix byte-for-byte on an explicit Agent fork", async () => {
  const parentSystemPrompt = "Parent cacheable prompt\n\nwith its scoped instructions.\n";
  const result = await AgentTool.call(
    { subagent_type: "fork", description: "Forked check", prompt: "Verify the draft" },
    ctx({ getParentMessages: () => [], parentSystemPrompt }),
  );
  expect(result.error).toBeUndefined();
  expect(captured[0]?.systemPrompt.startsWith(parentSystemPrompt)).toBe(true);
});

describe("subagent-store — file-safe ids and run claims", () => {
  it("requires the matching live claim before publishing a worker checkpoint", () => {
    const run = createRun(workspaceRoot, sessionId, "general", "d", "p");
    expect(() => saveClaimedRun(workspaceRoot, run)).toThrow(/checkpoint.*run claim/i);
    expect(loadRun(workspaceRoot, sessionId, run.agentId)).toBeUndefined();
    expect(claimRun(workspaceRoot, sessionId, run.agentId)).toBe("claimed");
    try {
      saveClaimedRun(workspaceRoot, run);
      const published = loadRun(workspaceRoot, sessionId, run.agentId);
      expect(published?.agentId).toBe(run.agentId);
      const ownerFile = path.join(
        workspaceRoot,
        ".claude",
        "sessions",
        `subagents-${sessionId}`,
        `${run.agentId}.json.owner`,
      );
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token: "replacement" }));
      run.status = "completed";
      expect(() => saveClaimedRun(workspaceRoot, run)).toThrow(/checkpoint.*run claim/i);
      saveRun(workspaceRoot, run);
      expect(loadRun(workspaceRoot, sessionId, run.agentId)).toEqual(published);
    } finally {
      releaseRun(workspaceRoot, sessionId, run.agentId);
    }
  });

  it("reports a failed atomic save and preserves the last published record", () => {
    const run = createRun(workspaceRoot, sessionId, "general", "d", "p");
    expect(claimRun(workspaceRoot, sessionId, run.agentId)).toBe("claimed");
    try {
      saveClaimedRun(workspaceRoot, run);
      const published = loadRun(workspaceRoot, sessionId, run.agentId);
      const stagingPath = path.join(
        workspaceRoot,
        ".claude",
        "sessions",
        `subagents-${sessionId}`,
        `${run.agentId}.json.${process.pid}.tmp`,
      );
      fs.mkdirSync(stagingPath);
      run.status = "completed";
      expect(() => saveClaimedRun(workspaceRoot, run)).toThrow(
        `checkpoint for sub-agent "${run.agentId}"`,
      );
      expect(loadRun(workspaceRoot, sessionId, run.agentId)).toEqual(published);
      fs.rmdirSync(stagingPath);
      saveClaimedRun(workspaceRoot, run);
      expect(loadRun(workspaceRoot, sessionId, run.agentId)?.status).toBe("completed");
    } finally {
      releaseRun(workspaceRoot, sessionId, run.agentId);
    }
  });

  it("a plugin-namespaced type name still produces a visible, resumable record", () => {
    // loadAgentsDir registers plugin agents as "ns:agent". The colon reached
    // the file name, and on Windows `ns:agent-….json` is an NTFS ALTERNATE
    // DATA STREAM of a file called `ns` — the write "succeeded" but the run
    // directory then held no `*.json` entry, so /agents history (which lists
    // .json files) never showed the run and any tooling walking the directory
    // missed it too.
    const run = createRun(workspaceRoot, sessionId, "myplugin:reviewer", "d", "p");
    expect(run.agentId).not.toContain(":");
    run.status = "completed";
    saveRun(workspaceRoot, run);
    expect(loadRun(workspaceRoot, sessionId, run.agentId)?.status).toBe("completed");
    expect(listRuns(workspaceRoot, sessionId).map((r) => r.agentId)).toContain(run.agentId);
  });

  it("claimRun admits exactly one writer per run", () => {
    const run = createRun(workspaceRoot, sessionId, "general", "d", "p");
    try {
      expect(claimRun(workspaceRoot, sessionId, run.agentId)).toBe("claimed");
      expect(isRunActive(workspaceRoot, sessionId, run.agentId)).toBe(true);
      expect(claimRun(workspaceRoot, sessionId, run.agentId)).toBe("busy");
    } finally {
      releaseRun(workspaceRoot, sessionId, run.agentId);
    }
    expect(claimRun(workspaceRoot, sessionId, run.agentId)).toBe("claimed");
    releaseRun(workspaceRoot, sessionId, run.agentId);
  });

  it("rejects a resume when another save changed the record before the claim", () => {
    const run = createRun(workspaceRoot, sessionId, "general", "d", "p");
    saveRun(workspaceRoot, run);
    const earlier = required(loadRun(workspaceRoot, sessionId, run.agentId));
    run.status = "completed";
    run.report = "new report";
    saveRun(workspaceRoot, run);
    expect(claimRun(workspaceRoot, sessionId, run.agentId, earlier)).toBe("changed");
    expect(isRunActive(workspaceRoot, sessionId, run.agentId)).toBe(false);
    expect(loadRun(workspaceRoot, sessionId, run.agentId)?.report).toBe("new report");
  });

  it("deleteRunsInDir removes the session records (session-delete wiring)", () => {
    const run = createRun(workspaceRoot, sessionId, "general", "d", "p");
    saveRun(workspaceRoot, run);
    expect(listRuns(workspaceRoot, sessionId)).toHaveLength(1);
    deleteRunsInDir(path.join(workspaceRoot, ".claude", "sessions"), sessionId);
    expect(listRuns(workspaceRoot, sessionId)).toHaveLength(0);
  });
});
