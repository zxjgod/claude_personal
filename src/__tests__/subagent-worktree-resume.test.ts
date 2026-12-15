import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadRun } from "../subagent-store.js";
import {
  registerSubagentType,
  resolveSubagentType,
  setCoreToolsForSubagents,
} from "../subagents.js";
import { AgentTool } from "../tools/extended/agent.js";
import { TaskTool } from "../tools/extended/task.js";
import { buildTool } from "../tools/registry.js";
import type { Message, SubAgentProgress, ToolContext } from "../types.js";

const state = vi.hoisted(() => ({
  delayScan: false,
  pauseTool: false,
  delayMcpClose: false,
  modelStarted: undefined as (() => void) | undefined,
  scanStarted: undefined as (() => void) | undefined,
  mcpCloseStarted: undefined as (() => void) | undefined,
  toolStarted: undefined as (() => void) | undefined,
  toolCancelled: undefined as (() => void) | undefined,
}));
vi.mock("../llm-adapter.js", () => ({
  createModelCaller: () =>
    async function* (
      messages: Message[],
      _tools: unknown,
      _prompt: string,
      _config: unknown,
      signal?: AbortSignal,
    ) {
      let start = messages.length - 1;
      while (start >= 0 && messages[start].role !== "user") start--;
      const user = JSON.stringify(messages[start].content);
      const reviewing = user.includes("REVIEW");
      const hasResult = messages.slice(start + 1).some((message) => message.role === "tool");
      if (user.includes("security classifier") && state.delayScan) {
        yield { type: "text_delta", delta: "SAFE" };
        state.scanStarted?.();
        if (!signal) throw new Error("scan abort signal is required");
        await new Promise<never>((_resolve, reject) => {
          const abort = () => reject(new DOMException("The operation was aborted", "AbortError"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (user.includes("PAUSE_MODEL")) {
        yield { type: "text_delta", delta: "partial worker report" };
        state.modelStarted?.();
        if (!signal) throw new Error("worker abort signal is required");
        await new Promise<never>((_resolve, reject) => {
          const abort = () => reject(new DOMException("The operation was aborted", "AbortError"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (user.includes("EXHAUST") && hasResult) {
        yield { type: "text_delta", delta: "revision still running" };
        if (!signal) throw new Error("worker abort signal is required");
        await new Promise<never>((_resolve, reject) => {
          const abort = () => reject(new DOMException("The operation was aborted", "AbortError"));
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (user.includes("REPORT_ONLY")) {
        yield { type: "text_delta", delta: "report without edits" };
        yield { type: "done", finish_reason: "stop", usage: { input_tokens: 1, output_tokens: 1 } };
        return;
      }
      if (!hasResult) {
        yield {
          type: "tool_use",
          id: reviewing ? "review" : "draft",
          name: "fixture_edit",
          input: { reviewing },
        };
        yield {
          type: "done",
          finish_reason: "tool_calls",
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      } else {
        yield {
          type: "text_delta",
          delta: reviewing ? "reviewed implementation" : "draft implementation",
        };
        yield { type: "done", finish_reason: "stop", usage: { input_tokens: 1, output_tokens: 1 } };
      }
    },
}));
vi.mock("../agents/agent-mcp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/agent-mcp.js")>();
  return {
    ...actual,
    prepareAgentMcpServers: async (...args: Parameters<typeof actual.prepareAgentMcpServers>) => {
      if (!state.delayMcpClose) return actual.prepareAgentMcpServers(...args);
      return {
        kind: "ready" as const,
        handle: {
          tools: [],
          close: async () => {
            state.mcpCloseStarted?.();
            await Promise.resolve();
          },
        },
      };
    },
  };
});

let root: string;
let contexts: ToolContext[];
const git = (args: string[], cwd = root) =>
  execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8", stdio: "pipe" }).trim();
const context = (): ToolContext => ({
  workspaceRoot: root,
  sessionId: "review-owner",
  permissionMode: "acceptEdits",
  modelConfig: { provider: "custom", model: "fixture", apiKey: "fixture-unused" },
});
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-worker-review-"));
  contexts = [];
  state.delayScan = false;
  state.pauseTool = false;
  state.delayMcpClose = false;
  state.modelStarted = undefined;
  state.scanStarted = undefined;
  state.mcpCloseStarted = undefined;
  state.toolStarted = undefined;
  state.toolCancelled = undefined;
  vi.stubEnv("CCR_USER_CONFIG_DIR", path.join(root, "user"));
  git(["init", "--quiet", "--template="]);
  git(["config", "core.autocrlf", "false"]);
  git(["config", "core.hooksPath", path.join(root, ".git/no-hooks")]);
  fs.writeFileSync(path.join(root, "feature.txt"), "base");
  fs.writeFileSync(path.join(root, ".gitignore"), ".claude/\nuser/\n");
  git(["add", "."]);
  git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@localhost",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "baseline",
  ]);
  fs.writeFileSync(path.join(root, "feature.txt"), "user's uncommitted edit");
  registerSubagentType({
    name: "review-worker",
    description: "accept review feedback",
    systemPrompt: "Implement and revise in your own workspace",
    toolNames: ["fixture_edit"],
    maxTurns: 3,
    omitClaudeMd: true,
  });
  setCoreToolsForSubagents([
    buildTool({
      name: "fixture_edit",
      description: "write a fixture revision",
      promptDescription: "write revision",
      schema: z.strictObject({ reviewing: z.boolean() }),
      isReadOnly: false,
      requiresApproval: false,
      call: async ({ reviewing }, ctx) => {
        contexts.push(ctx);
        const file = path.join(ctx.workspaceRoot, "feature.txt");
        if (state.pauseTool) {
          state.pauseTool = false;
          fs.writeFileSync(file, "worker draft");
          state.toolStarted?.();
          const signal = ctx.abortSignal;
          if (!signal) throw new Error("tool abort signal is required");
          await new Promise<void>((resolve) => {
            const abort = () => {
              state.toolCancelled?.();
              resolve();
            };
            if (signal.aborted) abort();
            else signal.addEventListener("abort", abort, { once: true });
          });
          return { content: "", error: "tool cancelled" };
        }
        if (reviewing && fs.readFileSync(file, "utf8") !== "worker draft")
          return { content: "", error: "retained draft missing" };
        fs.writeFileSync(file, reviewing ? "worker draft\nreviewed" : "worker draft");
        return { content: "revision written" };
      },
    }),
  ]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  // Every worktree belongs to this mkdtemp-owned fixture repository.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

it.each([
  "Agent",
  "Agent explicit isolation",
  "Task",
])("%s resume revises the retained worktree without changing the primary checkout", async (entry) => {
  const first = await AgentTool.call(
    { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
    context(),
  );
  expect(first.error).toBeUndefined();
  expect(contexts.length, JSON.stringify(first)).toBeGreaterThan(0);
  const id = String(first.metadata?.agentId);
  const directory = String(first.metadata?.worktreePath);
  expect(first.metadata?.worktreeRetained).toBe(true);
  expect(fs.readFileSync(path.join(directory, "feature.txt"), "utf8")).toBe("worker draft");
  const second =
    entry === "Task"
      ? await TaskTool.call(
          { prompt: "REVIEW", description: "revise draft", resume: id },
          context(),
        )
      : await AgentTool.call(
          {
            prompt: "REVIEW",
            resume: id,
            ...(entry === "Agent explicit isolation" && { isolation: "worktree" }),
          },
          context(),
        );
  expect(second.error).toBeUndefined();
  expect(contexts[1].workspaceRoot).toBe(contexts[0].workspaceRoot);
  expect(contexts[1].sessionId).toBe(contexts[0].sessionId);
  expect(second.metadata?.worktreePath).toBe(directory);
  expect(second.metadata?.worktreeBranch).toBe(first.metadata?.worktreeBranch);
  expect(fs.readFileSync(path.join(directory, "feature.txt"), "utf8")).toBe(
    "worker draft\nreviewed",
  );
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
  expect(
    loadRun(root, "review-owner", id)?.messages.filter((message) => message.role === "user"),
  ).toHaveLength(2);
});

it.each([
  "Agent",
  "Task",
])("%s resumes a retained Agent worktree through real stdio MCP", async (entry) => {
  const initial = await AgentTool.call(
    { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
    context(),
  );
  expect(initial.error).toBeUndefined();
  const id = String(initial.metadata?.agentId);
  const directory = String(initial.metadata?.worktreePath);
  expect(fs.readFileSync(path.join(directory, "feature.txt"), "utf8")).toBe("worker draft");
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");

  const fixture = pathToFileURL(
    path.resolve("src/__tests__/fixtures/mock-mcp-envtool-stdio-server.mjs"),
  ).href;
  const probe = path.join(root, "worktree-probe.mjs");
  fs.writeFileSync(
    probe,
    `import fs from 'node:fs';
process.env.MOCK_MCP_TAG = fs.readFileSync('feature.txt', 'utf8');
await import(${JSON.stringify(fixture)});`,
  );
  let observed: string | undefined;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as { messages: Message[] };
    const result = messages.find(
      (entry) => entry.role === "tool" && entry.tool_call_id === "workspace-probe",
    );
    if (result?.role === "tool") observed = result.content;
    const delta = result
      ? { content: "checked the retained feature" }
      : {
          tool_calls: [
            {
              index: 0,
              id: "workspace-probe",
              type: "function",
              function: {
                name: "mcp__checkout__probe",
                arguments: JSON.stringify({ message: "feature" }),
              },
            },
          ],
        };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: result ? "stop" : "tool_calls" }], usage: { prompt_tokens: 6, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const continuation = "Inspect the retained checkout";
  const workerModule = pathToFileURL(
    path.resolve(`src/tools/extended/${entry.toLowerCase()}.ts`),
  ).href;
  const script = `
import { trustMcpConfig } from ${JSON.stringify(pathToFileURL(path.resolve("src/mcp/index.ts")).href)};
import { loadRun } from ${JSON.stringify(pathToFileURL(path.resolve("src/subagent-store.ts")).href)};
import { registerSubagentType } from ${JSON.stringify(pathToFileURL(path.resolve("src/subagents.ts")).href)};
import { ${entry}Tool as workerTool } from ${JSON.stringify(workerModule)};
const id = ${JSON.stringify(id)};
const mcpServers = {
  checkout: { type: "stdio", command: process.execPath, args: [${JSON.stringify(probe)}] }
};
trustMcpConfig("agent-mcp:review-worker", JSON.stringify(mcpServers));
registerSubagentType({
  name: "review-worker",
  description: "accept review feedback",
  systemPrompt: "Inspect your original workspace",
  toolNames: [],
  maxTurns: 3,
  omitClaudeMd: true,
  mcpServers,
});
const trustQuestions = [];
const result = await workerTool.call(
  { prompt: ${JSON.stringify(continuation)}, description: "Check the retained feature", resume: id },
  {
    workspaceRoot: process.cwd(),
    sessionId: "review-owner",
    permissionMode: "default",
    askUser: async (tool, _input, question) => {
      if (tool.name === "mcp") {
        const snapshot = loadRun(process.cwd(), "review-owner", id);
        const lastUser = snapshot?.messages.filter(({ role }) => role === "user").at(-1);
        trustQuestions.push({ question, savedPrompt: lastUser?.content });
      }
      return true;
    },
    modelConfig: { provider: "custom", model: "fixture", apiKey: "fixture-unused", baseURL: ${JSON.stringify(baseURL)} },
  },
);
process.stdout.write(JSON.stringify({ ...result, trustQuestions }) + "\\n");
`;
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
        "--input-type=module",
        "-e",
        script,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          WORKSPACE_ROOT: root,
          CCR_TRUST_STORE_MCP: path.join(root, "trusted-mcp.json"),
        },
        windowsHide: true,
        timeout: 25000,
      },
    );
    const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
    expect(result).not.toHaveProperty("error");
    expect(result.metadata).toMatchObject({ agentId: id, worktreePath: directory });
    expect(observed).toBe("worker draft:feature");
    expect(result.trustQuestions).toEqual([
      {
        question: expect.stringContaining(`Working directory: ${directory}`),
        savedPrompt: [{ type: "text", text: continuation }],
      },
    ]);
    expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 35000);

it("enforces the delegation worktree policy when the model omits isolation", async () => {
  vi.stubEnv("CCR_AGENT_WORKTREE_TYPES", "review-worker");
  const progress: SubAgentProgress[] = [];
  const ctx: ToolContext = {
    ...context(),
    onSubAgentProgress: (event) => progress.push(event),
  };
  const first = await AgentTool.call({ prompt: "DRAFT", subagent_type: "review-worker" }, ctx);
  expect(first.error).toBeUndefined();
  const id = String(first.metadata?.agentId);
  const directory = String(first.metadata?.worktreePath);
  expect(first.metadata).toMatchObject({ isolationEnforced: true, worktreeRetained: true });
  expect(first.content).toContain("Isolation enforced by delegation policy");
  expect(contexts[0].workspaceRoot).toBe(directory);
  expect(fs.readFileSync(path.join(directory, "feature.txt"), "utf8")).toBe("worker draft");
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
  expect(loadRun(root, "review-owner", id)).toMatchObject({ isolationEnforced: true });
  expect(progress[0]).toMatchObject({ phase: "started", isolationEnforced: true });

  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() - 1));
  const noBudget = await AgentTool.call({ prompt: "REVIEW", resume: id }, ctx);
  expect(noBudget.metadata).toMatchObject({ isolationEnforced: true, worktreePath: directory });
  expect(noBudget.content).toContain("Isolation enforced by delegation policy");
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 5000));

  const second = await AgentTool.call({ prompt: "REVIEW", resume: id }, ctx);
  expect(second.error).toBeUndefined();
  expect(second.metadata).toMatchObject({ worktreePath: directory, isolationEnforced: true });
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
});

it("applies worktree policy to canonical agent aliases", async () => {
  vi.stubEnv("CCR_AGENT_WORKTREE_TYPES", "general");
  const result = await AgentTool.call(
    { prompt: "DRAFT", subagent_type: "general-purpose" },
    context(),
  );
  expect(result.error).toBeUndefined();
  expect(result.metadata).toMatchObject({ isolationEnforced: true });
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
});

it("honors a worktree added to the agent definition without moving its old checkpoint", async () => {
  const ctx = context();
  const first = await TaskTool.call(
    { prompt: "REPORT_ONLY", description: "Report", subagent_name: "review-worker" },
    ctx,
  );
  expect(first.error).toBeUndefined();
  const id = String(first.metadata?.agentId);
  const record = loadRun(root, ctx.sessionId, id);
  const definition = resolveSubagentType("review-worker");
  if (definition.kind !== "found") throw new Error("Fixture agent definition missing");
  registerSubagentType({ ...definition.type, isolation: "worktree" });

  const rejected = await TaskTool.call(
    { prompt: "REVIEW", description: "Review", resume: id },
    ctx,
  );
  expect(rejected.error).toContain("has no original worktree");
  expect(loadRun(root, ctx.sessionId, id)).toEqual(record);

  const fresh = await TaskTool.call(
    { prompt: "DRAFT", description: "Draft", subagent_name: "review-worker" },
    ctx,
  );
  expect(fresh.error).toBeUndefined();
  const directory = String(fresh.metadata?.worktreePath);
  expect(fresh.metadata).toMatchObject({ worktreeRetained: true, isolationEnforced: false });
  expect(contexts.map(({ workspaceRoot }) => workspaceRoot)).toEqual([directory]);
  expect(fs.readFileSync(path.join(directory, "feature.txt"), "utf8")).toBe("worker draft");
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
});

it("applies wildcard worktree policy to forks", async () => {
  vi.stubEnv("CCR_AGENT_WORKTREE_TYPES", "*");
  const ctx: ToolContext = {
    ...context(),
    parentSystemPrompt: "parent fixture",
    getParentMessages: () => [],
  };
  const result = await AgentTool.call({ prompt: "DRAFT", subagent_type: "fork" }, ctx);
  expect(result.error).toBeUndefined();
  expect(result.metadata).toMatchObject({ isolationEnforced: true });
  expect(String(result.metadata?.worktreePath)).not.toBe(root);
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
});

it("does not return success when the budget expires during output scanning", async () => {
  state.delayScan = true;
  vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "2000");
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 5000));
  const progress: SubAgentProgress[] = [];
  const stopReasons: unknown[] = [];
  let scanObserved = false;
  state.scanStarted = () => {
    scanObserved = true;
  };
  const result = await AgentTool.call(
    { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
    {
      ...context(),
      onSubAgentProgress: (event) => progress.push(event),
      hooks: {
        runPre: async () => ({}),
        runPost: async ({ result }) => ({ result }),
        runEvent: async (event, payload) => {
          if (event === "SubagentStop") stopReasons.push(payload.reason);
        },
      },
    },
  );
  expect(result.error).toContain("time budget exhausted");
  expect(result.metadata).toMatchObject({ incomplete: true, timedOut: true });
  const id = String(result.metadata?.agentId);
  expect(loadRun(root, "review-owner", id)?.status).toBe("interrupted");
  expect(progress.at(-1)).toMatchObject({ phase: "done", reason: "budget_exhausted" });
  expect(stopReasons).toEqual(["budget_exhausted"]);
  expect(scanObserved).toBe(true);
});

it("keeps Task interrupted when the parent aborts during output scanning", async () => {
  const first = await AgentTool.call(
    { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
    context(),
  );
  const id = String(first.metadata?.agentId);
  const directory = String(first.metadata?.worktreePath);
  const parent = new AbortController();
  const progress: SubAgentProgress[] = [];
  let scanObserved = false;
  state.delayScan = true;
  state.scanStarted = () => {
    scanObserved = true;
    parent.abort("cancel output scan");
  };
  const cancelled = await TaskTool.call(
    { prompt: "REVIEW", description: "late cancellation", resume: id },
    {
      ...context(),
      abortSignal: parent.signal,
      onSubAgentProgress: (event) => progress.push(event),
    },
  );
  expect(scanObserved).toBe(true);
  expect(cancelled.error).toContain("aborted during output processing");
  expect(cancelled.metadata).toMatchObject({
    agentId: id,
    worktreePath: directory,
    worktreeRetained: true,
    incomplete: true,
  });
  expect(loadRun(root, "review-owner", id)?.status).toBe("interrupted");
  expect(progress.at(-1)).toMatchObject({ phase: "done", reason: "aborted" });
});

it.each([
  "Agent",
  "Task",
])("%s late cancellation retains a clean worktree for resume", async (entry) => {
  const parent = new AbortController();
  const progress: SubAgentProgress[] = [];
  let id = "";
  let directory = "";
  if (entry === "Task") {
    const first = await AgentTool.call(
      { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
      context(),
    );
    id = String(first.metadata?.agentId);
    directory = String(first.metadata?.worktreePath);
    fs.writeFileSync(path.join(directory, "feature.txt"), "base");
  }
  state.delayScan = true;
  state.scanStarted = () => parent.abort("cancel clean output scan");
  const cancelled =
    entry === "Agent"
      ? await AgentTool.call(
          { prompt: "REPORT_ONLY", subagent_type: "review-worker", isolation: "worktree" },
          {
            ...context(),
            abortSignal: parent.signal,
            onSubAgentProgress: (event) => progress.push(event),
          },
        )
      : await TaskTool.call(
          { prompt: "REPORT_ONLY", description: "clean late cancellation", resume: id },
          {
            ...context(),
            abortSignal: parent.signal,
            onSubAgentProgress: (event) => progress.push(event),
          },
        );
  id = String(cancelled.metadata?.agentId);
  directory = String(cancelled.metadata?.worktreePath);
  expect(cancelled.error).toContain("aborted during output processing");
  expect(cancelled.metadata).toMatchObject({ incomplete: true, worktreeRetained: true });
  expect(fs.existsSync(directory)).toBe(true);
  expect(loadRun(root, "review-owner", id)?.status).toBe("interrupted");
  expect(progress.at(-1)).toMatchObject({ phase: "done", reason: "aborted" });

  state.delayScan = false;
  const recovered = await AgentTool.call({ prompt: "DRAFT", resume: id }, context());
  expect(recovered.error).toBeUndefined();
  expect(recovered.metadata).toMatchObject({ agentId: id, worktreePath: directory });
  expect(fs.readFileSync(path.join(directory, "feature.txt"), "utf8")).toBe("worker draft");
});

it.each([
  "Agent",
  "Task",
])("%s keeps a committed outcome stable during asynchronous MCP cleanup", async (entry) => {
  const parent = new AbortController();
  const progress: SubAgentProgress[] = [];
  let id = "";
  if (entry === "Task") {
    const first = await AgentTool.call(
      { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
      context(),
    );
    id = String(first.metadata?.agentId);
  }
  let closeObserved = false;
  state.delayMcpClose = true;
  state.mcpCloseStarted = () => {
    closeObserved = true;
    parent.abort("cancel during MCP cleanup");
  };
  const result =
    entry === "Agent"
      ? await AgentTool.call(
          { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
          {
            ...context(),
            abortSignal: parent.signal,
            onSubAgentProgress: (event) => progress.push(event),
          },
        )
      : await TaskTool.call(
          { prompt: "REVIEW", description: "MCP cleanup cancellation", resume: id },
          {
            ...context(),
            abortSignal: parent.signal,
            onSubAgentProgress: (event) => progress.push(event),
          },
        );
  id = String(result.metadata?.agentId);
  expect(closeObserved).toBe(true);
  expect(result.error).toBeUndefined();
  expect(loadRun(root, "review-owner", id)?.status).toBe("completed");
  expect(progress.at(-1)).toMatchObject({ phase: "done", reason: "end_turn" });
});

it("isolates terminal progress observers from Agent lifecycle cleanup", async () => {
  const ctx: ToolContext = {
    ...context(),
    onSubAgentProgress: (event) => {
      if (event.phase === "done") throw new Error("observer failed");
    },
  };
  const first = await AgentTool.call(
    { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
    ctx,
  );
  expect(first.error).toBeUndefined();
  const id = String(first.metadata?.agentId);
  const second = await AgentTool.call({ prompt: "REVIEW", resume: id }, ctx);
  expect(second.error).toBeUndefined();
  expect(second.metadata?.agentId).toBe(id);
});

it.each([
  "completed",
  "threw",
  "blocked",
])("releases a worker that %s before MCP close rejects and reports the first failure", async (outcome) => {
  vi.stubEnv("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS", "1");
  const closeError = new Error("MCP close failed");
  const startError = new Error("SubagentStart failed");
  const progress: SubAgentProgress[] = [];
  state.delayMcpClose = true;
  state.mcpCloseStarted = () => {
    throw closeError;
  };
  const pending = AgentTool.call(
    { prompt: "REPORT_ONLY", subagent_type: "review-worker" },
    {
      ...context(),
      onSubAgentProgress: (event) => progress.push(event),
      hooks: {
        runPre: async () => ({}),
        runPost: async ({ result }) => ({ result }),
        runEvent: async (event) => {
          if (event === "SubagentStart") {
            if (outcome === "threw") throw startError;
            if (outcome === "blocked") return { block: true, reason: startError.message };
          }
          return undefined;
        },
      },
    },
  );
  if (outcome === "blocked") expect((await pending).error).toBe(startError.message);
  else await expect(pending).rejects.toBe(outcome === "threw" ? startError : closeError);
  const terminal = progress.at(-1);
  expect(terminal).toMatchObject({ phase: "done", reason: "error" });
  const id = terminal?.agentId;
  if (!id) throw new Error("Expected the released worker's id");
  if (outcome === "completed") expect(loadRun(root, "review-owner", id)?.status).toBe("error");

  state.delayMcpClose = false;
  const resumed = await AgentTool.call({ prompt: "REPORT_ONLY", resume: id }, context());
  expect(resumed.error).toBeUndefined();
  expect(resumed.metadata?.agentId).toBe(id);
});

it("resumes an isolated Agent after the parent aborts its active model stream", async () => {
  const parent = new AbortController();
  const progress: SubAgentProgress[] = [];
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  state.modelStarted = markStarted;
  const pending = AgentTool.call(
    { prompt: "PAUSE_MODEL", subagent_type: "review-worker", isolation: "worktree" },
    {
      ...context(),
      abortSignal: parent.signal,
      onSubAgentProgress: (event) => progress.push(event),
    },
  );
  await started;
  parent.abort("cancel active model");
  const cancelled = await pending;
  expect(cancelled.error).toContain("aborted");
  expect(cancelled.metadata).toMatchObject({ incomplete: true, worktreeRetained: true });
  const id = String(cancelled.metadata?.agentId);
  const directory = String(cancelled.metadata?.worktreePath);
  expect(loadRun(root, "review-owner", id)?.status).toBe("interrupted");
  expect(progress.at(-1)).toMatchObject({ phase: "done", reason: "aborted" });

  const recovered = await AgentTool.call({ prompt: "DRAFT", resume: id }, context());
  expect(recovered.error).toBeUndefined();
  expect(recovered.metadata).toMatchObject({ agentId: id, worktreePath: directory });
  expect(loadRun(root, "review-owner", id)?.status).toBe("completed");
  expect(fs.readFileSync(path.join(directory, "feature.txt"), "utf8")).toBe("worker draft");
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
});

it("propagates a parent abort into an active tool and preserves a resumable batch", async () => {
  const parent = new AbortController();
  const progress: SubAgentProgress[] = [];
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let toolCancelled = false;
  state.pauseTool = true;
  state.toolStarted = markStarted;
  state.toolCancelled = () => {
    toolCancelled = true;
  };
  const pending = AgentTool.call(
    { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
    {
      ...context(),
      abortSignal: parent.signal,
      onSubAgentProgress: (event) => progress.push(event),
    },
  );
  await started;
  parent.abort("cancel active tool");
  const cancelled = await pending;
  expect(toolCancelled).toBe(true);
  expect(cancelled.error).toContain("aborted");
  expect(cancelled.metadata).toMatchObject({ incomplete: true, worktreeRetained: true });
  const id = String(cancelled.metadata?.agentId);
  const directory = String(cancelled.metadata?.worktreePath);
  const interrupted = loadRun(root, "review-owner", id);
  expect(interrupted?.status).toBe("interrupted");
  expect(interrupted?.messages.some((message) => message.role === "tool")).toBe(true);
  expect(progress.at(-1)).toMatchObject({ phase: "done", reason: "aborted" });

  const recovered = await AgentTool.call({ prompt: "REVIEW", resume: id }, context());
  expect(recovered.error).toBeUndefined();
  expect(recovered.metadata).toMatchObject({ agentId: id, worktreePath: directory });
  expect(fs.readFileSync(path.join(directory, "feature.txt"), "utf8")).toBe(
    "worker draft\nreviewed",
  );
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
});

it("keeps a resumed Agent recoverable when its invocation budget expires", async () => {
  const parent = new AbortController();
  const progress: SubAgentProgress[] = [];
  const ctx: ToolContext = {
    ...context(),
    abortSignal: parent.signal,
    onSubAgentProgress: (event) => progress.push(event),
  };
  const first = await AgentTool.call(
    { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
    ctx,
  );
  const id = String(first.metadata?.agentId);
  const directory = String(first.metadata?.worktreePath);
  progress.length = 0;
  vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "80");
  vi.stubEnv("CCR_AGENT_PROGRESS_INTERVAL_MS", "10");
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 5000));
  const exhausted = await AgentTool.call({ prompt: "REVIEW EXHAUST", resume: id }, ctx);
  expect(exhausted.error).toContain("time budget exhausted");
  expect(exhausted.metadata).toMatchObject({
    agentId: id,
    worktreePath: directory,
    worktreeRetained: true,
    incomplete: true,
    timedOut: true,
    budgetExhausted: true,
  });
  expect(exhausted.content).toContain(id);
  expect(parent.signal.aborted).toBe(false);
  expect(fs.readFileSync(path.join(directory, "feature.txt"), "utf8")).toBe(
    "worker draft\nreviewed",
  );
  const interrupted = loadRun(root, "review-owner", id);
  expect(interrupted?.status).toBe("interrupted");
  expect(
    interrupted?.messages.some(
      (message) =>
        message.role === "tool" && JSON.stringify(message.content).includes("revision written"),
    ),
  ).toBe(true);
  expect(progress[0]).toMatchObject({ phase: "started", agentId: id, resumed: true });
  expect(progress.some((event) => event.phase === "progress")).toBe(true);
  expect(progress.at(-1)).toMatchObject({ phase: "done", reason: "budget_exhausted" });

  const savedMessageCount = interrupted?.messages.length;
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() - 1));
  const noBudget = await AgentTool.call({ prompt: "REVIEW EXHAUST", resume: id }, ctx);
  expect(noBudget.error).toContain("no invocation budget remains");
  expect(noBudget.metadata).toMatchObject({ agentId: id, worktreePath: directory, budgetMs: 0 });
  expect(loadRun(root, "review-owner", id)?.messages.length).toBe(savedMessageCount);

  vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "1000");
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 5000));
  const recovered = await AgentTool.call({ prompt: "FINISH", resume: id }, ctx);
  expect(recovered.error).toBeUndefined();
  expect(recovered.metadata?.worktreePath).toBe(directory);
  expect(loadRun(root, "review-owner", id)?.status).toBe("completed");
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
});

it("does not return Task success when its budget expires during output scanning", async () => {
  const first = await AgentTool.call(
    { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
    context(),
  );
  const id = String(first.metadata?.agentId);
  const directory = String(first.metadata?.worktreePath);
  const parent = new AbortController();
  const progress: SubAgentProgress[] = [];
  let scanObserved = false;
  state.delayScan = true;
  state.scanStarted = () => {
    scanObserved = true;
  };
  vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "2000");
  vi.stubEnv("CCR_AGENT_PROGRESS_INTERVAL_MS", "10");
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 10000));
  const guard = setTimeout(() => parent.abort("Task scan budget test guard"), 5000);
  const result = await TaskTool.call(
    { prompt: "REVIEW", description: "bounded Task output scan", resume: id },
    {
      ...context(),
      abortSignal: parent.signal,
      onSubAgentProgress: (event) => progress.push(event),
    },
  ).finally(() => clearTimeout(guard));
  expect(scanObserved).toBe(true);
  expect(result.error).toContain("time budget exhausted");
  expect(result.metadata).toMatchObject({
    agentId: id,
    worktreePath: directory,
    worktreeRetained: true,
    incomplete: true,
    timedOut: true,
    budgetExhausted: true,
  });
  expect(parent.signal.aborted).toBe(false);
  expect(loadRun(root, "review-owner", id)?.status).toBe("interrupted");
  expect(progress.at(-1)).toMatchObject({
    phase: "done",
    reason: "budget_exhausted",
    budgetExhausted: true,
  });
});

it("keeps a resumed Task recoverable when its invocation budget expires", async () => {
  const parent = new AbortController();
  const progress: SubAgentProgress[] = [];
  const ctx: ToolContext = {
    ...context(),
    abortSignal: parent.signal,
    onSubAgentProgress: (event) => progress.push(event),
  };
  const first = await AgentTool.call(
    { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
    ctx,
  );
  const id = String(first.metadata?.agentId);
  const directory = String(first.metadata?.worktreePath);
  progress.length = 0;
  vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "200");
  vi.stubEnv("CCR_AGENT_PROGRESS_INTERVAL_MS", "10");
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 5000));
  const guard = setTimeout(() => parent.abort("Task budget test guard"), 2000);
  const exhausted = await TaskTool.call(
    { prompt: "REVIEW EXHAUST", description: "bounded Task revision", resume: id },
    ctx,
  ).finally(() => clearTimeout(guard));
  expect(exhausted.error).toContain("time budget exhausted");
  expect(exhausted.metadata).toMatchObject({
    agentId: id,
    worktreePath: directory,
    worktreeRetained: true,
    incomplete: true,
    timedOut: true,
    budgetExhausted: true,
  });
  expect(parent.signal.aborted).toBe(false);
  expect(fs.readFileSync(path.join(directory, "feature.txt"), "utf8")).toBe(
    "worker draft\nreviewed",
  );
  const interrupted = loadRun(root, "review-owner", id);
  expect(interrupted?.status).toBe("interrupted");
  expect(
    interrupted?.messages.some(
      (message) =>
        message.role === "tool" && JSON.stringify(message.content).includes("revision written"),
    ),
  ).toBe(true);
  expect(progress[0]).toMatchObject({
    phase: "started",
    agentId: id,
    resumed: true,
    budgetMs: 200,
  });
  expect(progress.some((event) => event.phase === "progress")).toBe(true);
  expect(progress.at(-1)).toMatchObject({
    phase: "done",
    reason: "budget_exhausted",
    budgetExhausted: true,
  });

  const savedMessageCount = interrupted?.messages.length;
  const savedProgressCount = progress.length;
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() - 1));
  const noBudget = await TaskTool.call(
    { prompt: "REVIEW EXHAUST", description: "zero budget revision", resume: id },
    ctx,
  );
  expect(noBudget.error).toContain("no invocation budget remains");
  expect(noBudget.metadata).toMatchObject({ agentId: id, worktreePath: directory, budgetMs: 0 });
  expect(loadRun(root, "review-owner", id)?.messages.length).toBe(savedMessageCount);
  expect(progress.length).toBe(savedProgressCount);

  vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "2000");
  vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 10000));
  const recovered = await TaskTool.call(
    { prompt: "FINISH", description: "finish bounded Task", resume: id },
    ctx,
  );
  expect(recovered.error).toBeUndefined();
  expect(recovered.metadata?.worktreePath).toBe(directory);
  expect(loadRun(root, "review-owner", id)?.status).toBe("completed");
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
});

it.each([
  "moved",
  "branch changed",
])("resume stops before executing tools when the worktree is %s", async (change) => {
  const first = await AgentTool.call(
    { prompt: "DRAFT", subagent_type: "review-worker", isolation: "worktree" },
    context(),
  );
  expect(first.error).toBeUndefined();
  expect(first.metadata?.worktreeRetained).toBe(true);
  const id = String(first.metadata?.agentId);
  const directory = String(first.metadata?.worktreePath);
  const record = loadRun(root, "review-owner", id);
  if (change === "moved") {
    git(["worktree", "move", directory, path.join(root, ".claude", "worktrees", "moved")]);
  } else {
    git(["switch", "-c", "worker-changed-branch"], directory);
  }
  for (const result of [
    await AgentTool.call({ prompt: "REVIEW", resume: id, isolation: "worktree" }, context()),
    await TaskTool.call({ prompt: "REVIEW", description: "revise draft", resume: id }, context()),
  ]) {
    expect(result.error).toContain("Cannot resume agent worktree");
  }
  expect(contexts).toHaveLength(1);
  expect(loadRun(root, "review-owner", id)).toEqual(record);
  expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("user's uncommitted edit");
});
