import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { prepareAgentHooks, scopedHooks } from "./scoped-execution.js";
// ============================================================
// Team — stateful multi-agent collaboration (M10)
// ============================================================
// Where the Task tool spawns a one-shot, throwaway sub-agent, a Team is a
// set of NAMED agents that persist across messages: each keeps its own
// conversation history and status, so the main agent can create a team once
// and then send follow-up messages to specific members (point-to-point
// orchestration). State is keyed by sessionId so concurrent sessions stay
// isolated (same pattern as read-tracker / change-tracker).
//
// Agents reuse the sub-agent registry (src/subagents.ts) for their role's
// tool set and system prompt. Running an agent's turn reuses agentLoop, which
// mutates the agent's messages array in place — so history accumulates
// naturally across send_message calls.
// ============================================================

import { agentLoop, WORKER_COMPACT_THRESHOLD } from "./agent-loop.js";
import {
  delegationBudgetFromEnv,
  remainingInvocationBudget,
  SHARED_AGENT_LIMIT,
  WorkerBudget,
} from "./delegation-budget.js";
import { createModelCaller } from "./llm-adapter.js";
import { withModelUsage } from "./model-cost.js";
import {
  consumeSubagentLoop,
  subagentFinishReason,
  subagentTerminalError,
} from "./subagent-outcome.js";
import {
  buildSubagentSystemPrompt,
  extractLastAssistantText,
  getCoreToolsForSubagents,
  getSubagentType,
  preloadAgentSkills,
  resolveSubagentTools,
  subagentModelConfig,
} from "./subagents.js";
import { pushTaskNotification } from "./tools/notifications.js";
import {
  type AskUserFn,
  deriveSubContext,
  type Message,
  type ModelConfig,
  type PermissionMode,
  type SubAgentProgress,
  type ToolContext,
} from "./types.js";
import { CancellationScope } from "./utils/cancellation.js";
import { Semaphore } from "./utils/semaphore.js";
import { createSubAgentApprover } from "./utils/subagent-security.js";

const AGENT_MAX_TURNS = 10;

// Max team agents running a turn at once. The Task and Agent tools each cap
// their own fan-out; team had no cap, so N `send_message` calls in one turn
// opened N concurrent agentLoops straight at the provider. Deliberately a
// SEPARATE semaphore from Task's/Agent's so a mixed fan-out doesn't starve
// either kind — same reasoning as agent.ts. Override via TEAM_MAX_CONCURRENCY.
const MAX_CONCURRENCY = (() => {
  const raw = Number(process.env.TEAM_MAX_CONCURRENCY);
  return Number.isInteger(raw) && raw > 0 ? raw : 3;
})();

const teamSlots = new Semaphore(MAX_CONCURRENCY, "Team agent");

export type AgentStatus = "idle" | "running" | "done" | "error" | "stopped";

export interface TeamAgent {
  id: string;
  /** Distinguishes a new member from a previously deleted member with the same name. */
  instanceId?: string;
  role: string;
  messages: Message[];
  status: AgentStatus;
  lastOutput: string;
  toolCalls: number;
  error?: string;
  createdAt: number;
  updatedAt: number;
  /** Cancellation scope set while running so task_stop can abort it (M35). */
  scope?: CancellationScope;
}

/** Context the team runner needs (threaded from the calling tool's ToolContext). */
export interface TeamRunContext {
  modelConfig: ModelConfig;
  agentBudget?: WorkerBudget;
  workspaceRoot: string;
  sessionId: string;
  permissionMode: PermissionMode;
  permissionPolicy?: ToolContext["permissionPolicy"];
  onProgress?: (event: SubAgentProgress) => void;
  /**
   * Parent loop's interactive approver, forwarded into each agent's sub-loop so
   * a team agent's destructive tool calls (bash/write/edit) prompt the user
   * instead of being auto-approved. Absent in tests.
   */
  askUser?: AskUserFn;
  /**
   * Parent loop's cancellation signal (M35, kernel §9). When present, each
   * agent's run is forked from it, so a parent Ctrl+C / abort cascades into the
   * team agent's loop. Absent → the agent's own controller is the root (current
   * behavior: only task_stop can abort it).
   */
  parentSignal?: AbortSignal;
  /**
   * Push the turn's result as a background completion notification (M41) so a
   * fire-and-forget send_message (background:true) reaches the main loop
   * without task_get polling. Synchronous callers leave this off — they
   * already receive the return value.
   */
  notifyResults?: boolean;
  hooks?: import("./types.js").HookRunner;
}

// sessionId -> (agentId -> agent)
const teams = new Map<string, Map<string, TeamAgent>>();
type StoredTeamMember = Omit<TeamAgent, "scope">;
interface TeamTurnStorage {
  begin(
    member: TeamAgent,
    input: Message,
  ): {
    member: StoredTeamMember;
    checkpoint(messages: Message[]): void;
    checkpointTerminal(): void;
    watchStop(stop: () => void): () => void;
    finish(): void;
  };
  heldElsewhere(agentId: string): boolean;
  requestStop(member: TeamAgent): boolean;
  inspect(member: TeamAgent): StoredTeamMember | undefined;
}
const teamTurnStorage = new Map<string, TeamTurnStorage>();
const activeTurns = new WeakSet<TeamAgent>();

export function bindTeamTurnStorage(sessionId: string, storage?: TeamTurnStorage): void {
  if (storage) teamTurnStorage.set(sessionId, storage);
  else teamTurnStorage.delete(sessionId);
}

export function teamTurnHeldElsewhere(sessionId: string, agentId: string): boolean {
  return teamTurnStorage.get(sessionId)?.heldElsewhere(normalizeId(agentId)) ?? false;
}

export function requestRemoteTeamStop(sessionId: string, agentId: string): boolean {
  const agent = getAgent(sessionId, agentId);
  return agent ? (teamTurnStorage.get(sessionId)?.requestStop(agent) ?? false) : false;
}

export function inspectTeamAgent(sessionId: string, agentId: string): StoredTeamMember | undefined {
  const agent = getAgent(sessionId, agentId);
  if (!agent || activeTurns.has(agent)) return agent;
  const latest = teamTurnStorage.get(sessionId)?.inspect(agent);
  return latest && latest.updatedAt >= agent.updatedAt ? latest : agent;
}

export function readTeamMember(value: unknown): StoredTeamMember | undefined {
  if (!value || typeof value !== "object") return;
  const entry = value as Partial<TeamAgent>;
  if (
    typeof entry.id !== "string" ||
    typeof entry.role !== "string" ||
    !Array.isArray(entry.messages)
  )
    return;
  const interrupted = entry.status === "running";
  return {
    id: entry.id,
    instanceId: typeof entry.instanceId === "string" ? entry.instanceId : undefined,
    role: entry.role,
    messages: entry.messages.filter(
      (message) => message && ["user", "assistant", "system", "tool"].includes(message.role),
    ),
    status: interrupted
      ? "stopped"
      : entry.status === "done" || entry.status === "error" || entry.status === "stopped"
        ? entry.status
        : "idle",
    lastOutput: entry.lastOutput ?? "",
    toolCalls: entry.toolCalls ?? 0,
    createdAt: entry.createdAt ?? 0,
    updatedAt: entry.updatedAt ?? Date.now(),
    error: interrupted
      ? "The saved Team turn was interrupted or is held by another process. Send a follow-up when the member is available."
      : entry.error,
  };
}

export function restoreTeam(sessionId: string, values: unknown[]): void {
  const members = bucket(sessionId);
  for (const value of values) {
    const entry = readTeamMember(value);
    if (!entry) continue;
    // Review fix ("同进程 /resume 覆盖仍在运行的 team agent"): the snapshot
    // was serialized when the session was switched away, but in THIS process
    // the agent's loop may still be running (holding its cancellation scope).
    // Replacing it with a scope-less "stopped" copy orphans the live loop —
    // keep the live entry instead.
    const live = members.get(entry.id);
    if (live && (activeTurns.has(live) || (live.status === "running" && live.scope))) continue;
    members.set(entry.id, entry);
  }
}

function bucket(sessionId: string): Map<string, TeamAgent> {
  let m = teams.get(sessionId);
  if (!m) {
    m = new Map();
    teams.set(sessionId, m);
  }
  return m;
}

/** Sanitize a requested agent name into a stable id. */
function normalizeId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export interface CreateSpec {
  role: string;
  name?: string;
}

export interface CreateResult {
  created: Array<{ id: string; role: string }>;
  errors: string[];
}

/** Create one or more named agents in the session's team. */
export function createAgents(sessionId: string, specs: CreateSpec[]): CreateResult {
  const m = bucket(sessionId);
  const created: Array<{ id: string; role: string }> = [];
  const errors: string[] = [];
  let counter = m.size;

  for (const spec of specs) {
    const role = spec.role?.trim();
    if (!role || !getSubagentType(role)) {
      errors.push(`Unknown role "${spec.role}"`);
      continue;
    }
    let id = spec.name ? normalizeId(spec.name) : `${role}-${++counter}`;
    if (!id) id = `agent-${++counter}`;
    if (m.has(id)) {
      errors.push(`Agent id "${id}" already exists`);
      continue;
    }
    const now = Date.now();
    m.set(id, {
      id,
      instanceId: randomUUID(),
      role,
      messages: [],
      status: "idle",
      lastOutput: "",
      toolCalls: 0,
      createdAt: now,
      updatedAt: now,
    });
    created.push({ id, role });
  }
  return { created, errors };
}

export function getAgent(sessionId: string, id: string): TeamAgent | undefined {
  return teams.get(sessionId)?.get(normalizeId(id));
}

export function listAgents(sessionId: string): TeamAgent[] {
  return Array.from(teams.get(sessionId)?.values() ?? []);
}

export function stopAgent(sessionId: string, id: string): boolean {
  const agent = getAgent(sessionId, id);
  if (!agent) return false;
  if (agent.status === "running" && agent.scope) {
    agent.scope.cancel("hard", "stopped by task_stop");
  }
  agent.status = "stopped";
  agent.updatedAt = Date.now();
  return true;
}

/**
 * Remove an agent from the team (M35). If it is running, its scope is cancelled
 * first so the in-flight loop stops, then the entry is deleted along with its
 * accumulated history. Returns false when no such agent exists.
 */
export function deleteAgent(sessionId: string, id: string): boolean {
  const m = teams.get(sessionId);
  const agent = m?.get(normalizeId(id));
  if (!m || !agent) return false;
  if (agent.status === "running" && agent.scope) {
    agent.scope.cancel("hard", "deleted by team_delete");
  }
  return m.delete(normalizeId(id));
}

/** Test/util. */
export function resetTeams(): void {
  teams.clear();
  teamTurnStorage.clear();
  // The semaphore is a module singleton, so a test whose turn was aborted
  // mid-flight (or that deliberately over-subscribes) would otherwise leak
  // slots into the next case and make later ones hang on acquire().
  teamSlots.reset();
}

/** Current team concurrency cap (exported for tests and /status). */
export function teamConcurrencyLimit(): number {
  return MAX_CONCURRENCY;
}

// Core tools for team-agent resolution come from the subagents registry (CLI
// injects them at startup, 16.9), breaking the old tools.ts → tools-team.ts →
// team.ts → tools.ts cycle that was patched with a lazy dynamic import.

export interface TurnResult {
  output: string;
  toolCalls: number;
  error?: string;
  timedOut?: boolean;
  budgetExhausted?: boolean;
  budgetMs?: number;
}

/**
 * Send `message` to an agent and run one turn of its loop. The agent's own
 * message history accumulates in place (agentLoop pushes assistant/tool
 * messages), so subsequent calls continue the same conversation.
 */
export function startAgentTurn(
  ctx: TeamRunContext,
  agentId: string,
  message: string,
): TurnResult | Promise<TurnResult> {
  const startTime = Date.now();
  const delegationBudget = delegationBudgetFromEnv();
  const agent = getAgent(ctx.sessionId, agentId);
  if (!agent) {
    return { output: "", toolCalls: 0, error: `No agent "${agentId}" in this team` };
  }
  if (agent.status === "running" || activeTurns.has(agent)) {
    return { output: "", toolCalls: 0, error: `Agent "${agentId}" is busy (running).` };
  }
  const role = getSubagentType(agent.role);
  if (!role) {
    return { output: "", toolCalls: 0, error: `Agent role "${agent.role}" no longer registered` };
  }
  if (ctx.agentBudget?.exhausted) {
    return { output: "", toolCalls: 0, error: SHARED_AGENT_LIMIT, budgetExhausted: true };
  }
  if (remainingInvocationBudget(delegationBudget) <= 0) {
    return {
      output: "",
      toolCalls: 0,
      error: "no invocation budget remains; send a follow-up after more budget is available",
      timedOut: true,
      budgetExhausted: true,
      budgetMs: 0,
    };
  }

  const input: Message = { role: "user", content: [{ type: "text", text: message }] };
  let started: ReturnType<TeamTurnStorage["begin"]> | undefined;
  try {
    started = teamTurnStorage.get(ctx.sessionId)?.begin(agent, input);
  } catch (error) {
    return {
      output: "",
      toolCalls: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (started) Object.assign(agent, started.member);
  activeTurns.add(agent);
  return runStartedTurn(ctx, agent, role, input, startTime, delegationBudget, started)
    .catch((error): TurnResult => {
      agent.status = "error";
      agent.error = error instanceof Error ? error.message : String(error);
      return { output: "", toolCalls: 0, error: agent.error };
    })
    .then((result) => {
      try {
        started?.finish();
      } catch (error) {
        result = {
          ...result,
          error: `Team turn save failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (ctx.notifyResults) {
        pushTaskNotification(ctx.sessionId, {
          id: `team-${agent.id}`,
          kind: "team",
          status: result.error ? "error" : "done",
          summary: `team agent ${agent.id} ${result.error ? "incomplete" : "completed"}`,
          outputTail: (result.error || result.output).slice(-500) || undefined,
        });
      }
      return result;
    })
    .finally(() => activeTurns.delete(agent));
}

export async function runAgentTurn(
  ctx: TeamRunContext,
  agentId: string,
  message: string,
): Promise<TurnResult> {
  return startAgentTurn(ctx, agentId, message);
}

function cancellableApproval(approve: AskUserFn, signal: AbortSignal): AskUserFn {
  return async (tool, input, riskHint, requestContext) => {
    const stopped = new Error("Team turn stopped before approval was completed");
    if (signal.aborted) throw stopped;
    let unsubscribe: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      const listener = addAbortListener(signal, () => reject(stopped));
      unsubscribe = () => listener[Symbol.dispose]();
    });
    try {
      const decision = Promise.resolve().then(() => {
        if (signal.aborted) throw stopped;
        return approve(tool, input, riskHint, {
          source: "tool",
          ...requestContext,
          signal,
        });
      });
      return await Promise.race([cancelled, decision]);
    } finally {
      unsubscribe?.();
    }
  };
}

async function runStartedTurn(
  ctx: TeamRunContext,
  agent: TeamAgent,
  role: NonNullable<ReturnType<typeof getSubagentType>>,
  input: Message,
  startTime: number,
  delegationBudget: ReturnType<typeof delegationBudgetFromEnv>,
  storedTurn?: ReturnType<TeamTurnStorage["begin"]>,
): Promise<TurnResult> {
  const inherited = new Set(agent.messages);
  const agentBudget = ctx.agentBudget ?? new WorkerBudget();
  let sharedLimit = false;
  let budgetExhausted = false;
  let effectiveBudgetMs: number | undefined;
  let workerBudgetTimer: ReturnType<typeof setTimeout> | undefined;
  let progressHeartbeat: ReturnType<typeof setInterval> | undefined;
  let progressStarted = false;
  let terminalProgressReason: string | undefined;
  let continuedResponse: string | undefined;
  let checkpointError: string | undefined;
  const emitProgress = (
    phase: SubAgentProgress["phase"],
    detail: Partial<SubAgentProgress> = {},
  ) => {
    try {
      ctx.onProgress?.({
        subagentName: agent.id,
        phase,
        agentId: agent.id,
        resumed: inherited.size > 0,
        elapsedMs: Date.now() - startTime,
        budgetMs: effectiveBudgetMs,
        budgetExhausted,
        isolationEnforced: false,
        ...detail,
      });
    } catch {
      // Progress observers are diagnostic and cannot strand team slots/scopes.
    }
  };
  agent.messages.push(input);
  agent.status = "running";
  agent.updatedAt = Date.now();
  // M35: fork the agent's scope from the parent signal so a parent abort
  // cascades; task_stop still cancels this scope directly.
  const scope = new CancellationScope(ctx.parentSignal);
  agent.scope = scope;
  const stopWatching = storedTurn?.watchStop(() => {
    agent.status = "stopped";
    scope.cancel("hard", "stopped by task_stop in another process");
  });

  // Bound the fan-out. Acquired AFTER the scope exists so a queued turn still
  // aborts cleanly (Ctrl+C / task_stop while waiting for a slot), and released
  // in the finally below so an early throw can never strand a slot.
  let slotHeld = false;
  try {
    await teamSlots.acquire(scope.signal);
    slotHeld = true;
  } catch (e) {
    stopWatching?.();
    scope.dispose();
    agent.scope = undefined;
    agent.status = "stopped";
    agent.updatedAt = Date.now();
    // The turn never ran — retract the queued user message so the history
    // isn't left holding an unanswered message the model would see (and
    // treat as acknowledged) on the next send_message. Safe to pop: the
    // busy guard rejects concurrent turns, so ours is the last entry.
    agent.messages.pop();
    return {
      output: "",
      toolCalls: 0,
      error: e instanceof Error ? e.message : String(e),
    };
  }

  let toolCalls = 0;
  let error: string | undefined;

  try {
    const config = subagentModelConfig(role, ctx.modelConfig);
    const caller = agentBudget.guard(withModelUsage(createModelCaller(config)), () => {
      sharedLimit = true;
      budgetExhausted = true;
    });
    const askUser = ctx.askUser && cancellableApproval(ctx.askUser, scope.signal);
    // Trust-gate the role's declared hooks (review fix: project agent hooks
    // registered with no gate); untrusted+unapproved hooks are dropped with a
    // note in the prompt instead of running repo shell silently.
    const roleHooks = await prepareAgentHooks(role, askUser, ctx.workspaceRoot);
    const systemPrompt = buildSubagentSystemPrompt(
      role,
      [
        role.systemPrompt,
        "",
        `You are team member "${agent.id}" (role: ${agent.role}).`,
        await preloadAgentSkills(role, ctx.workspaceRoot, askUser),
        ...(roleHooks.note ? ["", roleHooks.note] : []),
      ].join("\n"),
      { workspaceRoot: ctx.workspaceRoot },
    );
    const coreTools = await getCoreToolsForSubagents();
    const tools = resolveSubagentTools(role, coreTools);
    const remainingBudget = remainingInvocationBudget(delegationBudget);
    effectiveBudgetMs = Number.isFinite(remainingBudget)
      ? Math.max(0, Math.floor(remainingBudget))
      : undefined;
    if (remainingBudget <= 0) {
      budgetExhausted = true;
      scope.cancel("hard", "Team agent time budget exhausted before the first model turn");
    } else if (Number.isFinite(remainingBudget)) {
      workerBudgetTimer = setTimeout(() => {
        budgetExhausted = true;
        scope.cancel("hard", "Team agent time budget exhausted");
      }, remainingBudget);
    }
    emitProgress("started", { reason: budgetExhausted ? "budget_exhausted" : "running" });
    progressStarted = true;
    if (delegationBudget.progressIntervalMs > 0 && !budgetExhausted) {
      progressHeartbeat = setInterval(() => {
        if (!scope.signal.aborted) emitProgress("progress", { reason: "running" });
      }, delegationBudget.progressIntervalMs);
    }

    // P0 Security Fix: Use restricted approver to prevent sub-agents
    // from bypassing permissions on dangerous tools (bash/write/edit)
    const subApprover = createSubAgentApprover(askUser, true);

    const loop = agentLoop(agent.messages, tools, caller, config, {
      systemPrompt,
      maxTurns: role.maxTurns ?? AGENT_MAX_TURNS,
      autoCompactThreshold: WORKER_COMPACT_THRESHOLD,
      abortSignal: scope.signal,
      saveToolBatchProgress:
        storedTurn &&
        (async (messages) => {
          try {
            storedTurn.checkpoint(messages);
          } catch (error) {
            checkpointError = `Team tool checkpoint failed: ${error instanceof Error ? error.message : String(error)}`;
            scope.cancel("hard", checkpointError);
            throw error;
          }
        }),
      toolContext: deriveSubContext(
        { ...ctx, agentBudget },
        {
          jobScopeKey: `team:${agent.id}`,
          modelConfig: config,
          askUser: subApprover,
          abortSignal: scope.signal,
          hooks: scopedHooks(ctx.hooks, roleHooks.hooksConfig, ctx.sessionId, ctx.workspaceRoot),
          // Own skill-activation scope: sibling team members must not see each
          // other's activated skills (see ToolContext.skillScopeId).
          skillScopeId: `team-${agent.id}-${Date.now().toString(36)}`,
          permissionMode:
            ctx.permissionMode === "plan"
              ? "plan"
              : role.permissionMode === "plan" || role.permissionMode === "dontAsk"
                ? role.permissionMode
                : ctx.permissionMode,
        },
      ),
      // Also pass restricted askUser at the LoopOptions level
      askUser: subApprover,
    });

    const completion = await consumeSubagentLoop(loop, (event) => {
      switch (event.type) {
        case "tool_use":
          toolCalls++;
          emitProgress("tool_use", {
            toolName: event.name,
            input: event.input,
          });
          break;
        case "tool_results":
          emitProgress("tool_results", { results: event.results });
          break;
        case "done":
          break;
      }
    });
    terminalProgressReason = subagentFinishReason(completion);
    continuedResponse = completion.continuedResponse;
    error = subagentTerminalError(completion);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    stopWatching?.();
    if (workerBudgetTimer) clearTimeout(workerBudgetTimer);
    if (progressHeartbeat) clearInterval(progressHeartbeat);
    if (slotHeld) {
      teamSlots.release();
      slotHeld = false;
    }
    scope.dispose();
    agent.scope = undefined;
  }

  // Context protection (kernel §4): the agent's output is ONLY its final
  // assistant text, not its accumulated turn-by-turn narration. agentLoop
  // mutated agent.messages in place, so the last assistant text lives there.
  const output = extractLastAssistantText(
    agent.messages.filter((entry) => !inherited.has(entry)),
    continuedResponse,
  );
  if (checkpointError) {
    error = checkpointError;
  } else if (sharedLimit) {
    error = SHARED_AGENT_LIMIT;
  } else if (budgetExhausted) {
    error = `time budget exhausted${effectiveBudgetMs !== undefined ? ` after ${effectiveBudgetMs} ms` : ""}; send a follow-up to continue`;
  } else if (scope.signal.aborted && !error) {
    error = "aborted";
  }
  if (!error && !output) error = "no final report";
  agent.toolCalls += toolCalls;
  agent.lastOutput = output;
  agent.updatedAt = Date.now();
  // A stop or local budget interruption wins over done and remains resumable.
  if (budgetExhausted) {
    agent.status = "stopped";
  } else if ((agent.status as AgentStatus) !== "stopped") {
    agent.status = error ? "error" : "done";
  }
  agent.error = error;
  terminalProgressReason = budgetExhausted
    ? "budget_exhausted"
    : scope.signal.aborted
      ? "aborted"
      : (terminalProgressReason ?? "model_error");

  if (agent.status === "done" && ctx.hooks?.runEvent) {
    // A crash during the hook must leave the completed report recoverable.
    try {
      storedTurn?.checkpointTerminal();
    } catch (failure) {
      error = `Team turn save failed: ${failure instanceof Error ? failure.message : String(failure)}`;
    }
    if (!error) {
      try {
        await ctx.hooks.runEvent("TeammateIdle", {
          session_id: ctx.sessionId,
          teammate_id: agent.id,
          status: agent.status,
        });
      } catch {
        // A hook failure does not change the worker's completed result.
      }
    }
  }

  if (progressStarted) emitProgress("done", { reason: terminalProgressReason });
  return {
    output,
    toolCalls,
    error,
    ...(budgetExhausted
      ? {
          ...(!sharedLimit && { timedOut: true, budgetMs: effectiveBudgetMs }),
          budgetExhausted: true,
        }
      : {}),
  };
}
