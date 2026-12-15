// Workflow orchestration with bounded worker execution.
//
// The orchestration itself is a DECLARATIVE PLAN interpreted by
// src/workflow-dsl.ts — no model-authored code is ever evaluated. See that
// file for why the previous `node:vm` sandbox had to go (it was escapable:
// `this.constructor.constructor("return process")()` reached the real
// `process`, and therefore every credential in the environment).
// Fan-out concurrency is still bounded, and workers still run real agent
// loops with a narrowed tool set.

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  delegationBudgetFromEnv,
  remainingInvocationBudget,
  SHARED_AGENT_LIMIT,
  WorkerBudget,
} from "./delegation-budget.js";
import { withModelUsage } from "./model-cost.js";
import { consumeSubagentLoop, subagentTerminalError } from "./subagent-outcome.js";
import {
  deriveSubContext,
  isPendingToolResult,
  type Message,
  type ModelConfig,
  type SubAgentProgress,
  type ToolContext,
  type ToolResultMessage,
} from "./types.js";
import { CancellationScope } from "./utils/cancellation.js";
import { atomicWriteFile, withFileLock } from "./utils/file-lock.js";
import { processIsAlive } from "./utils/owned-process.js";
import { Semaphore } from "./utils/semaphore.js";
import { createSubAgentApprover } from "./utils/subagent-security.js";
import {
  collectText,
  parseWorkflowPlan,
  runWorkflowPlan,
  type StepResult,
  WorkflowWorkerBudgetError,
} from "./workflow-dsl.js";

const WORKER_PROMPT = [
  "You are a workflow worker sub-agent.",
  "Complete the given task using the available tools.",
  "Be thorough but efficient; do not ask clarifying questions - work with what you have.",
  "Your final reply is the ONLY thing returned to the orchestrator, so make it a",
  "self-contained report: state your conclusion and include any file paths the",
  "orchestrator needs (it does not see intermediate tool output).",
].join("\n");

const WORKER_MAX_TURNS = 8;
const MAX_WORKER_CONCURRENCY = (() => {
  const raw = Number(process.env.WORKFLOW_MAX_CONCURRENCY);
  return Number.isInteger(raw) && raw > 0 ? raw : 4;
})();

// Shared Semaphore (utils/semaphore.ts) rather than a private queue — the
// Task/Agent/team caps all use it, so abort-aware FIFO behavior is identical
// everywhere instead of re-implemented per call site.
const workerSlots = new Semaphore(MAX_WORKER_CONCURRENCY, "Workflow worker");

const acquireWorkerSlot = (signal?: AbortSignal): Promise<void> => workerSlots.acquire(signal);
const releaseWorkerSlot = (): void => workerSlots.release();

export const __workerSlots = {
  acquire: acquireWorkerSlot,
  release: releaseWorkerSlot,
  max: MAX_WORKER_CONCURRENCY,
  get active() {
    return workerSlots.active;
  },
  /** Test teardown — the semaphore is a module singleton. */
  reset: (): void => workerSlots.reset(),
};

const activeWorkerFinalizers = new Set<(reason?: string) => void>();

export const __workerLifecycle = {
  get active() {
    return activeWorkerFinalizers.size;
  },
};

class SharedWorkerBudgetError extends WorkflowWorkerBudgetError {
  constructor(
    partialReport: string,
    readonly toolStarted: boolean,
  ) {
    super(SHARED_AGENT_LIMIT + (partialReport ? `\nPartial output: ${partialReport}` : ""));
  }
}

export async function runWorkerAgent(
  prompt: string,
  context: ToolContext,
  abortSignal?: AbortSignal,
): Promise<string> {
  if (!context.modelConfig) throw new Error("workflow requires modelConfig in context");
  // Listing and reconciling saved effects only need Workflow storage and the plan interpreter.
  const [{ agentLoop, WORKER_COMPACT_THRESHOLD }, { createModelCaller }, agents] =
    await Promise.all([
      import("./agent-loop.js"),
      import("./llm-adapter.js"),
      import("./subagents.js"),
    ]);
  const { extractLastAssistantText, getCoreToolsForSubagents } = agents;
  const coreTools = await getCoreToolsForSubagents();
  const tools = coreTools.filter((t) => ["read", "glob", "grep", "bash"].includes(t.name));
  const subMessages: Message[] = [{ role: "user", content: [{ type: "text", text: prompt }] }];
  const agentBudget = context.agentBudget ?? new WorkerBudget();
  let sharedLimit = false;
  let toolStarted = false;
  const subCaller = agentBudget.guard(
    withModelUsage(createModelCaller(context.modelConfig)),
    () => {
      sharedLimit = true;
    },
  );
  const approver = createSubAgentApprover(context.askUser);
  let errorMessage: string | undefined;
  let continuedResponse: string | undefined;

  await acquireWorkerSlot(abortSignal);
  try {
    const completion = await consumeSubagentLoop(
      agentLoop(subMessages, tools, subCaller, context.modelConfig, {
        systemPrompt: WORKER_PROMPT,
        maxTurns: WORKER_MAX_TURNS,
        autoCompactThreshold: WORKER_COMPACT_THRESHOLD,
        toolContext: deriveSubContext(
          { ...context, agentBudget },
          {
            askUser: approver,
            abortSignal,
            hooks: context.hooks,
          },
        ),
        askUser: approver,
        abortSignal,
      }),
      (event) => {
        if (event.type === "tool_use") {
          toolStarted = true;
          context.onSubAgentProgress?.({
            subagentName: "workflow-worker",
            phase: "tool_use",
            toolName: event.name,
            input: event.input,
          });
        } else if (event.type === "tool_results") {
          context.onSubAgentProgress?.({
            subagentName: "workflow-worker",
            phase: "tool_results",
            results: event.results,
          });
        }
      },
    );
    errorMessage = subagentTerminalError(completion);
    continuedResponse = completion.continuedResponse;
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    releaseWorkerSlot();
  }

  const text = extractLastAssistantText(subMessages, continuedResponse);
  if (sharedLimit) throw new SharedWorkerBudgetError(text, toolStarted);
  if (errorMessage)
    throw new Error(`worker failed: ${errorMessage}${text ? `\nPartial output: ${text}` : ""}`);
  if (text) return text;
  throw new Error("worker incomplete: no final report");
}

interface UnconfirmedWorkflowWorker {
  invocationId: string;
  location: string;
}

export type WorkflowRecoveryStatus = "running" | "interrupted" | "completed";

export interface WorkflowRecord {
  id: string;
  status: "running" | "completed" | "failed";
  startedAt: number;
  finishedAt?: number;
  logs: string[];
  result?: string;
  budgetExhausted?: boolean;
  budgetMs?: number;
  failedWorker?: string;
  checkpointId?: string;
  unconfirmedWorkers?: UnconfirmedWorkflowWorker[];
}

interface WorkflowSnapshot {
  version: 2 | 3 | 4;
  sessionId: string;
  id: string;
  lineageId?: string;
  startedAt: number;
  status?: WorkflowRecord["status"];
  plan?: string;
  args?: unknown;
  modelFingerprint?: string;
  cache: Record<string, string>;
  unconfirmed: Record<string, string>;
  callerConfirmed?: string[];
}

function omitApiKey(field: string, value: unknown): unknown {
  return field === "apiKey" ? undefined : value;
}

function checkpointModelSettings(
  config: ModelConfig | undefined,
  version: WorkflowSnapshot["version"],
): ModelConfig | undefined {
  if (version !== 4 || !config?.options) return config;
  // Budget accounting changes while the workflow runs and belongs to the live query.
  const { ccrBudget: _budget, ccrBudgetHandled: _handled, ...options } = config.options;
  return { ...config, options: Object.keys(options).length ? options : undefined };
}

function unconfirmedWorkers(unconfirmed: Record<string, string>): UnconfirmedWorkflowWorker[] {
  return Object.entries(unconfirmed).map(([invocationId, location]) => ({
    invocationId,
    location,
  }));
}

function describeUnconfirmed(workers: UnconfirmedWorkflowWorker[]): string {
  return workers
    .slice(0, 12)
    .map(({ location, invocationId }) => `${location} (${invocationId})`)
    .join(", ");
}

const workflowRoot = (context: Pick<ToolContext, "workspaceRoot">) =>
  path.join(context.workspaceRoot, ".claude", "workflow-runs");
const workflowPrefix = (sessionId: string) => `${sessionId.replace(/[^a-zA-Z0-9_-]/g, "_")}-`;

function workflowIdForInvocation(invocationId?: string): string | undefined {
  return invocationId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(invocationId)
    ? `wf-${invocationId}`
    : undefined;
}

function workflowLineage(snapshot: { lineageId?: unknown }, runId: string): string {
  const lineageId = snapshot.lineageId ?? runId;
  if (typeof lineageId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(lineageId))
    throw new Error("Invalid workflow lineage id");
  return lineageId;
}

function workflowOwnerPath(root: string, prefix: string, lineageId: string): string {
  return path.join(path.dirname(root), "workflow-owners", `${prefix}${lineageId}.json`);
}

function workflowHeadPath(root: string, prefix: string, lineageId: string): string {
  return path.join(path.dirname(root), "workflow-owners", `${prefix}${lineageId}.head`);
}

function readWorkflowHead(root: string, prefix: string, lineageId: string): string | undefined {
  try {
    return fs.readFileSync(workflowHeadPath(root, prefix, lineageId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function readWorkflowOwner(
  file: string,
): { pid: number; runId: string; token: string } | undefined {
  try {
    const owner = JSON.parse(fs.readFileSync(file, "utf8"));
    if (
      Number.isSafeInteger(owner?.pid) &&
      owner.pid > 0 &&
      typeof owner.runId === "string" &&
      typeof owner.token === "string"
    )
      return owner;
    throw new Error("Invalid workflow owner record");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function claimWorkflow(file: string, runId: string): () => void {
  const token = randomUUID();
  withFileLock(file, () => {
    const owner = readWorkflowOwner(file);
    if (owner && processIsAlive(owner.pid))
      throw new Error(
        `Workflow ${owner.runId} is still running or stopping in this recovery lineage`,
      );
    atomicWriteFile(file, JSON.stringify({ pid: process.pid, runId, token }));
  });
  return () => {
    try {
      withFileLock(file, () => {
        if (readWorkflowOwner(file)?.token === token) fs.rmSync(file, { force: true });
      });
    } catch {
      // If removal fails, a later process can reclaim the record after this owner exits.
    }
  };
}

function loadResumeSnapshot(file: string, sessionId: string, runId: string) {
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  if (
    !saved ||
    (saved.version !== 1 &&
      (!isSessionWorkflowSnapshotVersion(saved.version) ||
        saved.sessionId !== sessionId ||
        saved.id !== runId ||
        saved.unconfirmed === undefined)) ||
    (saved.plan !== undefined && typeof saved.plan !== "string") ||
    (saved.modelFingerprint !== undefined && typeof saved.modelFingerprint !== "string") ||
    (saved.unconfirmed !== undefined &&
      (!saved.unconfirmed ||
        typeof saved.unconfirmed !== "object" ||
        Array.isArray(saved.unconfirmed) ||
        Object.values(saved.unconfirmed).some((value) => typeof value !== "string"))) ||
    (saved.callerConfirmed !== undefined &&
      (!Array.isArray(saved.callerConfirmed) ||
        saved.callerConfirmed.some((key: unknown) => typeof key !== "string")))
  )
    throw new Error("Invalid workflow snapshot for this session");
  return saved;
}

function isSessionWorkflowSnapshotVersion(
  version: unknown,
): version is WorkflowSnapshot["version"] {
  return version === 2 || version === 3 || version === 4;
}

/** Find the published checkpoint for a still-unresolved call in this session. */
export function workflowRecoveryForCall(
  workspaceRoot: string,
  sessionId: string,
  message: ToolResultMessage,
):
  | { checkpointId: string; status: WorkflowRecoveryStatus; workers: UnconfirmedWorkflowWorker[] }
  | undefined {
  if (message.name?.trim().toLowerCase() !== "workflow" || !isPendingToolResult(message))
    return undefined;
  const id = workflowIdForInvocation(message.toolInvocationId);
  if (!id) return undefined;

  const root = workflowRoot({ workspaceRoot });
  const prefix = workflowPrefix(sessionId);
  try {
    const load = (runId: string) =>
      loadResumeSnapshot(path.join(root, `${prefix}${runId}.json`), sessionId, runId);
    const invocation = load(id);
    if (!isSessionWorkflowSnapshotVersion(invocation.version)) return undefined;
    const lineageId = workflowLineage(invocation, id);
    const checkpointId = readWorkflowHead(root, prefix, lineageId);
    if (!checkpointId || !/^wf-[a-z0-9-]+$/.test(checkpointId)) return undefined;
    const checkpoint = checkpointId === id ? invocation : load(checkpointId);
    if (
      !isSessionWorkflowSnapshotVersion(checkpoint.version) ||
      workflowLineage(checkpoint, checkpointId) !== lineageId
    )
      return undefined;

    const owner = readWorkflowOwner(workflowOwnerPath(root, prefix, lineageId));
    const savedStatus = checkpoint.status === "completed" ? "completed" : "interrupted";
    return {
      checkpointId,
      status: owner && processIsAlive(owner.pid) ? "running" : savedStatus,
      workers: unconfirmedWorkers(checkpoint.unconfirmed),
    };
  } catch {
    // The tool call may have stopped before publishing a checkpoint.
    return undefined;
  }
}

/** Show the persisted Workflow that belongs to a still-unresolved parent call. */
export function annotateWorkflowRecovery(
  workspaceRoot: string,
  sessionId: string,
  messages: Message[],
): Message[] {
  return messages.map((message) => {
    if (message.role !== "tool") return message;
    const saved = workflowRecoveryForCall(workspaceRoot, sessionId, message);
    if (!saved) return message;
    const { checkpointId, status, workers } = saved;
    if (status === "running") {
      return {
        ...message,
        content: `${message.content}\nWorkflow ${checkpointId} is still running or stopping. Wait before resuming it.`,
      };
    }
    const recovery = `Use Workflow with resumeFromRunId: "${checkpointId}" to reuse saved reports.`;
    const reminder =
      status === "completed"
        ? `Workflow ${checkpointId} already completed. ${recovery}`
        : `Saved Workflow checkpoint ${checkpointId}. ${recovery}`;
    const unknown = workers.length
      ? `\nUnconfirmed workers: ${describeUnconfirmed(workers)}. Inspect their effects before confirming reports or retrying.`
      : "";
    return { ...message, content: `${message.content}\n${reminder}${unknown}` };
  });
}

/** Called only while holding the lineage claim. Older runs predate the head file. */
function loadCurrentWorkflowSnapshot(
  root: string,
  sessionId: string,
  resumeId: string,
  lineageId: string,
) {
  const prefix = workflowPrefix(sessionId);
  const load = (id: string) => ({
    ...loadResumeSnapshot(path.join(root, `${prefix}${id}.json`), sessionId, id),
    id,
  });
  const requested = load(resumeId);
  if (workflowLineage(requested, resumeId) !== lineageId)
    throw new Error("Workflow recovery lineage changed while claiming it");
  const head = readWorkflowHead(root, prefix, lineageId);
  if (head !== undefined) {
    if (!/^[a-zA-Z0-9_-]+$/.test(head)) throw new Error("Invalid current workflow run id");
    const current = head === resumeId ? requested : load(head);
    if (workflowLineage(current, head) !== lineageId)
      throw new Error("Current workflow checkpoint belongs to another lineage");
    return current;
  }

  let current = requested;
  const unresolved = new Map<string, unknown>(Object.entries(current.unconfirmed ?? {}));
  for (const file of fs.readdirSync(root)) {
    const candidateId = file.startsWith(prefix) ? file.slice(prefix.length, -5) : "";
    if (candidateId === resumeId || !file.endsWith(".json") || !/^wf-[a-z0-9-]+$/.test(candidateId))
      continue;
    try {
      const candidate = load(candidateId);
      if (workflowLineage(candidate, candidateId) !== lineageId) continue;
      if ((candidate.startedAt ?? 0) > (current.startedAt ?? 0)) current = candidate;
      for (const [key, location] of Object.entries(candidate.unconfirmed ?? {}))
        if (!unresolved.has(key)) unresolved.set(key, location);
    } catch {
      // This entry could be unrelated or unreadable. The selected run was validated above.
    }
  }
  // Older branches may have unknown effects absent from the most recent history.
  // Keep those entries unless the current snapshot contains a report for the exact key.
  for (const [key, report] of Object.entries(current.cache ?? {}))
    if (typeof report === "string") unresolved.delete(key);
  return { ...current, unconfirmed: { ...Object.fromEntries(unresolved), ...current.unconfirmed } };
}

const WORKFLOWS = new Map<string, { sessionId: string; record: WorkflowRecord }>();
let wfCounter = 0;

export function listWorkflows(
  context: Pick<ToolContext, "workspaceRoot" | "sessionId">,
): WorkflowRecord[] {
  const root = workflowRoot(context);
  const records = new Map<string, WorkflowRecord>();
  const prefix = workflowPrefix(context.sessionId);
  for (const [file, active] of WORKFLOWS) {
    if (path.dirname(file) === root && active.sessionId === context.sessionId)
      records.set(active.record.id, active.record);
  }
  let files: string[] = [];
  try {
    files = fs.readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const file of files) {
    if (!file.startsWith(prefix) || !/^wf-[a-z0-9-]+\.json$/.test(file.slice(prefix.length)))
      continue;
    try {
      const snapshot = JSON.parse(
        fs.readFileSync(path.join(root, file), "utf8"),
      ) as WorkflowSnapshot;
      if (
        !isSessionWorkflowSnapshotVersion(snapshot.version) ||
        snapshot.sessionId !== context.sessionId ||
        file !== `${prefix}${snapshot.id}.json` ||
        records.has(snapshot.id)
      )
        continue;
      const lineageId = workflowLineage(snapshot, snapshot.id);
      const owner = readWorkflowOwner(workflowOwnerPath(root, prefix, lineageId));
      if (owner?.runId === snapshot.id && processIsAlive(owner.pid)) {
        records.set(snapshot.id, {
          id: snapshot.id,
          startedAt: snapshot.startedAt,
          status: "running",
          logs: [],
        });
        continue;
      }
      const workers = unconfirmedWorkers(snapshot.unconfirmed);
      if (
        workers.length === 0 &&
        (snapshot.status !== "running" || readWorkflowHead(root, prefix, lineageId) !== snapshot.id)
      )
        continue;
      records.set(snapshot.id, {
        id: snapshot.id,
        startedAt: snapshot.startedAt,
        status: snapshot.status === "completed" ? "completed" : "failed",
        checkpointId: snapshot.id,
        unconfirmedWorkers: workers,
        logs: workers.length
          ? [
              `Unconfirmed workers: ${describeUnconfirmed(workers)}`,
              "Inspect their effects before confirming reports or retrying.",
            ]
          : ["Workflow stopped before saving its final status. Resume to reuse saved reports."],
      });
    } catch {
      // A missing or unreadable snapshot does not prevent listing other runs.
    }
  }
  return [...records.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export function resetWorkflows(): void {
  WORKFLOWS.clear();
  wfCounter = 0;
}

export interface WorkflowOptions {
  resumeFromRunId?: string;
  retryUnconfirmed?: boolean;
  reconcileUnconfirmed?: { checkpointId: string; reports: Record<string, string> };
  args?: unknown;
  agentRunner?: (
    prompt: string,
    context: ToolContext,
    abortSignal?: AbortSignal,
  ) => Promise<string>;
  timeoutMs?: number;
}

export async function runWorkflow(
  script: string | undefined,
  context: ToolContext,
  options: WorkflowOptions = {},
): Promise<WorkflowRecord> {
  const agentRunner = options.agentRunner ?? runWorkerAgent;
  const agentBudget = context.agentBudget ?? new WorkerBudget();
  const delegationBudget = delegationBudgetFromEnv();
  const id =
    workflowIdForInvocation(context.toolInvocationId) ??
    `wf-${Date.now().toString(36)}-${++wfCounter}-${randomUUID().slice(0, 8)}`;
  const cache = new Map<string, string>();
  const unconfirmed = new Map<string, string>();
  const callerConfirmed = new Set<string>();
  const legacyOccurrences = new Map<string, number>();
  const workerFinalizers = new Set<(reason?: string) => void>();
  const runningWorkers = new Set<Promise<string>>();
  const runRoot = workflowRoot(context);
  const prefix = workflowPrefix(context.sessionId);
  const snapshotPath = path.join(runRoot, `${prefix}${id}.json`);
  let checkpointPlan = script;
  let invocationArgs = options.args;
  let modelFingerprint: string | undefined;
  let lineageId = id;
  let snapshotVersion: WorkflowSnapshot["version"] = 4;
  const checkpointModel = () => checkpointModelSettings(context.modelConfig, snapshotVersion);
  const fingerprintModel = () =>
    createHash("sha256")
      .update(JSON.stringify(checkpointModel() ?? null, omitApiKey))
      .digest("hex");
  let published = false;
  let releaseOwnership: (() => void) | undefined;
  const ensureOwnership = () => {
    releaseOwnership ??= claimWorkflow(workflowOwnerPath(runRoot, prefix, lineageId), id);
  };
  const record: WorkflowRecord = {
    id,
    status: "running",
    startedAt: Date.now(),
    logs: [],
  };
  WORKFLOWS.set(snapshotPath, { sessionId: context.sessionId, record });

  const saveProgress = () => {
    ensureOwnership();
    const data: WorkflowSnapshot = {
      version: snapshotVersion,
      sessionId: context.sessionId,
      id,
      lineageId,
      startedAt: record.startedAt,
      status: record.status,
      plan: checkpointPlan,
      args: invocationArgs,
      modelFingerprint,
      cache: Object.fromEntries(cache),
      unconfirmed: Object.fromEntries(unconfirmed),
      ...(callerConfirmed.size > 0 && { callerConfirmed: [...callerConfirmed] }),
    };
    fs.mkdirSync(runRoot, { recursive: true });
    atomicWriteFile(snapshotPath, JSON.stringify(data, omitApiKey));
    if (!published) {
      // Publish the new target only after it exists, before any worker starts.
      atomicWriteFile(workflowHeadPath(runRoot, prefix, lineageId), id);
      published = true;
    }
    record.checkpointId = id;
    record.unconfirmedWorkers = unconfirmedWorkers(data.unconfirmed);
  };

  const timeoutMs = Math.max(1, options.timeoutMs ?? 120_000);
  const workflowScope = new CancellationScope(context.abortSignal);
  let revoked = false;
  let budgetFailure:
    | { budgetMs?: number; workerLocation: string; workerStarted: boolean }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      revoked = true;
      reject(new Error(`workflow timed out after ${timeoutMs}ms`));
      workflowScope.cancel("hard", "workflow timed out");
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    const reconciliation = options.reconcileUnconfirmed;
    if (reconciliation && !options.resumeFromRunId)
      throw new Error("Reconciling worker reports requires resumeFromRunId");
    if (options.resumeFromRunId) {
      const resumeId = options.resumeFromRunId;
      if (!/^[a-zA-Z0-9_-]+$/.test(resumeId)) throw new Error("Invalid workflow run id");
      const source = path.join(runRoot, `${prefix}${resumeId}.json`);
      if (WORKFLOWS.get(source)?.record.status === "running")
        throw new Error(`Workflow ${resumeId} is still running`);
      lineageId = workflowLineage(
        loadResumeSnapshot(source, context.sessionId, resumeId),
        resumeId,
      );
      ensureOwnership();
      const saved = loadCurrentWorkflowSnapshot(runRoot, context.sessionId, resumeId, lineageId);
      // Keep the invocation keys of existing lineages.
      snapshotVersion = isSessionWorkflowSnapshotVersion(saved.version) ? saved.version : 2;
      modelFingerprint = fingerprintModel();
      record.checkpointId = saved.id;
      record.unconfirmedWorkers = unconfirmedWorkers(saved.unconfirmed ?? {});
      if (checkpointPlan === undefined) {
        if (saved.plan === undefined)
          throw new Error(
            "This checkpoint has no saved plan. Supply plan or scriptPath to resume.",
          );
        if (saved.modelFingerprint !== modelFingerprint)
          throw new Error(
            "The model settings differ from this checkpoint. Supply plan or scriptPath to resume with the current model.",
          );
        checkpointPlan = saved.plan;
        if (invocationArgs === undefined) invocationArgs = saved.args;
      }
      // A retry may stop before reaching a previously unconfirmed worker.
      // Keep its record until that same invocation produces a saved report.
      for (const { invocationId, location } of record.unconfirmedWorkers)
        unconfirmed.set(invocationId, location);
      for (const [key, value] of Object.entries(saved.cache ?? {}))
        if (typeof value === "string" && !unconfirmed.has(key)) cache.set(key, value);
      for (const key of saved.callerConfirmed ?? []) if (cache.has(key)) callerConfirmed.add(key);
      if (reconciliation) {
        if (reconciliation.checkpointId !== saved.id)
          throw new Error(
            `Workflow checkpoint changed to ${saved.id}; inspect it before confirming reports`,
          );
        const reports = Object.entries(reconciliation.reports);
        if (reports.length === 0) throw new Error("Supply at least one confirmed worker report");
        for (const [key, report] of reports) {
          if (!unconfirmed.has(key) || typeof report !== "string" || !report.trim())
            throw new Error(
              "Each report must identify an unconfirmed invocation and contain confirmed text",
            );
        }
        for (const [key, report] of reports) {
          cache.set(key, report);
          unconfirmed.delete(key);
          callerConfirmed.add(key);
        }
      }
    }
    modelFingerprint ??= fingerprintModel();
    // Parse BEFORE racing the timeout: a malformed plan is the caller's
    // mistake and should fail fast with a precise message, not surface as a
    // generic timeout.
    const plan = parseWorkflowPlan(checkpointPlan);
    checkpointPlan = JSON.stringify(plan);
    // A resumed plan can finish entirely from cache. Publish its inherited state
    // even before any new worker starts so the returned run id remains resumable.
    const blocked = unconfirmed.size > 0 && !options.retryUnconfirmed;
    if (options.resumeFromRunId && (!blocked || reconciliation)) {
      if (blocked) record.status = "failed";
      saveProgress();
      if (reconciliation)
        record.logs.push(
          `Saved ${Object.keys(reconciliation.reports).length} caller-confirmed worker report(s)`,
        );
    }
    if (blocked)
      throw new Error(
        `Workflow ${record.checkpointId} has ${unconfirmed.size} unconfirmed worker outcome(s). Inspect their effects before confirming reports or resuming with retryUnconfirmed: true.`,
      );
    if (options.args !== undefined) {
      record.logs.push(`args: ${safePreview(options.args)}`);
    }
    const { result } = await Promise.race([
      runWorkflowPlan(plan, {
        agent: async (prompt, label, workerLocation) => {
          if (revoked || workflowScope.aborted) throw new Error("workflow timed out (revoked)");
          // The interpreter already logs "agent: <label>" per step; this adds
          // the "now running" breadcrumb so a long fan-out is traceable.
          if (label) record.logs.push(`running: ${label}`);
          let invocationSlot: string | number = workerLocation;
          if (snapshotVersion === 2) {
            const occurrence = legacyOccurrences.get(prompt) ?? 0;
            legacyOccurrences.set(prompt, occurrence + 1);
            invocationSlot = occurrence;
          }
          const key = createHash("sha256")
            .update(
              JSON.stringify(
                [prompt, checkpointModel(), invocationArgs, invocationSlot],
                omitApiKey,
              ),
            )
            .digest("hex");
          const cached = cache.get(key);
          if (cached !== undefined) {
            record.logs.push(
              `resumed: ${label ?? key.slice(0, 8)}${callerConfirmed.has(key) ? " (caller-confirmed)" : ""}`,
            );
            return cached;
          }
          if (agentBudget.exhausted) {
            budgetFailure = { workerLocation, workerStarted: false };
            throw new WorkflowWorkerBudgetError(`worker ${workerLocation}: ${SHARED_AGENT_LIMIT}`);
          }
          const remainingBudget = remainingInvocationBudget(delegationBudget);
          if (remainingBudget <= 0) {
            budgetFailure = { budgetMs: 0, workerLocation, workerStarted: false };
            throw new WorkflowWorkerBudgetError(
              `worker ${workerLocation} has no invocation budget remaining; no worker was started`,
            );
          }
          const effectiveBudgetMs = Number.isFinite(remainingBudget)
            ? Math.max(0, Math.floor(remainingBudget))
            : undefined;
          const workerStartedAt = Date.now();
          const workerScope = new CancellationScope(workflowScope.signal);
          let workerBudgetExhausted = false;
          let workerBudgetTimer: ReturnType<typeof setTimeout> | undefined;
          let workerHeartbeat: ReturnType<typeof setInterval> | undefined;
          let terminalReason: string | undefined;
          const emitProgress = (
            phase: SubAgentProgress["phase"],
            detail: Partial<SubAgentProgress> = {},
          ) => {
            try {
              context.onSubAgentProgress?.({
                subagentName: workerLocation,
                phase,
                agentId: workerLocation,
                resumed: Boolean(options.resumeFromRunId),
                elapsedMs: Date.now() - workerStartedAt,
                budgetMs: effectiveBudgetMs,
                budgetExhausted: workerBudgetExhausted,
                isolationEnforced: false,
                ...detail,
              });
            } catch {
              // Progress observers cannot alter cache or recovery semantics.
            }
          };
          let finalized = false;
          const finalize = (reason?: string) => {
            if (finalized) return;
            finalized = true;
            if (workerBudgetTimer) clearTimeout(workerBudgetTimer);
            if (workerHeartbeat) clearInterval(workerHeartbeat);
            workerScope.dispose();
            workerFinalizers.delete(finalize);
            activeWorkerFinalizers.delete(finalize);
            emitProgress("done", {
              reason:
                reason ??
                terminalReason ??
                (workerBudgetExhausted
                  ? "budget_exhausted"
                  : workflowScope.aborted || workerScope.signal.aborted
                    ? "aborted"
                    : "model_error"),
            });
          };
          workerFinalizers.add(finalize);
          activeWorkerFinalizers.add(finalize);
          const retryingUnconfirmed = unconfirmed.has(key);
          unconfirmed.set(key, workerLocation);
          saveProgress();
          if (Number.isFinite(remainingBudget)) {
            workerBudgetTimer = setTimeout(() => {
              workerBudgetExhausted = true;
              workerScope.cancel("hard", "Workflow worker time budget exhausted");
            }, remainingBudget);
          }
          emitProgress("started", { reason: "running" });
          if (delegationBudget.progressIntervalMs > 0) {
            workerHeartbeat = setInterval(() => {
              if (!workerScope.signal.aborted) emitProgress("progress", { reason: "running" });
            }, delegationBudget.progressIntervalMs);
          }
          try {
            const workerContext: ToolContext = {
              ...context,
              agentBudget,
              onSubAgentProgress: (event) => {
                if (event.phase === "tool_use" || event.phase === "tool_results") {
                  emitProgress(event.phase, {
                    toolName: event.toolName,
                    input: event.input,
                    results: event.results,
                  });
                }
              },
            };
            const pending = agentRunner(prompt, workerContext, workerScope.signal);
            runningWorkers.add(pending);
            const result = await pending.finally(() => {
              runningWorkers.delete(pending);
            });
            if (workflowScope.aborted) {
              terminalReason = "aborted";
              return result;
            }
            if (workerScope.signal.aborted || workerBudgetExhausted) {
              throw new Error("Workflow worker time budget exhausted");
            }
            cache.set(key, result);
            unconfirmed.delete(key);
            try {
              saveProgress();
            } catch (error) {
              cache.delete(key);
              unconfirmed.set(key, workerLocation);
              throw error;
            }
            terminalReason = "end_turn";
            return result;
          } catch (error) {
            if (error instanceof SharedWorkerBudgetError && !workflowScope.aborted) {
              workerBudgetExhausted = true;
              terminalReason = "budget_exhausted";
              budgetFailure = { workerLocation, workerStarted: error.toolStarted };
              // A reservation rejected before any tool ran has no effects to
              // reconcile. Never clear an unresolved attempt from a prior run.
              if (!error.toolStarted && !retryingUnconfirmed) {
                unconfirmed.delete(key);
                saveProgress();
              }
              throw error;
            }
            if (workerBudgetExhausted && !workflowScope.aborted) {
              budgetFailure = {
                budgetMs: effectiveBudgetMs,
                workerLocation,
                workerStarted: true,
              };
              terminalReason = "budget_exhausted";
              throw new WorkflowWorkerBudgetError(
                `worker time budget exhausted${effectiveBudgetMs !== undefined ? ` after ${effectiveBudgetMs} ms` : ""}; ${workerLocation} remains unconfirmed`,
                { cause: error },
              );
            }
            terminalReason =
              workflowScope.aborted || workerScope.signal.aborted ? "aborted" : "model_error";
            throw error;
          } finally {
            finalize();
          }
        },
        log: (line) => record.logs.push(line),
        signal: workflowScope.signal,
      }),
      timeout,
    ]);
    record.status = "completed";
    record.finishedAt = Date.now();
    record.result = renderResult(result);
    if (unconfirmed.size) {
      record.logs.push(
        `Unconfirmed workers from prior inputs: ${describeUnconfirmed(record.unconfirmedWorkers ?? [])}. Inspect their effects before confirming reports or retrying.`,
      );
    }
    if (releaseOwnership) saveProgress();
  } catch (error) {
    record.status = "failed";
    record.finishedAt = Date.now();
    record.logs.push(`error: ${error instanceof Error ? error.message : String(error)}`);
    if (budgetFailure) {
      record.budgetExhausted = true;
      record.budgetMs = budgetFailure.budgetMs;
      record.failedWorker = budgetFailure.workerLocation;
      if (budgetFailure.workerStarted) {
        record.logs.push(`unconfirmed worker: ${budgetFailure.workerLocation}`);
      }
    }
    if (revoked) record.logs.push("note: timed out; in-flight worker calls were revoked");
    if (record.unconfirmedWorkers?.length)
      record.logs.push(
        `Unconfirmed workers at checkpoint ${record.checkpointId}: ${describeUnconfirmed(record.unconfirmedWorkers)}`,
      );
  } finally {
    if (timer) clearTimeout(timer);
    if (!workflowScope.aborted) workflowScope.cancel("hard", "workflow completed");
    for (const finalize of [...workerFinalizers]) finalize("aborted");
    workflowScope.dispose();
    if (releaseOwnership) {
      // The caller can receive a timeout before all cancelled workers have settled.
      if (runningWorkers.size) void Promise.allSettled([...runningWorkers]).then(releaseOwnership);
      else releaseOwnership();
    }
  }

  return record;
}

function safePreview(value: unknown): string {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (text === undefined) return String(value);
    return text.length > 200 ? `${text.slice(0, 199)}…` : text;
  } catch {
    return String(value);
  }
}

/** Flatten a step result to the single string the model sees as the answer. */
function renderResult(result: StepResult): string {
  const text = collectText(result);
  return text.trim() === "" ? "(no result)" : text;
}
