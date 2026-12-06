import {
  activateSkill,
  activeSkill,
  clearSkillActivation,
  prepareAgentHooks,
  scopedHooks,
} from "../../scoped-execution.js";
// ============================================================
// Task Tool — Sub-agent system for complex multi-step tasks
// ============================================================
// Spawns an independent sub-agent with a configurable tool set and
// isolated context window. Sub-agent types come from the registry
// (src/subagents.ts). Concurrent sub-agents are capped by a semaphore
// so a fan-out of task calls can't exhaust the model's rate limit.
// ============================================================

import { z } from "zod";
import { agentLoop } from "../../agent-loop.js";
import { loadAgentMemoryPrompt } from "../../agent-memory.js";
import { type AgentMcpHandle, prepareAgentMcpServers } from "../../agents/agent-mcp.js";
import { delegationBudgetFromEnv, remainingInvocationBudget } from "../../delegation-budget.js";
import { createModelCaller } from "../../llm-adapter.js";
import { policyDecision } from "../../permission-policy.js";
import {
  recordSidechainReport,
  recordSidechainToolResult,
  recordSidechainToolUse,
} from "../../sidechain-transcript.js";
import { withSubagentCheckpoints } from "../../subagent-checkpoints.js";
import {
  consumeSubagentLoop,
  subagentFinishReason,
  subagentTerminalError,
} from "../../subagent-outcome.js";
import { blockedOutputNotice, scanSubagentOutput } from "../../subagent-output-scan.js";
import {
  claimRun,
  createRun,
  findLegacySubagentRuns,
  getSubagentForkMessages,
  getSubagentResumeMessages,
  isRunActive,
  loadRun,
  loadSubagentRunForResume,
  missingSubagentWorktreeError,
  releaseRun,
  type SubagentRunRecord,
  type SubagentRunStatus,
  subagentWorkerSessionId,
} from "../../subagent-store.js";
import {
  buildSubagentSystemPrompt,
  extractLastAssistantText,
  getCoreToolsForSubagents,
  listSubagentNames,
  listSubagentSelectionHints,
  normalizeSubagentTypeName,
  preloadAgentSkills,
  resolveSubagentTools,
  resolveSubagentType,
  setAgentMemoryLoader,
  subagentModelConfig,
  worktreeRequiredForSubagent,
} from "../../subagents.js";
import {
  deriveSubContext,
  type Message,
  type SubAgentProgress,
  type Tool,
  type ToolResult,
} from "../../types.js";
import { CancellationScope } from "../../utils/cancellation.js";
import { Semaphore } from "../../utils/semaphore.js";
import { createSubAgentApprover } from "../../utils/subagent-security.js";
import {
  createAgentWorktree,
  finishIsolatedWorktree,
  reopenAgentWorktree,
  type WorktreeInfo,
} from "../../worktrees.js";
import { buildTool } from "../registry.js";
import { collectPartialReport } from "./subagent-report.js";

// Register the agent-memory loader once (M35). Done here rather than in
// subagents.ts to keep that module free of a static node:fs dependency.
setAgentMemoryLoader(loadAgentMemoryPrompt);

// --- Constants ---

const SUBAGENT_MAX_TURNS = 10;
const SUBAGENT_COMPACT_THRESHOLD = 50_000;
// Fork nesting cap: a fork inherits the full core tool set (including the Task
// tool itself), so without a limit fork → fork → … would recurse unbounded.
// The main agent (depth 0) may fork once (depth 1); a fork may not fork again.
const MAX_FORK_DEPTH = 1;

// Total sub-agent nesting cap. Official 2.1.202 rejects any spawn at depth
// >= 5 (S8t=5): "Subagent nesting limit reached (depth N of 5)".
const MAX_SUBAGENT_DEPTH = 5;

// Official fork agent definition: maxTurns 200.
const FORK_MAX_TURNS = 200;

// Max sub-agents running at once. A turn can request many `task` calls
// (they're concurrency-safe), so without a cap a wide fan-out would hit
// the provider all at once. Override via TASK_MAX_CONCURRENCY.
const MAX_CONCURRENCY = (() => {
  const raw = Number(process.env.TASK_MAX_CONCURRENCY);
  return Number.isInteger(raw) && raw > 0 ? raw : 3;
})();

// --- Schema ---

const TaskSchema = z.strictObject({
  description: z.string().min(1).describe("A short (3-5 word) description of the task"),
  prompt: z
    .string()
    .min(1)
    .describe("The detailed task for the sub-agent to perform. Be specific."),
  subagent_name: z
    .string()
    .optional()
    .describe(
      `Type of sub-agent to launch. Omit for the default general agent; "fork" FORKS the current ` +
        `agent (inherits conversation context). Available types: ${listSubagentNames().join(", ")}`,
    ),
  resume: z
    .string()
    .optional()
    .describe(
      "Resume a previous sub-agent run by its agent id (shown in the report header and " +
        "metadata). This prompt continues its stored conversation and reuses its original worktree if isolated. " +
        'Not valid with subagent_name "fork".',
    ),
});

// --- Concurrency semaphore ---

// Module-level (session-wide) semaphore over concurrent sub-agent loops.
// The label keeps the historical error strings ("Sub-agent aborted …").
const slots = new Semaphore(MAX_CONCURRENCY, "Sub-agent");

const acquireSlot = (signal?: AbortSignal): Promise<void> => slots.acquire(signal);
const releaseSlot = (): void => slots.release();

// --- Tool ---

// Build the promptDescription dynamically to include current subagent types.
// Rebuilt by cli-tools after disk agents register (and in lean form when the
// description budget is blown — official Y$l swaps whenToUse → whenToUseLean).
export function buildTaskPromptDescription(lean?: boolean): string {
  const hints = listSubagentSelectionHints(lean)
    .map((h) => `  - ${h.name}: ${h.whenToUse}`)
    .join("\n");

  return (
    "Launch a sub-agent to handle complex, multi-step tasks. " +
    "This is the DEFAULT sub-agent tool — reach for it unless you need per-agent " +
    "control (a different model/effort, git worktree isolation, or background " +
    "execution), which only the `Agent` tool provides.\n" +
    "Parameters: description (required, short summary), prompt (required, detailed instructions), " +
    'subagent_name (optional; omit for the default general agent, or "fork" to fork current agent). ' +
    'subagent_name "fork" FORKS the current agent: inherits conversation context and prompt cache, returns final report only. ' +
    "Or pick a typed sub-agent:\n" +
    hints +
    "\n" +
    `Multiple sub-agents run concurrently (max ${MAX_CONCURRENCY}). ` +
    "Only the final report is returned — intermediate tool output is not shown."
  );
}

export const TaskTool: Tool = buildTool({
  name: "task",
  description: "Launch a sub-agent to handle complex, multi-step tasks autonomously",
  promptDescription: buildTaskPromptDescription(),
  schema: TaskSchema,
  isReadOnly: false,
  requiresApproval: false,
  isConcurrencySafe: true,
  timeoutMs: 15 * 60 * 1000,

  call: withSubagentCheckpoints(async (input, context, checkpoints): Promise<ToolResult> => {
    const startTime = Date.now();
    const delegationBudget = delegationBudgetFromEnv();
    // --- Setup sub-agent ---

    const requestedName = input.subagent_name?.trim();

    const canFork = !!context.getParentMessages && !!context.parentSystemPrompt;
    // Official (2.1.202): subagent_type "fork" selects the fork EXPLICITLY
    // (normalization makes "Fork"/"fork_" equivalent).
    const wantsFork = !!requestedName && normalizeSubagentTypeName(requestedName) === "fork";
    if (wantsFork && !canFork) {
      return {
        content: "",
        error: `subagent_name "fork" requires a parent session context, which is not available here.`,
      };
    }
    // 拍板 a = official 2.1.202: omitting the type launches the DEFAULT typed
    // agent (general-purpose), NOT a fork. Forking is explicit-only.
    const isFork = wantsFork && canFork;

    // Guard against unbounded fork recursion (fork → fork → …).
    const depth = context.subagentDepth ?? 0;
    if (depth >= MAX_SUBAGENT_DEPTH) {
      return {
        content: "",
        error:
          `Subagent nesting limit reached (depth ${depth} of ${MAX_SUBAGENT_DEPTH}). ` +
          `Complete this task directly using your tools instead of spawning another agent.`,
      };
    }
    if (isFork && depth >= MAX_FORK_DEPTH) {
      return {
        content: "",
        error:
          `Fork nesting limit reached (depth ${depth}). ` +
          `A forked agent cannot fork again — use a typed sub-agent (subagent_name) instead.`,
      };
    }
    // Official fork availability check includes the deny list (task(fork)
    // removes the fork agent from the selectable set).
    if (
      isFork &&
      policyDecision(context.permissionPolicy, "task", { subagent_type: "fork" }) === "deny"
    ) {
      return {
        content: "",
        error:
          `Agent type 'fork' has been denied by a permissions.deny rule (e.g. task(fork)). ` +
          `Remove the rule or use a typed sub-agent.`,
      };
    }

    // 拍板 #19: resume a previous typed sub-agent run by agent id.
    const resumeId = input.resume?.trim();
    let resumeRecord: SubagentRunRecord | undefined;
    if (resumeId) {
      if (requestedName && normalizeSubagentTypeName(requestedName) === "fork") {
        return { content: "", error: `resume cannot be combined with subagent_name "fork".` };
      }
      resumeRecord = loadSubagentRunForResume(context, resumeId);
      if (!resumeRecord) {
        return {
          content: "",
          error: `No stored sub-agent run "${resumeId}" for this session (see /agents history).`,
        };
      }
      if (isRunActive(context.workspaceRoot, resumeRecord.sessionId, resumeId)) {
        return {
          content: "",
          error: `Sub-agent run "${resumeId}" is still running — wait for it or job_kill it first.`,
        };
      }
      if (
        requestedName &&
        normalizeSubagentTypeName(requestedName) !==
          normalizeSubagentTypeName(resumeRecord.typeName)
      ) {
        return {
          content: "",
          error:
            `Run "${resumeId}" is a "${resumeRecord.typeName}" agent — ` +
            `resume with that type or omit subagent_name.`,
        };
      }
    }

    const subagentName = isFork ? "fork" : resumeRecord?.typeName || requestedName || "general";
    const resolution = isFork ? undefined : resolveSubagentType(subagentName);
    if (resolution?.kind === "ambiguous") {
      return {
        content: "",
        error:
          `Agent type '${subagentName}' is ambiguous — matches ` +
          `${resolution.matches.join(", ")}. Use the exact name: ${resolution.matches.join(" or ")}`,
      };
    }
    if (resolution?.kind === "not-found") {
      // Hide policy-denied types from the suggestion list so the model stops
      // being offered a capability the operator removed (official parity:
      // "Disable specific subagents").
      const allowed = listSubagentNames().filter(
        (n) => policyDecision(context.permissionPolicy, "task", { subagent_type: n }) !== "deny",
      );
      return {
        content: "",
        error: `Unknown subagent type: "${subagentName}". Allowed: ${allowed.join(", ")}`,
      };
    }
    const subagentType = resolution?.kind === "found" ? resolution.type : undefined;
    const configuredWorktree = subagentType?.isolation === "worktree";
    const policyRequiresWorktree = worktreeRequiredForSubagent(subagentType?.name ?? subagentName);
    const useWorktree = configuredWorktree || policyRequiresWorktree;
    const isolationEnforced =
      resumeRecord?.isolationEnforced === true ||
      (!resumeRecord && !configuredWorktree && policyRequiresWorktree);

    let agentMcpHandle: AgentMcpHandle | undefined;
    // 拍板 #19: hoisted so the outer finally (after the try) can persist the
    // terminal record even when an exception unwinds the run.
    let runRecord: SubagentRunRecord | undefined;
    // Only the CLAIMANT persists the terminal record and releases the marker —
    // a parallel call that lost the claim must not write over the winner's
    // record nor free its active marker.
    let runClaimed = false;
    let runStarted = false;
    let runStatus: SubagentRunStatus = "running";
    let runReport: string | undefined;
    let finalMessages: Message[] = [];
    let workerScope: CancellationScope | undefined;
    let finishReason: string | undefined;
    let continuedResponse: string | undefined;
    let errorMessage: string | undefined;
    let terminalProgressReason: string | undefined;
    let progressStarted = false;
    let workerBudgetTimer: ReturnType<typeof setTimeout> | undefined;
    let progressHeartbeat: ReturnType<typeof setInterval> | undefined;
    let budgetExhausted = false;
    let effectiveBudgetMs: number | undefined;
    const emitProgress = (
      phase: SubAgentProgress["phase"],
      detail: Partial<SubAgentProgress> = {},
    ) => {
      try {
        context.onSubAgentProgress?.({
          subagentName,
          phase,
          agentId: runRecord?.agentId,
          resumed: Boolean(resumeRecord),
          elapsedMs: Date.now() - startTime,
          budgetMs: effectiveBudgetMs,
          budgetExhausted,
          isolationEnforced,
          ...detail,
        });
      } catch {
        // Progress observers are diagnostic and cannot strand claims or slots.
      }
    };
    try {
      if (
        subagentType &&
        policyDecision(context.permissionPolicy, "task", { subagent_type: subagentType.name }) ===
          "deny"
      ) {
        return {
          content: "",
          error:
            `Sub-agent type "${subagentType.name}" is denied by permissions.deny ` +
            `(e.g. Task(${subagentType.name})). Remove the rule or pick another type.`,
        };
      }
      if (resumeRecord && !resumeRecord.worktree && useWorktree)
        return { content: "", error: missingSubagentWorktreeError(resumeRecord) };
      if (useWorktree && context.permissionMode === "plan")
        return { content: "", error: "Plan mode: task tool is disabled." };
      if (!context.modelConfig) {
        return {
          content: "",
          error: "Task tool requires modelConfig in context. The CLI must provide this.",
        };
      }
      if (remainingInvocationBudget(delegationBudget) <= 0) {
        const retained = resumeRecord?.worktree;
        return {
          content:
            (retained
              ? `Worktree retained: ${retained.path}\nBranch: ${retained.branch}\n\n`
              : "") +
            (resumeRecord
              ? `(Agent id: ${resumeRecord.agentId} — continue this agent only after more invocation budget is available)`
              : ""),
          error:
            "Sub-agent incomplete: no invocation budget remains; validate the retained worktree or finish in the parent query",
          metadata: {
            durationMs: Date.now() - startTime,
            incomplete: true,
            timedOut: true,
            budgetExhausted: true,
            budgetMs: 0,
            isolationEnforced,
            ...(resumeRecord ? { agentId: resumeRecord.agentId } : {}),
            ...(retained
              ? {
                  worktreePath: retained.path,
                  worktreeBranch: retained.branch,
                  worktreeRetained: true,
                }
              : {}),
          },
        };
      }

      if (!isFork) {
        runRecord =
          resumeRecord ??
          createRun(
            context.workspaceRoot,
            context.sessionId,
            subagentType!.name,
            input.description,
            input.prompt,
          );
        const claim = claimRun(
          context.workspaceRoot,
          runRecord.sessionId,
          runRecord.agentId,
          resumeRecord,
        );
        if (claim !== "claimed") {
          return {
            content: "",
            error:
              claim === "busy"
                ? `Sub-agent run "${runRecord.agentId}" is already running in this session.`
                : `Sub-agent run "${runRecord.agentId}" changed before it could be claimed. Retry with the latest record.`,
          };
        }
        runClaimed = true;
        if (context.toolInvocationId)
          runRecord.toolInvocationIds = [
            ...(runRecord.toolInvocationIds ?? []),
            context.toolInvocationId,
          ];
      }
      let worktree: WorktreeInfo | undefined;
      if (resumeRecord?.worktree !== undefined) {
        try {
          worktree = await reopenAgentWorktree(context.workspaceRoot, resumeRecord.worktree);
        } catch (error) {
          return { content: "", error: `Cannot resume agent worktree: ${String(error)}` };
        }
      } else if (useWorktree) {
        try {
          worktree = await createAgentWorktree(context.workspaceRoot);
        } catch (error) {
          return { content: "", error: String(error) };
        }
      }
      const workspaceRoot = worktree?.path ?? context.workspaceRoot;
      // Unisolated Task historically shares the owner's tools and task state.
      // Preserve that scope on a fresh run, or use the recorded origin on resume.
      const workerSessionId = runRecord
        ? subagentWorkerSessionId(runRecord, true)
        : context.sessionId;
      // Fork seeds the sub-loop with a copy of the parent's history (inherit
      // context) then appends the fork task; a typed sub-agent starts clean —
      // or with the stored conversation when resuming (拍板 #19).
      const seed: Message[] = isFork
        ? getSubagentForkMessages(context.getParentMessages!())
        : getSubagentResumeMessages(resumeRecord);
      const subMessages: Message[] = [
        ...seed,
        { role: "user", content: [{ type: "text", text: input.prompt }] },
      ];
      // Mark the inherited parent history by IDENTITY, not length: autoCompact
      // splices subMessages in place, so an index boundary (seedLen) drifts after
      // compaction and a completed fork reads as "no final report".
      const seedSet = new Set<Message>(seed);
      finalMessages = subMessages; // same reference — the loop mutates in place

      // Publish the continuation before setup can wait on approval or a connection.
      if (runRecord) {
        runRecord.messages = subMessages;
        if (worktree) {
          runRecord.worktree = worktree;
          runRecord.isolationEnforced = isolationEnforced;
        }
        runRecord.workerSessionId = workerSessionId;
        runRecord.status = "running";
        runStarted = true;
        const failed = checkpoints.save(runRecord);
        if (failed) return failed;
      }
      const agentMcp =
        subagentType && !isFork
          ? await prepareAgentMcpServers(subagentType, context, worktree?.path)
          : undefined;
      if (agentMcp?.kind === "error") return { content: "", error: agentMcp.error };
      if (agentMcp?.kind === "ready") agentMcpHandle = agentMcp.handle;
      const agentHooks =
        subagentType && !isFork
          ? await prepareAgentHooks(subagentType, context.askUser, workspaceRoot)
          : {};

      const config = subagentModelConfig(isFork ? undefined : subagentType, context.modelConfig);
      const subCaller = createModelCaller(config);
      // A fork inherits the entire base prompt, including its cacheable prefix.
      // Typed agents use their own instructions and workspace context.
      const subSystemPrompt = isFork
        ? context.parentSystemPrompt!
        : buildSubagentSystemPrompt(
            subagentType!,
            [
              subagentType!.systemPrompt,
              "",
              `Your task: ${input.description}`,
              await preloadAgentSkills(subagentType!, workspaceRoot, context.askUser),
              ...(agentHooks.note ? ["", agentHooks.note] : []),
            ].join("\n"),
            { workspaceRoot },
          );

      // M35: fork a child cancellation scope from the parent's signal so a parent
      // Ctrl+C / abort cascades into this sub-agent's loop. Previously the loop
      // was spawned with no signal, so an aborted parent left sub-agents running.
      const scope = new CancellationScope(context.abortSignal);
      workerScope = scope;

      // --- Run sub-agent loop (under the concurrency cap) ---

      let toolCallCount = 0;
      let partialReport = "";

      let slotAcquired = false;
      // The sub-loop SHARES the parent's sessionId (same workspace, job store,
      // speculation cache) — and agentLoop's finally calls
      // clearSkillActivation(sessionId) unconditionally, which used to wipe the
      // PARENT's active skill policy/hooks/model when any Task sub-agent
      // finished (review finding "Task 子代理共享 sessionId 清掉父技能策略").
      // Snapshot the activation and restore it when the sub-loop exits; a skill
      // the sub-agent itself activated must not leak into the parent either, so
      // restore (not merge) is the correct semantics.
      const parentSkillActivation = activeSkill(context.sessionId);
      try {
        await acquireSlot(context.abortSignal);
        slotAcquired = true;
        const coreTools = await getCoreToolsForSubagents();
        const remainingBudget = remainingInvocationBudget(delegationBudget);
        effectiveBudgetMs = Number.isFinite(remainingBudget)
          ? Math.max(0, Math.floor(remainingBudget))
          : undefined;
        if (remainingBudget <= 0) {
          budgetExhausted = true;
          scope.cancel("hard", "Task time budget exhausted before the first model turn");
        } else if (Number.isFinite(remainingBudget)) {
          workerBudgetTimer = setTimeout(() => {
            budgetExhausted = true;
            scope.cancel("hard", "Task time budget exhausted");
          }, remainingBudget);
        }
        emitProgress("started", { reason: budgetExhausted ? "budget_exhausted" : "running" });
        progressStarted = true;
        if (delegationBudget.progressIntervalMs > 0 && !budgetExhausted) {
          progressHeartbeat = setInterval(() => {
            if (!scope.signal.aborted) emitProgress("progress", { reason: "running" });
          }, delegationBudget.progressIntervalMs);
        }
        // Fork inherits the full core tool set (it IS the current agent); a typed
        // sub-agent is restricted to its declared tools.
        const subagentTools = [
          ...(isFork ? coreTools : resolveSubagentTools(subagentType!, coreTools)),
          ...(agentMcpHandle?.tools ?? []),
        ];

        // P0 Security Fix: Create restricted approver for sub-agent
        // Dangerous tools (bash/write/edit) require parent approval
        const subApprover = createSubAgentApprover(context.askUser, true);

        const loop = agentLoop(subMessages, subagentTools, subCaller, config, {
          systemPrompt: subSystemPrompt,
          // The parent already applied effort. The loop adds the fork's own
          // countdown after the cache boundary for each model request.
          applyEffortInstruction: !isFork,
          maxTurns: isFork ? FORK_MAX_TURNS : (subagentType?.maxTurns ?? SUBAGENT_MAX_TURNS),
          autoCompactThreshold: SUBAGENT_COMPACT_THRESHOLD,
          abortSignal: scope.signal,
          requireToolBatchCheckpoint: runRecord ? true : undefined,
          saveToolBatchProgress: checkpoints.toolBatchWriter(runRecord, scope),
          toolContext: deriveSubContext(context, {
            workspaceRoot,
            sessionId: workerSessionId,
            legacySubagentRuns:
              resumeRecord && findLegacySubagentRuns(context.workspaceRoot, resumeRecord),
            checkpointSessionId: worktree
              ? undefined
              : (context.checkpointSessionId ?? context.sessionId),
            jobScopeKey: runRecord ? `subagent:${runRecord.agentId}` : undefined,
            modelConfig: config,
            // Restricted approver: a sub-agent must not bypass permissions.
            askUser: subApprover,
            // The worker's own scope, so a Ctrl+C in the worker cancels it.
            abortSignal: scope.signal,
            // Thread the nesting depth so a fork-of-a-fork is capped.
            subagentDepth: depth + 1,
            // Own skill-activation scope for typed agents (a fork shares the
            // parent's — see ToolContext.skillScopeId).
            skillScopeId: isFork
              ? context.skillScopeId
              : `task-${subagentName}-${Date.now().toString(36)}-${Math.random()
                  .toString(36)
                  .slice(2, 8)}`,
            hooks: scopedHooks(
              context.hooks,
              isFork ? undefined : agentHooks.hooksConfig,
              context.sessionId,
              workspaceRoot,
            ),
            permissionMode:
              context.permissionMode === "plan"
                ? "plan"
                : subagentType?.permissionMode === "plan" ||
                    subagentType?.permissionMode === "dontAsk"
                  ? subagentType.permissionMode
                  : context.permissionMode,
          }),
          // Also pass restricted askUser at the LoopOptions level
          askUser: subApprover,
        });

        const completion = await consumeSubagentLoop(loop, (event) => {
          switch (event.type) {
            case "tool_use":
              toolCallCount++;
              // 拍板 #22: sidechain audit trail (mode-filtered inside).
              recordSidechainToolUse(
                context.workspaceRoot,
                context.sessionId,
                subagentName,
                event.id,
                event.name,
                event.input,
              );
              emitProgress("tool_use", {
                toolName: event.name,
                input: event.input,
              });
              break;
            case "tool_results":
              for (const r of event.results)
                recordSidechainToolResult(
                  context.workspaceRoot,
                  context.sessionId,
                  subagentName,
                  r.toolName,
                  r.formatted,
                  r.error,
                );
              emitProgress("tool_results", { results: event.results });
              break;
            default:
              // thinking / usage / compacting — silent
              break;
          }
        });
        finishReason = subagentFinishReason(completion);
        continuedResponse = completion.continuedResponse;
        errorMessage = subagentTerminalError(completion);
        if (finishReason === "max_turns" && !scope.signal.aborted) {
          partialReport = await collectPartialReport(
            subMessages,
            subCaller,
            context.modelConfig,
            subSystemPrompt,
            scope.signal,
          );
        }
      } catch (error) {
        errorMessage = (error as Error).message || String(error);
      } finally {
        if (parentSkillActivation) activateSkill(context.sessionId, parentSkillActivation);
        else clearSkillActivation(context.sessionId);
        if (slotAcquired) releaseSlot();
      }
      if (checkpoints.failure) return checkpoints.failure;

      const duration = Date.now() - startTime;
      let worktreeRetained = finishReason !== "end_turn";
      if (worktree && finishReason === "end_turn") {
        // Typed runs remain resumable by agent id, including clean report-only
        // runs. Only an ephemeral fork may discard its empty worktree.
        worktreeRetained = runRecord ? true : !(await finishIsolatedWorktree(worktree));
      }
      const worktreeMetadata = worktree
        ? {
            worktreePath: worktree.path,
            worktreeBranch: worktree.branch,
            worktreeRetained,
            isolationEnforced,
          }
        : {};
      const worktreeNotice =
        worktree && worktreeMetadata.worktreeRetained
          ? `\n\nWorktree retained: ${worktree.path}\nBranch: ${worktree.branch}${isolationEnforced ? "\nIsolation enforced by delegation policy." : ""}`
          : "";
      const incompleteRecovery = () => {
        if (!runRecord) return { notice: "" };
        const saved = loadRun(context.workspaceRoot, runRecord.sessionId, runRecord.agentId);
        if (!saved)
          return {
            notice:
              "\n\nNo readable Task checkpoint is available. Inspect the workspace before retrying.",
          };
        return {
          notice:
            `\n\nAgent id: ${saved.agentId} (resume in this session with Task or Agent using resume:"${saved.agentId}").` +
            " Inspect any unconfirmed tool outcomes before repeating those calls.",
          agentId: saved.agentId,
        };
      };
      // 拍板 #22: the final report line is recorded in BOTH sidechain modes
      // ("audit" detail + "report" 仅最终报告回流).
      const own = subMessages.filter((m) => !seedSet.has(m));
      const output = extractLastAssistantText(own, continuedResponse);
      // 拍板 #19: terminal status for the run record (persisted in finally).
      if (
        context.abortSignal?.aborted ||
        scope.signal.aborted ||
        budgetExhausted ||
        finishReason?.startsWith("aborted") ||
        errorMessage === "AbortError"
      ) {
        runStatus = "interrupted";
        runReport = output || errorMessage;
      } else if (finishReason === "end_turn" && output) {
        runStatus = "completed";
        runReport = output;
      } else {
        runStatus = "error";
        runReport = output || errorMessage;
      }
      if (output || errorMessage) {
        recordSidechainReport(
          context.workspaceRoot,
          context.sessionId,
          subagentName,
          output || `ERROR: ${errorMessage}`,
          duration,
          toolCallCount,
        );
      }

      if (
        finishReason === "max_turns" &&
        !context.abortSignal?.aborted &&
        !scope.signal.aborted &&
        !budgetExhausted
      ) {
        // The bounded handoff call can come back empty (timeout, refusal, or the
        // model tried a tool); the sub-agent's own final text is the next-best
        // report. Either way the result stays labeled incomplete.
        const report = partialReport || output;
        if (report) {
          terminalProgressReason = "max_turns";
          const { notice, ...recoveryMetadata } = incompleteRecovery();
          return {
            content: `[Sub-agent "${subagentName}" partial report — turn budget reached; task incomplete]\n${report}${worktreeNotice}${notice}`,
            metadata: {
              durationMs: duration,
              linesRead: toolCallCount,
              incomplete: true,
              ...worktreeMetadata,
              ...recoveryMetadata,
            },
          };
        }
      }

      if (finishReason !== "end_turn" || !output || scope.signal.aborted || budgetExhausted) {
        const incompleteReason = budgetExhausted
          ? `time budget exhausted${effectiveBudgetMs !== undefined ? ` after ${effectiveBudgetMs} ms` : ""}`
          : scope.signal.aborted
            ? "aborted"
            : errorMessage || finishReason || "no terminal event";
        terminalProgressReason = budgetExhausted
          ? "budget_exhausted"
          : scope.signal.aborted
            ? "aborted"
            : (finishReason ?? "model_error");
        runReport = output || incompleteReason;
        const { notice, ...recoveryMetadata } = incompleteRecovery();
        return {
          content:
            (output ? `Partial output (not a completed report):\n${output}` : "") +
            worktreeNotice +
            notice,
          error: `${isFork ? "Fork" : "Sub-agent"} incomplete: ${incompleteReason}${!output ? "; no final report" : ""}`,
          metadata: {
            durationMs: duration,
            incomplete: true,
            ...(budgetExhausted
              ? {
                  timedOut: true,
                  budgetExhausted: true,
                  budgetMs: effectiveBudgetMs,
                }
              : {}),
            ...worktreeMetadata,
            ...recoveryMetadata,
          },
        };
      }

      const header = [
        isFork ? `[Fork of current agent completed]` : `[Sub-agent "${subagentName}" completed]`,
        `Task: ${input.description}`,
        ...(runRecord
          ? [
              `Agent id: ${runRecord.agentId} (resume: task/agent with resume:"${runRecord.agentId}")`,
            ]
          : []),
        `Tool calls: ${toolCallCount}`,
        `Duration: ${(duration / 1000).toFixed(1)}s`,
        ``,
        `--- Findings ---`,
        ``,
      ].join("\n");

      // Subagent output scanning (official 2.1.202 parity, 拍板 d=A): run the
      // report through a prompt-injection classifier before handing it back.
      // Fail-open: an unavailable classifier never blocks a legitimate report.
      const scan = await scanSubagentOutput(output, config, scope.signal);
      if (context.abortSignal?.aborted || scope.signal.aborted || budgetExhausted) {
        const reason = budgetExhausted
          ? `time budget exhausted${effectiveBudgetMs !== undefined ? ` after ${effectiveBudgetMs} ms` : ""}`
          : "aborted during output processing";
        terminalProgressReason = budgetExhausted ? "budget_exhausted" : "aborted";
        runStatus = "interrupted";
        runReport = output || reason;
        const { notice, ...recoveryMetadata } = incompleteRecovery();
        return {
          content:
            (output ? `Partial output (not a completed report):\n${output}` : "") +
            worktreeNotice +
            notice,
          error: `Sub-agent incomplete: ${reason}`,
          metadata: {
            durationMs: duration,
            incomplete: true,
            ...(budgetExhausted
              ? {
                  timedOut: true,
                  budgetExhausted: true,
                  budgetMs: effectiveBudgetMs,
                }
              : {}),
            ...worktreeMetadata,
            ...recoveryMetadata,
          },
        };
      }
      if (scan.blocked) {
        terminalProgressReason = "end_turn";
        return {
          content: header + blockedOutputNotice(subagentName) + worktreeNotice,
          truncated: false,
          metadata: {
            durationMs: duration,
            linesRead: toolCallCount,
            outputScan: "blocked",
            ...worktreeMetadata,
          },
        };
      }

      terminalProgressReason = "end_turn";
      return {
        content: header + output + worktreeNotice,
        truncated: false,
        metadata: {
          durationMs: duration,
          linesRead: toolCallCount,
          outputScan: scan.status,
          ...worktreeMetadata,
          ...(runRecord ? { agentId: runRecord.agentId } : {}),
        },
      };
    } finally {
      if (workerBudgetTimer) clearTimeout(workerBudgetTimer);
      if (progressHeartbeat) clearInterval(progressHeartbeat);
      workerScope?.dispose();
      // 拍板 #19: persist the terminal record (terminal status set above; an
      // exception path leaves "interrupted") and release the active marker.
      if (runRecord && runClaimed) {
        // An exception path never set a terminal status — that IS an
        // interruption (abort/crash), not a successful or failed run.
        if (runStarted) {
          runRecord.status = runStatus === "running" ? "interrupted" : runStatus;
          runRecord.report = runReport;
          runRecord.messages = finalMessages;
          checkpoints.save(runRecord);
        }
      }
      // 拍板 #14-B: agent-scoped MCP connections live exactly one run.
      try {
        await agentMcpHandle?.close();
      } finally {
        if (runRecord && runClaimed)
          releaseRun(context.workspaceRoot, runRecord.sessionId, runRecord.agentId);
        if (progressStarted) {
          const reason =
            (checkpoints.failure ? "error" : terminalProgressReason) ??
            (budgetExhausted
              ? "budget_exhausted"
              : context.abortSignal?.aborted || workerScope?.signal.aborted
                ? "aborted"
                : (finishReason ?? "model_error"));
          emitProgress("done", { reason });
        }
      }
    }
  }),

  formatResult: (result) =>
    result.error
      ? `Error: ${result.error}${result.content ? `\n${result.content}` : ""}`
      : result.content,

  async checkPermissions(_input, context) {
    // Plan mode: never spawn sub-agents (they run their own loop).
    if (context.permissionMode === "plan") {
      return {
        allowed: false,
        reason: "Plan mode: task tool is disabled.",
      };
    }
    return { allowed: true };
  },
});
