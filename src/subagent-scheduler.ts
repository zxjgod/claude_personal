import type { ToolContext } from "./types.js";

type Owner = Pick<ToolContext, "sessionId" | "jobOwnerSessionId" | "jobScope">;

export interface ScheduledSubagent {
  id: string;
  name?: string;
  scope: readonly string[];
  messages: string[];
  notifications: string[];
  backgroundChildren: Set<import("./tools/job-store.js").Job>;
  accepting: boolean;
}

const runningBySession = new Map<string, Map<string, ScheduledSubagent>>();

export interface SubagentReservation {
  run: ScheduledSubagent;
  release: () => void;
}

function positiveInteger(value?: string): number | undefined {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

export function subagentConcurrencyLimit(): number {
  return (
    positiveInteger(process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS) ??
    positiveInteger(process.env.AGENT_MAX_CONCURRENCY) ??
    positiveInteger(process.env.TASK_MAX_CONCURRENCY) ??
    20
  );
}

export function subagentDepthLimit(): number {
  return positiveInteger(process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH) ?? 3;
}

export function backgroundTasksDisabled(): boolean {
  return process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS === "1";
}

/** Reserve before worktree creation or background acknowledgement. Waiting here
 * can deadlock when the caller already occupies one of the remaining slots. */
export function scheduleSubagent(
  context: Owner,
  id: string,
  name: string | undefined,
): { error: string } | SubagentReservation {
  const session = context.jobOwnerSessionId ?? context.sessionId;
  const running = runningBySession.get(session) ?? new Map<string, ScheduledSubagent>();
  const scope = context.jobScope ?? [];
  const limit = subagentConcurrencyLimit();
  if (running.has(id)) return { error: `Agent "${id}" is already running.` };
  if (name && findLiveSubagent(context, name))
    return { error: `Agent name "${name}" is already in use.` };
  if (running.size >= limit) {
    return {
      error: `Concurrent subagent limit reached (${running.size}/${limit}). Do not retry until an active agent finishes.`,
    };
  }
  const run: ScheduledSubagent = {
    id,
    name,
    scope,
    messages: [],
    notifications: [],
    backgroundChildren: new Set(),
    accepting: true,
  };
  running.set(id, run);
  runningBySession.set(session, running);
  return {
    run,
    release: () => {
      if (running.get(id) !== run) return;
      running.delete(id);
      if (!running.size) runningBySession.delete(session);
    },
  };
}

export function findLiveSubagent(context: Owner, address: string): ScheduledSubagent | undefined {
  const running = runningBySession.get(context.jobOwnerSessionId ?? context.sessionId);
  if (!running) return undefined;
  const scope = context.jobScope ?? [];
  for (const run of running.values()) {
    if (run.id !== address && run.name !== address) continue;
    if (scope.length === run.scope.length && scope.every((part, i) => part === run.scope[i]))
      return run;
  }
  return undefined;
}

export function drainSubagentInbox(run: ScheduledSubagent, finishing: boolean): string[] {
  const messages = [...run.messages.splice(0), ...run.notifications.splice(0)];
  if (finishing && messages.length === 0) run.accepting = false;
  return messages;
}
