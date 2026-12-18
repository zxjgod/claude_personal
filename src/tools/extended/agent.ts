import { prepareAgentHooks, scopedHooks } from "../../scoped-execution.js";
// ============================================================
// Agent Tool ??Enhanced sub-agent spawning with full API compatibility
// ============================================================
// Provides the official Claude Code "Agent" tool API as an enhanced wrapper
// around the existing Task tool, with added support for isolation modes,
// effort levels, and schema-based structured output.
// ============================================================

import { z } from "zod";
import { agentLoop } from "../../agent-loop.js";
import { loadAgentMemoryPrompt } from "../../agent-memory.js";
import { type AgentMcpHandle, prepareAgentMcpServers } from "../../agents/agent-mcp.js";
import {
  delegationBudgetFromEnv,
  remainingInvocationBudget,
  SHARED_AGENT_LIMIT,
  WorkerBudget,
} from "../../delegation-budget.js";
import { createModelCaller } from "../../llm-adapter.js";
import { withModelUsage } from "../../model-cost.js";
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
  backgroundTasksDisabled,
  scheduleSubagent,
  subagentDepthLimit,
} from "../../subagent-scheduler.js";
import {
  claimRun,
  createRun,
  findLegacySubagentRuns,
  getSubagentForkMessages,
  getSubagentResumeMessages,
  isRunActive,
  listRuns,
  loadSubagentRunForResume,
  matchesSubagentOwner,
  missingSubagentWorktreeError,
  newAgentId,
  releaseRun,
  type SubagentRunRecord,
  subagentWorkerSessionId,
} from "../../subagent-store.js";
import {
  allowedSubagentTypes,
  buildSubagentSystemPrompt,
  delegatedTools,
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
  subagentTypeAllowed,
  worktreeRequiredForSubagent,
} from "../../subagents.js";
import { DYNAMIC_BOUNDARY, renderSystemPrompt } from "../../system-prompt.js";
import { addSubagentUsage } from "../../token-estimator.js";
import {
  deriveSubContext,
  type Message,
  type ModelCaller,
  type PermissionMode,
  type SubAgentProgress,
  type SubagentUsage,
  type Tool,
  type ToolContext,
} from "../../types.js";
import { CancellationScope } from "../../utils/cancellation.js";
import { createSubAgentApprover } from "../../utils/subagent-security.js";
import {
  createAgentWorktree,
  finishIsolatedWorktree,
  reopenAgentWorktree,
  type WorktreeInfo,
} from "../../worktrees.js";
import { createContextJob, type Job, settleJob } from "../job-store.js";
import { formatTaskNotification, type TaskNotificationInput } from "../notifications.js";
import { buildTool } from "../registry.js";
import { collectPartialReport } from "./subagent-report.js";

setAgentMemoryLoader(loadAgentMemoryPrompt);

// ============================================================
// Guards ??fork depth + concurrency
// ============================================================

// Fork nesting cap: a fork inherits the full core tool set (including the
// Agent tool itself), so without a limit fork ??fork ????recurses unbounded.
// Official semantics (docs/en/sub-agents "How forks differ"): "A fork can't
// spawn further forks" ??the main agent (depth 0) forks at depth 1, and that
// fork must delegate to a TYPED sub-agent instead of forking again. (This
// now matches the Task tool's cap; the earlier depth-2 allowance diverged.)
const MAX_FORK_DEPTH = 1;

// Official fork agent definition: maxTurns 200 (a fork inherits the full
// task and needs the headroom typed research agents don't).
const FORK_MAX_TURNS = 200;

// ============================================================
// Agent Tool
// ============================================================

const AgentSchema = z.strictObject({
  prompt: z.string().min(1).describe("The task for the agent to perform"),
  description: z.string().optional().describe("A short (3-5 word) description of the task"),
  subagent_type: z
    .string()
    .optional()
    .describe(
      `Type of agent to launch. Omit for the default general agent; "fork" forks the current agent. Available: ${listSubagentNames().join(", ")}`,
    ),
  name: z.string().trim().min(1).max(80).optional().describe("An optional name for SendMessage"),
  model: z.string().optional().describe("Model override for this agent"),
  effort: z
    .enum(["low", "medium", "high", "xhigh", "max"])
    .optional()
    .describe("Reasoning effort level for this agent"),
  isolation: z
    .enum(["worktree"])
    .optional()
    .describe("Run in isolated git worktree (expensive, use only for parallel mutations)"),
  run_in_background: z
    .boolean()
    .optional()
    .describe("Run agent in background, return immediately with task ID"),
  mode: z
    .enum(["acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan"])
    .optional()
    .describe(
      "Permission mode for this agent (e.g. 'plan' to require plan approval). " +
        "Overrides the agent definition and the inherited mode. Not applied while the " +
        "parent session is itself in plan mode — a sub-agent cannot widen past its parent.",
    ),
  // Official declares this "Deprecated; ignored. The session has a single implicit
  // team." Accepted and discarded so an official-shaped call does not fail the
  // strict parse, which is exactly how official treats it.
  team_name: z.string().optional().describe("Deprecated and ignored; the session has one team"),
  resume: z
    .string()
    .optional()
    .describe(
      "Resume a previous agent run by its agent id (returned in metadata). The stored " +
        "conversation is loaded and this prompt continues it in its original worktree if isolated. " +
        'Not valid with "fork".',
    ),
});

// How much authority a permission mode GRANTS, least → most. `dontAsk` sits
// below `default` because it changes prompting (deny instead of ask), not
// grants ??it can never be used to obtain more authority than the parent holds.
const MODE_AUTHORITY: Record<PermissionMode, number> = {
  plan: 0,
  dontAsk: 1,
  default: 2,
  acceptEdits: 3,
  auto: 4,
  bypassPermissions: 5,
};

type AgentInput = z.infer<typeof AgentSchema>;

function readOnlyPlanning(input?: AgentInput): boolean {
  if (
    !input?.subagent_type ||
    input.isolation ||
    input.resume ||
    (input.mode && input.mode !== "plan")
  )
    return false;
  const resolved = resolveSubagentType(input.subagent_type.trim());
  return (
    resolved.kind === "found" &&
    resolved.type.name === "plan" &&
    resolved.type.source === "built-in" &&
    !worktreeRequiredForSubagent("plan")
  );
}

// Rebuilt by cli-tools after disk agents register (and in lean form when the
// description budget is blown ??official Y$l swaps whenToUse ??whenToUseLean).
export function buildAgentPromptDescription(lean?: boolean): string {
  const hints = listSubagentSelectionHints(lean)
    .map((h) => `  - ${h.name}: ${h.whenToUse}`)
    .join("\n");

  return (
    "Launch a sub-agent to handle complex tasks. Each agent has its own context and tools.\n" +
    "Review small changes yourself. For parallel reviews collect the diff once, give each reviewer disjoint paths, relevant diff hunks and a distinct question. Run shared checks once in the parent. " +
    "Ask for location, trigger, impact and unchecked scope. Use a focused high-effort follow-up only for conflicts or unresolved findings. Reserve time for parent verification.\n" +
    "  - a different `model` or `effort` for a hard sub-problem,\n" +
    '  - `isolation: "worktree"` so a mutating sub-task edits a throwaway git worktree\n' +
    "    instead of the working tree (expensive — creates a branch per agent),\n" +
    "  - `run_in_background: true` to keep working while it runs.\n" +
    "Use SendMessage with the agent id to give follow-up instructions or continue its conversation.\n" +
    "Parameters:\n" +
    "  - prompt (required): detailed task instructions\n" +
    "  - description (optional): short summary shown in UI\n" +
    "  - name (optional): stable address for SendMessage\n" +
    "  - subagent_type (optional): agent type; omit for the default general agent,\n" +
    '    or "fork" to fork the current agent\n' +
    "  - model (optional): override model for this agent\n" +
    "  - effort (optional): reasoning effort (low/medium/high/xhigh/max)\n" +
    "  - isolation (optional): 'worktree' for git worktree isolation (expensive)\n" +
    "  - run_in_background (optional): true returns a job and agent id immediately; false waits for the report. Read background output with job_output.\n\n" +
    "Available agent types:\n" +
    hints +
    "\n\nOmit subagent_type for the default general-purpose agent. " +
    'Use subagent_type: "fork" to FORK: inherits conversation context and prompt cache.'
  );
}

export const AgentTool: Tool = buildTool({
  name: "Agent",
  description: "Launch a sub-agent to handle complex, multi-step tasks autonomously",
  promptDescription: buildAgentPromptDescription(),
  schema: AgentSchema,
  isReadOnly: readOnlyPlanning,
  requiresApproval: false,
  isConcurrencySafe: true,
  timeoutMs: 15 * 60 * 1000,

  call: withSubagentCheckpoints<AgentInput>(async (input, context, checkpoints) => {
    const legacy = context.legacyTask === true;
    if (
      context.readOnly ||
      (context.permissionMode === "plan" && (legacy || !readOnlyPlanning(input)))
    )
      return { content: "", error: "Plan mode: Agent execution is disabled" };
    const startTime = Date.now();
    const delegationBudget = delegationBudgetFromEnv();
    let workerScope: CancellationScope | undefined;
    let workerBudgetTimer: ReturnType<typeof setTimeout> | undefined;
    let progressHeartbeat: ReturnType<typeof setInterval> | undefined;
    let budgetExhausted = false;
    let sharedLimit = false;
    const agentBudget = context.agentBudget ?? new WorkerBudget();
    let effectiveBudgetMs: number | undefined;
    let progressStarted = false;
    let progressDone = false;

    // Official lets the caller pass `mode` for the spawned teammate, and the
    // caller here is the MODEL. Honoring it verbatim would hand a
    // prompt-injected model a privilege-escalation path: it cannot change the
    // session mode, but `mode: "bypassPermissions"` would grant its sub-agent
    // more authority than the user ever granted this session. So a sub-agent
    // may narrow, never widen — and a widening request is reported rather than
    // silently downgraded, so a model that relied on it is not misled.
    if (input.mode && MODE_AUTHORITY[input.mode] > MODE_AUTHORITY[context.permissionMode]) {
      return {
        content: "",
        error:
          `Agent mode "${input.mode}" grants more authority than this session's ` +
          `"${context.permissionMode}" mode. A sub-agent can only narrow permissions.`,
      };
    }

    // Guard against unbounded fork recursion (fork → fork → …). Computed from
    // context alone so the cheap rejection happens before any slot or worktree
    // is created.
    const canFork = !!context.getParentMessages && !!context.parentSystemPrompt;
    // Official (2.1.202): subagent_type "fork" selects the fork EXPLICITLY
    // (normalization makes "Fork"/"fork_" equivalent), alongside omitting
    // the type entirely.
    const requestedType = input.subagent_type?.trim();
    const wantsFork = !!requestedType && normalizeSubagentTypeName(requestedType) === "fork";
    if (wantsFork && !canFork) {
      return {
        content: "",
        error: `subagent_type "fork" requires a parent session context, which is not available here.`,
      };
    }
    // 拍板 a = official 2.1.202: omitting subagent_type launches the DEFAULT
    // typed agent (general-purpose) — "If omitted, the general-purpose agent
    // is used." Forking is EXPLICIT-only (subagent_type: "fork").
    const isFork = wantsFork && canFork;
    // Capture before asynchronous setup. A background fork may otherwise
    // observe the parent's results or even a later user turn.
    const forkHistory =
      isFork && context.getParentMessages
        ? getSubagentForkMessages(context.getParentMessages())
        : undefined;
    const forkDepth = context.subagentDepth ?? 0;
    const maxDepth = subagentDepthLimit();
    if (forkDepth >= maxDepth) {
      return {
        content: "",
        error:
          `Subagent nesting limit reached (depth ${forkDepth} of ${maxDepth}). ` +
          `Complete this task directly using your tools instead of spawning another agent.`,
      };
    }
    if (isFork && forkDepth >= MAX_FORK_DEPTH) {
      return {
        content: "",
        error:
          `Fork nesting limit reached (depth ${forkDepth}). ` +
          `Use a typed sub-agent (subagent_type) instead of forking again.`,
      };
    }
    // Official fork availability check includes the deny list (Agent(fork)
    // removes the fork agent from the selectable set). Applies to both the
    // explicit subagent_type:"fork" and the omitted-type fork.
    if (isFork && !subagentTypeAllowed(context, "fork")) {
      return {
        content: "",
        error:
          `Agent type 'fork' has been denied by a permissions.deny rule (e.g. Agent(fork)). ` +
          `Remove the rule or use a typed sub-agent.`,
      };
    }

    // Resolve the agent type FIRST — before any resource (slot, worktree) is
    // acquired — so this validation error's early return cannot leak them.
    // (canFork/isFork were computed above.)
    const subagentName = isFork ? "fork" : requestedType || "general";
    // 拍板 #19: resume a previous typed agent run by agent id.
    let resumeRecord: SubagentRunRecord | undefined;
    const resumeId = input.resume?.trim();
    if (resumeId) {
      if (wantsFork) {
        return { content: "", error: `resume cannot be combined with subagent_type "fork".` };
      }
      resumeRecord = loadSubagentRunForResume(context, resumeId);
      if (!resumeRecord) {
        return {
          content: "",
          error: `No stored ${legacy ? "sub-agent" : "agent"} run "${resumeId}" for this session (see /agents history).`,
        };
      }
      if (isRunActive(context.workspaceRoot, resumeRecord.sessionId, resumeId)) {
        return {
          content: "",
          error: `Agent run "${resumeId}" is still running — wait for it or job_kill it first.`,
        };
      }
      if (
        requestedType &&
        normalizeSubagentTypeName(requestedType) !==
          normalizeSubagentTypeName(resumeRecord.typeName)
      ) {
        return {
          content: "",
          error:
            `Run "${resumeId}" is a "${resumeRecord.typeName}" agent — ` +
            `resume with that type or omit subagent_type.`,
        };
      }
    }
    const effectiveName = resumeRecord?.typeName ?? subagentName;
    const resolution = isFork ? undefined : resolveSubagentType(effectiveName);
    if (resolution?.kind === "ambiguous") {
      return {
        content: "",
        error:
          `Agent type '${effectiveName}' is ambiguous — matches ` +
          `${resolution.matches.join(", ")}. Use the exact name: ${resolution.matches.join(" or ")}`,
      };
    }
    if (resolution?.kind === "not-found") {
      const allowed = listSubagentNames().filter((n) => subagentTypeAllowed(context, n));
      return {
        content: "",
        error: `Unknown subagent type: "${effectiveName}". Available: ${allowed.join(", ")}`,
      };
    }
    const subagentType = resolution?.kind === "found" ? resolution.type : undefined;
    // The resumed run's own type name wins for display/progress too.
    const displayName = resumeRecord?.typeName ?? subagentName;
    const configuredWorktree =
      input.isolation === "worktree" || subagentType?.isolation === "worktree";
    const policyRequiresWorktree = worktreeRequiredForSubagent(subagentType?.name ?? effectiveName);
    const useWorktree = configuredWorktree || policyRequiresWorktree;
    const isolationEnforced =
      resumeRecord?.isolationEnforced === true ||
      (!resumeRecord && !configuredWorktree && policyRequiresWorktree);

    // Official "Disable specific subagents": `permissions.deny` may name a
    // type (`Agent(code-explorer)`). The generic permission gate also denies
    // the call, but rejecting here — before slot/worktree acquisition —
    // returns a clearer message and cannot leak resources.
    if (subagentType && !subagentTypeAllowed(context, subagentType.name)) {
      return {
        content: "",
        error: `Sub-agent type "${subagentType.name}" is denied by permissions.deny or this agent's tool allowlist.`,
      };
    }

    if (resumeRecord && input.name && input.name !== resumeRecord.name)
      return { content: "", error: "A resume keeps the original agent name." };
    if (
      input.name &&
      !resumeRecord &&
      listRuns(context.workspaceRoot, context.sessionId).some(
        (run) =>
          matchesSubagentOwner(run, context.jobScope) &&
          (run.name === input.name || run.agentId === input.name),
      )
    )
      return {
        content: "",
        error: `Agent name "${input.name}" is already in use. Use its agent id or choose another name.`,
      };
    if (wantsFork && process.env.CLAUDE_CODE_FORK_SUBAGENT === "0")
      return {
        content: "",
        error: "Conversation forks are disabled by CLAUDE_CODE_FORK_SUBAGENT.",
      };
    if (resumeRecord && !resumeRecord.worktree && useWorktree)
      return { content: "", error: missingSubagentWorktreeError(resumeRecord) };

    const parentModel = context.modelConfig;
    if (!parentModel) {
      return { content: "", error: "Agent tool requires modelConfig in context" };
    }

    if (agentBudget.exhausted)
      return {
        content: resumeRecord ? `Agent id: ${resumeRecord.agentId}` : "",
        error: SHARED_AGENT_LIMIT,
        metadata: {
          incomplete: true,
          budgetExhausted: true,
          ...(resumeRecord && { agentId: resumeRecord.agentId }),
        },
      };
    if (remainingInvocationBudget(delegationBudget) <= 0) {
      const retained = resumeRecord?.worktree;
      return {
        content:
          (retained
            ? `Worktree retained: ${retained.path}\nBranch: ${retained.branch}${isolationEnforced ? "\nIsolation enforced by delegation policy." : ""}\n\n`
            : "") +
          (resumeRecord
            ? `(Agent id: ${resumeRecord.agentId} — continue this agent only after more invocation budget is available)`
            : ""),
        error:
          "Agent incomplete: no invocation budget remains; validate the retained worktree or finish in the parent query",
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

    if (context.abortSignal?.aborted)
      return { content: "", error: "Session aborted; agent not started." };

    const background =
      !legacy &&
      !backgroundTasksDisabled() &&
      (input.run_in_background ??
        (subagentType?.background ||
          (context.interactiveSubagents &&
            forkDepth === 0 &&
            process.env.CLAUDE_CODE_FORK_SUBAGENT !== "0")));
    const runRecord = !subagentType
      ? undefined
      : (resumeRecord ??
        createRun(
          context.workspaceRoot,
          context.sessionId,
          subagentType.name,
          input.description || "Sub-agent task",
          input.prompt,
        ));
    const agentId = runRecord?.agentId ?? newAgentId("fork");
    const name = runRecord?.name ?? input.name;
    const scheduled = scheduleSubagent(context, agentId, name);
    if ("error" in scheduled) return { content: "", error: scheduled.error };
    if (runRecord) {
      let claim: ReturnType<typeof claimRun>;
      try {
        claim = claimRun(context.workspaceRoot, runRecord.sessionId, agentId, resumeRecord);
      } catch (error) {
        scheduled.release();
        throw error;
      }
      if (claim !== "claimed") {
        scheduled.release();
        return {
          content: "",
          error:
            claim === "busy"
              ? `Agent run "${agentId}" is already running in this session.`
              : `Agent run "${agentId}" changed before it could be claimed. Retry with the latest record.`,
        };
      }
      runRecord.name = name;
      runRecord.invocationStartedAt = new Date(startTime).toISOString();
      delete runRecord.usage;
      runRecord.ownerScope = context.jobScope ?? [];
      runRecord.agentOptions = {
        model: input.model ?? runRecord.agentOptions?.model,
        effort: input.effort ?? runRecord.agentOptions?.effort,
        mode:
          input.mode ??
          runRecord.agentOptions?.mode ??
          (subagentType?.permissionMode === "plan" || subagentType?.permissionMode === "dontAsk"
            ? subagentType.permissionMode
            : undefined),
        backgroundTools: resumeRecord
          ? (runRecord.agentOptions?.backgroundTools ?? false)
          : Boolean(background),
      };
      if (context.toolInvocationId) {
        runRecord.toolInvocationIds = [
          ...(runRecord.toolInvocationIds ?? []),
          context.toolInvocationId,
        ];
      }
    }

    let mcpCloseFailure: { cause: unknown } | undefined;
    const execute = async (context: ToolContext, job?: Job) => {
      const scope = new CancellationScope(context.abortSignal);
      workerScope = scope;
      context = { ...context, abortSignal: scope.signal };
      const stop = job?.kill ?? (() => scope.cancel("hard", "Sub-agent stopped by user"));
      let worktree: WorktreeInfo | null = null;
      let worktreeRetained = false;
      let effectiveWorkspaceRoot = context.workspaceRoot;
      let workerHooks = context.hooks;

      // 拍板 #14-B: agent-scoped MCP handle, closed in the finally below.
      let agentMcpHandle: AgentMcpHandle | undefined;
      let runStarted = false;
      let terminalProgressReason: string | undefined;
      let latestUsage: SubagentUsage | undefined;
      let report: string | undefined;
      const emitProgress = (
        phase: SubAgentProgress["phase"],
        detail: Partial<SubAgentProgress> = {},
      ) => {
        try {
          context.onSubAgentProgress?.({
            subagentName: displayName,
            phase,
            agentId,
            jobId: job?.id,
            parentAgentId: context.subagentExecution?.id,
            name,
            description: input.description || input.prompt,
            stop,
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
        if (context.interactiveSubagents) emitProgress("starting");
        context.abortSignal?.throwIfAborted();
        if (resumeRecord?.worktree !== undefined) {
          try {
            worktree = await reopenAgentWorktree(context.workspaceRoot, resumeRecord.worktree);
          } catch (error) {
            return { content: "", error: `Cannot resume agent worktree: ${String(error)}` };
          }
          effectiveWorkspaceRoot = worktree.path;
        } else if (useWorktree) {
          try {
            worktree = await createAgentWorktree(context.workspaceRoot);
          } catch (error) {
            return { content: "", error: String(error) };
          }
          effectiveWorkspaceRoot = worktree.path;
        }

        const initialMessages = forkHistory ?? getSubagentResumeMessages(resumeRecord);
        const messages: Message[] = [
          ...initialMessages,
          { role: "user", content: [{ type: "text", text: input.prompt }] },
        ];
        // Publish the worktree and its conversation together before setup can wait
        // on an MCP connection, hooks, or skill approval.
        if (runRecord) {
          runRecord.messages = messages;
          if (worktree) {
            runRecord.worktree = worktree;
            runRecord.isolationEnforced = isolationEnforced;
          }
          runRecord.workerSessionId = subagentWorkerSessionId(runRecord, legacy);
          runRecord.status = "running";
          runStarted = true;
          const failed = checkpoints.save(runRecord);
          if (failed) return failed;
        }
        scope.signal.throwIfAborted();
        if (subagentType && !isFork) {
          const prepared = await prepareAgentMcpServers(subagentType, context, worktree?.path);
          if (prepared.kind === "error") {
            if (worktree) throw new Error(prepared.error);
            return { content: "", error: prepared.error };
          }
          if (prepared.kind === "ready") agentMcpHandle = prepared.handle;
        }

        // Build model config with overrides. Precedence (2.1.202 binary B7):
        // env > call-time model param > frontmatter — all inside
        // subagentModelConfig; the effort param is applied here after.
        let modelConfig = subagentModelConfig(
          isFork ? undefined : subagentType,
          parentModel,
          runRecord?.agentOptions?.model,
        );
        const effort = runRecord?.agentOptions?.effort;
        if (effort) {
          modelConfig = {
            ...modelConfig,
            options: { ...modelConfig.options, effort },
          };
        }

        // Trust-gate the agent's declared hooks (review fix: project agent hooks
        // used to register with no gate) BEFORE the prompt is assembled, so the
        // skip note can ride along in it.
        const agentHooks =
          subagentType && !isFork
            ? await prepareAgentHooks(subagentType, context.askUser, effectiveWorkspaceRoot)
            : {};
        workerHooks = scopedHooks(
          context.hooks,
          isFork ? undefined : agentHooks.hooksConfig,
          context.sessionId,
          effectiveWorkspaceRoot,
        );

        // Get available tools
        const availableTools = await getCoreToolsForSubagents();

        // Build system prompt
        let systemPrompt: string;
        let tools: Tool[];

        if (!subagentType) {
          if (!isFork || !context.parentSystemPrompt)
            throw new Error("Missing parent system prompt for fork");
          systemPrompt = context.parentSystemPrompt;
          tools = context.getParentTools?.() ?? availableTools;
        } else {
          const rolePrompt = buildSubagentSystemPrompt(
            subagentType,
            [
              subagentType.systemPrompt,
              "",
              await preloadAgentSkills(subagentType, effectiveWorkspaceRoot, context.askUser),
              ...(agentHooks.note ? ["", agentHooks.note] : []),
            ].join("\n"),
            { workspaceRoot: effectiveWorkspaceRoot },
          );
          const task = input.description || "Sub-agent task";
          systemPrompt = renderSystemPrompt([
            rolePrompt,
            DYNAMIC_BOUNDARY,
            legacy ? `Your task: ${task}` : task,
          ]);
          tools = delegatedTools(
            [
              ...resolveSubagentTools(subagentType, availableTools),
              ...(agentMcpHandle?.tools ?? []),
            ],
            {
              background: runRecord?.agentOptions?.backgroundTools,
              permissionMode: runRecord?.agentOptions?.mode,
            },
          );
        }

        // Mark the inherited context by IDENTITY, not index: autoCompact splices
        // this array in place, so a `slice(initialMessages.length)` boundary
        // drifts after compaction and a completed fork reads as "no final report".
        const inherited = new Set<Message>(initialMessages);

        // Create model caller
        const reads = new Map<string, number>();
        let summaries = 0;
        const callModel = agentBudget.guard(withModelUsage(createModelCaller(modelConfig)), () => {
          sharedLimit = true;
          budgetExhausted = true;
          workerScope?.cancel("hard", SHARED_AGENT_LIMIT);
        });
        let usage: SubagentUsage = {
          calls: 0,
          unreported: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        };
        // Count every confirmed response, including partial reports and output classification.
        const modelCaller: ModelCaller = async function* (...args) {
          for await (const event of callModel(...args)) {
            if (event.type === "done") {
              usage = addSubagentUsage(
                usage,
                args[3].provider,
                event.usageIncomplete ? undefined : event.usage,
                args[3].model,
                event.costUsd,
              );
              const repeatedReads = [...reads]
                .filter(([, count]) => count > 1)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3)
                .map(([path, count]) => ({ path, count }));
              usage = {
                ...usage,
                ...agentBudget.remaining(),
                ...(summaries && { summaries }),
                ...(repeatedReads.length && { repeatedReads }),
              };
              latestUsage = usage;
              if (runRecord) runRecord.usage = usage;
              if (context.interactiveSubagents)
                emitProgress("progress", {
                  usage,
                  tokens: usage.calls > usage.unreported ? usage.input + usage.output : undefined,
                  reason: "running",
                });
            }
            yield event;
          }
        };

        const remainingBudget = remainingInvocationBudget(delegationBudget);
        effectiveBudgetMs = Number.isFinite(remainingBudget)
          ? Math.max(0, Math.floor(remainingBudget))
          : undefined;
        if (remainingBudget <= 0) {
          budgetExhausted = true;
          workerScope.cancel("hard", "Agent time budget exhausted before the first model turn");
        } else if (Number.isFinite(remainingBudget)) {
          workerBudgetTimer = setTimeout(() => {
            budgetExhausted = true;
            workerScope?.cancel("hard", "Agent time budget exhausted");
          }, remainingBudget);
        }
        emitProgress("started", { reason: budgetExhausted ? "budget_exhausted" : "running" });
        progressStarted = true;
        const startHook = await workerHooks?.runEvent?.(
          "SubagentStart",
          {
            agent_id: agentId,
            agent_type: subagentType?.name ?? "fork",
            resumed: Boolean(resumeRecord),
          },
          workerScope.signal,
        );
        if (startHook?.block)
          return {
            content: "",
            error: startHook.reason ?? "SubagentStart hook blocked execution.",
          };
        if (startHook?.additionalContext)
          messages.push({
            role: "user",
            synthetic: true,
            content: [{ type: "text", text: startHook.additionalContext }],
          });
        if (delegationBudget.progressIntervalMs > 0 && !budgetExhausted) {
          progressHeartbeat = setInterval(() => {
            if (!workerScope?.signal.aborted) emitProgress("progress", { reason: "running" });
          }, delegationBudget.progressIntervalMs);
        }

        // Run agent loop
        const approver = createSubAgentApprover(context.askUser);

        const loop = agentLoop(messages, tools, modelCaller, modelConfig, {
          systemPrompt,
          applyEffortInstruction: !isFork,
          maxTurns: isFork ? FORK_MAX_TURNS : (subagentType?.maxTurns ?? (legacy ? 10 : 20)),
          autoCompactThreshold: 50_000,
          abortSignal: workerScope.signal,
          requireToolBatchCheckpoint: runRecord ? true : undefined,
          saveToolBatchProgress: checkpoints.toolBatchWriter(runRecord, workerScope),
          // Explicit allow-list, not a spread: a spread would hand the worker
          // the parent's fork hooks (making a typed Agent able to re-fork) and
          // its unrestricted approver.
          toolContext: deriveSubContext(
            { ...context, agentBudget },
            {
              jobScopeKey: `subagent:${agentId}`,
              subagentExecution: scheduled.run,
              subagentFork: isFork ? true : undefined,
              allowedSubagentTypes: !subagentType
                ? context.allowedSubagentTypes
                : allowedSubagentTypes(subagentType),
              modelConfig,
              // Worktree isolation moves the worker's cwd.
              workspaceRoot: effectiveWorkspaceRoot,
              // A fork has a separate, transient tool session. Typed runs reuse
              // their saved scope so nested delegations can resume with them.
              sessionId:
                runRecord?.workerSessionId ??
                (legacy ? context.sessionId : `${context.sessionId}-${agentId}`),
              legacySubagentRuns:
                resumeRecord && findLegacySubagentRuns(context.workspaceRoot, resumeRecord),
              checkpointSessionId: worktree
                ? undefined
                : (context.checkpointSessionId ?? context.sessionId),
              // Own skill-activation scope: a skill activated in this worker must
              // not reach siblings or the parent (fork inherits the parent's).
              skillScopeId: isFork && !legacy ? context.skillScopeId : agentId,
              askUser: approver,
              abortSignal: workerScope.signal,
              onSubAgentProgress:
                legacy && !context.interactiveSubagents ? undefined : context.onSubAgentProgress,
              hooks: workerHooks,
              // A resumed override never grants more authority than the current parent.
              permissionMode:
                (runRecord?.agentOptions?.mode &&
                MODE_AUTHORITY[runRecord.agentOptions.mode] <=
                  MODE_AUTHORITY[context.permissionMode]
                  ? runRecord.agentOptions.mode
                  : undefined) ?? context.permissionMode,
              // Thread the nesting depth so a fork-of-a-fork is capped.
              subagentDepth: forkDepth + 1,
            },
          ),
          askUser: approver,
        });

        // Consume loop events
        let toolCalls = 0;
        const completion = await consumeSubagentLoop(loop, (event) => {
          if (event.type === "compacting") summaries++;
          if (event.type === "tool_use") {
            if (event.name.toLowerCase() === "read") {
              const file = event.input.file_path ?? event.input.filePath ?? event.input.path;
              if (typeof file === "string" && file.length <= 4096)
                reads.set(file, (reads.get(file) ?? 0) + 1);
            }
            toolCalls++;
            recordSidechainToolUse(
              context.workspaceRoot,
              context.sessionId,
              displayName,
              event.id,
              event.name,
              event.input,
            );
            emitProgress("tool_use", {
              toolName: event.name,
              input: event.input,
            });
          } else if (event.type === "tool_results") {
            for (const result of event.results)
              recordSidechainToolResult(
                context.workspaceRoot,
                context.sessionId,
                displayName,
                result.toolName,
                result.formatted,
                result.error,
              );
            emitProgress("tool_results", {
              results: event.results,
            });
          }
        });
        scheduled.run.accepting = false;
        if (checkpoints.failure) return checkpoints.failure;
        const terminal = {
          reason: subagentFinishReason(completion),
          turns: completion.turns,
          error: subagentTerminalError(completion),
        };

        const partialReport =
          terminal?.reason === "max_turns"
            ? await collectPartialReport(
                messages,
                modelCaller,
                modelConfig,
                systemPrompt,
                workerScope.signal,
              )
            : "";
        const progressReason = budgetExhausted
          ? "budget_exhausted"
          : workerScope.signal.aborted
            ? "aborted"
            : (terminal?.reason ?? "model_error");
        terminalProgressReason = progressReason;

        // Extract final output — the last assistant message the sub-agent itself
        // produced. Compaction keeps surviving messages by reference, so identity
        // filtering still sees the fork's own turns and never echoes a parent
        // assistant message that happened to survive in the tail.
        const finalText = extractLastAssistantText(
          messages.filter((m) => !inherited.has(m)),
          completion.continuedResponse,
        );
        const duration = Date.now() - startTime;

        // 拍板 #19: terminal status for the run record (persisted in finally).
        if (runRecord) {
          runRecord.status =
            context.abortSignal?.aborted ||
            budgetExhausted ||
            terminal?.reason.startsWith("aborted")
              ? "interrupted"
              : terminal?.reason === "end_turn" && finalText
                ? "completed"
                : "error";
          runRecord.report =
            finalText || String(terminal?.error || terminal?.reason || "no terminal event");
          runRecord.messages = messages;
        }

        // A typed run advertises resume by agent id, so its original worktree
        // must survive even when clean. Only an ephemeral fork can be removed.
        if (worktree && terminal?.reason === "end_turn") {
          worktreeRetained = runRecord ? true : !(await finishIsolatedWorktree(worktree));
        }
        const worktreeMetadata = worktree
          ? {
              worktreePath: worktree.path,
              worktreeBranch: worktree.branch,
              worktreeRetained: terminal?.reason !== "end_turn" || worktreeRetained,
              isolationEnforced,
            }
          : {};
        const worktreeNotice =
          worktree && worktreeMetadata.worktreeRetained
            ? `\n\nWorktree retained: ${worktree.path}\nBranch: ${worktree.branch}${isolationEnforced ? "\nIsolation enforced by delegation policy." : ""}`
            : "";
        const agentNotice = runRecord
          ? `\n\n(Agent id: ${runRecord.agentId} — continue this agent with resume:"${runRecord.agentId}")`
          : "";

        if (
          terminal?.reason === "max_turns" &&
          !context.abortSignal?.aborted &&
          !workerScope.signal.aborted &&
          !budgetExhausted
        ) {
          // The bounded handoff call can come back empty (timeout, refusal, or
          // the model tried a tool); the sub-agent's own final text is the
          // next-best report. Either way the result stays labeled incomplete —
          // hitting the turn budget is never reported as a completed task.
          report = partialReport || finalText;
          if (report) {
            recordSidechainReport(
              context.workspaceRoot,
              context.sessionId,
              displayName,
              report,
              duration,
            );
            return {
              content: `[Agent partial report — turn budget reached; task incomplete]\n${report}${worktreeNotice}${agentNotice}`,
              metadata: {
                durationMs: duration,
                incomplete: true,
                ...(runRecord ? { agentId: runRecord.agentId } : {}),
                ...worktreeMetadata,
              },
            };
          }
        }
        if (
          terminal?.reason !== "end_turn" ||
          !finalText ||
          workerScope.signal.aborted ||
          budgetExhausted
        ) {
          recordSidechainReport(
            context.workspaceRoot,
            context.sessionId,
            displayName,
            finalText || `ERROR: ${terminal?.error || terminal?.reason || "no terminal event"}`,
            duration,
          );
          const incompleteReason = sharedLimit
            ? SHARED_AGENT_LIMIT
            : budgetExhausted
              ? `time budget exhausted${effectiveBudgetMs !== undefined ? ` after ${effectiveBudgetMs} ms` : ""}; work is resumable`
              : workerScope.signal.aborted
                ? "aborted"
                : terminal?.error || terminal?.reason || "no terminal event";
          report = finalText || undefined;
          terminalProgressReason = budgetExhausted
            ? "budget_exhausted"
            : workerScope.signal.aborted
              ? "aborted"
              : terminalProgressReason === "end_turn"
                ? "no_report"
                : terminalProgressReason;
          if (runRecord && (budgetExhausted || workerScope.signal.aborted)) {
            runRecord.status = "interrupted";
            runRecord.report = incompleteReason;
          }
          return {
            content: (finalText || "") + worktreeNotice + agentNotice,
            error: `Agent incomplete: ${incompleteReason}${!finalText ? "; no final report" : ""}`,
            metadata: {
              durationMs: duration,
              incomplete: true,
              ...(budgetExhausted
                ? {
                    ...(!sharedLimit && { timedOut: true }),
                    budgetExhausted: true,
                    budgetMs: effectiveBudgetMs,
                  }
                : {}),
              ...(runRecord ? { agentId: runRecord.agentId } : {}),
              ...worktreeMetadata,
            },
          };
        }

        // Subagent output scanning (official 2.1.202 parity, 拍板 d=A): classify
        // the final report for prompt injection before returning it. Fail-open.
        // 拍板 #22: the RAW report is recorded before scanning — the audit trail
        // must show what the agent actually said even when it is withheld.
        recordSidechainReport(
          context.workspaceRoot,
          context.sessionId,
          displayName,
          finalText,
          duration,
        );
        const scan = await scanSubagentOutput(
          finalText,
          modelConfig,
          workerScope.signal,
          modelCaller,
        );
        if (workerScope.signal.aborted || budgetExhausted) {
          report = finalText;
          const reason = sharedLimit
            ? SHARED_AGENT_LIMIT
            : budgetExhausted
              ? `time budget exhausted${effectiveBudgetMs !== undefined ? ` after ${effectiveBudgetMs} ms` : ""}; work is resumable`
              : "aborted during output processing";
          terminalProgressReason = budgetExhausted ? "budget_exhausted" : "aborted";
          if (runRecord) {
            runRecord.status = "interrupted";
            runRecord.report = reason;
          }
          return {
            content: finalText + worktreeNotice + agentNotice,
            error: `Agent incomplete: ${reason}`,
            metadata: {
              durationMs: duration,
              incomplete: true,
              ...(budgetExhausted
                ? {
                    ...(!sharedLimit && { timedOut: true }),
                    budgetExhausted: true,
                    budgetMs: effectiveBudgetMs,
                  }
                : {}),
              ...(runRecord ? { agentId: runRecord.agentId } : {}),
              ...worktreeMetadata,
            },
          };
        }
        if (scan.blocked) {
          report = blockedOutputNotice(displayName);
          return {
            content: report + worktreeNotice,
            metadata: {
              durationMs: duration,
              outputScan: "blocked",
              ...(runRecord ? { agentId: runRecord.agentId } : {}),
              ...worktreeMetadata,
            },
          };
        }

        report = legacy
          ? [
              isFork
                ? "[Fork of current agent completed]"
                : `[Sub-agent "${displayName}" completed]`,
              `Task: ${input.description || "Sub-agent task"}`,
              ...(runRecord
                ? [
                    `Agent id: ${runRecord.agentId} (resume: Agent with resume:"${runRecord.agentId}")`,
                  ]
                : []),
              `Tool calls: ${toolCalls}`,
              `Duration: ${(duration / 1000).toFixed(1)}s`,
              "",
              "--- Findings ---",
              finalText,
            ].join("\n")
          : finalText;
        return {
          content: report + worktreeNotice + (legacy ? "" : agentNotice),
          metadata: {
            durationMs: duration,
            outputScan: scan.status,
            ...(runRecord ? { agentId: runRecord.agentId } : {}),
            ...worktreeMetadata,
          },
        };
      } catch (error) {
        terminalProgressReason = scope.signal.aborted ? "aborted" : "error";
        if (worktree) {
          return {
            content: `Worktree retained: ${worktree.path}\nBranch: ${worktree.branch}${isolationEnforced ? "\nIsolation enforced by delegation policy." : ""}${runRecord ? `\n\n(Agent id: ${runRecord.agentId} — continue this agent with resume:"${runRecord.agentId}")` : ""}`,
            error: String(error),
            metadata: {
              incomplete: true,
              ...(runRecord ? { agentId: runRecord.agentId } : {}),
              worktreePath: worktree.path,
              worktreeBranch: worktree.branch,
              worktreeRetained: true,
              isolationEnforced,
            },
          };
        }
        throw error;
      } finally {
        if (workerBudgetTimer) clearTimeout(workerBudgetTimer);
        if (progressHeartbeat) clearInterval(progressHeartbeat);
        workerScope?.dispose();
        // 拍板 #19: persist the terminal record (crash leaves "running", which
        // listRuns reports as "interrupted") and release the active marker.
        scheduled.run.accepting = false;
        if (runRecord) {
          if (runStarted) {
            for (const text of scheduled.run.messages.splice(0)) {
              runRecord.messages.push({ role: "user", content: [{ type: "text", text }] });
            }
            if (runRecord.status === "running") runRecord.status = "interrupted";
            checkpoints.save(runRecord);
          }
        }
        // 拍板 #14-B: agent-scoped MCP connections live exactly one run.
        try {
          await agentMcpHandle?.close();
        } catch (error) {
          mcpCloseFailure = { cause: error };
          if (terminalProgressReason === "end_turn") {
            terminalProgressReason = "error";
            if (runRecord?.status === "completed") {
              runRecord.status = "error";
              checkpoints.save(runRecord);
            }
          }
        } finally {
          if (runRecord) releaseRun(context.workspaceRoot, runRecord.sessionId, runRecord.agentId);
          scheduled.release();
          if ((progressStarted || context.interactiveSubagents) && !progressDone) {
            // "done" is a terminal lifecycle event, not merely the model's
            // end_turn. Output scanning and worktree/MCP cleanup can still abort
            // or exhaust the budget after the model has stopped.
            const reason =
              (checkpoints.failure ? "error" : terminalProgressReason) ??
              (budgetExhausted
                ? "budget_exhausted"
                : workerScope?.signal.aborted || context.abortSignal?.aborted
                  ? "aborted"
                  : "error");
            progressDone = true;
            try {
              if (progressStarted)
                await workerHooks
                  ?.runEvent?.("SubagentStop", {
                    agent_id: agentId,
                    agent_type: subagentType?.name ?? "fork",
                    subagent_name: displayName,
                    reason,
                  })
                  .catch(() => {});
            } finally {
              emitProgress("done", {
                reason,
                report,
                // Interactive observers already saw each confirmed response.
                ...(!context.interactiveSubagents && latestUsage && { usage: latestUsage }),
              });
            }
          }
        }
      }
    };

    const run = async (context: ToolContext, job?: Job) => {
      const result = await execute(context, job);
      // A failed close is the primary error only when the worker and its checkpoint succeeded.
      if (mcpCloseFailure && !checkpoints.failure && !result.error && !result.metadata?.incomplete)
        throw mcpCloseFailure.cause;
      return result;
    };
    if (!background) return run(context);
    let job: ReturnType<typeof createContextJob>;
    try {
      job = createContextJob(context, {
        kind: "agent",
        command: input.description || input.prompt.slice(0, 80),
        description: input.description,
        agentId,
        agentName: name,
      });
    } catch (error) {
      if (runRecord) releaseRun(context.workspaceRoot, runRecord.sessionId, agentId);
      scheduled.release();
      throw error;
    }
    const parent = context.subagentExecution;
    parent?.backgroundChildren.add(job);
    const deliver = (notification: TaskNotificationInput) => {
      if (!parent?.accepting) return false;
      parent.notifications.push(formatTaskNotification(notification));
      return true;
    };
    const controller = new AbortController();
    const parentSignals = [
      context.turnAbortSignal ?? context.abortSignal,
      context.subagentRootSignal,
    ].filter((signal): signal is AbortSignal => Boolean(signal));
    const parentSignal = parentSignals.length ? AbortSignal.any(parentSignals) : undefined;
    const signal = parentSignal
      ? AbortSignal.any([parentSignal, controller.signal])
      : controller.signal;
    job.kill = () => {
      job.killReason ||= "cancelled";
      controller.abort();
    };
    void (async () => {
      try {
        const completed = await run({ ...context, abortSignal: signal }, job);
        const result = checkpoints.failure ?? completed;
        job.stdout = result.content;
        job.stderr = result.error ?? "";
        if (parentSignal?.aborted) job.killReason ||= "parent turn aborted";
        const status = signal.aborted
          ? "killed"
          : result.error || result.metadata?.incomplete
            ? "error"
            : "done";
        settleJob(job, status, status === "done" ? 0 : null, deliver);
      } catch (error) {
        job.stderr = error instanceof Error ? error.message : String(error);
        if (parentSignal?.aborted) job.killReason ||= "parent turn aborted";
        settleJob(job, signal.aborted ? "killed" : "error", null, deliver);
      } finally {
        parent?.backgroundChildren.delete(job);
      }
    })();
    return {
      content:
        `Background agent started (${job.id}). Agent id: ${agentId}.` +
        " A completion notification will arrive when it finishes. Use SendMessage to steer it, job_output to read its report, or job_kill to stop it.",
      metadata: { jobId: job.id, agentId, summary: `Background agent ${name ?? agentId} started` },
    };
  }),
  formatResult: (result) =>
    result.error
      ? `Error: ${result.error}${result.content ? `\nPartial output (not a completed report):\n${result.content}` : ""}`
      : result.content,
  async checkPermissions(_input, context) {
    return context.readOnly
      ? { allowed: false, reason: "Review mode: Agent execution is disabled." }
      : { allowed: true };
  },
});
