import { autoCompact, latestUserText } from "./auto-compact.js";
import { CollapseStore, collectToolResultArchives } from "./context-pipeline.js";
import { QUERY_DEADLINE_REACHED } from "./delegation-budget.js";
import {
  getEffort,
  getEffortStrategy,
  resolveModelOutputLimit,
  withEffortInstruction,
} from "./effort.js";
import { isContextLengthError } from "./error-recovery.js";
import {
  advanceTurn,
  initialLoopState,
  prepareContinuation,
  terminal,
} from "./query/loop-state.js";
import { type AttemptResult, requestModel } from "./query/model-attempt.js";
import { executeBatch, startToolRuntime } from "./query/tool-batch.js";
import { createToolContext } from "./query/tool-context.js";
import { completeResponse } from "./query/turn-completion.js";
import { createModelView, prepareTurnContext } from "./query/turn-context.js";
import { turnPrompt } from "./query/turn-prompt.js";
import { injectNotifications, injectQueuedInput } from "./query/user-input.js";
import { activeSkillModel, clearSkillActivation } from "./scoped-execution.js";
import { SpeculationCache } from "./speculation.js";
import { drainSubagentInbox, subagentDepthLimit } from "./subagent-scheduler.js";
import { renderToolDiscovery } from "./system-prompt.js";
import { discoverTools } from "./tools/discovery.js";
import { waitForAgentResult } from "./tools/job-store.js";
import { canonicalToolKey } from "./tools/utils/official-names.js";
import type {
  AskUserFn,
  LoopEvent,
  LoopOptions,
  Message,
  ModelCaller,
  ModelConfig,
  Terminal,
  TerminalReason,
  Tool,
} from "./types.js";
import { isToolResultError, isUnknownToolOutcome } from "./types.js";
import { isInterrupt } from "./utils/cancellation.js";
import { activeWorkspace } from "./worktrees.js";

// Default approver used when the caller (CLI) does not supply one.
const defaultAskUser: AskUserFn = async () => true;

/**
 * Shared compaction budget for SUB-AGENT loops (Task/Team/workflow workers).
 * Deliberately far below the main loop's model-derived threshold: workers run
 * short, focused tasks and a compact worker context keeps fan-out cheap. One
 * constant instead of private copies in team.ts / workflow.ts that can drift
 * (Top10 follow-up #24 convergence).
 */
export const WORKER_COMPACT_THRESHOLD = 50_000;

function recoverToolIds(messages: Message[]): Set<string> {
  const usedToolCallIds = new Set(
    collectToolResultArchives(messages).map((entry) => entry.toolCallId),
  );
  for (const message of messages) {
    if (message.role === "tool") {
      usedToolCallIds.add(message.tool_call_id);
      if (message.isError === undefined && isToolResultError(message)) {
        // Keep status when compaction or recovery later replaces the legacy text.
        if (isUnknownToolOutcome(message)) message.outcomeUnknown = true;
        message.isError = true;
      }
    }
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) usedToolCallIds.add(call.id);
    }
  }

  return usedToolCallIds;
}

/** Orchestrate a single query. Provider retries preserve turn count, while
 * tool batches and continuation requests advance it exactly once. */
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
    systemPrompt,
    abortSignal,
    queryDeadlineAt,
    toolContext,
    askUser = defaultAskUser,
    hooks = toolContext?.hooks,
    speculation = true,
    requireToolBatchCheckpoint,
    drainQueuedInput,
    drainNotifications,
    awaitBackgroundAgent,
    applyEffortInstruction = true,
  } = options;
  if ((toolContext?.subagentDepth ?? 0) >= subagentDepthLimit() && !toolContext?.subagentFork)
    tools = tools.filter((tool) => canonicalToolKey(tool.name) !== "agent");
  const worker = toolContext?.subagentExecution;
  const waitForBackground =
    awaitBackgroundAgent ??
    (worker && toolContext?.interactiveSubagents
      ? () => waitForAgentResult(worker.backgroundChildren, abortSignal)
      : undefined);
  let parentTools = tools;
  const loadedMcpTools = new Set<string>();

  const effort = getEffortStrategy(modelConfig.options);
  const effectiveSystemPrompt = applyEffortInstruction
    ? withEffortInstruction(systemPrompt, modelConfig.options)
    : systemPrompt;
  const effectiveSpeculation =
    speculation && effort.speculation && requireToolBatchCheckpoint !== true;
  const deadlineElapsed = () => queryDeadlineAt !== undefined && Date.now() >= queryDeadlineAt;

  const skillSession = toolContext?.sessionId ?? "default";
  const skillScope = toolContext?.skillScopeId;

  // Recoverable stash for content the cheap layers trim/evict (layer 4). On
  // the ToolContext so the RestoreContext tool can hand evicted originals
  // back to the model on demand (F2) instead of forcing a tool re-run.
  const collapseStore = new CollapseStore();

  const { safeCallModel, previewOversizedResults } = createModelView(messages, callModel, options);
  const baseContext = createToolContext({
    options,
    askUser,
    modelConfig,
    messages,
    effectiveSystemPrompt,
    collapseStore,
    getParentTools: () => parentTools,
  });
  const compactHistory = () =>
    autoCompact(messages, safeCallModel, modelConfig, abortSignal, options.fastModel, {
      workspaceRoot: activeWorkspace(baseContext.sessionId, baseContext.workspaceRoot),
      sessionId: baseContext.sessionId,
      store: collapseStore,
    });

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

  let state = initialLoopState(messages);
  let previousModelResponseSeconds = 0;
  let previousToolTurnIncomplete = false;

  const specCache = new SpeculationCache(effectiveSpeculation);
  const readFiles = new Set<string>();

  const usedToolCallIds = recoverToolIds(messages);
  const runtime = startToolRuntime({
    tools,
    baseContext,
    askUser,
    hooks,
    specCache,
    readFiles,
    options,
    toolConcurrency: effort.toolConcurrency,
  });
  const { streamExecutor } = runtime;
  const discoveryQuery = latestUserText(messages);
  const prefetchPromise = options.prefetch
    ? options.prefetch(discoveryQuery).catch(() => null)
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
      if (abortSignal?.aborted) {
        streamExecutor.clear();
        yield { type: "aborted", reason: abortSignal.reason };
        return terminal(
          state,
          isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming",
        );
      }
      if (deadlineElapsed()) {
        const error = new Error(QUERY_DEADLINE_REACHED);
        yield { type: "error", error };
        return terminal(state, "model_error", error);
      }

      injectNotifications(
        messages,
        worker && (() => drainSubagentInbox(worker, false)),
        state,
        Number.POSITIVE_INFINITY,
      );

      const prepared = yield* prepareTurnContext({
        state,
        baseContext,
        options,
        modelConfig,
        messages,
        tools,
        collapseStore,
        compactHistory,
      });
      if ("reason" in prepared) return prepared;
      state = prepared.state;
      if (abortSignal?.aborted) {
        streamExecutor.clear();
        yield { type: "aborted", reason: abortSignal.reason };
        return terminal(
          state,
          isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming",
        );
      }
      yield { type: "thinking" };

      // Withhold tools the permission policy denies outright. Deny rules used
      // to gate execution only, so the model kept seeing e.g. `bash`'s full
      // schema and kept proposing calls that were then refused — wasted turns
      // on calls that could never succeed. The EXECUTION check in
      // tool-executor still runs (a policy can also deny per-call), so this
      // is a narrowing of what we advertise, not a replacement for the gate.
      // Recomputed per turn because /permissions can change the policy
      // mid-session.
      // MCP refresh updates the live array in place. Dispatch this response
      // against the definitions it saw, then advertise refreshed tools next time.
      const discovery = discoverTools(tools, baseContext.modelConfig ?? modelConfig, {
        readOnly: baseContext.readOnly,
        permissionPolicy: baseContext.permissionPolicy,
        workspaceRoot: activeWorkspace(baseContext.sessionId, baseContext.workspaceRoot),
        loaded: loadedMcpTools,
        query: discoveryQuery,
      });
      const { requestTools, advertised: advertisedTools } = discovery;
      parentTools = discovery.visible;

      if (prefetchPromise && !prefetchInjected) {
        prefetchInjected = true;
        const attachment = await prefetchPromise;
        if (attachment) {
          // One-shot additions are reconciled against the previous request.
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

      const editModel =
        Number.isFinite(maxTurns) &&
        !worker &&
        advertisedTools.some((tool) =>
          ["edit", "write", "multi_edit"].includes(canonicalToolKey(tool.name)),
        )
          ? activeSkillModel(skillSession, modelConfig, skillScope)
          : undefined;
      const requestSystemPrompt = turnPrompt(
        renderToolDiscovery(effectiveSystemPrompt, discovery),
        {
          baseContext,
          messages,
          state,
          maxTurns,
          editOutputLimit: editModel
            ? resolveModelOutputLimit(
                editModel.model,
                getEffort(editModel.options),
                editModel.maxTokens,
              )
            : undefined,
          queryDeadlineAt,
          previousModelResponseSeconds,
          previousToolTurnIncomplete,
          canRead:
            !!editModel && advertisedTools.some((tool) => canonicalToolKey(tool.name) === "read"),
        },
      );
      let attempt: AttemptResult;
      try {
        attempt = yield* requestModel({
          messages,
          modelConfig,
          baseContext,
          options,
          state,
          streamExecutor,
          specCache,
          usedToolCallIds,
          safeCallModel,
          advertisedTools,
          requestSystemPrompt,
          windowAtCall: prepared.modelView(messages.slice()),
          compactHistory,
          previewOversizedResults,
        });
      } catch (error) {
        // A user interrupt that surfaces as a throw (adapters raise AbortError
        // when the signal fires mid-stream) is an ABORT, not a model failure.
        if (abortSignal?.aborted) {
          streamExecutor.clear();
          yield { type: "aborted", reason: abortSignal.reason };
          return terminal(
            state,
            isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming",
          );
        }
        yield { type: "error", error };
        return terminal(state, "model_error", error);
      }

      if (attempt.action === "retry") {
        state = attempt.state;
        modelConfig = attempt.modelConfig;
        continue;
      }
      // An attachment survives retries and is removed once a response consumes it.
      for (const att of oneShotAttachments) {
        const idx = messages.indexOf(att);
        if (idx !== -1) messages.splice(idx, 1);
      }
      oneShotAttachments.length = 0;

      if (attempt.action === "abort") {
        const abortError = attempt.error;
        if (abortSignal?.aborted) {
          streamExecutor.clear();
          yield { type: "aborted", reason: abortSignal.reason };
          return terminal(
            state,
            isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming",
          );
        }
        yield { type: "error", error: abortError };
        const reason: TerminalReason = isContextLengthError(abortError)
          ? "prompt_too_long"
          : "model_error";
        return terminal(state, reason, abortError);
      }

      state = advanceTurn(attempt.state);
      previousModelResponseSeconds = attempt.responseSeconds;
      const { response } = attempt;
      const { toolCalls, textBuffer, thinkingBlocks } = response;
      // Complete calls can survive a truncated response. Their successful
      // receipts alone do not mean the rest of the edits were submitted.
      previousToolTurnIncomplete =
        toolCalls.length > 0 &&
        (!response.streamEnded ||
          response.modelFinishReason === "length" ||
          response.modelFinishReason === "pause_turn");
      if (!toolCalls.length) {
        const next = yield* completeResponse(response, state, {
          baseContext,
          messages,
          modelConfig,
          options,
          specCache,
          callModel,
          waitForBackground,
        });
        if ("reason" in next) return next;
        state = next;
        continue;
      }
      // The thinking blocks MUST ride along here: with interleaved thinking the
      // API 400s the next request if the tool_use turn lost its thinking block.
      for (const call of toolCalls) usedToolCallIds.add(call.id);
      messages.push({
        role: "assistant",
        content: textBuffer || null,
        tool_calls: toolCalls,
        ...(thinkingBlocks?.length ? { thinking: thinkingBlocks } : {}),
      });

      const failure = yield* executeBatch(runtime, response, {
        messages,
        requestTools,
        state,
        loadedMcpTools,
        receiveSummary: (summary) => {
          readyToolSummary = summary;
        },
      });
      if (failure) return failure;
      await injectQueuedInput(messages, drainQueuedInput, toolContext);
      injectNotifications(messages, drainNotifications, state, Infinity);
      state = prepareContinuation(state, { truncationContinuations: 0 });
    }

    // Max turns reached
    yield {
      type: "done",
      finishReason: "max_turns",
      turns: state.turnCount,
      message: "Maximum turns reached. Continue?",
      speculation: specCache.isEnabled ? specCache.getStats() : undefined,
    };
    return terminal(state, "max_turns");
  } finally {
    streamExecutor.clear();
    clearSkillActivation(skillSession, skillScope);
  }
}
