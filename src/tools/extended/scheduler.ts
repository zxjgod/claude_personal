// ============================================================
// Scheduler — the firing loop for cron jobs, sleeps and wakeups (M41)
// ============================================================
// Owns the 1-second tick that turns registered schedules into delivered
// prompts:
//   1. cron jobs / relative "+N" sleeps fire via collectDueCronJobs()
//      (minute dedup + one-shot removal live there);
//   2. ScheduleWakeup jobs (the /loop dynamic mode) fire once their delay
//      elapsed and are removed (each wakeup reschedules itself);
//   3. unseen background-task notifications are surfaced to the user.
//
// Delivery policy: prompts fire ONLY while the REPL is idle. When a schedule
// falls due mid-turn, it is parked in a pending buffer and delivered at the
// busy→idle transition, in order. Hosts (line REPL, raw REPL, TUI) provide
// `deliver` (synthetic user input) and `displayNotifications` (idle UI line).
// ============================================================

import {
  currentLoop,
  loopSessionRoots,
  refreshLoopLease,
  releaseLoopSession,
  takeDueLoop,
} from "../../loop-runtime.js";
import { type TaskNotificationInput, takeUnseenForDisplay } from "../notifications.js";
import {
  acknowledgeDurableCronInputs,
  collectDueCronJobs,
  collectDurableCronInputs,
  completeDeliveredCronJob,
  ensureDurableJobsLoaded,
  releaseSessionCronJobs,
  replayLegacyCronInputs,
} from "./cron-shared.js";
import {
  enqueueScheduledInput,
  hasScheduledInputStorage,
  type PendingScheduledInput,
  releaseSessionInputs,
  type ScheduledInput,
  type ScheduleScope,
  savePendingScheduledInputs,
  takeScheduledInput,
} from "./schedule-scope.js";
import { cancelWakeup, listWakeupJobs } from "./schedule-wakeup.js";
export function releaseSessionSchedules(sessionId: string): void {
  for (const root of loopSessionRoots(sessionId))
    releaseLoopSession({ workspaceRoot: root, sessionId });
  releaseSessionCronJobs(sessionId);
  for (const job of listWakeupJobs({ sessionId }))
    if (job.sessionId === sessionId) cancelWakeup(job.id, { sessionId });
  releaseSessionInputs(sessionId);
}

export interface ScheduledPrompt extends PendingScheduledInput {
  source: "cron" | "wakeup";
  jobId: string;
  /** Full text to inject as synthetic user input. */
  prompt: string;
  /** Short human label for the "queued while busy" notice. */
  label: string;
}

export interface SchedulerHost {
  /** Session whose background completions are surfaced in the idle UI. */
  sessionId: string | (() => string);
  /** Workspace containing .claude/scheduled_tasks.json. */
  workspaceRoot: string | (() => string);
  /** True while an agent turn is in progress (delivery is deferred). */
  isBusy(): boolean;
  /** Deliver a scheduled prompt as synthetic user input (REPL is idle). */
  deliver(prompt: string, scheduled?: ScheduledInput): void;
  /** Surface a background completion to the user (idle UI line). */
  displayNotifications(items: TaskNotificationInput[]): void;
  /** Surface a "parked until idle" notice. Optional (no-op default). */
  displayParked?(prompt: ScheduledPrompt): void;
  displayError?(message: string): void;
}

/**
 * One scheduler pass, exported for tests. Fires due schedules and returns
 * the prompts to deliver now. Mutates the cron/wakeup registries (marks
 * fired, removes one-shots) exactly like the live loop does.
 */
export function schedulerTick(
  now: Date,
  scope?: ScheduleScope,
  useDurableQueue = false,
): ScheduledPrompt[] {
  const workspaceRoot = scope?.workspaceRoot;
  const sessionId = scope?.sessionId;
  const durableDispatch = useDurableQueue && !!workspaceRoot && !!sessionId;
  const prompts = durableDispatch ? collectDurableCronInputs(now, workspaceRoot, sessionId) : [];
  // Due-slot identity for recurring cron firings: two firings of the SAME job
  // in different minutes are two deliveries (see PendingScheduledInput.dueKey).
  const minuteMarker = Math.floor(now.getTime() / 60_000);
  for (const { job, prompt } of collectDueCronJobs(now, scope, durableDispatch)) {
    prompts.push({
      source: job.cron.startsWith("+") ? "wakeup" : "cron",
      registry: "cron",
      workspaceRoot: job.workspaceRoot,
      sessionId: job.sessionId,
      jobId: job.id,
      prompt,
      label: `定时任务 ${job.id} 触发`,
      ...(!job.cron.startsWith("+") && job.recurring ? { dueKey: String(minuteMarker) } : {}),
    });
  }
  // Wakeups: due when the hrtime delay elapsed; fire once and remove — the
  // /loop protocol is that the agent reschedules the next iteration itself.
  const nowHr = process.hrtime.bigint();
  for (const job of listWakeupJobs(scope)) {
    if (scope?.sessionId && !job.sessionId) continue;
    if (nowHr >= job.fireAt) {
      cancelWakeup(job.id);
      prompts.push({
        source: "wakeup",
        registry: "wakeup",
        workspaceRoot: job.workspaceRoot ?? scope?.workspaceRoot,
        sessionId: job.sessionId ?? scope?.sessionId,
        jobId: job.id,
        prompt: `[Scheduled wakeup] ${job.prompt}`,
        label: `唤醒任务触发`,
      });
    }
  }
  return prompts;
}

/**
 * Start the scheduler loop. Returns a stop() function (clears the interval).
 * The interval is unref'd so it never keeps the process alive on its own.
 */
export function startScheduler(host: SchedulerHost): () => void {
  let stopped = false;
  let lastError = "";
  let lastDeliveryError = "";
  let pendingQueueSession: string | undefined;
  /** Schedules that fell due mid-turn, delivered at the busy→idle flip. */
  const timer = setInterval(() => {
    if (stopped) return;
    // Surface background completions to the user first (peek-only; the model
    // still receives the queued copy at the next delivery point).
    const sessionId = typeof host.sessionId === "function" ? host.sessionId() : host.sessionId;
    const unseen = takeUnseenForDisplay(sessionId);
    if (unseen.length > 0) host.displayNotifications(unseen);

    const root =
      typeof host.workspaceRoot === "function" ? host.workspaceRoot() : host.workspaceRoot;
    ensureDurableJobsLoaded(root);
    try {
      refreshLoopLease({ workspaceRoot: root, sessionId });
      if (!host.isBusy()) {
        const managed = takeDueLoop({ workspaceRoot: root, sessionId });
        if (managed) host.deliver(managed);
      }
      lastError = "";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (lastError !== message) host.displayError?.(`Loop scheduler: ${message}`);
      lastError = message;
    }
    let prompts: ScheduledPrompt[];
    try {
      const durableQueue = hasScheduledInputStorage(sessionId);
      const scope = { workspaceRoot: root, sessionId };
      if (!durableQueue) replayLegacyCronInputs(scope);
      prompts = schedulerTick(new Date(), scope, durableQueue);
      for (const prompt of prompts) enqueueScheduledInput(prompt);
      if (pendingQueueSession !== sessionId) pendingQueueSession = undefined;
      if (prompts.some((prompt) => prompt.sessionId === sessionId)) pendingQueueSession = sessionId;
      if (pendingQueueSession) {
        savePendingScheduledInputs(pendingQueueSession);
        if (durableQueue) acknowledgeDurableCronInputs(root, prompts);
        pendingQueueSession = undefined;
        lastDeliveryError = "";
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (lastDeliveryError !== message) host.displayError?.(`Scheduled queue save: ${message}`);
      lastDeliveryError = message;
      return;
    }

    if (host.isBusy()) {
      for (const p of prompts) {
        host.displayParked?.(p);
      }
      return;
    }
    // Idle: deliver parked schedules first (FIFO), even on a tick where no new
    // schedule became due. This is what closes the busy→idle delivery edge.
    while (!host.isBusy()) {
      let next: ScheduledInput | undefined;
      try {
        next = takeScheduledInput({
          workspaceRoot:
            typeof host.workspaceRoot === "function" ? host.workspaceRoot() : host.workspaceRoot,
          sessionId: typeof host.sessionId === "function" ? host.sessionId() : host.sessionId,
        });
        lastDeliveryError = "";
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (lastDeliveryError !== message) host.displayError?.(`Scheduled input: ${message}`);
        lastDeliveryError = message;
        return;
      }
      if (!next) break;
      if (next.claim) host.deliver(next.prompt, next);
      else host.deliver(next.prompt);
      if (next.registry === "cron" && !next.claim)
        completeDeliveredCronJob(next.jobId, next.workspaceRoot);
      // The host receives the claimed input before its async turn marks itself busy.
      if (next.claim) return;
    }

    // 拍板 #16: a finished background SUB-AGENT wakes the idle parent session.
    // The AI may have ended its turn specifically to wait for that agent — the
    // completion must reach the MODEL now, not whenever the human next types.
    // The woken turn itself drains the pending <task_notification> block into
    // the model-visible input (cli-repl turn path), so this prompt is only the
    // trigger. Display-only kinds (bash jobs, teammate notes) never wake the
    // model: that would burn a whole turn's tokens for a human-facing line.
    if (!host.isBusy()) {
      const agentCompletions = unseen.filter((n) => n.kind === "agent");
      const managed = currentLoop({ workspaceRoot: root, sessionId });
      const wakeable = agentCompletions.filter(
        (item) => !item.loopId || item.loopId !== managed?.id,
      );
      if (wakeable.length > 0 && !managed?.status.match(/^(running|waiting|paused)$/)) {
        const lines = wakeable.map((n) => `- ${n.id}: ${n.status} — ${n.summary}`).join("\n");
        host.deliver(
          `[系统] 以下后台子代理已结束，其完成通知已并入本轮输入，请阅读结果并继续：\n${lines}`,
        );
      }
    }
  }, 1000);
  // Hygiene: the timer must not hold the event loop open at shutdown.
  (timer as { unref?: () => void }).unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
