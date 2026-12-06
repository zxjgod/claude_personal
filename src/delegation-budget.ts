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
