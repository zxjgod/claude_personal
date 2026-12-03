// ============================================================
// Agent Loop — The heart of the system (refactored)
// ============================================================
// Core loop orchestration, delegating to specialized modules:
//   - tool-executor.ts: tool call grouping and execution
//   - auto-compact.ts: context summarization
//   - error-recovery.ts: model error handling and retry strategies
// ============================================================

import { randomUUID } from "node:crypto";
import { autoCompact, latestUserText } from "./auto-compact.js";
import { beginUserTurn } from "./checkpoint.js";
import {
  CollapseStore,
  collectToolResultArchives,
  MAX_TOOL_RESULT_ARCHIVES,
  prepareCheapLayers,
  TOOL_RESULT_ARCHIVE_MARKER,
} from "./context-pipeline.js";
import { getEffortStrategy, withEffortInstruction } from "./effort.js";
import {
  handleModelError,
  isContextLengthError,
  isFallbackableModelError,
  type ModelErrorRecovery,
} from "./error-recovery.js";
import { evaluateSessionGoal, sessionGoal, suspendGoal } from "./goal-runtime.js";
import { loopExecution } from "./loop-execution-context.js";
import { modelContextWindow } from "./model-metadata.js";
import { policyDecision } from "./permission-policy.js";
import {
  buildContinuationNudge,
  checkTokenBudget,
  createTokenBudgetState,
  DEFAULT_TOKEN_BUDGET,
  recordOutput,
  type TokenBudgetState,
} from "./query/token-budget.js";
import {
  activeSkill,
  activeSkillModel,
  activeSkillPolicy,
  clearSkillActivation,
  scopedHooks,
} from "./scoped-execution.js";
import { predictReads, SpeculationCache } from "./speculation.js";
import { StreamingToolExecutor } from "./streaming-tool-executor.js";
import { annotateSubagentRecovery } from "./subagent-store.js";
import { estimateTokens, providerPromptTokens } from "./token-estimator.js";
import {
  backfillMissingToolResults,
  executeSingleTool,
  executeToolCalls,
} from "./tool-executor.js";
import { visibleTools } from "./tools/registry.js";
import { startToolSummary } from "./tools/summary.js";
import { formatToolResultArchives, spillToolResultPreview } from "./tools/truncation.js";
import { canonicalToolKey } from "./tools/utils/official-names.js";
import type {
  AskUserFn,
  AssistantMessage,
  LoopEvent,
  LoopOptions,
  Message,
  ModelCaller,
  ModelConfig,
  Terminal,
  TerminalReason,
  Tool,
  ToolCall,
  ToolContext,
  ToolExecutionResult,
  ToolResultArchive,
} from "./types.js";
import { isUnknownToolOutcome, UNKNOWN_TOOL_OUTCOME } from "./types.js";
import { isInterrupt } from "./utils/cancellation.js";
import { activeWorkspace } from "./worktrees.js";

// Default approver used when the caller (CLI) does not supply one.
const defaultAskUser: AskUserFn = async () => true;

/**
 * M41: consecutive turn extensions driven only by background completion
 * notifications. 10 completions in a row without any user input is already
 * pathological (each costs a full model call); beyond that the notifications
 * stay queued and are delivered with the next user turn instead.
 */
const MAX_NOTIFICATION_CONTINUATIONS = 10;

/**
 * Review follow-up #6: cap on CONSECUTIVE M40 truncation continuations. The
 * old comment claimed `maxTurns` was the backstop — but maxTurns defaults to
 * Infinity ("a main task must not be silently cut short"), so a pathological
 * provider that always returns finish_reason:"length" could loop PAID model
 * calls forever. 100 consecutive truncated turns is ≥ ~800K output tokens for
 * a single logical answer — legitimate long tasks finish far below the cap,
 * a stuck provider hits it and the loop terminates as max_turns.
 */
const MAX_TRUNCATION_CONTINUATIONS = 100;

/**
 * Shared compaction budget for SUB-AGENT loops (Task/Team/workflow workers).
 * Deliberately far below the main loop's model-derived threshold: workers run
 * short, focused tasks and a compact worker context keeps fan-out cheap. One
 * constant instead of private copies in team.ts / workflow.ts that can drift
 * (Top10 follow-up #24 convergence).
 */
export const WORKER_COMPACT_THRESHOLD = 50_000;

/**
 * Loop-carried state (kernel §3/§9). A single struct rewritten as a whole at
 * each "continue" point rather than nine scattered mutable locals.
 */
interface LoopState {
  turnCount: number;
  totalTokens: number;
  rateLimitRetries: number;
  contextLengthRetries: number;
  transientRetries: number;
  /** Why the previous step handed control back to the loop top. */
  transition: { reason: "start" | "model_retry" | "compact_retry" | "tools_done" };
  /**
   * Token accounting baseline from the last model call (M31, kernel §6).
   */
  usageBaseline?: { promptTokens: number; messageCount: number };
  /**
   * Index into modelConfig.fallbackModels. Monotonically advances as the loop
   * degrades through the fallback chain; 0 = still on the primary model.
   */
  fallbackIndex: number;
  /**
   * Output-token accounting for the turn-output budget (M32, kernel §7).
   */
  budget: TokenBudgetState;
  /**
   * True once a stop hook has injected a blocking error this turn-sequence.
   */
  stopHookActive: boolean;
  /**
   * Cumulative stop-hook blockingError continuations this run. A hook that
   * always blocks would otherwise loop the model forever at API cost
   * (review fix: "stop-hook 无硬上限") — stop_hook_active only lets a
   * WELL-BEHAVED hook self-limit. Capped by MAX_STOP_HOOK_CONTINUATIONS.
   */
  stopHookContinuations: number;
  /**
   * M41: consecutive turn continuations driven solely by background
   * completion notifications. Capped so a background job that (directly or
   * transitively) restarts itself cannot bounce the loop forever.
   */
  notificationContinuations: number;
  /**
   * Review follow-up #6: consecutive M40 truncation continuations
   * (finish_reason:"length" with no tool calls). Capped by
   * MAX_TRUNCATION_CONTINUATIONS; any turn that ends differently resets it.
   */
  truncationContinuations: number;
}

// --- Agent Loop (Async Generator) ---

export async function* agentLoop(
  messages: Message[],
  tools: Tool[],
  callModel: ModelCaller,
  modelConfig: ModelConfig,
  options: LoopOptions,
): AsyncGenerator<LoopEvent, Terminal> {
  const {
    // A main task must not be silently cut short by an arbitrary loop count.
    // Callers that need a safety ceiling can still pass a finite maxTurns.
    maxTurns = Number.POSITIVE_INFINITY,
    autoCompactThreshold: autoCompactThresholdOpt,
    contextHardLimit: contextHardLimitOpt,
    systemPrompt,
    abortSignal,
    toolContext,
    askUser = defaultAskUser,
    hooks = toolContext?.hooks,
    speculation = true,
    turnOutputBudget = 0,
    drainQueuedInput,
    drainNotifications,
    applyEffortInstruction = true,
  } = options;

  // Model-aware compaction thresholds (Top10 follow-up #24): the historical
  // 150k/200k constants ignored the real window — a 32k model blew up before
  // compaction ever fired, and a 1M-context model compacted at 15% of its
  // window. Derived from the model-metadata table when the model is known;
  // explicit options always win; unknown models keep the historical defaults.
  // `let`, re-derived on a fallback model switch (review follow-up #5): a
  // 1M-window primary degrading to a 200K fallback used to keep the 850K
  // threshold, eating one context_length error per turn until compact_and_retry
  // self-healed it.
  const deriveThresholds = (model: string | undefined): { threshold: number; hard: number } => {
    const w = modelContextWindow(model);
    return {
      threshold: autoCompactThresholdOpt ?? (w !== null ? Math.floor(w * 0.85) : 150_000),
      hard: contextHardLimitOpt ?? w ?? 200_000,
    };
  };
  let { threshold: autoCompactThreshold, hard: contextHardLimit } = deriveThresholds(
    modelConfig.model,
  );
  const effort = getEffortStrategy(modelConfig.options);
  const effectiveSystemPrompt = applyEffortInstruction
    ? withEffortInstruction(systemPrompt, modelConfig.options)
    : systemPrompt;
  const effectiveSpeculation = speculation && effort.speculation;

  // Keep the caller-owned array identity stable. The CLI autosaves this array
  // while the loop runs; replacing it after compaction would leave persistence
  // pointing at the pre-compaction history forever.
  const replaceMessages = (next: Message[]): void => {
    if (next !== messages) messages.splice(0, messages.length, ...next);
  };

  // Provider SDKs can throw before yielding their first event (HTTP 429/5xx,
  // stream setup failures). Normalize those throws into the same error event
  // path used by adapters that report failures mid-stream.
  // Skill activation resolves in THIS loop's scope (ToolContext.skillScopeId)
  // so parallel sub-agent loops cannot cross-contaminate (see scoped-execution).
  const skillSession = toolContext?.sessionId ?? "default";
  const skillScope = toolContext?.skillScopeId;
  let toolResultPreviews: WeakMap<Message, Message> | undefined;
  const safeCallModel: ModelCaller = async function* (...args) {
    try {
      const root = toolContext?.workspaceRoot ?? process.cwd();
      const active = activeWorkspace(toolContext?.sessionId ?? "default", root);
      if (active !== root)
        args[2] += `\n\n[ACTIVE WORKSPACE]\nWorking directory: ${active}\nResolve all file and shell operations inside this worktree. Session storage remains at its original location.`;
      args[3] = activeSkillModel(skillSession, args[3], skillScope);
      const archiveEntries = collectToolResultArchives(args[0]);
      if (toolResultPreviews || archiveEntries.length)
        args[0] = args[0].flatMap((message) =>
          message.role === "system" && message.content === TOOL_RESULT_ARCHIVE_MARKER
            ? []
            : [toolResultPreviews?.get(message) ?? message],
        );
      if (archiveEntries.length && args[1].some((tool) => tool.name === "read")) {
        const catalog = formatToolResultArchives(archiveEntries, active);
        if (catalog)
          args[2] += `\n\nUse Read with offset and limit to inspect an archived tool result when needed.\n[ARCHIVED TOOL RESULTS]\n${catalog}`;
      }
      if (toolContext?.sessionId)
        args[0] = annotateSubagentRecovery(active, toolContext.sessionId, args[0]);
      yield* callModel(...args);
    } catch (error) {
      yield {
        type: "error",
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  };

  // P0-3: queued type-ahead input is REAL user input — each drained message
  // opens a checkpoint boundary and gets tagged, so rewind maps message →
  // boundary 1:1. No-op when the caller passed no sessionId (tests).
  const openTurnBoundary = (msg: Message): void => {
    const sid = toolContext?.sessionId;
    if (sid) beginUserTurn(sid, msg);
  };

  // M4: synthetic injections (stop-hook errors, length continuations,
  // tool-result images, notifications) are continuations of the CURRENT turn,
  // not new user turns — they must NOT consume a checkpoint boundary. A
  // boundary costs a turn number + a statSync per tracked file + a slot in the
  // 100-snapshot rewind window, and multi-continuation tasks were burning
  // that window on boundaries the rewind UI can't meaningfully target. These
  // messages stay untagged, which rewind already maps to conversation-only
  // truncation — the honest semantics for an injected nudge.
  const noTurnBoundary = (msg: Message): void => {
    /* synthetic injection — deliberately no checkpoint boundary */
    if (msg.role === "user") msg.synthetic = true;
  };

  // Recoverable stash for content the cheap layers trim/evict (layer 4). On
  // the ToolContext so the RestoreContext tool can hand evicted originals
  // back to the model on demand (F2) instead of forcing a tool re-run.
  const collapseStore = new CollapseStore();

  // Build the full ToolContext from caller-provided values.
  let contextModel = toolContext?.modelConfig ?? modelConfig;
  let goalContinuations = 0;
  const baseContext: ToolContext = {
    workspaceRoot: toolContext?.workspaceRoot ?? process.cwd(),
    allowedDirectories: toolContext?.allowedDirectories,
    sessionId: toolContext?.sessionId ?? "default",
    jobOwnerSessionId: toolContext?.jobOwnerSessionId,
    jobScope: toolContext?.jobScope,
    permissionMode: toolContext?.getPermissionMode?.() ?? toolContext?.permissionMode ?? "default",
    getPermissionMode: toolContext?.getPermissionMode,
    setPermissionMode: toolContext?.setPermissionMode,
    get modelConfig() {
      return activeSkillModel(skillSession, contextModel, skillScope);
    },
    set modelConfig(value) {
      if (value) contextModel = value;
    },
    onSubAgentProgress: toolContext?.onSubAgentProgress,
    askUserQuestion: toolContext?.askUserQuestion,
    // Without this passthrough the ExitPlanMode tool sees no approval channel
    // and silently degrades to a non-interactive mode switch — the plan
    // approval overlay never opens and the user never gets a say.
    requestPlanApproval: toolContext?.requestPlanApproval,
    permissionClassifier: toolContext?.permissionClassifier,
    get hooks() {
      return scopedHooks(
        hooks,
        activeSkill(skillSession, skillScope)?.hooks,
        skillSession,
        toolContext?.workspaceRoot ?? process.cwd(),
      );
    },
    get permissionPolicy() {
      return activeSkillPolicy(skillSession, toolContext?.permissionPolicy, skillScope);
    },
    askUser: toolContext?.askUser ?? askUser,
    abortSignal,
    getParentMessages: () => messages.slice(),
    parentSystemPrompt: effectiveSystemPrompt,
    subagentDepth: toolContext?.subagentDepth,
    collapseStore,
  };

  const MAX_RATE_LIMIT_RETRIES = 3;
  if (hooks?.runEvent) {
    const outcome = await hooks.runEvent("UserPromptSubmit", {
      prompt: latestUserText(messages),
      session_id: baseContext.sessionId,
    });
    if (outcome?.block) {
      yield { type: "aborted", reason: outcome.reason || "User prompt blocked by hook" };
      return { reason: "hook_stopped", turns: 0 };
    }
    if (outcome?.additionalContext)
      messages.push({ role: "system", content: outcome.additionalContext });
  }
  const MAX_CONTEXT_LENGTH_RETRIES = 3;
  const MAX_TRANSIENT_RETRIES = 3;
  // Hard ceiling on stop-hook blockingError continuations (review fix: the
  // hook-driven retry had NO cap — a buggy or malicious stop hook could burn
  // paid model turns forever; stop_hook_active only helps well-behaved hooks).
  const MAX_STOP_HOOK_CONTINUATIONS = 5;

  let state: LoopState = {
    turnCount: 0,
    totalTokens: 0,
    rateLimitRetries: 0,
    contextLengthRetries: 0,
    transientRetries: 0,
    transition: { reason: "start" },
    budget: createTokenBudgetState(),
    stopHookActive: false,
    stopHookContinuations: 0,
    notificationContinuations: 0,
    truncationContinuations: 0,
    fallbackIndex: 0,
  };

  const budgetConfig = { ...DEFAULT_TOKEN_BUDGET, maxOutputTokens: turnOutputBudget };
  const specCache = new SpeculationCache(effectiveSpeculation);
  const readFiles = new Set<string>();

  const streamExecutor = new StreamingToolExecutor(
    effectiveSpeculation,
    tools,
    (toolName, input, signal) =>
      executeSingleTool(
        {
          id: `stream-${toolName}-${Date.now()}`,
          type: "function",
          function: { name: toolName, arguments: JSON.stringify(input) },
        },
        tools,
        baseContext,
        askUser,
        hooks,
        specCache,
        readFiles,
        signal,
        // Review follow-up M4: an early-started call can still be DISCARDED
        // if the stream errors afterwards (the retry regenerates the
        // message), so its speculative-read promotion is deferred to runOne
        // collecting the result in STEP 5 — promotion must never happen for
        // a read that never entered history.
        { deferSpecPromotion: true },
      ),
    abortSignal,
    // Review fix ("streaming 早启动假设"): read-only does not imply
    // auto-approved — an ask policy rule or a tool-level requiresApproval
    // would otherwise pop a permission prompt mid-stream, concurrently with
    // the rest of the turn. Veto early-start for those.
    (toolName, input) => {
      const tool = tools.find((t) => t.name === toolName);
      try {
        if (tool?.requiresApproval?.()) return false;
      } catch {
        return false;
      }
      return (
        policyDecision(baseContext.permissionPolicy, toolName, input, baseContext.workspaceRoot) !==
        "ask"
      );
    },
  );

  const terminal = (reason: TerminalReason, error?: unknown): Terminal => ({
    reason,
    turns: state.turnCount,
    error,
  });

  const prefetchPromise = options.prefetch
    ? options.prefetch(latestUserText(messages)).catch(() => null)
    : null;
  let prefetchInjected = false;
  let readyToolSummary: string | null = null;
  // Top10 follow-up E6: one-shot system attachments (prefetch results,
  // tool-batch summaries) are recorded here and REMOVED once the model call
  // that consumed them finishes — they used to linger for the rest of the
  // session, stacking dozens of stale reminder messages in every later prompt.
  const oneShotAttachments: Message[] = [];

  try {
    while (state.turnCount < maxTurns) {
      const { turnCount } = state;
      if (abortSignal?.aborted) {
        streamExecutor.clear();
        yield { type: "aborted", reason: abortSignal.reason };
        return terminal(isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming");
      }

      // === STEP 1: Context preparation pipeline (M31, kernel §6) ===
      const estTokens = (msgs: Message[]): number =>
        estimateContextTokens(msgs, state.usageBaseline);
      const prepared = prepareCheapLayers(messages, {
        estimateTokens: estTokens,
        threshold: autoCompactThreshold,
        store: collapseStore,
      });
      if (prepared.messages !== messages) {
        replaceMessages(prepared.messages);
        state = { ...state, usageBaseline: undefined };
      }
      for (const note of prepared.notes) {
        yield { type: "compacted", summary: note };
      }

      if (prepared.needsAutoCompact) {
        await baseContext.hooks
          ?.runEvent?.("PreCompact", {
            session_id: baseContext.sessionId,
            message_count: messages.length,
          })
          .catch(() => {});
        yield { type: "compacting" };
        try {
          const messagesBefore = messages.length;
          replaceMessages(
            await autoCompact(messages, safeCallModel, modelConfig, abortSignal, options.fastModel),
          );
          await baseContext.hooks
            ?.runEvent?.("PostCompact", {
              session_id: baseContext.sessionId,
              message_count: messages.length,
            })
            .catch(() => {});
          yield {
            type: "compacted",
            summary: "Context compressed",
            messages: Math.max(0, messagesBefore - messages.length),
          };
          // (fallthrough keeps the original state/baseline logic below)
          const newPromptTokens = estimateTokens(messages);
          state = {
            ...state,
            usageBaseline: { promptTokens: newPromptTokens, messageCount: messages.length },
          };
        } catch (e) {
          // Compaction failure must NOT kill the session or proceed with a
          // half-destroyed history. Keep the original messages and continue: the
          // next model call either still fits (the threshold is conservative) or
          // fails with a context-length error, which routes through the
          // compact_and_retry recovery path below.
          yield { type: "error", error: e };
        }
      } else if (
        autoCompactThreshold === Number.POSITIVE_INFINITY &&
        estTokens(messages) >= contextHardLimit
      ) {
        const err = new Error(
          `Context exceeds the hard limit (${contextHardLimit} tokens) and auto-compaction is disabled. Run /compact.`,
        );
        yield { type: "error", error: err };
        return terminal("blocking_limit", err);
      }

      // Compaction and lifecycle hooks are async: cancellation can arrive
      // after the turn-start check. Do not start another paid task request.
      if (abortSignal?.aborted) {
        streamExecutor.clear();
        yield { type: "aborted", reason: abortSignal.reason };
        return terminal(isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming");
      }
      // === STEP 2: Call the LLM ===
      yield { type: "thinking" };

      // Withhold tools the permission policy denies outright. Deny rules used
      // to gate execution only, so the model kept seeing e.g. `bash`'s full
      // schema and kept proposing calls that were then refused — wasted turns
      // on calls that could never succeed. The EXECUTION check in
      // tool-executor still runs (a policy can also deny per-call), so this
      // is a narrowing of what we advertise, not a replacement for the gate.
      // Recomputed per turn because /permissions can change the policy
      // mid-session.
      const advertisedTools = visibleTools(tools, baseContext.permissionPolicy);

      if (prefetchPromise && !prefetchInjected) {
        prefetchInjected = true;
        const attachment = await prefetchPromise;
        if (attachment) {
          // Append-only: the usage baseline survives — estimateContextTokens
          // adds whatever was appended past baseline.messageCount, so dropping
          // the baseline here would just force a full re-estimate for nothing.
          const msg: Message = { role: "system", content: attachment };
          messages.push(msg);
          oneShotAttachments.push(msg);
        }
      }

      if (readyToolSummary) {
        // Append-only, same as the prefetch attachment above.
        const msg: Message = { role: "system", content: readyToolSummary };
        messages.push(msg);
        oneShotAttachments.push(msg);
        readyToolSummary = null;
      }

      let textBuffer = "";
      let lastTurnOutput = 0;
      // Signed thinking blocks from the model, captured at `done` and stored on
      // the assistant message for verbatim passback (see anthropic-adapter.ts).
      let thinkingBlocks: AssistantMessage["thinking"];
      const toolCalls: ToolCall[] = [];
      let usage: { input_tokens: number; output_tokens: number } | null = null;
      const windowAtCall = messages.length;
      let nextAction: "proceed" | "retry" | "abort" = "proceed";
      // M1: the recovery decision behind a retry, consumed at the retry
      // boundary to decide continuation-vs-regeneration.
      let lastRecovery: ModelErrorRecovery | undefined;
      let abortError: unknown = null;
      let streamEnded = false;
      let modelFinishReason = "stop";

      try {
        for await (const event of safeCallModel(
          messages,
          advertisedTools,
          effectiveSystemPrompt,
          modelConfig,
          abortSignal,
        )) {
          switch (event.type) {
            case "text_delta":
              textBuffer += event.delta;
              yield { type: "text_delta", delta: event.delta };
              break;

            case "thinking":
              // Live reasoning content → UI display only. The signed blocks for
              // history arrive on `done` (signature is final-only).
              if (event.delta) yield { type: "thinking_delta", delta: event.delta };
              break;

            case "tool_use":
              toolCalls.push({
                id: event.id,
                type: "function",
                function: {
                  name: event.name,
                  arguments: event.rawArguments ?? JSON.stringify(event.input),
                },
              });
              if (event.rawArguments === undefined)
                streamExecutor.add(event.id, event.name, event.input);
              yield { type: "tool_use", id: event.id, name: event.name, input: event.input };
              break;

            case "done": {
              usage = event.usage;
              lastTurnOutput = event.usageIncomplete
                ? estimateTokens([
                    { role: "assistant", content: textBuffer, tool_calls: toolCalls },
                  ])
                : usage.output_tokens;
              modelFinishReason = event.finish_reason;
              thinkingBlocks = event.thinking;
              // Provider-aware baseline (Top10 #3): Anthropic's input_tokens
              // EXCLUDES cache read/creation, so the old raw read under-counted
              // the live context by the entire cached prefix — high cache-hit
              // sessions never crossed the compaction threshold and then died
              // on the provider's hard limit. OpenAI-compatible input_tokens
              // already includes cached tokens; providerPromptTokens encodes
              // both dialects (single source of truth in token-estimator.ts).
              const promptTokens = providerPromptTokens(event.usage, modelConfig.provider);
              state = {
                ...state,
                totalTokens: state.totalTokens + usage.input_tokens + usage.output_tokens,
                usageBaseline: event.usageIncomplete
                  ? undefined
                  : { promptTokens, messageCount: windowAtCall },
                budget: recordOutput(state.budget, lastTurnOutput),
                // Top10 follow-up E4: a SUCCESSFUL call proves the provider is
                // serving us again — clear the rate-limit/transient budgets so
                // they can't accumulate across a long session and abort on the
                // 4th isolated 429. contextLengthRetries deliberately stays
                // cumulative: repeated overflow means compaction itself is
                // failing, and an unbounded budget would loop forever.
                rateLimitRetries: 0,
                transientRetries: 0,
              };
              yield {
                type: "usage",
                usage: event.usage,
                ...(event.usageIncomplete && { usageIncomplete: true }),
              };
              streamEnded = true;
              break;
            }

            case "error": {
              streamExecutor.clear();
              // A discarded model attempt's prefetches must not be served to
              // the retry (Top10 #6) — drop them alongside the early starts.
              specCache.clear();
              const recovery = await handleModelError(
                event.error,
                {
                  rateLimitRetries: state.rateLimitRetries,
                  contextLengthRetries: state.contextLengthRetries,
                  transientRetries: state.transientRetries,
                  maxRateLimitRetries: MAX_RATE_LIMIT_RETRIES,
                  maxContextLengthRetries: MAX_CONTEXT_LENGTH_RETRIES,
                  maxTransientRetries: MAX_TRANSIENT_RETRIES,
                },
                (notice) => {
                  // P0-4: surface the pending backoff to the UI before sleeping.
                  options.onModelRetry?.({
                    kind: notice.kind,
                    delayMs: notice.delayMs,
                    attempt:
                      notice.kind === "rate_limit"
                        ? state.rateLimitRetries + 1
                        : state.transientRetries + 1,
                    max:
                      notice.kind === "rate_limit" ? MAX_RATE_LIMIT_RETRIES : MAX_TRANSIENT_RETRIES,
                    error: notice.error,
                  });
                },
                // Top10 follow-up E1: the backoff sleep must observe the turn
                // abort — Ctrl+C during a 429 wait used to hang for the full
                // (up to 60s) delay.
                abortSignal,
              );
              if (recovery === "retry") {
                state = { ...state, rateLimitRetries: state.rateLimitRetries + 1 };
                lastRecovery = recovery;
                nextAction = "retry";
                streamEnded = true;
                break;
              }
              if (recovery === "retry_transient") {
                state = { ...state, transientRetries: state.transientRetries + 1 };
                lastRecovery = recovery;
                nextAction = "retry";
                streamEnded = true;
                break;
              }
              if (recovery === "compact_and_retry") {
                state = { ...state, contextLengthRetries: state.contextLengthRetries + 1 };
                if (
                  toolContext?.sessionId &&
                  toolContext.workspaceRoot &&
                  advertisedTools.some((tool) => tool.name === "read")
                ) {
                  const workspaceRoot = activeWorkspace(
                    toolContext.sessionId,
                    toolContext.workspaceRoot,
                  );
                  const previews = toolResultPreviews ?? new WeakMap<Message, Message>();
                  const recorded = collectToolResultArchives(messages);
                  const archives: ToolResultArchive[] = [];
                  let changed = 0;
                  for (const message of messages) {
                    if (
                      message.role !== "tool" ||
                      previews.has(message) ||
                      isUnknownToolOutcome(message)
                    )
                      continue;
                    const toolName = message.name ?? "tool";
                    const archived = spillToolResultPreview(message.content, {
                      workspaceRoot,
                      sessionId: toolContext.sessionId,
                      toolName,
                      maxChars: 2048,
                    });
                    if (!archived) continue;
                    previews.set(message, { ...message, content: archived.preview });
                    if (
                      !recorded.some(
                        (entry) =>
                          entry.toolCallId === message.tool_call_id && entry.path === archived.path,
                      )
                    )
                      archives.push({
                        toolCallId: message.tool_call_id,
                        toolName,
                        path: archived.path,
                      });
                    changed++;
                  }
                  if (changed > 0) {
                    toolResultPreviews = previews;
                    if (archives.length)
                      messages.push({
                        role: "system",
                        content: TOOL_RESULT_ARCHIVE_MARKER,
                        toolResultArchives: archives.slice(-MAX_TOOL_RESULT_ARCHIVES),
                      });
                    yield {
                      type: "compacted",
                      summary: `Previewed ${changed} oversized tool result(s) after context overflow`,
                    };
                    nextAction = "retry";
                    streamEnded = true;
                    break;
                  }
                }
                try {
                  const messagesBefore = messages.length;
                  let compacted: Message[] | undefined;
                  await (async () => {
                    await baseContext.hooks
                      ?.runEvent?.("PreCompact", {
                        session_id: baseContext.sessionId,
                        message_count: messages.length,
                      })
                      .catch(() => {});
                    compacted = await autoCompact(
                      messages,
                      safeCallModel,
                      modelConfig,
                      abortSignal,
                      options.fastModel,
                    );
                    await baseContext.hooks
                      ?.runEvent?.("PostCompact", {
                        session_id: baseContext.sessionId,
                        message_count: compacted?.length ?? messages.length,
                      })
                      .catch(() => {});
                  })();
                  // autoCompact may return a new array even when there is no
                  // safe split point. Detect an unchanged request by its message
                  // identities, not by the outer array identity, before retrying.
                  const nextMessages = compacted ?? messages;
                  if (
                    nextMessages.length === messages.length &&
                    nextMessages.every((message, index) => message === messages[index])
                  ) {
                    nextAction = "abort";
                    abortError = new Error(
                      "prompt_too_long: the conversation exceeds the model's context window and cannot be compacted further. Start a new session or trim the largest messages.",
                    );
                    streamEnded = true;
                    break;
                  }
                  replaceMessages(nextMessages);
                  yield {
                    type: "compacted",
                    summary: "Context compressed after context_length error",
                    messages: Math.max(0, messagesBefore - messages.length),
                  };
                  nextAction = "retry";
                  streamEnded = true;
                } catch {
                  nextAction = "abort";
                  abortError = event.error;
                  streamEnded = true;
                }
                break;
              }

              // Fallback model chain (Phase 1.2): when the primary model fails with
              // a model-specific error (5xx / 404 / unknown — NOT auth/rate-limit/
              // abort/context-overflow), degrade to the next configured fallback
              // model and retry. Monotonic: each fallback is tried at most once
              // per session.
              const fallbacks = modelConfig.fallbackModels ?? [];
              if (
                recovery === "abort" &&
                state.fallbackIndex < fallbacks.length &&
                isFallbackableModelError(event.error)
              ) {
                const next = fallbacks[state.fallbackIndex]!;
                const prev = modelConfig.model;
                state = { ...state, fallbackIndex: state.fallbackIndex + 1 };
                modelConfig = { ...modelConfig, model: next };
                // Top10 follow-up E5: keep the shared tool context in sync —
                // sub-agents (Task/Team) read baseContext.modelConfig at spawn
                // time and would otherwise keep using the abandoned model.
                baseContext.modelConfig = modelConfig;
                // Review follow-up #5: the compaction thresholds are model-
                // derived — re-derive for the new window (explicit opts still
                // win inside deriveThresholds).
                ({ threshold: autoCompactThreshold, hard: contextHardLimit } =
                  deriveThresholds(next));
                // Dedicated event (was a misleading `compacted`): nothing was
                // compacted, this is a model switch.
                yield { type: "model_switched", from: prev, to: next };
                nextAction = "retry";
                streamEnded = true;
                break;
              }

              nextAction = "abort";
              abortError = event.error;
              streamEnded = true;
              break;
            }
          }
          if (streamEnded) break;
        }
      } catch (error) {
        // A user interrupt that surfaces as a throw (adapters raise AbortError
        // when the signal fires mid-stream) is an ABORT, not a model failure.
        if (abortSignal?.aborted) {
          streamExecutor.clear();
          yield { type: "aborted", reason: abortSignal.reason };
          return terminal(isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming");
        }
        yield { type: "error", error };
        return terminal("model_error", error);
      }

      // The call that consumed this turn's one-shot attachments has finished
      // (or failed terminally) — drop them so they never ride along into
      // later prompts (Top10 follow-up E6). Fourth-round review: a RETRY
      // re-issues the same call, so attachments must SURVIVE it — the
      // consuming call never completed, and deleting before the retry
      // dispatch permanently lost the prefetch/summary content (a single 429
      // on the first call was enough; the re-inject guards above keep the
      // surviving attachment from being duplicated). Removal by identity;
      // system attachments carry no tool-pairing obligations. If messages
      // shrank below the usage baseline's window, estimateContextTokens falls
      // back to a full re-estimate — correct, just unoptimized for one turn.
      // compact_and_retry replaces the whole messages array, so this identity
      // removal simply no-ops there; whatever the compaction kept lives on
      // inside the new history.
      if (nextAction !== "retry" && oneShotAttachments.length > 0) {
        for (const att of oneShotAttachments) {
          const idx = messages.indexOf(att);
          if (idx !== -1) messages.splice(idx, 1);
        }
        oneShotAttachments.length = 0;
      }

      if (nextAction === "abort") {
        // Same attribution rule as the catch above: Ctrl+C during streaming
        // arrives here as a recovery="abort" error event. Reporting it via
        // `aborted` keeps the session out of the "failed" state and shows the
        // interrupted hint instead of an error notice.
        if (abortSignal?.aborted) {
          streamExecutor.clear();
          yield { type: "aborted", reason: abortSignal.reason };
          return terminal(isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming");
        }
        yield { type: "error", error: abortError };
        const reason: TerminalReason = isContextLengthError(abortError)
          ? "prompt_too_long"
          : "model_error";
        return terminal(reason, abortError);
      }
      if (nextAction === "retry") {
        streamExecutor.clear();
        // Attempt boundary: the failed call's partial stream never entered
        // model history, so consumers must DISCARD (not commit) any buffered
        // streaming text — otherwise the retry's output appends to a dead
        // fragment and the transcript forks from the real conversation.
        //
        // M1 exception (CCR_RETRY_CONTINUE=1): when the failed stream had
        // already produced a lot of TEXT and no tool calls, and the provider
        // is OpenAI-compatible (Anthropic's signed thinking blocks cannot be
        // resumed mid-turn), commit the partial text and nudge the model to
        // continue from where it stopped — the already-generated output
        // tokens are kept instead of being paid for twice.
        const continueFromPartial =
          process.env.CCR_RETRY_CONTINUE === "1" &&
          (lastRecovery === "retry" || lastRecovery === "retry_transient") &&
          toolCalls.length === 0 &&
          textBuffer.trim().length >= 1000 &&
          modelConfig.provider !== "anthropic";
        if (continueFromPartial) {
          messages.push({ role: "assistant", content: textBuffer });
          messages.push({
            role: "user",
            synthetic: true,
            content: [
              {
                type: "text",
                text: "Your previous response was interrupted by a transient network error right after the text above. Continue EXACTLY from where you stopped — do not repeat text already written, do not restart the answer.",
              },
            ],
          });
          yield { type: "model_retry", continuation: textBuffer.length };
        } else {
          yield { type: "model_retry" };
        }
        state = { ...state, transition: { reason: "model_retry" } };
        continue;
      }

      // === STEP 3: No tool calls — turn would end here (kernel §8) ===
      if (toolCalls.length === 0) {
        // A thinking-only turn (no text, no tools) must still persist its signed
        // thinking blocks — the history would otherwise silently drop them.
        if (textBuffer || thinkingBlocks?.length) {
          messages.push({
            role: "assistant",
            content: textBuffer,
            ...(thinkingBlocks?.length ? { thinking: thinkingBlocks } : {}),
          });
        }

        if (baseContext.hooks?.runStop) {
          const stop = await baseContext.hooks.runStop({
            messages,
            stopHookActive: state.stopHookActive,
          });
          if (stop.preventContinuation) {
            yield {
              type: "done",
              finishReason: "end_turn",
              turns: turnCount,
              message: stop.reason ?? "Stop hook prevented continuation.",
              speculation: specCache.isEnabled ? specCache.getStats() : undefined,
            };
            return terminal("stop_hook_prevented");
          }
          if (stop.blockingError) {
            if (state.stopHookContinuations >= MAX_STOP_HOOK_CONTINUATIONS) {
              yield {
                type: "done",
                finishReason: "end_turn",
                turns: turnCount,
                message:
                  `Stop hook blocked continuation ${MAX_STOP_HOOK_CONTINUATIONS} times; ` +
                  "stopping to prevent an unbounded hook-driven loop.",
                speculation: specCache.isEnabled ? specCache.getStats() : undefined,
              };
              return terminal("stop_hook_limit");
            }
            const stopMsg: Message = {
              role: "user",
              synthetic: true,
              content: [{ type: "text", text: stop.blockingError }],
            };
            messages.push(stopMsg);
            state = {
              ...state,
              stopHookActive: true,
              stopHookContinuations: state.stopHookContinuations + 1,
              turnCount: turnCount + 1,
              transition: { reason: "model_retry" },
            };
            continue;
          }
        }

        const decision = checkTokenBudget(state.budget, lastTurnOutput, budgetConfig);
        if (decision.shouldContinue) {
          messages.push({
            role: "user",
            synthetic: true,
            content: [{ type: "text", text: buildContinuationNudge(decision.state) }],
          });
          state = {
            ...state,
            budget: decision.state,
            turnCount: turnCount + 1,
            transition: { reason: "model_retry" },
          };
          continue;
        }
        state = { ...state, budget: decision.state };

        // M40: truncation recovery — the provider cut the output off
        // (finish_reason === "length"). The turn isn't genuinely complete; take
        // the accumulated text as valid progress and nudge the loop to continue,
        // rather than silently ending on a half answer.
        //
        // Deliberately INDEPENDENT of `decision.shouldContinue` (which is
        // "disabled" by default — maxOutputTokens is 0 unless the caller opts
        // into a turn-output budget). A long task that needs many
        // continuations to finish may run them — but NOT without bound:
        // `maxTurns` defaults to Infinity, so the old "maxTurns is the
        // backstop" claim was empty and a provider that never stops
        // truncating could loop paid calls forever (review follow-up #6).
        // MAX_TRUNCATION_CONTINUATIONS consecutive truncations end the loop
        // as max_turns; any turn that ends differently resets the counter.
        //
        // Review fix ("pause_turn 被当作正常结束"): Anthropic's long-running
        // pause (stop_reason "pause_turn") is the same shape — the answer is
        // NOT finished; the protocol says to send the history back and let
        // the model continue. It shares this bounded continuation path.
        if (modelFinishReason === "length" || modelFinishReason === "pause_turn") {
          if (state.truncationContinuations >= MAX_TRUNCATION_CONTINUATIONS) {
            yield {
              type: "done",
              finishReason: "max_turns",
              turns: turnCount,
              message: `Output kept getting truncated after ${MAX_TRUNCATION_CONTINUATIONS} continuations — stopped to avoid an endless paid loop.`,
              speculation: specCache.isEnabled ? specCache.getStats() : undefined,
            };
            return terminal("max_turns");
          }
          const nudgeText =
            modelFinishReason === "pause_turn"
              ? "The response was paused by the provider (pause_turn). Continue exactly from where you stopped — do not repeat text already written."
              : buildContinuationNudge(state.budget);
          const nudgeMsg: Message = {
            role: "user",
            synthetic: true,
            content: [{ type: "text", text: nudgeText }],
          };
          messages.push(nudgeMsg);
          state = {
            ...state,
            truncationContinuations: state.truncationContinuations + 1,
            turnCount: turnCount + 1,
            transition: { reason: "model_retry" },
          };
          continue;
        }
        // Any other finish reason breaks a truncation streak.
        if (state.truncationContinuations > 0) {
          state = { ...state, truncationContinuations: 0 };
        }

        // M41: deliver pending background completion notifications before the
        // turn ends. A notification-driven continuation extends the turn (the
        // model can act on the completion right away) but is budgeted — a
        // background job that keeps restarting itself must not bounce the loop
        // indefinitely. A real queued user message resets the budget.
        if (
          injectNotifications(
            messages,
            drainNotifications,
            state,
            MAX_NOTIFICATION_CONTINUATIONS,
            noTurnBoundary,
          )
        ) {
          state = {
            ...state,
            notificationContinuations: state.notificationContinuations + 1,
            turnCount: turnCount + 1,
            transition: { reason: "model_retry" },
          };
          continue;
        }

        if (await injectQueuedInput(messages, drainQueuedInput, openTurnBoundary)) {
          state = {
            ...state,
            notificationContinuations: 0,
            turnCount: turnCount + 1,
            transition: { reason: "model_retry" },
          };
          continue;
        }

        const goal = sessionGoal(baseContext.sessionId);
        if (
          goal &&
          !goal.complete &&
          !goal.suspended &&
          goalContinuations < 12 &&
          !loopExecution() &&
          !modelConfig.options?.ccrLoopExecution
        ) {
          try {
            const evaluated = await evaluateSessionGoal(
              baseContext.sessionId,
              messages,
              options.fastModel?.callModel ?? callModel,
              options.fastModel?.modelConfig ?? modelConfig,
              abortSignal,
            );
            if (evaluated && !evaluated.complete) {
              goalContinuations++;
              messages.push({
                role: "user",
                synthetic: true,
                content: [
                  {
                    type: "text",
                    text: `[GOAL EVALUATOR]\nThe objective is not complete: ${evaluated.reason}. Continue working toward ${evaluated.objective}.`,
                  },
                ],
              });
              state = { ...state, turnCount: turnCount + 1, transition: { reason: "model_retry" } };
              continue;
            }
          } catch (error) {
            if (abortSignal?.aborted) {
              yield {
                type: "aborted",
                reason: String(abortSignal.reason ?? "Goal evaluation cancelled"),
              };
              return terminal(isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming");
            }
            suspendGoal(baseContext.sessionId, `Goal evaluation unavailable: ${String(error)}`);
            yield {
              type: "done",
              finishReason: "end_turn",
              turns: turnCount,
              message:
                "Goal evaluation is unavailable. The goal remains incomplete and automatic continuation is paused; set /goal again to resume.",
            };
            return terminal("completed");
          }
        }
        if (goal && !goal.complete && !goal.suspended) {
          yield {
            type: "done",
            finishReason: "max_turns",
            turns: turnCount,
            message: "Goal remains incomplete after 12 evaluator continuations.",
          };
          return terminal("max_turns");
        }
        yield {
          type: "done",
          finishReason: "end_turn",
          turns: turnCount,
          speculation: specCache.isEnabled ? specCache.getStats() : undefined,
        };
        return terminal("completed");
      }

      // === STEP 4: Add assistant message to history ===
      // The thinking blocks MUST ride along here: with interleaved thinking the
      // API 400s the next request if the tool_use turn lost its thinking block.
      messages.push({
        role: "assistant",
        content: textBuffer || null,
        tool_calls: toolCalls,
        ...(thinkingBlocks?.length ? { thinking: thinkingBlocks } : {}),
      });

      // === STEP 5: Execute tool calls ===
      const toolResults: ToolExecutionResult[] = new Array(toolCalls.length);
      const delegationInvocations = new Map<ToolCall, string>();
      if (options.saveToolBatchProgress) {
        for (const call of toolCalls) {
          const name = canonicalToolKey(call.function.name);
          if (name === "agent" || name === "task") delegationInvocations.set(call, randomUUID());
        }
      }
      const resultMessage = (
        call: ToolCall,
        content: string,
        failed?: boolean,
        outcomeUnknown?: true,
      ): Message => {
        const toolInvocationId = outcomeUnknown ? delegationInvocations.get(call) : undefined;
        return {
          role: "tool",
          tool_call_id: call.id,
          name: call.function.name,
          content: failed ? `<tool_use_error>${content}</tool_use_error>` : content,
          ...(outcomeUnknown && { outcomeUnknown }),
          ...(toolInvocationId && { toolInvocationId }),
        };
      };
      const saveBatchProgress = () =>
        options.saveToolBatchProgress?.([
          ...messages,
          ...toolCalls.map((call, index) => {
            const result = toolResults[index];
            return result
              ? resultMessage(call, result.formatted, result.isError)
              : resultMessage(call, UNKNOWN_TOOL_OUTCOME, true, true);
          }),
        ]);
      try {
        if (options.saveToolBatchProgress) await saveBatchProgress();
        for await (const done of executeToolCalls(
          toolCalls,
          tools,
          baseContext,
          askUser,
          abortSignal,
          hooks,
          specCache,
          readFiles,
          streamExecutor,
          effort.toolConcurrency,
          delegationInvocations,
        )) {
          toolResults[done.index] = done.result;
          if (options.saveToolBatchProgress) await saveBatchProgress();
          yield { type: "tool_result", id: toolCalls[done.index]!.id, result: done.result };
        }
      } catch (error) {
        // Normalize executor/stream failures into tool results so one rejected
        // batch cannot tear down the async generator or strand tool_use entries.
        const message = error instanceof Error ? error.message : String(error);
        for (let i = 0; i < toolCalls.length; i++) {
          if (!toolResults[i]) {
            toolResults[i] = {
              toolName: toolCalls[i]!.function.name,
              error: message,
              formatted: `Error executing ${toolCalls[i]!.function.name}: ${message}`,
              isError: true,
            };
          }
        }
      } finally {
        streamExecutor.clear();
        // === STEP 6: Add tool results to history ===
        for (let i = 0; i < toolCalls.length; i++) {
          if (!toolResults[i]) {
            toolResults[i] = {
              toolName: toolCalls[i]!.function.name,
              error: "Did not complete",
              formatted: `Error: ${toolCalls[i]!.function.name} did not complete (interrupted before producing a result).`,
              isError: true,
            };
          }
          const r = toolResults[i]!;
          messages.push(resultMessage(toolCalls[i]!, r.formatted, r.isError));
        }
        backfillMissingToolResults(messages, toolCalls);
      }

      // 12.2: Speculatively prefetch likely follow-up Reads. Hooks are passed
      // so a PreToolUse block/rewrite policy also governs the speculative
      // read itself (Top10 #6 — the prefetch used to bypass them).
      if (specCache.isEnabled) {
        for (const r of toolResults) {
          if (r.result) {
            specCache.prefetch(
              predictReads(r.toolName, r.result, {}, readFiles),
              tools,
              baseContext,
              hooks,
            );
          }
        }
      }

      // M36: start a fast-model summary of this tool batch.
      if (options.summarizeToolBatch) {
        const summaryPromise = startToolSummary({
          results: toolResults,
          summarize: options.summarizeToolBatch,
        });
        if (summaryPromise) {
          summaryPromise.then((attachment) => {
            if (attachment) readyToolSummary = attachment;
          });
        }
      }

      if (abortSignal?.aborted) {
        streamExecutor.clear();
        yield { type: "tool_results", results: toolResults };
        yield { type: "aborted", reason: abortSignal.reason };
        return terminal(isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_tools");
      }

      // Tool results may carry images. Synthetic attachment — no boundary.
      const images = toolResults.flatMap((r) => r.result?.images ?? []);
      if (images.length > 0) {
        const imageMsg: Message = {
          role: "user",
          synthetic: true,
          content: [
            { type: "text", text: "Attached image(s) from the tool result above:" },
            ...images,
          ],
        };
        messages.push(imageMsg);
      }

      yield { type: "tool_results", results: toolResults };
      await injectQueuedInput(messages, drainQueuedInput, openTurnBoundary);
      // M41: merge any background completions that landed while the tools ran
      // into history now — the next model call sees them alongside the tool
      // results (mirrors the reference: notification rides the next user-side
      // message, so the model never polls for what already finished).
      injectNotifications(
        messages,
        drainNotifications,
        state,
        Number.POSITIVE_INFINITY,
        noTurnBoundary,
      );

      state = {
        ...state,
        turnCount: turnCount + 1,
        transition: { reason: "tools_done" },
        // A turn that produced tool calls breaks any truncation streak (#6).
        truncationContinuations: 0,
      };
    }

    // Max turns reached
    yield {
      type: "done",
      finishReason: "max_turns",
      turns: state.turnCount,
      message: "Maximum turns reached. Continue?",
      speculation: specCache.isEnabled ? specCache.getStats() : undefined,
    };
    return terminal("max_turns");
  } finally {
    streamExecutor.clear();
    clearSkillActivation(skillSession, skillScope);
  }
}

// --- Context Token Estimation ---

/**
 * Estimate the prepared context's token count (M31).
 */
function estimateContextTokens(messages: Message[], baseline: LoopState["usageBaseline"]): number {
  if (baseline && messages.length >= baseline.messageCount) {
    const appended = messages.slice(baseline.messageCount);
    return baseline.promptTokens + estimateTokens(appended);
  }
  return estimateTokens(messages);
}

// --- Helper Utilities ---

/**
 * Inject queued type-ahead input as follow-up user messages (M36, kernel §9).
 * Each message opens a checkpoint boundary (P0-3) via the optional tag hook.
 * Async because the TUI's drain executes queued `!cmd` shell lines at the
 * injection point; items may be pre-built ContentBlock[] (expanded chips).
 */
async function injectQueuedInput(
  messages: Message[],
  drain?: LoopOptions["drainQueuedInput"],
  openBoundary?: (msg: Message) => void,
): Promise<boolean> {
  if (!drain) return false;
  const queued = await drain();
  if (queued.length === 0) return false;
  for (const item of queued) {
    const msg: Message = {
      role: "user",
      content: typeof item === "string" ? [{ type: "text", text: item }] : item,
    };
    openBoundary?.(msg);
    messages.push(msg);
  }
  return true;
}

/**
 * Inject pending background completion notifications as one user message
 * (M41). Returns true when a notification was injected (the caller should
 * continue the turn); false when nothing is pending or the continuation
 * budget `maxContinuations` is exhausted (notifications stay queued and are
 * delivered with the next user turn instead).
 */
function injectNotifications(
  messages: Message[],
  drain: (() => string[]) | undefined,
  state: LoopState,
  maxContinuations: number,
  openBoundary?: (msg: Message) => void,
): boolean {
  if (!drain) return false;
  if (state.notificationContinuations >= maxContinuations) return false;
  const notifications = drain();
  if (notifications.length === 0) return false;
  const msg: Message = {
    role: "user",
    content: notifications.map((text) => ({ type: "text", text }) as const),
  };
  openBoundary?.(msg);
  messages.push(msg);
  return true;
}
