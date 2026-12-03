import * as path from "node:path";

/** Durable schedules belong to a workspace; ephemeral schedules also own a session. */
export interface ScheduleScope {
  workspaceRoot?: string;
  sessionId?: string;
}

export function scheduleWorkspaceKey(root: string): string {
  const resolved = path.resolve(root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function matchesScheduleScope(owner: ScheduleScope, active?: ScheduleScope): boolean {
  if (!active) return true;
  if (
    owner.workspaceRoot &&
    active.workspaceRoot &&
    scheduleWorkspaceKey(owner.workspaceRoot) !== scheduleWorkspaceKey(active.workspaceRoot)
  )
    return false;
  return !owner.sessionId || owner.sessionId === active.sessionId;
}

export interface PendingScheduledInput extends ScheduleScope {
  registry: "cron" | "wakeup";
  source: "cron" | "wakeup";
  jobId: string;
  prompt: string;
  label: string;
  queuedAt?: number;
  /**
   * Review fix ("recurring 忙时按 jobId 去重吞掉后续分钟"): which due-slot
   * this input belongs to (the epoch-minute for cron firings). The queue
   * dedupe only collapses inputs with the SAME dueKey, so a recurring job
   * that came due again while the last prompt was still parked queues a
   * SECOND delivery instead of being silently dropped.
   */
  dueKey?: string;
}

interface ScheduledInputClaim {
  key: string;
  release(): void;
}

export type ScheduledInput = PendingScheduledInput & { claim?: ScheduledInputClaim };
interface SessionInputStorage {
  claim(input: PendingScheduledInput): ScheduledInputClaim | "busy" | "retired";
  saveQueue(): void;
}
export const SCHEDULE_INPUT_RETENTION_MS = 7 * 86400000;

// Identity survives the busy queue, so cancellation reaches due inputs too.
const pendingInputs: PendingScheduledInput[] = [];
const inputStorage = new Map<string, SessionInputStorage>();

export function bindSessionInputStorage(sessionId: string, storage?: SessionInputStorage): void {
  if (storage) inputStorage.set(sessionId, storage);
  else inputStorage.delete(sessionId);
}

export function hasScheduledInputStorage(sessionId: string): boolean {
  return inputStorage.has(sessionId);
}

export function savePendingScheduledInputs(sessionId: string): void {
  inputStorage.get(sessionId)?.saveQueue();
}

export function scheduledInputKey(input: PendingScheduledInput): string {
  return JSON.stringify([
    input.registry,
    input.sessionId,
    input.workspaceRoot === undefined ? undefined : scheduleWorkspaceKey(input.workspaceRoot),
    input.jobId,
    input.dueKey,
  ]);
}

export function pendingSessionInputs(sessionId: string): PendingScheduledInput[] {
  return pendingInputs.filter((item) => item.sessionId === sessionId).map((item) => ({ ...item }));
}
export function releaseSessionInputs(sessionId: string): void {
  for (let index = pendingInputs.length - 1; index >= 0; index--)
    if (pendingInputs[index].sessionId === sessionId) pendingInputs.splice(index, 1);
}

export function enqueueScheduledInput(input: PendingScheduledInput): void {
  const key = scheduledInputKey(input);
  if (pendingInputs.some((entry) => scheduledInputKey(entry) === key)) return;
  pendingInputs.push({ ...input, queuedAt: input.queuedAt ?? Date.now() });
}

export function takeScheduledInput(scope: ScheduleScope): ScheduledInput | undefined {
  for (let index = 0; index < pendingInputs.length; ) {
    const item = pendingInputs[index]!;
    if (!matchesScheduleScope(item, scope)) {
      index++;
      continue;
    }
    const storage = item.sessionId ? inputStorage.get(item.sessionId) : undefined;
    const claim = storage?.claim(item);
    if (claim === "busy") {
      index++;
      continue;
    }
    pendingInputs.splice(index, 1);
    if (claim !== "retired") return claim ? { ...item, claim } : item;
  }
  return undefined;
}

export function cancelScheduledInputs(
  registry: PendingScheduledInput["registry"],
  jobId?: string,
  scope?: ScheduleScope,
): number {
  const ids = new Set<string>();
  for (let index = pendingInputs.length - 1; index >= 0; index--) {
    const item = pendingInputs[index];
    if (
      item &&
      item.registry === registry &&
      (!jobId || item.jobId === jobId) &&
      matchesScheduleScope(item, scope)
    ) {
      ids.add(item.jobId);
      pendingInputs.splice(index, 1);
    }
  }
  return ids.size;
}
