import { latestUserText } from "../auto-compact.js";
import { armQueryDeadline, QUERY_DEADLINE_REACHED } from "../delegation-budget.js";
import { evaluateSessionGoal, sessionGoal, suspendGoal } from "../goal-runtime.js";
import { loopExecution } from "../loop-execution-context.js";
import type { SpeculationCache } from "../speculation.js";
import { drainSubagentInbox } from "../subagent-scheduler.js";
import type {
  LoopEvent,
  LoopOptions,
  Message,
  ModelCaller,
  ModelConfig,
  Terminal,
  ToolContext,
} from "../types.js";
import {
  closePendingStopReview,
  isSyntheticUserMessage,
  STOP_REVIEW_INSTRUCTION,
} from "../types.js";
import { awaitAbortable, CancellationScope, isInterrupt } from "../utils/cancellation.js";
import { type LoopState, prepareContinuation, terminal } from "./loop-state.js";
import type { ModelResponse } from "./model-attempt.js";
import { buildContinuationNudge, checkTokenBudget, DEFAULT_TOKEN_BUDGET } from "./token-budget.js";
import { injectNotifications, injectQueuedInput } from "./user-input.js";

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
// Hard ceiling on stop-hook blockingError continuations (review fix: the
// hook-driven retry had NO cap — a buggy or malicious stop hook could burn
// paid model turns forever; stop_hook_active only helps well-behaved hooks).
const MAX_STOP_HOOK_CONTINUATIONS = 5;

/** Handle an assistant response without a tool batch. Return the next state or a terminal result. */
export async function* completeResponse(
  response: ModelResponse,
  state: LoopState,
  {
    baseContext,
    messages,
    modelConfig,
    options,
    specCache,
    callModel,
    waitForBackground,
  }: {
    baseContext: ToolContext;
    messages: Message[];
    modelConfig: ModelConfig;
    options: LoopOptions;
    specCache: SpeculationCache;
    callModel: ModelCaller;
    waitForBackground?: () => Promise<void>;
  },
): AsyncGenerator<LoopEvent, LoopState | Terminal> {
  const {
    abortSignal,
    queryDeadlineAt,
    drainNotifications,
    drainQueuedInput,
    toolContext,
    maxTurns = Infinity,
    turnOutputBudget = 0,
  } = options;
  const worker = toolContext?.subagentExecution;
  const { textBuffer, modelFinishReason, lastTurnOutput, thinkingBlocks } = response;
  const { turnCount, responsePrefix: precedingText } = state;
  const providerContinues = modelFinishReason === "length" || modelFinishReason === "pause_turn";
  if (!providerContinues && state.truncationContinuations)
    state = { ...state, truncationContinuations: 0 };
  const deadlineElapsed = () => queryDeadlineAt !== undefined && Date.now() >= queryDeadlineAt;
  const budgetConfig = { ...DEFAULT_TOKEN_BUDGET, maxOutputTokens: turnOutputBudget };

  // A thinking-only turn (no text, no tools) must still persist its signed
  // thinking blocks — the history would otherwise silently drop them.
  if (textBuffer || thinkingBlocks?.length) {
    messages.push({
      role: "assistant",
      content: textBuffer,
      ...(thinkingBlocks?.length ? { thinking: thinkingBlocks } : {}),
    });
  }

  // A provider continuation is still generating the same answer. Only the
  // completed draft is eligible for Stop review or a task-budget nudge.
  if (providerContinues) {
    if (state.truncationContinuations >= MAX_TRUNCATION_CONTINUATIONS) {
      yield {
        type: "done",
        finishReason: "max_turns",
        turns: turnCount,
        message: `Output kept getting truncated after ${MAX_TRUNCATION_CONTINUATIONS} continuations — stopped to avoid an endless paid loop.`,
        speculation: specCache.isEnabled ? specCache.getStats() : undefined,
      };
      return terminal(state, "max_turns");
    }
    const nudgeText =
      modelFinishReason === "pause_turn"
        ? "The response was paused by the provider (pause_turn). Continue exactly from where you stopped — do not repeat text already written."
        : "Your answer reached the output limit. Continue exactly where the text ended, without repeating it.";
    const nudgeMsg: Message = {
      role: "user",
      synthetic: true,
      content: [{ type: "text", text: nudgeText }],
    };
    messages.push(nudgeMsg);
    return prepareContinuation(state, {
      responsePrefix: precedingText + textBuffer,
      truncationContinuations: state.truncationContinuations + 1,
    });
  }

  const finishResponse = (reason: "completed" | "stop_hook_prevented"): Terminal => {
    closePendingStopReview(messages);
    return {
      ...terminal(state, reason),
      ...(precedingText && { continuedResponse: precedingText + textBuffer }),
    };
  };
  const stopRunner = baseContext.hooks;
  const runStop = stopRunner?.runStop?.bind(stopRunner);
  if (runStop) {
    const scope = new CancellationScope(abortSignal);
    const clearDeadline = armQueryDeadline(scope.controller, queryDeadlineAt);
    let stop: Awaited<ReturnType<typeof runStop>>;
    try {
      stop = await awaitAbortable(
        () =>
          runStop({
            messages: messages.slice(),
            stopHookActive: state.stopHookActive,
            abortSignal: scope.signal,
          }),
        scope.signal,
      );
      if (deadlineElapsed()) scope.controller.abort(QUERY_DEADLINE_REACHED);
      scope.signal.throwIfAborted();
    } catch (error) {
      if (!scope.signal.aborted) throw error;
      yield { type: "aborted", reason: scope.signal.reason };
      return terminal(
        state,
        isInterrupt(scope.signal) ? "aborted_interrupt" : "aborted_streaming",
        scope.signal.reason === QUERY_DEADLINE_REACHED ? scope.signal.reason : undefined,
      );
    } finally {
      clearDeadline?.();
      scope.dispose();
    }
    if (stop.preventContinuation) {
      yield {
        type: "done",
        finishReason: "end_turn",
        turns: turnCount,
        message: stop.reason ?? "Stop hook prevented continuation.",
        speculation: specCache.isEnabled ? specCache.getStats() : undefined,
      };
      return finishResponse("stop_hook_prevented");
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
        return terminal(state, "stop_hook_limit");
      }
      closePendingStopReview(messages);
      messages.push(stopHookContinuation(messages, stop.blockingError));
      // The next response can stall or the process can exit before any
      // more tools run. Persist the rejected draft and the review request
      // together. Worker run records use the same writer for both phases.
      const save = options.saveModelContinuation ?? options.saveToolBatchProgress;
      if (save) {
        try {
          await save(messages);
        } catch (cause) {
          if (abortSignal?.aborted && cause === abortSignal.reason) {
            yield { type: "aborted", reason: abortSignal.reason };
            return terminal(
              state,
              isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming",
            );
          }
          const error = new Error(`Failed to save Stop continuation: ${String(cause)}`, {
            cause,
          });
          yield { type: "error", error };
          return terminal(state, "model_error", error);
        }
      }
      return prepareContinuation(state, {
        stopHookActive: true,
        stopHookContinuations: state.stopHookContinuations + 1,
      });
    }
  }

  const decision = checkTokenBudget(state.budget, lastTurnOutput, budgetConfig);
  if (decision.shouldContinue) {
    messages.push({
      role: "user",
      synthetic: true,
      content: [{ type: "text", text: buildContinuationNudge(decision.state) }],
    });
    return prepareContinuation(state, { budget: decision.state });
  }
  state = { ...state, budget: decision.state };

  const readyNotifications =
    state.notificationContinuations < MAX_NOTIFICATION_CONTINUATIONS
      ? (drainNotifications?.() ?? [])
      : [];
  if (
    waitForBackground &&
    readyNotifications.length === 0 &&
    !worker?.notifications.length &&
    !worker?.messages.length &&
    turnCount < maxTurns &&
    state.notificationContinuations < MAX_NOTIFICATION_CONTINUATIONS
  ) {
    await waitForBackground();
    if (abortSignal?.aborted) {
      yield { type: "aborted", reason: abortSignal.reason };
      return terminal(state, isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming");
    }
  }

  // M41: deliver pending background completion notifications before the
  // turn ends. A notification-driven continuation extends the turn (the
  // model can act on the completion right away) but is budgeted — a
  // background job that keeps restarting itself must not bounce the loop
  // indefinitely. A real queued user message resets the budget.
  if (
    injectNotifications(
      messages,
      readyNotifications.length ? () => readyNotifications : drainNotifications,
      state,
      MAX_NOTIFICATION_CONTINUATIONS,
    )
  ) {
    return prepareContinuation(state, {
      notificationContinuations: state.notificationContinuations + 1,
    });
  }

  if (await injectQueuedInput(messages, drainQueuedInput, toolContext)) {
    return prepareContinuation(state, { notificationContinuations: 0 });
  }

  const goal = sessionGoal(baseContext.sessionId);
  if (
    goal &&
    !goal.complete &&
    !goal.suspended &&
    state.goalContinuations < 12 &&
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
        return prepareContinuation(state, { goalContinuations: state.goalContinuations + 1 });
      }
    } catch (error) {
      if (abortSignal?.aborted) {
        yield {
          type: "aborted",
          reason: String(abortSignal.reason ?? "Goal evaluation cancelled"),
        };
        return terminal(
          state,
          isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_streaming",
        );
      }
      suspendGoal(baseContext.sessionId, `Goal evaluation unavailable: ${String(error)}`);
      yield {
        type: "done",
        finishReason: "end_turn",
        turns: turnCount,
        message:
          "Goal evaluation is unavailable. The goal remains incomplete and automatic continuation is paused; set /goal again to resume.",
      };
      return finishResponse("completed");
    }
  }
  if (goal && !goal.complete && !goal.suspended) {
    yield {
      type: "done",
      finishReason: "max_turns",
      turns: turnCount,
      message: "Goal remains incomplete after 12 evaluator continuations.",
    };
    return terminal(state, "max_turns");
  }
  if (
    turnCount < maxTurns &&
    injectNotifications(
      messages,
      worker && (() => drainSubagentInbox(worker, true)),
      state,
      Number.POSITIVE_INFINITY,
    )
  ) {
    return prepareContinuation(state);
  }
  if (worker) worker.accepting = false;
  yield {
    type: "done",
    finishReason: "end_turn",
    turns: turnCount,
    speculation: specCache.isEnabled ? specCache.getStats() : undefined,
  };
  return finishResponse("completed");
}
/** Keep the current user request in view when review feedback starts another model turn. */
function stopHookContinuation(messages: Message[], reason: string): Message {
  const message: Message = {
    role: "user",
    synthetic: true,
    stopReviewPending: true,
    content: [
      { type: "text", text: reason },
      {
        type: "text",
        text: STOP_REVIEW_INSTRUCTION,
      },
    ],
  };
  const request = latestUserText(messages.filter((entry) => !isSyntheticUserMessage(entry)));
  if (request.trim()) {
    // Avoid duplicating an unbounded prompt. Keep the opening task and the closing directions.
    const clipped = request.length > 2000;
    const excerpt = clipped
      ? `${request.slice(0, 1000).replace(/[\uD800-\uDBFF]$/u, "")}\n[…]\n${request.slice(-1000).replace(/^[\uDC00-\uDFFF]/u, "")}`
      : request;
    message.content.push({
      type: "text",
      text: `${clipped ? "Current user request (excerpt)" : "Current user request"}\n${excerpt}`,
    });
  }
  return message;
}
