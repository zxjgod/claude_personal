import type { Message, Terminal, TerminalReason } from "../types.js";
import { pendingStopReviewIndex } from "../types.js";
import { createTokenBudgetState, type TokenBudgetState } from "./token-budget.js";

/**
 * Loop-carried state (kernel §3/§9). A single struct rewritten as a whole at
 * each "continue" point rather than nine scattered mutable locals.
 */
export interface LoopState {
  goalContinuations: number;
  responsePrefix: string;
  turnCount: number;
  rateLimitRetries: number;
  contextLengthRetries: number;
  transientRetries: number;
  /**
   * Token accounting baseline from the last model call (M31, kernel §6).
   */
  usageBaseline?: { promptTokens: number; prefix: Message[] };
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
export function initialLoopState(messages: Message[]): LoopState {
  return {
    goalContinuations: 0,
    responsePrefix: "",
    turnCount: 0,
    rateLimitRetries: 0,
    contextLengthRetries: 0,
    transientRetries: 0,
    budget: createTokenBudgetState(),
    stopHookActive: pendingStopReviewIndex(messages) >= 0,
    stopHookContinuations: 0,
    notificationContinuations: 0,
    truncationContinuations: 0,
    fallbackIndex: 0,
  };
}

/** Count an accepted response once, including the final answer. A failed
 * transport attempt is retried before reaching this boundary. */
export function advanceTurn(state: LoopState): LoopState {
  return { ...state, turnCount: state.turnCount + 1 };
}

/** Preserve a partial answer only when explicitly continuing that answer. */
export function prepareContinuation(
  state: LoopState,
  changes: Partial<Omit<LoopState, "turnCount">> = {},
): LoopState {
  return { ...state, responsePrefix: "", ...changes };
}

export function terminal(state: LoopState, reason: TerminalReason, error?: unknown): Terminal {
  return { reason, turns: state.turnCount, error };
}
