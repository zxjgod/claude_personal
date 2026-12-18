// ============================================================
// TUI runner — Ink render + REPL orchestration (9.1, 9.6)
// ============================================================
// The TTY counterpart to cli.ts's line-based while-loop. Owns the TuiStore,
// renders <App>, and drives one async-generator agent loop per submitted
// prompt, translating LoopEvents into store mutations. Slash commands run
// here too; their console.log output is captured into a transcript log item
// so it doesn't corrupt the Ink frame.
// ============================================================

import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as nodePath from "node:path";
import { render, useApp, useInput } from "ink";
import { type RefObject, useCallback, useEffect, useRef } from "react";
import { agentLoop } from "./../agent-loop.js";
import { isAxScreenReaderEnabled } from "../ax-screen-reader.js";
import { beginUserTurn } from "./../checkpoint.js";
import { resolveMaxTurns } from "../cli-args.js";
import { formatCliError } from "./../cli-errors.js";
import type { InteractiveToolCheckpoint } from "../cli-session.js";
import { loopControlAction } from "../commands/loop.js";
import { isExitInput } from "../commands/names.js";
import type { CommandContext, CommandResult } from "./../commands.js";
import { handleSlashCommand } from "./../commands.js";
import { debugLogger } from "../debug-logger.js";
import { withLoopBudget } from "../loop-budget.js";
import type { LoopTicket } from "../loop-runtime.js";
import { currentLoop, displayLoopInput } from "../loop-runtime.js";
import { type LoopTurnOutcome, runLoopTurn } from "../loop-turn.js";
import { loopVerificationTools } from "../loop-verification-tools.js";
import { forModel, supportsImageInput } from "../multimodal.js";
import type { TaskState } from "../session-memory.js";
import { normalizeFinishReason } from "../session-memory.js";
import { formatSpeculationLine } from "./../speculation.js";
import { estimateContextUsed, estimateTokens, estimateTokensQuick } from "../token-estimator.js";
import { matchesScheduleScope, type ScheduledInput } from "../tools/extended/schedule-scope.js";
import { startScheduler } from "../tools/extended/scheduler.js";
import { getTodos } from "../tools/extended/todo.js";
import { killOwnedSessionJobs } from "../tools/job-store.js";
import { drainNotifications, formatNotificationLine } from "../tools/notifications.js";
import { expandPromptRefs } from "../tools/utils/file-refs.js";
import type {
  AskUserFn,
  ContentBlock,
  HookRunner,
  Message,
  ModelCaller,
  ModelConfig,
  PermissionClassifier,
  PermissionMode,
  Tool,
  UserQuestion,
} from "./../types.js";
import { APP_VERSION } from "../version.js";
import { App } from "./App.js";
import { printBanner, renderBannerLines } from "./banner.js";
import { readClipboardImageBase64 } from "./clipboard-image.js";
import { chooseCommandArgs, runMemoryApprovalMenu } from "./command-menu-flow.js";
import { EFFORT_DESCRIPTIONS, getEffort } from "./effort.js";
import { completeFiles as completeFilesInRoot } from "./file-completions.js";
import { messagesToTranscript } from "./history-replay.js";
import type { CommandInfo } from "./InputBox.js";
import { t } from "./i18n.js";
import { appendHistory, loadHistory } from "./input-history.js";
import { InputQueue } from "./input-queue.js";
import { runLoopMenu } from "./loop-menu-flow.js";
import { runModelPicker } from "./model-picker-flow.js";
import { expandPastedChips, makePasteChip } from "./paste-chip.js";
import { approvalInput, permissionPresentation } from "./permission-presentation.js";
import { applyRewindChoice, rewindEntries } from "./rewind-flow.js";
import { lookupContextWindow } from "./session-stats.js";
import { EXIT_DOUBLE_PRESS_MS, type SessionPickerItem, TuiStore } from "./store.js";
import { StreamBuffer } from "./stream-buffer.js";
import { sanitizeTerminalText } from "./terminal-width.js";
import { applyTheme } from "./theme.js";
import { buildPermissionDiff } from "./tool-output.js";
import { useStoreSelector } from "./useStoreSelector.js";

// Debug monitoring - enabled via DEBUG_STREAM env var
const DEBUG_STREAM = process.env.DEBUG_STREAM;

/**
 * The agent-loop wiring the TUI needs: model access, tool set, and the
 * per-turn prompt.
 */
export interface TuiAgentDeps {
  maxTurns?: number;
  messages: Message[];
  tools: Tool[];
  callModel: ModelCaller;
  modelConfig: ModelConfig;
  systemPrompt: string;
  /**
   * Live per-turn system-prompt builder (Top10 follow-up B1). The startup
   * `systemPrompt` snapshot is FROZEN: MCP servers connecting mid-session,
   * /memory edits or git-status refreshes never reached the model in the TUI
   * path (the REPL rebuilds every turn). When provided, each turn rebuilds
   * through this — cheap, since buildSystemPrompt memoizes all static
   * sections including the tool-set fingerprint. Falls back to `systemPrompt`.
   */
  buildTurnSystemPrompt?: () => string;
  /** M5: optional fast-model factory (resolved per turn; null = use main). */
  fastModelFactory?: () => import("../auto-compact.js").FastModelOption | null;
  /** M36: background memory/skill prefetch (returns a <system-reminder> or null). */
  prefetch?: (latestUserText: string) => Promise<string | null>;
  /** M36: opt-in tool-batch digest (undefined = disabled). */
  summarizeToolBatch?: (prompt: string) => Promise<string | null>;
  /** Persist the session, optionally recording the task state and terminal reason. */
  onSave: (taskState?: TaskState, lastTerminalReason?: string) => void | Promise<void>;
  toolCheckpoint?: InteractiveToolCheckpoint;
  saveModelContinuation?: (messages: Message[]) => Promise<void>;
  onScheduledTurnSave?: (scheduledInputKey: string) => Promise<void>;
  assertCurrentHistory?: () => Promise<void>;
}

/** Resolve one complete turn prompt. The live builder owns dynamic sections. */
export function resolveTurnSystemPrompt(
  deps: Pick<TuiAgentDeps, "systemPrompt" | "buildTurnSystemPrompt">,
  goal?: string,
): string {
  const prompt = deps.buildTurnSystemPrompt?.() ?? deps.systemPrompt;
  if (deps.buildTurnSystemPrompt || !goal) return prompt;
  return `${prompt}\n\n[SESSION GOAL]\nThe user set this objective for the session. Keep it in view and steer toward it:\n${goal}`;
}

/**
 * Session identity. `getSessionId` / `getWorkspaceRoot` are live readers
 * because /resume rewrites `session.id` in place and /cd moves the root —
 * a captured string goes stale and splits checkpoint buckets from /rewind's
 * (live) ctx.sessionId.
 */
export interface TuiSessionDeps {
  ownedSessionIds?: ReadonlySet<string>;
  workspaceRoot: string;
  /** Live workspace-root reader (for /cd). Falls back to `workspaceRoot` when absent. */
  getWorkspaceRoot?: () => string;
  /**
   * Live session-id reader (P0-3 fix). /resume rewrites session.id in place;
   * the startup-captured `sessionId` string goes stale, which would split
   * checkpoint buckets from /rewind's (live) ctx.sessionId. Falls back to
   * `sessionId` when absent.
   */
  getSessionId?: () => string;
  sessionId: string;
  allowedDirectories?: string[];
}

/**
 * What the TUI renders and how it gates: command palette entries, the
 * approval surface, and the optional LLM risk classifier.
 */
export interface TuiUiDeps {
  commands: CommandInfo[];
  refreshWorkspaceExtensions?: () => Promise<void>;
  permissionMode: PermissionMode;
  hooks?: HookRunner;
  makeCommandContext: () => CommandContext;
  alwaysAllow: Set<string>;
  permissionKey: (
    toolName: string,
    input: Record<string, unknown>,
    approvalFingerprint?: string,
  ) => string;
  /** M15.3: optional LLM permission classifier (opt-in via CLI flag). */
  permissionClassifier?: PermissionClassifier;
  permissionPolicy?: import("../permission-policy.js").PermissionPolicy;
  /** Live policy — /cd reloads it for the new workspace mid-session. */
  getPermissionPolicy?: () => import("../permission-policy.js").PermissionPolicy;
  /** M25.2: opt-in full-screen alt-screen layout (default off). */
  fullscreen?: boolean;
  setupElicitation?: (store: TuiStore) => void;
}

/**
 * The TUI's dependency contract, grouped by concern.
 *
 * It was one flat 24-field object, which read as an unstructured bag: nothing
 * said which fields are the model wiring, which are session identity, and
 * which are the approval surface. The groups are structural (extends, no
 * renames), so every call site and every `deps.x` read is unchanged — this
 * makes the contract legible without a 40-file migration.
 */
export interface TuiDeps extends TuiAgentDeps, TuiSessionDeps, TuiUiDeps {}

/** Run one user turn through the agent loop, pushing events into the store. */
export async function runTurn(
  store: TuiStore,
  deps: TuiDeps,
  controller: AbortController,
  askUser: AskUserFn,
  askUserQuestion: (q: UserQuestion) => Promise<string[] | null>,
  queue: InputQueue,
  prepareQueuedLine: (text: string) => Promise<ContentBlock[] | null>,
  readOnly?: true,
): Promise<void> {
  const scope = {
    workspaceRoot: deps.getWorkspaceRoot?.() ?? deps.workspaceRoot,
    sessionId: deps.getSessionId?.() ?? deps.sessionId,
  };
  const cancelLoopPrompts = () => store.cancelOverlays(true);
  controller.signal.addEventListener("abort", cancelLoopPrompts, { once: true });
  try {
    await runLoopTurn(scope, controller, {
      messages: deps.messages,
      callModel: deps.callModel,
      modelConfig: deps.modelConfig,
      execute: (ticket, instruction) =>
        runTurnBody(
          store,
          deps,
          controller,
          askUser,
          askUserQuestion,
          queue,
          prepareQueuedLine,
          ticket,
          instruction,
          readOnly,
        ),
      verifying: () => {
        store.setBusy(true);
        store.setSpinner("thinking");
        store.setActivityLabel("Verifying loop completion");
      },
      ...loopVerificationTools(
        deps.tools,
        {
          ...scope,
          modelConfig: deps.modelConfig,
          permissionMode: store.getPermissionMode(),
          getPermissionMode: () => store.getPermissionMode(),
          hooks: deps.hooks,
          permissionPolicy: deps.getPermissionPolicy?.() ?? deps.permissionPolicy,
          allowedDirectories: deps.allowedDirectories,
          abortSignal: controller.signal,
        },
        askUser,
        deps.hooks,
        (result) =>
          store.addLog((result.formatted || result.error || "Check finished.").split("\n")),
      ),
      notice: (message) => store.addNotice(message),
    });
  } finally {
    controller.signal.removeEventListener("abort", cancelLoopPrompts);
    store.setBusy(false);
    store.setSpinner("idle");
    store.setActivityLabel(null);
    if (!deps.toolCheckpoint?.failure) await deps.onSave();
  }
}

async function runTurnBody(
  store: TuiStore,
  deps: TuiDeps,
  controller: AbortController,
  askUser: AskUserFn,
  askUserQuestion: (q: UserQuestion) => Promise<string[] | null>,
  queue: InputQueue,
  prepareQueuedLine: (text: string) => Promise<ContentBlock[] | null>,
  ticket: LoopTicket | null,
  instruction: string,
  readOnly?: true,
): Promise<LoopTurnOutcome> {
  let outcome: LoopTurnOutcome = {};
  // Initialize debug monitoring if enabled via DEBUG_STREAM env var
  if (DEBUG_STREAM && DEBUG_STREAM !== "off") {
    debugLogger.enable(DEBUG_STREAM);
    debugLogger.info("tui", "TUI debug mode enabled", { env: DEBUG_STREAM });
  }

  store.setBusy(true);
  store.setSpinner("thinking");
  store.startTurnClock();

  // Each tool lands the instant it finishes — no artificial display delay. The
  // UI shows tools as they complete, which is the natural behaviour users expect.
  // Previously a MIN_TOOL_DISPLAY_MS delay made abort responsiveness lag by up to
  // 800ms × N tools; removing it also makes single-tool turns feel snappier.

  // B1: rebuild the complete prompt per turn when a live builder is wired —
  // MCP tool changes, /memory edits and git refreshes reach the model instead
  // of being frozen at startup. Memoized sections keep this cheap.
  const commandContext = deps.makeCommandContext();
  const goal = commandContext.goal?.value;
  const sessionStats = commandContext.stats;
  const turnSystemPrompt = resolveTurnSystemPrompt(deps, goal) + instruction;
  // Live session id (see TuiDeps.getSessionId): reads session.id at turn
  // start so /resume's in-place rewrite can't leave checkpoint buckets split.
  const sid = deps.getSessionId?.() ?? deps.sessionId;
  store.setSubagentSession(sid, deps.getWorkspaceRoot?.() ?? deps.workspaceRoot);
  const cancelPrompts = () => store.cancelOverlays(true);
  controller.signal.addEventListener("abort", cancelPrompts, { once: true });
  const roundConfig = {
    ...deps.modelConfig,
    onModelUsage: sessionStats?.observer(),
    ...(ticket && { options: { ...deps.modelConfig.options, ccrLoopExecution: ticket } }),
  };
  const loop = agentLoop(deps.messages, deps.tools, withLoopBudget(deps.callModel), roundConfig, {
    maxTurns: deps.maxTurns ?? resolveMaxTurns(),
    requireToolBatchCheckpoint: deps.toolCheckpoint ? "mutating" : undefined,
    saveToolBatchProgress: deps.toolCheckpoint?.save,
    saveModelContinuation: deps.saveModelContinuation,
    systemPrompt: turnSystemPrompt,
    toolContext: {
      workspaceRoot: deps.getWorkspaceRoot?.() ?? deps.workspaceRoot,
      sessionId: sid,
      interactiveSubagents: true,
      permissionMode: store.getPermissionMode(),
      readOnly,
      getPermissionMode: () => store.getPermissionMode(),
      setPermissionMode: (mode) => store.setPermissionMode(mode),
      modelConfig: roundConfig,
      askUserQuestion,
      // M15.3: thread the LLM permission classifier (when enabled) so flagged
      // dangerous calls get a model-assessed risk hint/block in the TUI too.
      permissionClassifier: deps.permissionClassifier,
      permissionPolicy: deps.getPermissionPolicy?.() ?? deps.permissionPolicy,
      allowedDirectories: deps.allowedDirectories,
      hooks: deps.hooks,
      // Batch C2: ExitPlanMode surfaces the agent's plan as the official
      // "Ready to code?" overlay; the verdict (plus any editor-revised plan)
      // flows straight back into the tool's result.
      requestPlanApproval: (plan) => store.askPlanApproval(plan),
      onSubAgentProgress: (event) => store.reportSubagent(sid, event),
    },
    askUser,
    abortSignal: controller.signal,
    hooks: deps.hooks,
    // M36: background memory/skill prefetch + (opt-in) tool-batch digest.
    prefetch: deps.prefetch,
    summarizeToolBatch: deps.summarizeToolBatch,
    // M5: resolved per turn so endpoint switches are picked up.
    fastModel: deps.fastModelFactory?.() ?? undefined,
    // M36: type-ahead. The loop drains queued input at each turn boundary and
    // continues the SAME turn with it (kernel §9), so a message typed while the
    // agent works is picked up without waiting for the turn to end. Each line
    // goes through prepareQueuedLine (echo at INJECTION time, `!`/`#` prefix
    // dispatch, chip expansion — see dispatchQueuedLine); null = handled
    // locally, nothing to inject. The drain also re-syncs the "queued N" badge.
    drainQueuedInput: async () => {
      if (readOnly) return [];
      const drained = queue.drain();
      const out: ContentBlock[][] = [];
      if (drained.length > 0) {
        // Commit the in-flight assistant segment BEFORE prepareQueuedLine
        // echoes the queued user message: the echo is appended during this
        // drain, and an uncommitted live segment would (a) land in the
        // transcript AFTER the echo it predates and (b) merge with the next
        // response. Settling here keeps response-then-user order.
        streamBuffer.flush();
        settleThinking();
        store.commitStreaming();
      }
      for (const text of drained) {
        const blocks = await prepareQueuedLine(text);
        if (blocks !== null) out.push(blocks);
      }
      store.setQueuedInputs(queue.size);
      store.setQueuedMessages(queue.snapshot());
      return out;
    },
    // P0-4: live retry countdown — the loop reports its pending backoff before
    // sleeping; the first event of the retried call clears it (see the loop).
    onModelRetry: (info) => {
      store.showRetry(
        t(info.kind === "rate_limit" ? "ui.retry.rateLimit" : "ui.retry.transient"),
        info.attempt,
        info.max,
        info.delayMs,
      );
    },
    // M41: background completion notifications are delivered at safe turn
    // boundaries without requiring a job_output polling call.
    drainNotifications: () => drainNotifications(sid),
  });

  let thinkingStart = Date.now();
  let thoughtReported = false;
  // Settle the "Thought for Ns" marker when the thinking phase ENDS (first
  // text delta / tool call / turn end), so the seconds reflect the FULL
  // reasoning duration — reporting at the first thinking_delta (which arrives
  // early in the stream) would systematically under-count. For providers
  // without thinking content this still fires on the first text delta,
  // measuring time-to-first-token as before.
  // P0-2: when thinking TEXT exists it commits as ONE collapsed line
  // ("✻ Thought for Ns · M lines") instead of dumping the full reasoning
  // into the transcript; the full text is visible in the Ctrl+O viewer.
  const settleThinking = () => {
    const hasText = store.getSnapshot().streamingThinking.trim().length > 0;
    if (!thoughtReported && thinkingStart > 0) {
      const secs = Math.max(1, Math.round((Date.now() - thinkingStart) / 1000));
      if (hasText) {
        store.commitThinking(secs);
      } else {
        store.addThought(secs);
      }
      thoughtReported = true;
    } else {
      // Interleaved thinking (a second burst after text already settled the
      // first): still measure from this burst's start so the collapsed line
      // doesn't read "Thought for 0s".
      const secs =
        thinkingStart > 0
          ? Math.max(1, Math.round((Date.now() - thinkingStart) / 1000))
          : undefined;
      store.commitThinking(secs);
    }
  };
  // Real output tokens reconciled with a live estimate: each model call ends
  // with a `usage` event carrying the true output_tokens, which we accumulate
  // into `committedOutputTokens`. Between usage events we show that committed
  // total plus a char/4 estimate of the in-flight stream, so the counter rises
  // live and then snaps to the exact value when usage lands.
  let committedOutputTokens = 0;
  let streamedCharsThisCall = 0;
  let turnInputTokens = 0;
  let turnOutputTokens = 0;
  const liveTokens = () => committedOutputTokens + Math.round(streamedCharsThisCall / 4);
  // Coalesce high-frequency text deltas: buffer them and flush text + token
  // estimate together at ~30fps (one store emit per frame, not per token).
  const streamBuffer = new StreamBuffer((text) => {
    store.appendStreamingWithTokens(text, liveTokens());
  });
  // Map tool-call id → its display detail, so the result card keeps the input
  // (filePath/command/…) the start card showed.
  const toolDetails = new Map<string, string>();

  try {
    for await (const event of loop) {
      // P0-4: any event from the (retried) call retires the countdown.
      store.clearRetry();
      switch (event.type) {
        case "thinking": {
          // Continuation boundary (budget nudge / truncation recovery /
          // queued-input / notification continuation): the previous model
          // call's segment may still sit uncommitted in the live buffers.
          // Commit it FIRST so the new segment lands as its own transcript
          // item instead of silently merging. On a fresh turn the buffers are
          // empty and this is a no-op; a FAILED attempt was already discarded
          // by model_retry below, so it never reaches here.
          const snap = store.getSnapshot();
          if (snap.streamingText.trim() || snap.streamingThinking.trim() || thoughtReported) {
            streamBuffer.flush();
            settleThinking();
            store.commitStreaming();
          }
          store.clearActiveTools();
          store.setActivityLabel(null);
          deps.onSave("waiting_for_model");
          thinkingStart = Date.now();
          thoughtReported = false;
          store.setSpinner("thinking");
          break;
        }
        case "model_retry":
          // Attempt boundary. PLAIN retry: the failed call's partial stream
          // never entered model history — discard it (buffered deltas AND
          // store state) so the retry's text starts clean instead of
          // appending to a dead fragment, and reset the live token estimate
          // that counted the dead chars.
          // M1 CONTINUATION retry (CCR_RETRY_CONTINUE=1): the agent loop
          // COMMITTED the partial text to history as an assistant message —
          // discarding it here would fork the visible transcript from the
          // real session, so flush+commit instead and let the continuation
          // land as the next transcript segment.
          if (event.continuation) {
            streamBuffer.flush();
            settleThinking();
            store.commitStreaming();
          } else {
            streamBuffer.discard();
            store.discardStreaming();
          }
          streamedCharsThisCall = 0;
          thinkingStart = Date.now();
          thoughtReported = false;
          break;
        case "thinking_delta":
          // Live reasoning content: dims in the live region, commits to the
          // transcript when text/tool events arrive or the turn ends. The
          // duration marker is deferred to settleThinking (commit time).
          store.appendThinking(event.delta);
          break;
        case "text_delta":
          store.setActivityLabel(null);
          settleThinking();
          store.setSpinner("responding");
          streamedCharsThisCall += event.delta.length;
          streamBuffer.push(event.delta);
          // Log delta for debugging
          debugLogger.logDelta(event.delta, streamedCharsThisCall);
          break;
        case "tool_use": {
          deps.onSave("waiting_for_tool");
          streamBuffer.flush();
          settleThinking();
          store.commitStreaming();
          const detail = toolDetail(event.input);
          toolDetails.set(event.id, detail);
          store.startTool(event.name, detail, event.id);
          store.setSpinner("tool");
          break;
        }
        case "tool_result": {
          store.finishTool(event.result, toolDetails.get(event.id) ?? "", event.id);
          // Todo tool → live region: the pinned list is a projection of the
          // tool's session state, delivered on every call via metadata.todos.
          const todos = event.result.result?.metadata?.todos;
          if (event.result.toolName === "todo" && Array.isArray(todos)) {
            store.setTodos(todos);
          }
          break;
        }
        case "tool_results":
          sessionStats?.addToolCalls(event.results.length);
          store.clearActiveTools();
          store.setActivityLabel(null);
          store.setSpinner("thinking");
          // Batch boundary: every tool in this turn is done. Persist now.
          deps.onSave("waiting_for_model");
          break;
        case "usage":
          turnInputTokens += event.usage.input_tokens;
          turnOutputTokens += event.usage.output_tokens;
          store.addUsage(
            event.usage.input_tokens,
            event.usage.output_tokens,
            {
              read: event.usage.cache_read_input_tokens,
              creation: event.usage.cache_creation_input_tokens,
            },
            estimateContextUsed(event.usage, deps.modelConfig.provider),
          );
          // Reconcile the live estimate to the real output-token count.
          committedOutputTokens += event.usage.output_tokens;
          streamedCharsThisCall = 0;
          store.setSpinnerTokens(committedOutputTokens);
          break;
        case "compacting":
          store.setActivityLabel(t("ui.compact.started"));
          deps.onSave("recovering");
          store.addNotice(t("ui.compact.started"));
          break;
        case "compacted":
          // Post-hoc result of a compaction (proactive or context-length
          // recovery). Without this the loop's silent multi-second compaction
          // LLM call reads as a dead spinner.
          store.addCompactSummary(event.summary, event.messages);
          break;
        case "model_switched":
          // Top10 follow-up E5: the fallback chain changed models — a
          // dedicated event, no longer smuggled in as a "compacted" summary.
          store.addNotice(`⇄ Switched to fallback model: ${event.to} (was ${event.from})`);
          Object.assign(deps.modelConfig, forModel(deps.modelConfig, event.to));
          // Review fix ("fallback 切模后 TUI 状态仍是旧模型"): keep the status
          // bar model label and the context gauge in sync with the new model.
          store.setModel(event.to, `${deps.modelConfig.provider}/${event.to}`);
          store.setContextLimit(lookupContextWindow(event.to) ?? 0);
          break;
        case "error":
          outcome.error = event.error;
          if (deps.toolCheckpoint?.failure) outcome.aborted = true;
          else deps.onSave("failed");
          streamBuffer.flush();
          settleThinking();
          store.commitStreaming();
          store.addNotice(`⎿ ${formatCliError(event.error)}`);
          break;
        case "aborted":
          outcome.aborted = true;
          deps.onSave("stopped_by_user", "aborted_by_user");
          streamBuffer.flush();
          settleThinking();
          store.commitStreaming();
          // The hint already says "interrupted"; the parenthetical reason only
          // adds signal when it's NOT the standard user-interrupt label.
          store.addNotice(
            event.reason === t("ui.abort.user")
              ? `  ⎿ ${t("ui.interrupted.hint")}`
              : `  ⎿ ${t("ui.interrupted.hint")} (${event.reason})`,
          );
          break;
        case "done":
          outcome = { completed: event.finishReason === "end_turn" };
          streamBuffer.flush();
          settleThinking();
          store.commitStreaming();
          if (event.finishReason === "max_turns" && event.message) store.addNotice(event.message);
          // Log commit for debugging
          debugLogger.logCommit(store.getSnapshot().streamingText, streamedCharsThisCall);
          // M15.2: surface speculation cost/benefit (only if prefetched anything).
          if (event.speculation) {
            const line = formatSpeculationLine(event.speculation);
            if (line) store.addNotice(line);
          }
          deps.onSave("paused", normalizeFinishReason(event.finishReason));
          if (commandContext.ui?.showTokens && (turnInputTokens || turnOutputTokens)) {
            store.addNotice(`  [tokens: ${turnInputTokens} in / ${turnOutputTokens} out]`);
          }
          break;
      }
    }
  } finally {
    controller.signal.removeEventListener("abort", cancelPrompts);
    store.cancelOverlays(true);
    streamBuffer.stop();
    store.setSpinner("idle");
    store.setSpinnerTokens(0);
    store.stopTurnClock();
    store.setBusy(false);
    store.setTodos([]);
    store.setActivityLabel(null);
    store.clearActiveTools();
    store.clearRetry();
    // Drain any frame-coalesced notify so the idle state (spinner cleared,
    // input re-enabled) paints immediately rather than waiting on a trailing
    // frame after the turn ends.
    store.flush();
    // Log turn summary
    debugLogger.info("tui", "Turn ended", {
      streamedChars: streamedCharsThisCall,
      committedOutputTokens,
    });
  }
  return outcome;
}

function toolDetail(input?: Record<string, unknown>): string {
  if (!input) return "";
  for (const k of [
    "command",
    "filePath",
    "pattern",
    "url",
    "query",
    "description",
    "subagent_type",
    "subagent_name",
  ]) {
    const v = input[k];
    if (typeof v === "string") return v;
  }
  return "";
}

const consoleCaptureContext = new AsyncLocalStorage<string[]>();
let installedConsoleDispatcher: typeof console.log | undefined;

/** Capture only logs belonging to this async execution, including overlapping calls. */
export async function captureConsole<T>(
  fn: () => Promise<T> | T,
): Promise<{ lines: string[]; result: T }> {
  const lines: string[] = [];
  if (console.log !== installedConsoleDispatcher) {
    const original = console.log;
    const dispatcher = (...args: unknown[]): void => {
      const target = consoleCaptureContext.getStore();
      if (target) {
        target.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
      } else {
        original(...args);
      }
    };
    console.log = dispatcher;
    installedConsoleDispatcher = dispatcher;
  }
  const result = await consoleCaptureContext.run(lines, fn);
  return { lines, result };
}

async function savedSessionItems(ctx: CommandContext): Promise<SessionPickerItem[]> {
  const metas = (await ctx.persistence?.searchSessions("")) ?? [];
  return metas.slice(0, 50).map((meta) => {
    const when = new Date(meta.updatedAt).toLocaleString();
    const plural = meta.messageCount === 1 ? "msg" : "msgs";
    return {
      sessionId: meta.sessionId,
      label: `${meta.pinned ? "📌 " : ""}${meta.sessionId.slice(0, 8)} · ${meta.messageCount} ${plural} · ${when} · ${meta.completed ? "done" : "open"}`,
      preview: meta.preview || undefined,
      current: meta.sessionId === ctx.sessionId,
    };
  });
}

/**
 * M36 follow-up drain, shared by the normal submit path and bash mode. The
 * agent loop already drains the queue at ITS turn boundaries; this catches
 * messages queued after the loop's final drain but before busy flipped off,
 * running each batch as a follow-up turn. Defensive bound: every queued line
 * costs a full LLM turn, so an unbounded drain lets type-ahead stack
 * unlimited back-to-back turns — 10 is already pathological; beyond that,
 * drop with a notice rather than spin.
 */
const MAX_FOLLOWUP_TURNS = 10;

async function drainFollowUpTurns(
  store: TuiStore,
  deps: TuiDeps,
  sessionId: () => string,
  controller: AbortController,
  askUser: AskUserFn,
  askUserQuestion: (q: UserQuestion) => Promise<string[] | null>,
  queue: InputQueue,
  buildUserContent: (text: string) => ContentBlock[],
): Promise<void> {
  const prepare = queuedLinePreparer(store, deps, sessionId, buildUserContent, controller.signal);
  let followUps = 0;
  while (
    !controller.signal.aborted &&
    !deps.toolCheckpoint?.failure &&
    queue.hasPending &&
    followUps < MAX_FOLLOWUP_TURNS
  ) {
    followUps++;
    for (const text of queue.drain()) {
      // Echo + prefix dispatch happen at INJECTION time (dispatchQueuedLine);
      // `#note` lines return null (handled locally, no model turn).
      const blocks = await prepare(text);
      if (blocks === null) continue;
      // P0-3: queued turns are rewindable too (tagged boundary).
      const followUpMsg: Message = { role: "user", content: blocks };
      beginUserTurn(sessionId(), followUpMsg, deps.getWorkspaceRoot?.() ?? deps.workspaceRoot);
      deps.messages.push(followUpMsg);
    }
    store.setQueuedInputs(queue.size);
    store.setQueuedMessages(queue.snapshot());
    await runTurn(store, deps, controller, askUser, askUserQuestion, queue, prepare);
  }
  if (controller.signal.aborted || deps.toolCheckpoint?.failure) return;
  if (queue.hasPending) {
    const dropped = queue.drain();
    store.setQueuedInputs(0);
    store.setQueuedMessages([]);
    store.addNotice(
      `  ${t("ui.queue.limitDropped", { max: MAX_FOLLOWUP_TURNS, n: dropped.length })}`,
    );
  }
}

/**
 * Drive the interactive /help command palette: list every registered slash
 * command in a scrollable, arrow-navigable overlay. Resolves with the chosen
 * command name (without the slash) or null on cancel. The caller dispatches the
 * chosen command through the normal path — this only picks.
 */
async function runCommandPicker(store: TuiStore, deps: TuiDeps): Promise<string | null> {
  const items = deps.commands;
  if (items.length === 0) {
    store.addNotice("  No commands available.");
    return null;
  }
  return store.pickCommand(items);
}

/**
 * Execute a user-invoked shell command for `!` bash mode (ungated — the USER
 * typed it), echo the output as dim lines (official UserBashOutputMessage
 * block), and return the captured output for context injection. Shared by the
 * idle path (runBashMode) and queued-line dispatch (dispatchQueuedLine).
 */
async function runShellForBashMode(
  store: TuiStore,
  deps: TuiDeps,
  sessionId: () => string,
  command: string,
  abortSignal?: AbortSignal,
): Promise<string> {
  const shellName = process.platform === "win32" ? "powershell" : "bash";
  const shell =
    deps.tools.find((x) => x.name === shellName) ?? deps.tools.find((x) => x.name === "bash");
  if (!shell) {
    store.addNotice("  ⎿ no shell tool available");
    return "(no shell tool available)";
  }
  store.addNotice(`  ${t("ui.bash.running")}`);
  // Minimal tool context: bash mode is user-invoked, so no permission hook
  // is threaded — checkPermission stays absent and the tool runs ungated.
  // The abort signal IS threaded (review fix "!command 不可取消"): Ctrl+C
  // during a long shell phase now kills the command instead of waiting it
  // out.
  const r = await shell.call(
    { command, description: "bash mode" } as never,
    {
      workspaceRoot: deps.getWorkspaceRoot?.() ?? deps.workspaceRoot,
      sessionId: sessionId(),
      permissionMode: store.getPermissionMode(),
      abortSignal,
    } as never,
  );
  const output = r.error ? `error: ${r.error}` : (r.content ?? "").trim() || "(no output)";
  for (const line of output.split("\n").slice(0, 20)) store.addNotice(`  ${line}`);
  return output;
}

/**
 * B1: `!command` bash mode. Runs the shell DIRECTLY (the user invoked it, so
 * no permission gate), echoes input + output into the transcript, injects the
 * output into context, and runs a normal agent turn so Claude responds to it
 * (official respondToBashCommands behavior). Busy turns queue instead — the
 * onSubmit dispatcher only routes here while idle.
 *
 * The response turn is wired EXACTLY like a normal turn: the controller lives
 * in turnControllerRef (so Ctrl+C/Esc interrupt it instead of falling through
 * to the idle exit path), SIGINT aborts it, the MAIN input queue is drained
 * at turn boundaries and via follow-ups (messages typed during a bash turn
 * used to vanish into a throwaway queue), and permission prompts go through
 * the real askUser — only the shell call itself is ungated.
 */
async function runBashMode(
  store: TuiStore,
  deps: TuiDeps,
  sessionId: () => string,
  command: string,
  turnControllerRef: RefObject<AbortController | null>,
  queue: InputQueue,
  askUser: AskUserFn,
  askUserQuestion: (q: UserQuestion) => Promise<string[] | null>,
  buildUserContent: (text: string) => ContentBlock[],
): Promise<void> {
  store.addUserMessage(command, { bash: true });
  store.setBusy(true);
  store.setSpinner("tool");
  store.startTurnClock();
  // Review fix ("!command 的 shell 阶段不可取消"): the controller used to be
  // created only AFTER the shell finished, so Ctrl+C/Esc during a long shell
  // command did nothing. Create it up front and hand it to the shell call.
  const controller = new AbortController();
  turnControllerRef.current = controller;
  const onSigint = () => controller.abort(t("ui.abort.user"));
  process.on("SIGINT", onSigint);
  try {
    await deps.refreshWorkspaceExtensions?.();
    await deps.assertCurrentHistory?.();
    const output = await runShellForBashMode(store, deps, sessionId, command, controller.signal);
    if (controller.signal.aborted) {
      store.addNotice(`  ⎿ ${t("ui.interrupted.hint")}`);
      return;
    }
    // Context injection + Claude auto-response: a normal user turn whose text
    // wraps the shell exchange in the official bash-stdout tags.
    const userMsg: Message = {
      role: "user",
      content: [
        {
          type: "text",
          text: `<bash-input>${command}</bash-input>\n<bash-stdout>\n${output.slice(0, 4000)}\n</bash-stdout>`,
        },
      ],
    };
    beginUserTurn(sessionId(), userMsg, deps.getWorkspaceRoot?.() ?? deps.workspaceRoot);
    deps.messages.push(userMsg);
    const prepare = queuedLinePreparer(store, deps, sessionId, buildUserContent, controller.signal);
    try {
      await runTurn(store, deps, controller, askUser, askUserQuestion, queue, prepare);
      await drainFollowUpTurns(
        store,
        deps,
        sessionId,
        controller,
        askUser,
        askUserQuestion,
        queue,
        buildUserContent,
      );
    } finally {
      turnControllerRef.current = null;
    }
  } catch (err) {
    store.addNotice(`⎿ ${formatCliError(err)}`);
    store.setBusy(false);
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

/**
 * B2: `#note` memory mode. Appends to CLAUDE.md with the same formatting as
 * /memory add, echoes the line with the lavender "#" marker, and confirms. No
 * model turn — the memory enters context through CLAUDE.md on later builds.
 */
function runMemoryMode(store: TuiStore, deps: TuiDeps, note: string): void {
  store.addUserMessage(note, { memory: true });
  try {
    const claudeMd = nodePath.join(deps.getWorkspaceRoot?.() ?? deps.workspaceRoot, "CLAUDE.md");
    const exists = fs.existsSync(claudeMd);
    const prefix = exists && !fs.readFileSync(claudeMd, "utf-8").endsWith("\n") ? "\n" : "";
    fs.appendFileSync(claudeMd, `${prefix}- ${note}\n`, "utf-8");
    store.addNotice(`  ${t("ui.memory.added")}`);
  } catch (err) {
    store.addNotice(`  ⎿ ${formatCliError(err)}`);
  }
}

/**
 * Dispatch ONE queued line at injection time (review 2026-09-07). Two
 * invariants live here:
 *
 * 1. ECHO AT INJECTION, not at queue time. A queued line recalled (↑) or
 *    dropped (follow-up cap) must leave no ghost user message the model never
 *    saw — and the transcript stays in lockstep with `messages` (rewind's
 *    data source). Until injection the line exists only in the dim
 *    QueuedMessages area above the input box (official behavior).
 * 2. PREFIXES SURVIVE QUEUEING. A queued `!cmd` executes the shell at the
 *    drain point and injects the official <bash-input>/<bash-stdout> wrap; a
 *    queued `#note` appends to CLAUDE.md and never reaches the model.
 *    (Previously every queued line went to the model as literal text —
 *    "!ls" was never executed.)
 *
 * Returns the text to inject into `messages`, or null when the line was
 * handled locally with no model turn (`#note`).
 *
 * Exported for tests (queued-dispatch.test.ts).
 */
export async function dispatchQueuedLine(
  store: TuiStore,
  deps: TuiDeps,
  sessionId: () => string,
  text: string,
): Promise<string | null> {
  if (text.startsWith("!") && text.length > 1) {
    const command = text.slice(1).trim();
    store.addUserMessage(command, { bash: true });
    const output = await runShellForBashMode(store, deps, sessionId, command);
    return `<bash-input>${command}</bash-input>\n<bash-stdout>\n${output.slice(0, 4000)}\n</bash-stdout>`;
  }
  if (text.startsWith("#") && text.trim().length > 1) {
    runMemoryMode(store, deps, text.slice(1).trim()); // echoes with the # marker itself
    return null;
  }
  store.addUserMessage(text);
  return text;
}

async function promptAttachments(
  store: TuiStore,
  deps: TuiDeps,
  text: string,
  signal: AbortSignal,
) {
  const { blocks, notes } = await expandPromptRefs(
    text,
    deps.getWorkspaceRoot?.() ?? deps.workspaceRoot,
    deps.modelConfig,
    signal,
  );
  signal.throwIfAborted();
  for (const note of notes) store.addNotice(note);
  return blocks;
}

/** Expand only literal user input. Shell output must never trigger file or clipboard reads. */
function queuedLinePreparer(
  store: TuiStore,
  deps: TuiDeps,
  sessionId: () => string,
  buildUserContent: (text: string) => ContentBlock[],
  signal: AbortSignal,
): (text: string) => Promise<ContentBlock[] | null> {
  return async (text) => {
    const injected = await dispatchQueuedLine(store, deps, sessionId, text);
    if (injected === null) return null;
    await deps.assertCurrentHistory?.();
    if (injected !== text) return [{ type: "text", text: injected }];
    const blocks = await promptAttachments(store, deps, text, signal);
    return [...buildUserContent(text), ...blocks];
  };
}

/**
 * Root that wires the InputBox submit handler to slash-command dispatch and
 * the agent loop, and installs a process-level SIGINT handler that aborts the
 * current turn (9.6) without tearing down the session.
 */
export function Root({ store, deps }: { store: TuiStore; deps: TuiDeps }) {
  const { exit } = useApp();
  // M36: one type-ahead queue per session. Stable across renders so a message
  // typed while the agent is busy survives until the loop drains it.
  const queueRef = useRef<InputQueue>(new InputQueue());
  const idleFeedbackRef = useRef<string[]>([]);
  // Local slash handling owns a submission just like a model turn. Once a
  // slash is deferred, later input stays behind it in submission order instead
  // of jumping ahead through the model-text queue.
  const activeSubmission = useRef<Promise<void> | null>(null);
  const exitRequested = useRef(false);
  const deferredSubmissionRef = useRef<string[]>([]);
  const askingState = useStoreSelector(store, (state) => ({
    busy: state.busy,
    overlay: state.overlay !== null,
  }));
  // The AbortController of the in-flight turn, so the Ctrl+C hotkey can
  // interrupt it. Ink keeps stdin in raw mode, so Ctrl+C never raises SIGINT —
  // the process-level handler below only covers non-TUI fallbacks.
  const turnControllerRef = useRef<AbortController | null>(null);
  // P0-5: pasted-image registry. "[Image #N]" chips in a submitted prompt
  // resolve against this map into image content blocks; the blocks then live
  // in `messages` history (model-visible on every later turn, official style).
  const imagesRef = useRef(new Map<number, string>());
  const imageCounterRef = useRef(0);
  // D5: large-paste store. Unlike images, pastes are NOT single-use: the chip
  // keeps resolving for the whole session (a chip recalled from history or
  // moved between drafts still expands — the content is text, cheap to keep).
  const pastesRef = useRef(new Map<number, string>());
  const pasteCounterRef = useRef(0);
  // Live session id (P0-3 fix): /resume rewrites session.id in place, so the
  // startup-captured deps.sessionId goes stale — checkpoints and /rewind would
  // then query different buckets. Same getter pattern as getWorkspaceRoot.
  const sessionId = useCallback(() => deps.getSessionId?.() ?? deps.sessionId, [deps]);
  useEffect(() => {
    store.setSubagentSession(sessionId(), deps.getWorkspaceRoot?.() ?? deps.workspaceRoot);
  }, [store, sessionId, deps]);

  // Chips are SINGLE-USE: an attached image is consumed on submit, so a chip
  // recalled from history (or typed literally) can't silently re-attach a
  // stale image to a later message. Paste chips (D5) are the exception — see
  // pastesRef: they expand every time, straight into the text.
  const buildUserContent = useCallback((text: string): ContentBlock[] => {
    const resolved = expandPastedChips(text, pastesRef.current);
    const blocks: ContentBlock[] = [{ type: "text", text: resolved }];
    for (const m of resolved.matchAll(/\[Image #(\d+)\]/g)) {
      const n = Number(m[1]);
      const data = imagesRef.current.get(n);
      if (data) {
        blocks.push({ type: "image", source: { type: "base64", media_type: "image/png", data } });
        imagesRef.current.delete(n);
      }
    }
    return blocks;
  }, []);

  // D5: the InputBox hands over pastes above the fold threshold and gets the
  // chip back — same shape as onImagePaste, but synchronous (the content is
  // already in hand; no clipboard read to await).
  const onLargePaste = useCallback((content: string): string => {
    pasteCounterRef.current += 1;
    pastesRef.current.set(pasteCounterRef.current, content);
    const lines = content.split("\n").length;
    return makePasteChip(pasteCounterRef.current, lines);
  }, []);

  // P0-5: InputBox Ctrl/Alt+V → read the system clipboard. Registers the
  // image and returns the chip text to insert at the cursor.
  const onImagePaste = useCallback(async (): Promise<string | null> => {
    const data = await readClipboardImageBase64((message) => store.addNotice(message));
    if (!data) return null;
    if (!supportsImageInput(deps.modelConfig)) {
      store.addNotice(
        "  The current model cannot inspect images. Choose a vision model with /model before sending.",
      );
    }
    imageCounterRef.current += 1;
    imagesRef.current.set(imageCounterRef.current, data);
    return `[Image #${imageCounterRef.current}]`;
  }, [store, deps.modelConfig]);

  // B6: Up from an empty buffer recalls the newest queued message for
  // editing (official PromptInput behavior). Mirrors shrink alongside.
  const onQueuePop = useCallback((): string | null => {
    const recalled = queueRef.current.popLast();
    store.setQueuedInputs(queueRef.current.size);
    store.setQueuedMessages(queueRef.current.snapshot());
    return recalled;
  }, [store]);

  // B8 (alt+p): model picker built from the saved provider profiles + the
  // current model. Switching mutates the live ModelConfig (no LLM call) and
  // resizes the context gauge to the new model's window.
  const onModelPicker = useCallback(() => {
    if (store.getSnapshot().overlay) return;
    void runModelPicker(store, deps.modelConfig, deps.getWorkspaceRoot?.() ?? deps.workspaceRoot);
  }, [store, deps]);

  // B8 (alt+t): flip extended thinking on/off by toggling the adapter's
  // thinking option (options.thinking = {type:"disabled"} suppresses it;
  // removing the key restores the default adaptive behavior).
  const onThinkingToggle = useCallback(() => {
    const cfg = deps.modelConfig;
    cfg.options = cfg.options ?? {};
    const disabled =
      typeof cfg.options.thinking === "object" &&
      (cfg.options.thinking as { type?: string }).type === "disabled";
    if (disabled) {
      delete cfg.options.thinking;
      store.addNotice(`  ${t("ui.thinking.on")}`);
    } else {
      cfg.options.thinking = { type: "disabled" };
      store.addNotice(`  ${t("ui.thinking.off")}`);
    }
  }, [store, deps]);

  // Keep the overlay mounted until the operation completes and its draft is ready.
  const openRewindMenu = useCallback(async () => {
    const sid = sessionId();
    const entries = rewindEntries(deps.messages, sid);
    if (entries.length === 0) {
      store.addNotice("  Nothing to rewind — no user turns yet.");
      return;
    }
    try {
      await store.askRewind(entries, async (choice) => {
        const controller = new AbortController();
        turnControllerRef.current = controller;
        store.setBusy(true);
        try {
          await captureConsole(() =>
            applyRewindChoice(
              store,
              {
                messages: deps.messages,
                sessionId: sid,
                context: deps.makeCommandContext(),
                callModel: deps.callModel,
                modelConfig: deps.modelConfig,
                signal: controller.signal,
              },
              choice,
            ),
          );
          store.addUsage(
            0,
            0,
            undefined,
            estimateTokens(deps.messages) + estimateTokensQuick(resolveTurnSystemPrompt(deps)),
          );
          deps.onSave();
        } finally {
          store.setBusy(false);
          turnControllerRef.current = null;
        }
      });
    } catch (error) {
      store.addNotice(`Rewind failed: ${formatCliError(error)}`);
    }
  }, [store, deps, sessionId]);

  const askUser: AskUserFn = useCallback(
    async (tool, input, riskHint, requestContext) => {
      const signal = requestContext?.signal ?? requestContext?.toolContext?.abortSignal;
      if (signal?.aborted) return false;
      const cwd =
        requestContext?.toolContext?.workspaceRoot ??
        deps.getWorkspaceRoot?.() ??
        deps.workspaceRoot;
      input = approvalInput(input, requestContext?.toolContext ?? { workspaceRoot: cwd });
      const key = deps.permissionKey(tool.name, input, requestContext?.approvalFingerprint);
      if (deps.alwaysAllow.has(key)) return true;
      delete input.__approvalFingerprint;
      // Official tool-aware "always" wording: bash offers "…for commands in
      // <cwd>", the edit family offers "…allow all edits this session",
      // everything else falls back to the session-generic label.
      const name = tool.name.toLowerCase();
      const alwaysLabel =
        name === "bash" || name === "shell"
          ? t("ui.permission.alwaysBash", { dir: cwd })
          : name === "write" || name === "edit" || name === "multiedit" || name === "notebookedit"
            ? t("ui.permission.alwaysEdits")
            : undefined;
      const detail = toolDetail(input);
      const presentation = permissionPresentation(tool, input);
      const subagent = requestContext?.toolContext?.subagentExecution;
      const owner = requestContext?.toolContext?.jobOwnerSessionId ?? sessionId();
      const title = subagent
        ? `[${sanitizeTerminalText(subagent.name ?? subagent.id)}] ${presentation.header}`
        : presentation.header;
      if (subagent) store.subagentApproval(owner, subagent.id, 1);
      const choice = await store
        .askPermission(
          title,
          detail && detail !== presentation.description ? detail : undefined,
          riskHint,
          alwaysLabel,
          buildPermissionDiff(tool.name, input),
          {
            ...presentation,
            signal,
            onAmend: (feedback) => {
              const message = t("ui.prompt.feedbackMessage", { tool: tool.name, feedback });
              if (store.getSnapshot().busy) {
                queueRef.current.push(message);
                store.setQueuedInputs(queueRef.current.size);
                store.setQueuedMessages(queueRef.current.snapshot());
              } else {
                idleFeedbackRef.current.push(message);
              }
            },
          },
        )
        .finally(() => {
          if (subagent) store.subagentApproval(owner, subagent.id, -1);
        });
      if (signal?.aborted) return false;
      if (choice === "always") {
        deps.alwaysAllow.add(key);
        return true;
      }
      return choice === "yes";
    },
    [store, deps, sessionId],
  );

  const askUserQuestion = useCallback(
    (q: UserQuestion) => store.askQuestion(q.header, q.question, q.options, q.multiSelect === true),
    [store],
  );

  // P2-10: "@" path completion against the live workspace root (TTL-cached
  // listing — see file-completions.ts). /cd changes the root, so read it per
  // query rather than capturing the startup value.
  const completeFiles = useCallback(
    (query: string) => completeFilesInRoot(deps.getWorkspaceRoot?.() ?? deps.workspaceRoot, query),
    [deps],
  );

  const onSubmit = useCallback(
    async (raw: string, scheduled?: ScheduledInput): Promise<void> => {
      const value = raw.trim();
      if (!value || deps.toolCheckpoint?.failure || exitRequested.current) {
        scheduled?.claim?.release();
        return;
      }
      if (
        scheduled?.claim &&
        (!deps.onScheduledTurnSave ||
          !matchesScheduleScope(scheduled, {
            sessionId: sessionId(),
            workspaceRoot: deps.getWorkspaceRoot?.() ?? deps.workspaceRoot,
          }))
      ) {
        scheduled.claim.release();
        return;
      }
      // Batch C5: persist every submitted line (consecutive dups collapse).
      if (!value.startsWith("[Managed loop "))
        appendHistory(deps.getWorkspaceRoot?.() ?? deps.workspaceRoot, value);
      if (isExitInput(value)) {
        exitRequested.current = true;
        const submission = activeSubmission.current;
        turnControllerRef.current?.abort("Session exited");
        const pendingJobs = await killOwnedSessionJobs(
          deps.ownedSessionIds ?? [sessionId()],
          "session exited",
        );
        if (pendingJobs.length)
          console.warn(`Background jobs did not stop: ${pendingJobs.join(", ")}`);
        try {
          await submission;
          // An active turn owns its checkpoint and final save.
          if (!submission) await deps.onSave();
        } catch {
          /* best-effort: don't block exit on a save failure */
        }
        exit();
        return;
      }

      // M36 type-ahead: if the agent is busy, queue this message instead of
      // starting a competing turn. The running loop drains the queue at its
      // next turn boundary and continues with it (kernel §9). NO transcript
      // echo here — the line shows only in the dim QueuedMessages area until
      // the drain injects it (dispatchQueuedLine echoes at THAT moment), so a
      // recalled (↑) or capped/dropped line leaves no ghost message the model
      // never saw, and the transcript never diverges from `messages` (rewind's
      // data source). Slash commands typed while busy are queued as plain
      // follow-up text (run them when idle for local handling).
      if (/^\/loop\s*$/i.test(value)) {
        if (!store.getSnapshot().overlay)
          void runLoopMenu(store, {
            workspaceRoot: deps.getWorkspaceRoot?.() ?? deps.workspaceRoot,
            sessionId: sessionId(),
          });
        return;
      }
      if (/^\/loop\s/i.test(value) && loopControlAction(value.slice(5))) {
        void captureConsole(() => handleSlashCommand(value, deps.makeCommandContext()))
          .then(({ lines }) => {
            if (lines.length) store.addLog(lines);
          })
          .catch((error) => store.addNotice(formatCliError(error)));
        return;
      }
      if (activeSubmission.current || store.getSnapshot().busy) {
        if (scheduled?.claim) {
          scheduled.claim.release();
          return;
        }
        store.addNotice(`  ${t("ui.queue.queued")}`);
        if (value.startsWith("/") || deferredSubmissionRef.current.length > 0) {
          deferredSubmissionRef.current.push(value);
        } else {
          queueRef.current.push(value);
          store.setQueuedInputs(queueRef.current.size);
          store.setQueuedMessages(queueRef.current.snapshot());
        }
        return;
      }
      if (value.startsWith("[Managed loop ")) {
        const managed = currentLoop({
          workspaceRoot: deps.getWorkspaceRoot?.() ?? deps.workspaceRoot,
          sessionId: sessionId(),
        });
        if (!managed?.deliveryPending) return;
        store.setBusy(true);
      }

      const finishSubmission = () => {
        activeSubmission.current = null;
        store.setBusy(false);
        if (exitRequested.current) return;
        if (deps.toolCheckpoint?.failure) {
          exit();
          return;
        }
        // Release this submission before passing the next one to the dispatcher.
        const next = deferredSubmissionRef.current.shift();
        if (next) void onSubmit(next);
      };

      // B1: `!command` — bash mode. Runs the shell directly (no permission
      // gate: the USER invoked it), echoes the input/output into the
      // transcript, injects the output into context, and lets Claude respond
      // to it in a normal turn (official `respondToBashCommands` behavior).
      if (value.startsWith("!") && value.length > 1) {
        activeSubmission.current = runBashMode(
          store,
          deps,
          sessionId,
          value.slice(1).trim(),
          turnControllerRef,
          queueRef.current,
          askUser,
          askUserQuestion,
          buildUserContent,
        )
          .catch((error) => store.addNotice(formatCliError(error)))
          .finally(finishSubmission);
        return;
      }

      // B2: `#note` — memory mode. Appends to CLAUDE.md (same format as
      // /memory add) and echoes the line; no model turn (the memory rides
      // into context via CLAUDE.md on the next session/prompt build).
      if (value.startsWith("#") && value.trim().length > 1) {
        runMemoryMode(store, deps, value.slice(1).trim());
        return;
      }

      // Echo the user's input line once. For prompt-injecting slash commands
      // the echoed line is the command itself (e.g. "/review"); the injected
      // prompt is pushed only into `deps.messages`, not re-echoed.
      store.addUserMessage(displayLoopInput(value));
      store.setBusy(true);
      // Cancellation begins with local slash preprocessing, not only once the
      // model turn starts. The same controller is reused if a command yields a
      // prompt, and the outer finally owns all listener/controller cleanup.
      const controller = new AbortController();
      turnControllerRef.current = controller;
      const onSigint = () => controller.abort(t("ui.abort.user"));
      process.on("SIGINT", onSigint);

      activeSubmission.current = (async () => {
        await deps.refreshWorkspaceExtensions?.();
        if (/^\/rewind\s*$/i.test(value)) {
          await openRewindMenu();
          return;
        }
        // Selecting /help in the command picker prints the text help.
        if (/^\/help$/i.test(value)) {
          const chosen = await runCommandPicker(store, deps);
          if (chosen?.toLowerCase() === "help") {
            const { lines } = await captureConsole(() =>
              handleSlashCommand("/help", deps.makeCommandContext()),
            );
            store.addLog(lines);
          } else if (chosen) {
            onSubmit(`/${chosen}`);
          }
          return;
        }

        // /effort with no args → open the interactive slider overlay (TUI).
        // With an arg (e.g. /effort max) it falls through to the static handler.
        if (/^\/effort\s*$/i.test(value)) {
          deps.modelConfig.options ??= {};
          const options = deps.modelConfig.options;
          const chosen = await store.askEffort(getEffort(options));
          if (chosen) {
            options.effort = chosen;
            store.addNotice(
              `  Effort: ${chosen} — ${EFFORT_DESCRIPTIONS[chosen]} (applies to the next turn)`,
            );
          }
          return;
        }

        if (/^\/model\s+--profile$/i.test(value)) {
          await runModelPicker(
            store,
            deps.modelConfig,
            deps.getWorkspaceRoot?.() ?? deps.workspaceRoot,
          );
          return;
        }

        if (/^\/memory-approval$/i.test(value)) {
          await runMemoryApprovalMenu(store, deps.getWorkspaceRoot?.() ?? deps.workspaceRoot);
          return;
        }

        // Slash commands run locally; capture their console output and read
        // the CommandResult in one dispatch (no double-execution). A command
        // may return `prompt` to inject a user message and run the loop
        // (e.g. /review); otherwise it's fully local.
        const modelBeforeCommand = deps.modelConfig.model;
        const providerBeforeCommand = deps.modelConfig.provider;
        let effectiveText: string | null = null;
        let readOnly: true | undefined;
        if (value.startsWith("/")) {
          const { lines, result } = await captureConsole<CommandResult>(async () => {
            const commandContext = deps.makeCommandContext();
            // /cd reloads policy in the CLI. Keep its live mode reader before
            // binding ordinary commands to the TUI's Shift+Tab selection.
            const { setWorkspaceRoot, getPermissionMode } = commandContext;
            if (setWorkspaceRoot && getPermissionMode) {
              commandContext.setWorkspaceRoot = async (target) => {
                const ok = await setWorkspaceRoot(target);
                if (ok) store.setPermissionMode(getPermissionMode() as PermissionMode);
                return ok;
              };
            }
            commandContext.permissionMode = store.getPermissionMode();
            commandContext.getPermissionMode = () => store.getPermissionMode();
            commandContext.setPermissionMode = (mode: string) => {
              store.setPermissionMode(mode as PermissionMode);
            };
            commandContext.abortSignal = controller.signal;
            commandContext.input = {
              askConfirmation: (question: string) => store.askConfirmation(question),
            };
            if (scheduled || /\s/.test(value)) return handleSlashCommand(value, commandContext);
            const name = value.slice(1).toLowerCase();
            const args = await chooseCommandArgs(
              store,
              name,
              commandContext,
              deps.commands.find((command) => command.name.toLowerCase() === name)?.argumentHint,
              async (title) => {
                const items = await savedSessionItems(commandContext);
                if (items.length > 0) return store.pickSession(items, title);
                store.addNotice("  No saved sessions.");
                return null;
              },
            );
            if (args === null || controller.signal.aborted) return { handled: true };
            return handleSlashCommand(args ? `${value} ${args}` : value, commandContext);
          });
          const resumed = result.historyChanged && /^\/resume(?:\s|$)/i.test(value);
          store.setSubagentSession(sessionId(), deps.getWorkspaceRoot?.() ?? deps.workspaceRoot);
          if (result.historyChanged) {
            if (resumed) {
              store.resetSessionUsage();
              store.setTodos(getTodos(sessionId()));
            }
            if (/^\/(clear|resume)(?:\s|$)/i.test(value)) store.resetTipPool();
            store.resetTranscript();
            store.loadTranscript(messagesToTranscript(deps.messages));
            store.addUsage(
              0,
              0,
              undefined,
              estimateTokens(deps.messages) + estimateTokensQuick(resolveTurnSystemPrompt(deps)),
            );
          }
          if (resumed) {
            store.addNotice(
              `  ── Resumed ${sessionId().slice(0, 8)} · ${deps.messages.length} messages restored (0 tokens) ──`,
            );
          } else if (lines.length > 0) store.addLog(lines);
          if (result.exit) return;
          if (result.handled && !result.prompt) {
            // /clear wiped the conversation (and the tool's todo state) — the
            // pinned todo projection in the live region must go too.
            if (/^\/clear(?:\s|$)/i.test(value)) store.setTodos([]);
            // Review fix ("/model 后 TUI 状态仍是旧模型"): /model mutates
            // modelConfig only — reconcile the status-bar label and the
            // context gauge with whatever the command changed.
            if (
              deps.modelConfig.model !== modelBeforeCommand ||
              deps.modelConfig.provider !== providerBeforeCommand
            ) {
              store.setModel(
                deps.modelConfig.model,
                `${deps.modelConfig.provider}/${deps.modelConfig.model}`,
              );
              store.setContextLimit(lookupContextWindow(deps.modelConfig.model) ?? 0);
            }
            return; // purely local command
          }
          if (result.prompt) {
            effectiveText = result.prompt;
            readOnly = result.readOnly;
          }
        }
        if (controller.signal.aborted) return;

        // Determine the effective user text: either a prompt injected by a
        // slash command, or the raw input.
        const inputText = effectiveText ?? value;

        try {
          await deps.assertCurrentHistory?.();
        } catch (error) {
          scheduled?.claim?.release();
          throw error;
        }

        // Explicit @file expansion belongs to the user's literal input only.
        // Generated command prompts are data assembled by the command; memory
        // text such as "@.env" must not silently attach a sensitive file.
        const literal = effectiveText === null && !scheduled;
        const attachments = literal
          ? await promptAttachments(store, deps, value, controller.signal)
          : [];
        // M41: completions that arrived while idle ride along with the next
        // user prompt. They are drained exactly once and become model-visible
        // without starting a turn by itself.
        const pendingNotes = drainNotifications(sessionId());
        const content: ContentBlock[] = literal
          ? [...buildUserContent(inputText), ...attachments]
          : [{ type: "text", text: inputText }];
        if (pendingNotes.length) content.unshift({ type: "text", text: pendingNotes.join("\n\n") });
        // P0-3: checkpoint turn boundary BEFORE the message lands, so rewind
        // restores "the world as it was when this prompt was sent". The
        // message itself is tagged with its turn (turnOfMessage).
        const userMsg: Message = {
          role: "user",
          content,
          ...(scheduled?.claim ? { scheduledInputKey: scheduled.claim.key } : {}),
        };
        beginUserTurn(sessionId(), userMsg, deps.getWorkspaceRoot?.() ?? deps.workspaceRoot);
        deps.messages.push(userMsg);

        const prepare = queuedLinePreparer(
          store,
          deps,
          sessionId,
          buildUserContent,
          controller.signal,
        );
        try {
          if (scheduled?.claim) {
            try {
              await deps.onScheduledTurnSave?.(scheduled.claim.key);
            } catch (error) {
              deps.messages.pop();
              store.addNotice(`Scheduled turn save failed: ${formatCliError(error)}`);
              scheduled.claim.release();
              return;
            }
          }
          await runTurn(
            store,
            deps,
            controller,
            askUser,
            askUserQuestion,
            queueRef.current,
            prepare,
            readOnly,
          );
          // M36 race window: a message queued AFTER the loop's final drain (but
          // before busy flipped off) is still pending here. The loop already
          // ended, so drain it ourselves and run it as a follow-up turn.
          if (!exitRequested.current)
            await drainFollowUpTurns(
              store,
              deps,
              sessionId,
              controller,
              askUser,
              askUserQuestion,
              queueRef.current,
              buildUserContent,
            );
        } catch (err) {
          store.addNotice(`⎿ ${formatCliError(err)}`);
          store.setBusy(false);
        }
      })()
        .catch((err) => {
          // Floating async IIFE — without this, an internal throw becomes an
          // unhandled rejection that crashes the process with no UI feedback.
          store.addNotice(`⎿ ${formatCliError(err)}`);
          store.setBusy(false);
        })
        .finally(() => {
          if (turnControllerRef.current === controller) turnControllerRef.current = null;
          process.removeListener("SIGINT", onSigint);
          finishSubmission();
        });
    },
    [store, deps, askUser, askUserQuestion, buildUserContent, sessionId, openRewindMenu, exit],
  );

  // Feedback on a background request starts only after all overlays close.
  useEffect(() => {
    if (askingState.busy || askingState.overlay || activeSubmission.current) return;
    const deferred = deferredSubmissionRef.current.shift();
    if (deferred) {
      void onSubmit(deferred);
      return;
    }
    for (const feedback of idleFeedbackRef.current.splice(0)) onSubmit(feedback);
  }, [askingState.busy, askingState.overlay, onSubmit]);

  // M41: keep the scheduler alive for the whole TUI session. A due prompt is
  // submitted through the same path as user input, while background
  // completions are displayed as notices and remain queued for the next model
  // boundary. The scheduler owns its interval and returns a cleanup function.
  useEffect(() => {
    return startScheduler({
      sessionId,
      workspaceRoot: () => deps.getWorkspaceRoot?.() ?? deps.workspaceRoot,
      // An open overlay (permission/question prompt from a BACKGROUND agent
      // surfacing while the main turn is idle) counts as busy: injecting a
      // scheduled prompt now would start a competing turn under the prompt.
      isBusy: () =>
        activeSubmission.current !== null ||
        store.getSnapshot().busy ||
        store.getSnapshot().overlay !== null,
      deliver: (prompt, scheduled) => {
        void onSubmit(prompt, scheduled).catch((error) => store.addNotice(formatCliError(error)));
      },
      displayNotifications: (items) => {
        for (const item of items) store.addNotice(`⎿ ${formatNotificationLine(item)}`);
      },
      displayParked: (p) => store.addNotice(t("ui.schedule.parked", { label: p.label })),
      displayError: (message) => store.addNotice(sanitizeTerminalText(message)),
    });
  }, [deps, onSubmit, store, sessionId]);

  return (
    <>
      <InterruptHotkey
        store={store}
        controllerRef={turnControllerRef}
        editorMode={deps.makeCommandContext().editorMode}
      />
      <App
        store={store}
        commands={deps.commands}
        onSubmit={onSubmit}
        editorMode={deps.makeCommandContext().editorMode}
        completeFiles={completeFiles}
        fullscreen={deps.fullscreen}
        onRewind={openRewindMenu}
        onImagePaste={onImagePaste}
        onQueuePop={onQueuePop}
        onModelPicker={onModelPicker}
        onThinkingToggle={onThinkingToggle}
        onLargePaste={onLargePaste}
      />
    </>
  );
}

/**
 * Ctrl+C / Esc in the TUI: interrupt the in-flight turn when busy; Ctrl+C
 * exits when idle. Esc-interrupt matches Claude Code's muscle memory (Esc
 * while streaming stops the turn). Guards:
 *   • overlays own their input (their Esc cancels the overlay itself);
 *   • the transcript pager owns the keyboard while reviewing;
 *   • vim editor mode keeps Esc for normal-mode — vim users still have
 *     Ctrl+C (Esc-to-normal is too frequent a key to hijack mid-edit).
 * Ink runs stdin in raw mode, so Ctrl+C arrives as a keypress (not SIGINT) —
 * with exitOnCtrlC disabled at the render() call sites, THIS is the only
 * Ctrl+C behavior.
 */
export function InterruptHotkey({
  store,
  controllerRef,
  editorMode,
}: {
  store: TuiStore;
  controllerRef: RefObject<AbortController | null>;
  editorMode?: { value: "default" | "vim" };
}) {
  const { exit } = useApp();
  // B5: the official double-press window for the idle Ctrl+C / Ctrl+D exit —
  // the first press clears the draft and arms "Press ctrl+c again to exit"
  // (the footer shows it via store.showExitHint); a second press within
  // EXIT_DOUBLE_PRESS_MS exits, a later one re-arms. Note this is NOT
  // EXIT_HINT_MS: the hint stays readable for longer than the press window on
  // purpose (see the constant). Reading the draft from the snapshot at event
  // time matches the "?" hotkey's guard pattern.
  const exitPressRef = useRef(0);
  useInput((input, key) => {
    const isCtrlC = key.ctrl && input === "c";
    const isCtrlD = key.ctrl && input === "d";
    const isEsc = key.escape === true;
    if (!isCtrlC && !isCtrlD && !isEsc) return;
    const state = store.getSnapshot();
    if (
      state.reviewing ||
      state.showHelp ||
      (state.overlay && !(state.overlay.kind === "rewind" && state.overlay.processing))
    )
      return;
    if (isEsc && editorMode?.value === "vim") return;
    const controller = controllerRef.current;
    if (controller && store.getSnapshot().busy) {
      // Busy: both Ctrl+C and Esc interrupt the turn (Ctrl+D does not — its
      // official busy behavior is char-delete, which the InputBox owns).
      if (!isCtrlD) controller.abort(t("ui.abort.user"));
      return;
    }
    if (isEsc) return; // idle Esc belongs to the InputBox chain
    // Idle Ctrl+C: first press clears a non-empty draft (input editing
    // continues), then arms the exit hint; second press within the window
    // exits. Ctrl+D: straight double-press exit, no draft clearing.
    const now = Date.now();
    if (isCtrlC && store.getSnapshot().draft.text.length > 0) {
      store.dispatchInputAction("clear");
      store.armExitHint();
      exitPressRef.current = now;
      return;
    }
    if (now - exitPressRef.current <= EXIT_DOUBLE_PRESS_MS && store.getSnapshot().showExitHint) {
      exit();
      return;
    }
    store.armExitHint();
    exitPressRef.current = now;
  });
  return null;
}

/** Launch the Ink TUI. Resolves when the user exits. */
export function runTui(deps: TuiDeps): Promise<void> {
  // Official `--ax-screen-reader`, resolved once for both render paths.
  const axScreenReader = isAxScreenReaderEnabled();
  // /theme persists via modelConfig.options (config file) — apply the saved
  // choice before the first frame so the palette is right from the start.
  const savedTheme = deps.modelConfig.options?.theme;
  if (typeof savedTheme === "string") applyTheme(savedTheme);
  // M25.2: in full-screen mode we switch to the alternate screen buffer (DEC
  // 1049) so the layout owns the whole viewport and the main-screen scrollback
  // is left untouched on exit. CRITICAL: every exit path must restore the main
  // screen — a leaked alt-screen leaves the user's terminal blank. We install a
  // restore on Ink unmount AND on process exit/signals, and guard against double
  // restore. (See archive/历史更新记录/20260626-terminal-ui-fix.md for the history that makes
  // this opt-in and carefully torn down.)
  const ENTER_ALT = "\x1B[?1049h\x1B[2J\x1B[H";
  const EXIT_ALT = "\x1B[?1049l";
  let altRestored = false;
  const restoreScreen = () => {
    if (altRestored) return;
    altRestored = true;
    if (deps.fullscreen) process.stdout.write(EXIT_ALT);
  };
  if (deps.fullscreen) {
    process.stdout.write(ENTER_ALT);
    // Belt-and-suspenders: restore on any abrupt exit so the terminal isn't
    // left on the alternate screen. SIGTERM needs the default termination
    // RE-INSTATED after restoring — with a listener attached Node cancels the
    // default, so a bare restore would make `kill <pid>` a no-op.
    process.once("exit", restoreScreen);
    process.once("SIGTERM", () => {
      restoreScreen();
      process.exit(143); // 128 + SIGTERM
    });
  }

  // process.exit() — the `exit` command, SIGTERM, a fatal error — skips Ink's
  // beforeExit teardown, so raw mode, bracketed paste and the hidden cursor
  // would leak into the user's shell (no echo, `200~` markers on paste,
  // invisible cursor until a manual `reset`). The "exit" event is the last
  // synchronous hook that runs on EVERY termination path, so restore there.
  // After a clean Ink unmount every step is an idempotent no-op.
  let terminalRestored = false;
  const restoreTerminalState = () => {
    if (terminalRestored) return;
    terminalRestored = true;
    try {
      if (process.stdin.isTTY && process.stdin.isRaw) process.stdin.setRawMode(false);
      process.stdout.write("\x1b[?2004l\x1b[?25h");
    } catch {
      /* terminal already gone */
    }
  };
  process.once("exit", restoreTerminalState);

  // In full-screen mode the layout is the whole viewport (the banner becomes the
  // first scroll line); in the default mode we print the banner into scrollback
  // above Ink's live region as before.
  if (deps.fullscreen) {
    const store = new TuiStore(`${deps.modelConfig.provider}/${deps.modelConfig.model}`, {
      batching: true,
      permissionMode: deps.permissionMode,
      modelId: deps.modelConfig.model,
    });
    deps.setupElicitation?.(store);
    store.setContextLimit(lookupContextWindow(deps.modelConfig.model) ?? 0);
    // Batch C5: seed ↑-history from this project's persisted log.
    store.setInputHistory(loadHistory(deps.workspaceRoot));
    // Review fix ("--resume 启动不回放历史"): a startup-resumed session arrives
    // with preloaded messages; replay them so the user SEES the conversation
    // they resumed (the model already has it).
    if (deps.messages.length > 0) store.loadTranscript(messagesToTranscript(deps.messages));
    store.loadTranscript(
      renderBannerLines({
        version: APP_VERSION,
        model: deps.modelConfig.model,
        provider: deps.modelConfig.provider,
        workspaceRoot: deps.workspaceRoot,
      }).map((line) => ({ kind: "log", lines: [line] })),
    );
    const { waitUntilExit } = render(<Root store={store} deps={deps} />, {
      // Ctrl+C is handled by Root's InterruptHotkey (interrupt turn / exit when
      // idle) — Ink's default would hard-exit the process mid-turn.
      exitOnCtrlC: false,
      // Official `--ax-screen-reader`: Ink swaps to a flat text tree (no
      // borders, no colors, no frame throttling). Unreachable here in
      // practice — screen-reader mode also suppresses fullscreen — but it is
      // passed unconditionally so the two paths can never disagree.
      isScreenReaderEnabled: axScreenReader,
      // Explicit stdio (Ink's defaults — stated for clarity; no mouse
      // protocol is enabled: scrolling is the terminal's / PgUp pager's job).
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
    });
    return (waitUntilExit() as Promise<void>).finally(restoreScreen);
  }

  // Print the startup banner once into scrollback (above Ink's live region).
  printBanner({
    version: APP_VERSION,
    model: deps.modelConfig.model,
    provider: deps.modelConfig.provider,
    workspaceRoot: deps.workspaceRoot,
  });
  const store = new TuiStore(`${deps.modelConfig.provider}/${deps.modelConfig.model}`, {
    // Coalesce the high-frequency stream of store mutations (text deltas, token
    // ticks) into one notify per frame so a fast stream doesn't trigger a React
    // re-render per write. Tests construct the store without this (synchronous).
    batching: true,
    permissionMode: deps.permissionMode,
    modelId: deps.modelConfig.model,
  });
  deps.setupElicitation?.(store);
  // Context gauge: unknown models get 0 → gauge hidden rather than mis-sized.
  store.setContextLimit(lookupContextWindow(deps.modelConfig.model) ?? 0);
  // Batch C5: seed ↑-history from this project's persisted log.
  store.setInputHistory(loadHistory(deps.workspaceRoot));
  // Review fix ("--resume 启动不回放历史"): see the fullscreen branch above.
  if (deps.messages.length > 0) store.loadTranscript(messagesToTranscript(deps.messages));
  const { waitUntilExit } = render(<Root store={store} deps={deps} />, {
    // See the fullscreen render above: Ctrl+C belongs to InterruptHotkey.
    exitOnCtrlC: false,
    // See the fullscreen render above for why this is passed unconditionally.
    isScreenReaderEnabled: axScreenReader,
    // Explicit stdio (Ink's defaults — stated for clarity; no mouse protocol
    // is enabled: scrolling is the terminal's / PgUp pager's job).
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  });
  return waitUntilExit() as Promise<void>;
}
