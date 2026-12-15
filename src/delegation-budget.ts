import { getEffort, resolveEffortMaxTokens } from "./effort.js";
import { prepareMultimodalMessages } from "./multimodal.js";
import { estimateTokens, providerPromptTokens } from "./token-estimator.js";
import type { ModelCaller } from "./types.js";

export interface DelegationBudget {
  /** Absolute parent-query deadline in epoch milliseconds. */
  queryDeadlineAt?: number;
  /** Cooperative cap for one Agent/Task invocation, including resume. */
  invocationTimeoutMs?: number;
  /** Time retained for parent review/integration after the Agent returns. */
  postReserveMs: number;
  /** Content-free active-worker heartbeat interval. */
  progressIntervalMs: number;
}

export const QUERY_DEADLINE_REACHED = "The query deadline has elapsed";

/** Abort the active turn at the configured absolute cutoff. */
export function armQueryDeadline(
  controller: AbortController,
  deadline: number | undefined,
): (() => void) | undefined {
  if (deadline === undefined) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (controller.signal.aborted) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) controller.abort(QUERY_DEADLINE_REACHED);
    // Longer delays overflow Node's signed 32-bit timer interval.
    else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
  };
  schedule();
  return () => clearTimeout(timer);
}

function positive(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function nonnegative(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Environment transport keeps the evaluation scheduler independent of providers. */
export function delegationBudgetFromEnv(env: NodeJS.ProcessEnv = process.env): DelegationBudget {
  return {
    queryDeadlineAt: positive(env.CCR_QUERY_DEADLINE_MS),
    invocationTimeoutMs: positive(env.CCR_AGENT_INVOCATION_TIMEOUT_MS),
    postReserveMs: nonnegative(env.CCR_AGENT_POST_RESERVE_MS, 0),
    progressIntervalMs: nonnegative(env.CCR_AGENT_PROGRESS_INTERVAL_MS, 10_000),
  };
}

export function requiredWorktreeTypesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    ...new Set(
      (env.CCR_AGENT_WORKTREE_TYPES ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ];
}

export function remainingInvocationBudget(budget: DelegationBudget, now = Date.now()): number {
  const deadlineBudget = budget.queryDeadlineAt
    ? budget.queryDeadlineAt - now - budget.postReserveMs
    : Number.POSITIVE_INFINITY;
  return Math.min(budget.invocationTimeoutMs ?? Number.POSITIVE_INFINITY, deadlineBudget);
}

/** One allowance per parent query, shared by siblings, nested workers and
 * resumes. Parent verification and integration do not draw from it. */
export class WorkerBudget {
  private calls: number;
  private tokens: number;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const limit = (key: string) => {
      const n = Number(env[key]);
      return Number.isSafeInteger(n) && n > 0 ? n : Number.POSITIVE_INFINITY;
    };
    this.calls = limit("CCR_AGENT_MAX_CALLS");
    this.tokens = limit("CCR_AGENT_MAX_TOKENS");
  }

  get exhausted() {
    return this.calls <= 0 || this.tokens <= 0;
  }

  remaining() {
    return {
      ...(Number.isFinite(this.calls) && { remainingCalls: this.calls }),
      ...(Number.isFinite(this.tokens) && {
        remainingTokens: Math.max(0, Math.floor(this.tokens)),
      }),
    };
  }

  /** Reserve atomically after media preparation. A missing usage report
   * keeps the reservation, so simultaneous workers cannot reclaim it twice. */
  guard(caller: ModelCaller, onLimit: () => void): ModelCaller {
    if (!Number.isFinite(this.calls) && !Number.isFinite(this.tokens)) return caller;
    const pool = this;
    return async function* (messages, tools, prompt, config, signal) {
      const capped = Number.isFinite(pool.tokens);
      // A partial handoff may call the model outside the main loop, with
      // original SDK documents. Count the same blocks as the adapter.
      if (capped && !pool.exhausted)
        messages = await prepareMultimodalMessages(messages, config, signal);
      signal?.throwIfAborted();
      const input = capped
        ? estimateTokens(messages) +
          estimateTokens([{ role: "system", content: prompt }]) +
          Math.ceil(
            JSON.stringify(tools.map((t) => [t.name, t.promptDescription, t.inputSchema])).length /
              3,
          )
        : 0;
      if (pool.exhausted || input >= pool.tokens) {
        onLimit();
        yield { type: "error", error: new Error(SHARED_AGENT_LIMIT) };
        return;
      }
      const max = capped
        ? Math.min(
            resolveEffortMaxTokens(getEffort(config.options), config.maxTokens),
            pool.tokens - input,
          )
        : 0;
      const reserved = input + max;
      pool.calls--;
      pool.tokens -= reserved;
      let settled = false;
      for await (const event of caller(
        messages,
        tools,
        prompt,
        capped ? { ...config, maxTokens: max } : config,
        signal,
      )) {
        if (capped && !settled && event.type === "done" && !event.usageIncomplete) {
          settled = true;
          const actual =
            providerPromptTokens(event.usage, config.provider) + event.usage.output_tokens;
          if (Number.isSafeInteger(actual) && actual >= 0) pool.tokens += reserved - actual;
        }
        yield event;
      }
    };
  }
}

export const SHARED_AGENT_LIMIT =
  "Shared agent budget exhausted. Keep partial findings, report unchecked scope and verify in the parent. Resume in a later query.";
