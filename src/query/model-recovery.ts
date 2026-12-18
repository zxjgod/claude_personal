import { handleModelError, isFallbackableModelError } from "../error-recovery.js";
import { forModel } from "../multimodal.js";
import type { LoopEvent, LoopOptions, Message, ModelConfig, Tool, ToolContext } from "../types.js";
import type { LoopState } from "./loop-state.js";

const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_CONTEXT_LENGTH_RETRIES = 3;
const MAX_TRANSIENT_RETRIES = 3;

export interface RecoveryContext {
  state: LoopState;
  options: LoopOptions;
  modelConfig: ModelConfig;
  messages: Message[];
  baseContext: ToolContext;
  advertisedTools: Tool[];
  compactHistory: () => Promise<Message[]>;
  previewOversizedResults: (tools: Tool[]) => number;
}
type Recovery =
  | { action: "abort"; error: unknown }
  | { action: "retry"; state: LoopState; modelConfig: ModelConfig; allowPartial: boolean };

/** Retrying does not consume a turn. Recovery budgets are independent. */
export async function* recoverModel(
  error: Error,
  {
    state,
    options,
    modelConfig,
    messages,
    baseContext,
    advertisedTools,
    compactHistory,
    previewOversizedResults,
  }: RecoveryContext,
): AsyncGenerator<LoopEvent, Recovery> {
  const { queryDeadlineAt, abortSignal } = options;
  const recovery = await handleModelError(
    error,
    {
      rateLimitRetries: state.rateLimitRetries,
      contextLengthRetries: state.contextLengthRetries,
      transientRetries: state.transientRetries,
      maxRateLimitRetries: MAX_RATE_LIMIT_RETRIES,
      maxContextLengthRetries: MAX_CONTEXT_LENGTH_RETRIES,
      maxTransientRetries: MAX_TRANSIENT_RETRIES,
      queryDeadlineAt,
    },
    (notice) => {
      // P0-4: surface the pending backoff to the UI before sleeping.
      options.onModelRetry?.({
        kind: notice.kind,
        delayMs: notice.delayMs,
        attempt:
          notice.kind === "rate_limit" ? state.rateLimitRetries + 1 : state.transientRetries + 1,
        max: notice.kind === "rate_limit" ? MAX_RATE_LIMIT_RETRIES : MAX_TRANSIENT_RETRIES,
        error: notice.error,
      });
    },
    // Top10 follow-up E1: the backoff sleep must observe the turn
    // abort — Ctrl+C during a 429 wait used to hang for the full
    // (up to 60s) delay.
    abortSignal,
  );

  if (recovery === "retry" || recovery === "retry_transient") {
    const counter = recovery === "retry" ? "rateLimitRetries" : "transientRetries";
    return {
      action: "retry",
      state: { ...state, [counter]: state[counter] + 1 },
      modelConfig,
      allowPartial: true,
    };
  }
  if (recovery === "compact_and_retry") {
    state = { ...state, contextLengthRetries: state.contextLengthRetries + 1 };
    const changed = previewOversizedResults(advertisedTools);
    if (changed) {
      yield {
        type: "compacted",
        summary: `Previewed ${changed} oversized tool result(s) after context overflow`,
      };

      return { action: "retry", state, modelConfig, allowPartial: false };
    }
    try {
      const messagesBefore = messages.length;
      await baseContext.hooks
        ?.runEvent?.("PreCompact", {
          session_id: baseContext.sessionId,
          message_count: messages.length,
        })
        .catch(() => {});
      const compacted = await compactHistory();
      await baseContext.hooks
        ?.runEvent?.("PostCompact", {
          session_id: baseContext.sessionId,
          message_count: compacted.length,
        })
        .catch(() => {});

      if (
        compacted.length === messages.length &&
        compacted.every((message, i) => message === messages[i])
      ) {
        return {
          action: "abort",
          error: new Error(
            "prompt_too_long: the conversation exceeds the model's context window and cannot be compacted further. Start a new session or trim the largest messages.",
          ),
        };
      }
      messages.splice(0, messages.length, ...compacted);
      yield {
        type: "compacted",
        summary: "Context compressed after context_length error",
        messages: Math.max(0, messagesBefore - messages.length),
      };

      return {
        action: "retry",
        state: { ...state, usageBaseline: undefined },
        modelConfig,
        allowPartial: false,
      };
    } catch {
      return { action: "abort", error };
    }
  }
  // Fallback model chain (Phase 1.2): when the primary model fails with
  // a model-specific error (5xx / 404 / unknown — NOT auth/rate-limit/
  // abort/context-overflow), degrade to the next configured fallback
  // model and retry. Monotonic: each fallback is tried at most once
  // per session.
  const fallbacks = modelConfig.fallbackModels ?? [];

  const next = fallbacks[state.fallbackIndex];
  if (recovery === "abort" && next !== undefined && isFallbackableModelError(error)) {
    const prev = modelConfig.model;
    state = {
      ...state,
      usageBaseline: undefined,
      fallbackIndex: state.fallbackIndex + 1,
    };
    modelConfig = forModel(modelConfig, next);
    // Top10 follow-up E5: keep the shared tool context in sync —
    // sub-agents (Task/Team) read baseContext.modelConfig at spawn
    // time and would otherwise keep using the abandoned model.
    baseContext.modelConfig = modelConfig;

    yield { type: "model_switched", from: prev, to: next };

    return { action: "retry", state, modelConfig, allowPartial: false };
  }
  return { action: "abort", error };
}
