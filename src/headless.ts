import { randomUUID } from "node:crypto";
import * as readline from "node:readline";
import { StringDecoder } from "node:string_decoder";
import Ajv from "ajv";
import { agentLoop } from "./agent-loop.js";
import { beginUserTurn } from "./checkpoint.js";
import type { parseCliArgs } from "./cli-args.js";
import { applyManualCompaction, prepareManualCompaction } from "./commands/compact.js";
import { buildReviewPrompt } from "./commands/review.js";
import {
  armQueryDeadline,
  delegationBudgetFromEnv,
  QUERY_DEADLINE_REACHED,
} from "./delegation-budget.js";
import { sessionGoal } from "./goal-runtime.js";
import { HeadlessControlChannel } from "./headless-control.js";
import {
  clearHookLifecycleSink,
  hookLifecycleMessage,
  hookLifecycleSinkActive,
  setHookLifecycleSink,
} from "./hook-events.js";
import { audioBlock, MAX_AUDIO_BYTES } from "./media-attachment.js";
import { configBudget, withModelBudget } from "./model-budget.js";
import { withModelUsage } from "./model-cost.js";
import { describeModelError } from "./model-error-diagnostics.js";
import { modelPricing } from "./model-metadata.js";
import { forModel } from "./multimodal.js";
import { MAX_PDF_BYTES } from "./pdf.js";
import { checkPermission } from "./permissions.js";
import { generatePromptSuggestion } from "./prompt-suggestions.js";
import type { ModelOutputMetrics, SDKWorkflowRecovery } from "./sdk.js";
import { SessionHistoryChangedError, type TaskState } from "./session-memory.js";
import { listJobs, waitForAgentResult } from "./tools/job-store.js";
import { drainNotifications } from "./tools/notifications.js";
import { MAX_IMAGE_BYTES } from "./tools/utils/file.js";
import { canonicalToolKey } from "./tools/utils/official-names.js";
import { SessionStats } from "./tui/session-stats.js";
import type {
  AskUserFn,
  ContentBlock,
  HookRunner,
  Message,
  ModelCaller,
  ModelConfig,
  StreamEvent,
  Tool,
  ToolContext,
} from "./types.js";
import { workflowRecoveryForCall } from "./workflow.js";
import { activeWorkspace } from "./worktrees.js";

type HeadlessPrompt = string | ContentBlock[];

function manualCompactInstructions(prompt: HeadlessPrompt): string | undefined {
  if (typeof prompt !== "string") return undefined;
  // Keep multiline input (including piped file contents) on the normal prompt path.
  const command = /^\/compact(?:[ \t]+(\S(?:[^\r\n]*\S)?))?$/.exec(prompt);
  return command ? (command[1] ?? "") : undefined;
}

function parseStreamPrompt(content: unknown): HeadlessPrompt {
  if (typeof content === "string") return content;
  if (!Array.isArray(content))
    throw new Error("Expected a user message with text, image, audio or PDF content");
  const blocks = content.map((entry: unknown): ContentBlock => {
    const block = entry as {
      type?: unknown;
      text?: unknown;
      source?: { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown };
    } | null;
    if (block?.type === "text" && typeof block.text === "string")
      return { type: "text", text: block.text };
    if (block?.type !== "image" && block?.type !== "audio" && block?.type !== "document")
      throw new Error("Invalid stream-json user content block");
    const { type, media_type, data, url } = block.source ?? {};
    const pdf = block.type === "document" || media_type === "application/pdf";
    const limit = block.type === "audio" ? MAX_AUDIO_BYTES : pdf ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
    if (
      type === "base64" &&
      typeof media_type === "string" &&
      typeof data === "string" &&
      data.length % 4 !== 1 &&
      (!data.endsWith("=") || data.length % 4 === 0) &&
      Buffer.byteLength(data, "base64") <= limit &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(data)
    ) {
      if (block.type === "audio") return audioBlock(Buffer.from(data, "base64"), media_type);
      // The adapter's existing PDF path renders embedded documents locally.
      if (pdf ? media_type === "application/pdf" : /^image\/[\w.+-]+$/.test(media_type))
        return { type: "image", source: { type, media_type, data } };
    }
    if (block.type === "audio")
      throw new Error("Invalid stream-json audio source (expected base64 WAV or MP3 up to 5 MiB)");
    if (pdf)
      throw new Error(
        "Invalid stream-json PDF source (expected base64 application/pdf up to 20 MiB)",
      );
    if (type === "url" && typeof url === "string" && /^https?:\/\//i.test(url) && URL.canParse(url))
      return {
        type: "image",
        source: { type, url, media_type: typeof media_type === "string" ? media_type : "image/*" },
      };
    throw new Error(
      "Invalid stream-json image source (expected base64 image up to 5 MiB or HTTP(S) URL)",
    );
  });
  // Preserve the existing wire behavior for callers sending text-only blocks.
  return blocks.every((block) => block.type === "text")
    ? blocks.map((block) => block.text).join("\n")
    : blocks;
}

/**
 * Route hook lifecycle events into the stream-json output.
 *
 * Exported because the CLI has to install the sink EARLIER than this function
 * runs: `SessionStart` fires before the print path is entered, and official
 * reports SessionStart lifecycle events unconditionally — installing only here
 * would silently drop the one event consumers are guaranteed to see.
 */
export function installHookEventStream(
  write: (line: string) => void,
  sessionId: string,
  includeAll: boolean,
): void {
  setHookLifecycleSink(
    (event) => write(`${JSON.stringify(hookLifecycleMessage(event, sessionId))}\n`),
    { includeAll },
  );
}

export async function* headlessInputs(
  args: ReturnType<typeof parseCliArgs>,
  input: NodeJS.ReadableStream,
): AsyncGenerator<HeadlessPrompt> {
  if (args.inputFormat === "stream-json" && (input as { isTTY?: boolean }).isTTY)
    throw new Error(
      "stream-json input requires a pipe or file; interactive terminal input is unsupported",
    );
  if (args.inputFormat === "stream-json") {
    if (args.prompt) yield args.prompt;
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const value = JSON.parse(line) as {
          type?: string;
          prompt?: unknown;
          content?: unknown;
          message?: { role?: string; content?: unknown };
        };
        if (value.type && value.type !== "user")
          throw new Error(`Unsupported input message: ${value.type}`);
        yield parseStreamPrompt(value.message?.content ?? value.prompt ?? value.content);
      }
    } finally {
      lines.close();
    }
    return;
  }
  // Text mode. A piped stdin is READ EVEN WHEN -p GAVE A PROMPT (review fix
  // "带 prompt 时静默丢弃 text stdin"): the documented pattern
  // `git diff | ccr -p "总结这次改动"` expects the pipe to be the OBJECT and
  // the flag to be the INSTRUCTION — the old code shipped only the flag and
  // the model answered about a diff it never saw. Both land in ONE user
  // message; an interactive TTY is never read here. With a prompt present the
  // stdin read waits only briefly for the FIRST chunk: many parents spawn us
  // with a stdin pipe they never write to and never close, and blocking for
  // that EOF would hang the run. 2s (not shorter — self-review fix: a cold
  // `git diff` on a large repo can legitimately take >300ms to emit its first
  // byte, and the timeout ABANDONS the pipe, degrading to a prompt-only run).
  const rawStdinText = await readTextStdin(input, args.prompt ? 2000 : undefined);
  const stdinText = rawStdinText.trim();
  if (args.prompt && stdinText) {
    yield `${args.prompt}\n\n${stdinText}`;
    return;
  }
  if (args.prompt) {
    yield args.prompt;
    return;
  }
  if (stdinText) {
    // A terminal newline is framing for a piped command. Other surrounding
    // whitespace remains literal when trimming would turn text into a command.
    yield (manualCompactInstructions(stdinText) !== undefined || stdinText === "/review") &&
    ![stdinText, `${stdinText}\n`, `${stdinText}\r\n`].includes(rawStdinText)
      ? rawStdinText
      : stdinText;
  }
}

/** Drain a NON-TTY stdin fully (bounded); empty when TTY or no data arrives.
 *  `firstChunkTimeoutMs` gives up (returning "") when no data arrives in
 *  time — used when a -p prompt already exists and stdin may be an idle,
 *  never-closed pipe. */
async function readTextStdin(
  input: NodeJS.ReadableStream,
  firstChunkTimeoutMs?: number,
): Promise<string> {
  if ((input as { isTTY?: boolean }).isTTY) return "";
  // Chunks are Buffers (stdin has no encoding set): `+= chunk` would decode
  // each chunk independently and corrupt multi-byte characters split across
  // a ~64KB pipe boundary. A StringDecoder carries partial sequences across
  // chunk edges. Bounded so a runaway producer can't exhaust memory.
  const MAX_STDIN_CHARS = 8 * 1024 * 1024;
  const decoder = new StringDecoder("utf8");
  let text = "";
  const iterator = input[Symbol.asyncIterator]();
  try {
    let awaitingFirst = firstChunkTimeoutMs !== undefined;
    while (true) {
      let next: IteratorResult<unknown>;
      if (awaitingFirst) {
        awaitingFirst = false;
        let timedOut = false;
        const timeout = new Promise<IteratorResult<unknown>>((resolve) =>
          setTimeout(() => {
            timedOut = true;
            resolve({ done: true, value: undefined });
          }, firstChunkTimeoutMs),
        );
        next = await Promise.race([iterator.next(), timeout]);
        if (timedOut) {
          // Idle pipe: DESTROY it. A pending async-iterator read keeps the
          // stdin handle referenced, which kept the process alive after the
          // result frame instead of exiting (observed with parents that pipe
          // stdin but never write or close it).
          try {
            (input as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
          } catch {
            /* stream already gone */
          }
          return "";
        }
        if (next.done && text === "") return ""; // closed empty pipe
      } else {
        next = await iterator.next();
      }
      if (next.done) break;
      text += decoder.write(next.value as Buffer);
      if (text.length > MAX_STDIN_CHARS)
        throw new Error(`stdin prompt exceeds ${MAX_STDIN_CHARS} characters`);
    }
  } finally {
    // Release the iterator WITHOUT awaiting it: on the idle-pipe timeout the
    // pending next() only settles once the stream is destroyed, and awaiting
    // return() here re-blocked the exact hang this timeout exists to break.
    try {
      const released = iterator.return?.() as Promise<unknown> | undefined;
      if (released && typeof released.then === "function") released.catch(() => {});
    } catch {
      /* stream already gone */
    }
    text += decoder.end();
  }
  return text;
}
/**
 * Continuous stream-json input pump. Unlike a plain generator pulled by the
 * turn loop, the reader runs independently: control frames (interrupt,
 * set_model, permission responses) are handled WHILE a turn is executing,
 * and user messages queue for sequential turns. EOF closes the queue and
 * fails closed every parked permission ask.
 */
async function* streamJsonPrompts(
  args: ReturnType<typeof parseCliArgs>,
  input: NodeJS.ReadableStream,
  control: HeadlessControlChannel,
  shutdownSignal: AbortSignal,
): AsyncGenerator<{ prompt: HeadlessPrompt; inputId?: string }> {
  if ((input as { isTTY?: boolean }).isTTY)
    throw new Error(
      "stream-json input requires a pipe or file; interactive terminal input is unsupported",
    );
  const queue: Array<{ prompt: HeadlessPrompt; inputId?: string }> = [];
  const inputIds = new Set<string>();
  if (args.prompt) queue.push({ prompt: args.prompt });
  let closed = false;
  let failure: unknown;
  let wake: (() => void) | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const onShutdown = () => {
    queue.length = 0;
    closed = true;
    lines.close();
    (input as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
    notify();
  };
  shutdownSignal.addEventListener("abort", onShutdown, { once: true });
  if (shutdownSignal.aborted) onShutdown();
  const reader = (async () => {
    try {
      for await (const line of lines) {
        if (shutdownSignal.aborted) break;
        if (!line.trim()) continue;
        const value = JSON.parse(line) as {
          type?: string;
          input_id?: unknown;
          request_id?: unknown;
          request?: unknown;
          response?: unknown;
          prompt?: unknown;
          content?: unknown;
          message?: { role?: string; content?: unknown };
        };
        if (value?.type === "control_request") {
          control.handleRequest(value.request_id, value.request);
          continue;
        }
        if (value?.type === "control_response") {
          control.handleResponse(value.response);
          continue;
        }
        if (value?.type && value.type !== "user")
          throw new Error(`Unsupported input message: ${value.type}`);
        const inputId = value?.input_id;
        if (inputId !== undefined) {
          if (typeof inputId !== "string" || !inputId.trim() || inputId.length > 128)
            throw new Error("Invalid stream-json input_id");
          if (inputIds.has(inputId)) throw new Error("Duplicate stream-json input_id");
          inputIds.add(inputId);
        }
        const prompt = parseStreamPrompt(
          value?.message?.content ?? value?.prompt ?? value?.content,
        );
        queue.push({ prompt, inputId });
        notify();
      }
    } catch (error) {
      failure = error;
    } finally {
      closed = true;
      control.denyAllPending("permission prompt input stream closed");
      notify();
    }
  })();
  // The reader never rejects: input failures are stored and rethrown by the
  // consumer below so the outer handler still emits a terminal result frame.
  void reader;
  try {
    while (true) {
      while (!shutdownSignal.aborted) {
        const next = queue.shift();
        if (next === undefined) break;
        yield next;
      }
      if (failure) throw failure;
      if (closed) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    shutdownSignal.removeEventListener("abort", onShutdown);
    lines.close();
    control.denyAllPending("headless session ended");
  }
}

/** Terminal frame for failures that invalidate the whole SDK session, including startup. */
export function sessionErrorFrame(message: string, sessionId?: string) {
  return {
    type: "result",
    subtype: "error_during_execution",
    error_scope: "session",
    is_error: true,
    result: "",
    errors: [message],
    session_id: sessionId,
    uuid: randomUUID(),
  };
}

// Count only what the stream actually exposes. Byte counts are independent
// of the provider's token usage and never require retaining delta contents.
function attemptOutputMetrics() {
  const started = performance.now();
  const counts: ModelOutputMetrics = {
    text_bytes: 0,
    thinking_bytes: 0,
    tool_calls: 0,
    tool_input_bytes: 0,
    edit_old_bytes: 0,
    incomplete_tool_input_bytes: 0,
  };
  function observe(event: StreamEvent) {
    if (event.type === "text_delta" && event.delta) {
      counts.first_text_ms ??= Math.round(performance.now() - started);
      counts.text_bytes += Buffer.byteLength(event.delta);
    }
    if (event.type === "thinking" && event.delta)
      counts.thinking_bytes += Buffer.byteLength(event.delta);
    if (event.type === "tool_use" && event.rawArguments === undefined) {
      counts.tool_calls++;
      counts.tool_input_bytes += Buffer.byteLength(JSON.stringify(event.input));
      const name = canonicalToolKey(event.name);
      const edits =
        name === "multi_edit" ? event.input?.edits : name === "edit" ? [event.input] : [];
      if (Array.isArray(edits))
        for (const edit of edits)
          if (typeof edit?.old_string === "string")
            counts.edit_old_bytes += Buffer.byteLength(edit.old_string);
    }
    if (event.type === "done") {
      counts.incomplete_tool_input_bytes = event.incompleteToolInputBytes ?? 0;
      if (!event.usageIncomplete) counts.output_tokens = event.usage.output_tokens;
    }
  }
  return { counts, observe };
}

export async function runHeadless(deps: {
  args: ReturnType<typeof parseCliArgs>;
  input: NodeJS.ReadableStream;
  emit(value: string): void;
  messages: Message[];
  tools: Tool[];
  callModel: ModelCaller;
  config: ModelConfig;
  context: ToolContext;
  hooks?: HookRunner;
  systemPrompt: string | (() => string);
  refreshWorkspaceExtensions?(): Promise<void>;
  assertCurrentHistory?(): Promise<void>;
  save(messages: Message[], taskState: TaskState, signal?: AbortSignal): Promise<void>;
  saveCompaction?(messages: Message[], signal?: AbortSignal): Promise<Message[]>;
}): Promise<void> {
  const { args, context } = deps;
  const streamJson = args.outputFormat === "stream-json";
  const emitProgress = streamJson && args.includePartialMessages;
  const json = (value: unknown) => deps.emit(`${JSON.stringify(value)}\n`);
  const jsonResults: unknown[] = [];
  const saveSession = async (taskState: TaskState, messages = deps.messages, required?: true) => {
    if (args.noSessionPersistence) return false;
    try {
      await deps.save(messages, taskState);
      return true;
    } catch (error) {
      if (required || error instanceof SessionHistoryChangedError) throw error;
      // A storage failure should still leave a machine-readable turn result.
      console.error(`headless: session save failed (continuing): ${String(error)}`);
      return false;
    }
  };
  // Pre-flight failures (bad --max-budget-usd, unknown pricing, a malformed
  // --json-schema) used to be thrown BEFORE the guarded section below, so the
  // process died with a stack trace and stream-json consumers never received a
  // terminal frame. Everything that can reject a CLI flag goes through here.
  const failFast = (message: string): never => {
    process.exitCode = 1;
    const frame = sessionErrorFrame(message, context.sessionId);
    if (args.outputFormat === "text") console.error(`headless: ${message}`);
    else json(frame);
    throw new Error(message);
  };
  let validator: ReturnType<Ajv.default["compile"]> | undefined;
  try {
    if (
      args.maxBudgetUsd !== undefined &&
      (!Number.isFinite(args.maxBudgetUsd) || args.maxBudgetUsd <= 0)
    )
      throw new Error("--max-budget-usd must be positive");
    if (args.permissionPromptTool !== undefined && args.permissionPromptTool !== "stdio")
      throw new Error(
        '--permission-prompt-tool: only "stdio" is supported; MCP permission tools are not implemented',
      );
    if (
      args.permissionPromptTool === "stdio" &&
      (args.inputFormat !== "stream-json" || args.outputFormat !== "stream-json")
    )
      throw new Error(
        "--permission-prompt-tool stdio requires --input-format stream-json and --output-format stream-json",
      );
    if (args.maxBudgetUsd && !modelPricing(deps.config.model))
      throw new Error(
        "Budget enforcement requires configured model pricing; this model has no known price",
      );
    validator = args.jsonSchema
      ? new Ajv.default({ allErrors: true, strict: false }).compile(JSON.parse(args.jsonSchema))
      : undefined;
  } catch (error) {
    return failFast(error instanceof Error ? error.message : String(error));
  }
  if (args.maxBudgetUsd)
    deps.config.options = {
      ...deps.config.options,
      ccrBudget: { limit: args.maxBudgetUsd, spent: 0, reserved: 0 },
    };
  const sessionUsage = new SessionStats();
  const originalObserver = deps.config.onModelUsage;
  // Standalone callers get their own sink; the CLI has already installed an
  // equivalent one (see installHookEventStream) and must keep it so the
  // SessionEnd hook that runs after this function returns is still reported.
  const ownsHookSink = streamJson && !hookLifecycleSinkActive();
  if (ownsHookSink) installHookEventStream(deps.emit, context.sessionId, args.includeHookEvents);
  if (streamJson) {
    const workspace = activeWorkspace(context.sessionId, context.workspaceRoot);
    const workflowRecovery: SDKWorkflowRecovery[] = [];
    for (const message of deps.messages) {
      if (message.role !== "tool") continue;
      const saved = workflowRecoveryForCall(workspace, context.sessionId, message);
      if (saved)
        workflowRecovery.push({
          tool_use_id: message.tool_call_id,
          checkpoint_id: saved.checkpointId,
          status: saved.status,
          unconfirmed_workers: saved.workers.map(({ invocationId, location }) => ({
            invocation_id: invocationId,
            location,
          })),
        });
    }
    json({
      type: "system",
      subtype: "init",
      session_id: context.sessionId,
      cwd: context.workspaceRoot,
      model: deps.config.model,
      tools: deps.tools.map((tool) => tool.name),
      ...(args.inputFormat === "stream-json" && {
        capabilities: { result_input_id: true, manual_compaction: true },
      }),
      ...(workflowRecovery.length && { workflow_recovery: workflowRecovery }),
      uuid: randomUUID(),
    });
  }
  const budgetCaller = withModelUsage(withModelBudget(deps.callModel));
  let modelAttemptSequence = 0;
  let toolBatchSequence = 0;
  const observedCaller: ModelCaller = async function* (messages, tools, prompt, config, signal) {
    const enabled = streamJson && args.includePartialMessages;
    const output = enabled ? attemptOutputMetrics() : undefined;
    const attempt = ++modelAttemptSequence;
    let eventCount = 0;
    let lastActivity = 0;
    let lastEventAt: number | undefined;
    let lastEventType: string | undefined;
    let outcome = "stream_closed";
    let modelError: ReturnType<typeof describeModelError> | undefined;
    if (enabled)
      json({
        type: "system",
        subtype: "model_attempt_started",
        session_id: context.sessionId,
        provider: config.provider,
        model: config.model,
        attempt,
        uuid: randomUUID(),
      });
    try {
      for await (const event of budgetCaller(messages, tools, prompt, config, signal)) {
        if (event.type === "error") {
          outcome = "error";
          modelError = describeModelError(event.error);
        } else if (enabled) {
          output?.observe(event);
          eventCount++;
          const now = Date.now();
          lastEventAt = now;
          lastEventType = event.type;
          if (event.type === "done" || eventCount === 1 || now - lastActivity >= 1000) {
            json({
              type: "system",
              subtype: "model_attempt_activity",
              session_id: context.sessionId,
              attempt,
              event_type: event.type,
              event_count: eventCount,
              last_event_at: new Date(now).toISOString(),
              uuid: randomUUID(),
            });
            lastActivity = now;
          }
        }
        if (event.type === "done") outcome = `done:${event.finish_reason ?? "unknown"}`;
        yield event;
      }
    } catch (error) {
      outcome = "error";
      modelError = describeModelError(error);
      throw error;
    } finally {
      if (enabled)
        json({
          type: "system",
          subtype: "model_attempt_finished",
          output_metrics: output?.counts,
          session_id: context.sessionId,
          attempt,
          event_count: eventCount,
          event_type: lastEventType,
          last_event_at:
            lastEventAt === undefined ? undefined : new Date(lastEventAt).toISOString(),
          outcome: signal?.aborted && !outcome.startsWith("done:") ? "aborted" : outcome,
          error: modelError,
          uuid: randomUUID(),
        });
    }
  };
  const existingSubAgentProgress = context.onSubAgentProgress;
  if (streamJson && args.includePartialMessages) {
    context.onSubAgentProgress = (progress) => {
      try {
        existingSubAgentProgress?.(progress);
      } catch {
        // The headless progress frame is independent of other observers.
      }
      json({
        type: "system",
        subtype: "subagent_progress",
        session_id: context.sessionId,
        agent_id: progress.agentId,
        task_id: progress.jobId,
        subagent_name: progress.subagentName,
        phase: progress.phase,
        resumed: progress.resumed,
        elapsed_ms: progress.elapsedMs,
        budget_ms: progress.budgetMs,
        budget_exhausted: progress.budgetExhausted,
        isolation_enforced: progress.isolationEnforced,
        reason: progress.reason,
        tool_name: progress.toolName,
        result_count: progress.results?.length,
        usage: progress.usage,
        uuid: randomUUID(),
      });
    };
  }
  // Control channel exists for every bidirectional stream-json session (interrupt,
  // set_model, set_permission_mode, initialize). can_use_tool approval frames
  // only flow when the peer opted in via --permission-prompt-tool stdio —
  // without it, asks stay auto-denied exactly as before.
  let turnAbort: AbortController | undefined;
  let clearTurnDeadline: (() => void) | undefined;
  const shutdown = new AbortController();
  const shutdownReason = "SDK session shutting down";
  const control =
    args.inputFormat === "stream-json" && streamJson
      ? new HeadlessControlChannel(json, {
          interrupt: () => turnAbort?.abort("interrupted via control request"),
          shutdown: () => {
            turnAbort?.abort(shutdownReason);
            shutdown.abort(shutdownReason);
          },
          setModel: (model) => {
            // The channel guarantees a non-empty model name (resets and
            // blanks are answered with an error frame before we get here).
            Object.assign(deps.config, forModel(deps.config, model));
          },
          setPermissionMode: (mode) => {
            context.permissionMode = mode;
          },
          currentModel: () => deps.config.model,
        })
      : undefined;
  const askUser: AskUserFn =
    control && args.permissionPromptTool === "stdio"
      ? async (tool, input, riskHint, requestContext) => {
          const approvalSignal = requestContext?.signal ?? requestContext?.toolContext?.abortSignal;
          const decision = await control.requestPermission(
            tool.name,
            input,
            riskHint,
            approvalSignal,
          );
          if (approvalSignal?.aborted) return false;
          if (decision.behavior !== "allow") {
            if (decision.interrupt) turnAbort?.abort("permission denied with interrupt");
            return false;
          }
          if (decision.updatedInput) {
            // Tool-specific checks (for example MCP and MemorySave) call
            // context.askUser internally and may pass a display-only copy.
            // A rewrite there cannot safely be applied to the executor input.
            if (requestContext?.source !== "permission") return false;
            const executionContext = requestContext.toolContext ?? context;
            try {
              const validated = (
                tool.validateInput
                  ? tool.validateInput(decision.updatedInput)
                  : decision.updatedInput
              ) as Record<string, unknown>;
              const permissionRecheck = await checkPermission(tool, validated, executionContext, {
                askUser: async () => true,
                classifier: executionContext.permissionClassifier,
              });
              if (!permissionRecheck.allowed) return false;
              // A few tool-level checks contain their own approval prompt.
              // The current can_use_tool response already approved this exact
              // rewritten input, so recheck their policy without opening a
              // second prompt. Preserve any approval state they record.
              const recheckContext: ToolContext = {
                ...executionContext,
                askUser: async () => true,
              };
              const toolRecheck = await tool.checkPermissions(validated, recheckContext);
              if (!toolRecheck.allowed) return false;
              if (recheckContext.approvedUserMemoryWrite !== undefined)
                executionContext.approvedUserMemoryWrite = recheckContext.approvedUserMemoryWrite;
              // checkPermission hands us the executor's input object by
              // reference and the executor runs that same object — rewrite
              // in place so the approved input is what actually executes.
              for (const key of Object.keys(input)) delete input[key];
              Object.assign(input, validated);
            } catch {
              return false;
            }
          }
          return true;
        }
      : async () => false;
  // Review fix ("json 模式多对象"): `--output-format json` used to emit one
  // JSON object PER PROMPT — with both -p and stdin (or any multi-prompt
  // input) stdout held several concatenated objects, which is not a valid
  // JSON document for consumers. json mode is not streaming, so buffer the
  // per-prompt results and flush them as ONE document at the end (a single
  // result stays a bare object; multiple become an array).
  try {
    const { queryDeadlineAt } = delegationBudgetFromEnv();
    const prompts = control
      ? streamJsonPrompts(args, deps.input, control, shutdown.signal)
      : headlessInputs(args, deps.input);
    for await (const input of prompts) {
      const { prompt, inputId } =
        typeof input === "string" || Array.isArray(input) ? { prompt: input } : input;
      const compactInstructions = manualCompactInstructions(prompt);
      const manualCompact = compactInstructions !== undefined;
      const review = prompt === "/review";
      const started = Date.now();
      turnAbort = new AbortController();
      if (shutdown.signal.aborted) turnAbort.abort(shutdown.signal.reason);
      clearTurnDeadline = armQueryDeadline(turnAbort, queryDeadlineAt);
      context.abortSignal = turnAbort.signal;
      if (!turnAbort.signal.aborted) await deps.assertCurrentHistory?.();
      if (!turnAbort.signal.aborted) await deps.refreshWorkspaceExtensions?.();
      const admitted = !turnAbort.signal.aborted;
      if (admitted && !manualCompact) {
        const effectivePrompt = review
          ? buildReviewPrompt(activeWorkspace(context.sessionId, context.workspaceRoot))
          : prompt;
        const message: Message = {
          role: "user",
          content:
            typeof effectivePrompt === "string"
              ? [{ type: "text", text: effectivePrompt }]
              : effectivePrompt,
        };
        beginUserTurn(
          context.sessionId,
          message,
          activeWorkspace(context.sessionId, context.workspaceRoot),
        );
        deps.messages.push(message);
        await saveSession("waiting_for_model");
        if (streamJson && args.replayUserMessages)
          json({
            type: "user",
            message: { role: "user", content: message.content },
            session_id: context.sessionId,
            uuid: randomUUID(),
          });
      }
      const inheritedMessages = new Set(deps.messages);
      let text = "";
      let continuedResponse: string | undefined;
      let committedTextLength = 0;
      let error: string | undefined;
      let errorSubtype = "error_during_execution";
      // A cancelled turn (control interrupt / abort) is a clean stop, not a
      // process failure: it still reports an is_error result frame, but must
      // not poison process.exitCode — otherwise the SDK sees a non-zero exit
      // after the result frame and emits a spurious abnormal_exit, and the
      // sticky code 1 misreports every later successful turn too.
      let interrupted = false;
      let turns = 0;
      const usage = new SessionStats();
      deps.config.onModelUsage = (...args) => {
        usage.record(...args);
        sessionUsage.record(...args);
        originalObserver?.(...args);
      };
      let sessionSaveFailed = false;
      let requiredCheckpointFailed = false;
      const baseSystemPrompt = manualCompact
        ? ""
        : (args.systemPrompt ??
          (typeof deps.systemPrompt === "function" ? deps.systemPrompt() : deps.systemPrompt));
      const systemPrompt = `${baseSystemPrompt}${args.appendSystemPrompt ? `\n\n${args.appendSystemPrompt}` : ""}${args.jsonSchema ? `\n\nReturn the final answer as JSON satisfying this schema: ${args.jsonSchema}` : ""}`;
      let toolBatch:
        | {
            batch: number;
            toolCount: number;
            started: number;
            checkpointCount: number;
            checkpointMs: number;
            checkpointFailures: number;
          }
        | undefined;
      const reportToolBatch = (
        phase: "started" | "save_started" | "save_finished" | "finished",
        state?: TaskState,
      ) => {
        if (!toolBatch) return;
        json({
          type: "system",
          subtype: "tool_batch_progress",
          session_id: context.sessionId,
          uuid: randomUUID(),
          tool_batch: {
            batch: toolBatch.batch,
            phase,
            tool_count: toolBatch.toolCount,
            elapsed_ms: performance.now() - toolBatch.started,
            checkpoint_count: toolBatch.checkpointCount,
            checkpoint_ms: toolBatch.checkpointMs,
            checkpoint_failures: toolBatch.checkpointFailures,
            checkpoint_state: state,
            ...(phase === "finished" && {
              outcome:
                requiredCheckpointFailed || turnAbort?.signal.aborted ? "aborted" : "completed",
            }),
          },
        });
      };
      const saveBatch = async (state: TaskState, messages = deps.messages, required?: true) => {
        if (toolBatch && !args.noSessionPersistence) {
          toolBatch.checkpointCount++;
          reportToolBatch("save_started", state);
        }
        const started = performance.now();
        let saved = false;
        try {
          saved = await saveSession(state, messages, required);
        } catch (cause) {
          if (!required) throw cause;
          sessionSaveFailed = requiredCheckpointFailed = true;
          throw new Error(
            `Failed to save the tool batch checkpoint. Resume the session and verify existing effects before retrying. ${String(cause)}`,
            { cause },
          );
        } finally {
          if (toolBatch && !args.noSessionPersistence) {
            toolBatch.checkpointMs += performance.now() - started;
            if (!saved) toolBatch.checkpointFailures++;
            reportToolBatch("save_finished", state);
          }
        }
      };
      try {
        // The input may have been cancelled before the agent loop's prompt hook.
        turnAbort.signal.throwIfAborted();
        if (manualCompact) {
          const summarize: ModelCaller = async function* (messages, tools, prompt, config, signal) {
            let reportedUsage = false;
            try {
              for await (const event of observedCaller(messages, tools, prompt, config, signal)) {
                if (event.type === "done") reportedUsage = true;
                yield event;
              }
            } finally {
              usage.incomplete ||= !reportedUsage;
              sessionUsage.incomplete ||= !reportedUsage;
            }
          };
          const before = deps.messages.length;
          const persisted = !args.noSessionPersistence;
          let compacted = await prepareManualCompaction(
            {
              messages: deps.messages,
              callModel: summarize,
              modelConfig: deps.config,
              abortSignal: turnAbort.signal,
              workspaceRoot: context.workspaceRoot,
              sessionId: context.sessionId,
            },
            { archiveResults: persisted, instructions: compactInstructions },
          );
          if (!compacted) text = "Nothing to compact.";
          else {
            turnAbort.signal.throwIfAborted();
            if (persisted) {
              try {
                if (deps.saveCompaction)
                  compacted = await deps.saveCompaction(compacted, turnAbort.signal);
                else await deps.save(compacted, "paused", turnAbort.signal);
              } catch (failure) {
                sessionSaveFailed = !turnAbort.signal.aborted;
                throw failure;
              }
            }
            // Publication is the commit point. An interrupt arriving after it
            // cannot discard a history that a resumed process will already see.
            applyManualCompaction(deps.messages, compacted);
            text = `Compacted ${before} → ${compacted.length} messages${persisted ? "." : " in memory."}`;
            if (streamJson)
              json({
                type: "system",
                subtype: "compact_boundary",
                ...(inputId !== undefined && { input_id: inputId }),
                session_id: context.sessionId,
                compact_metadata: {
                  trigger: "manual",
                  pre_messages: before,
                  post_messages: compacted.length,
                  persisted,
                },
                uuid: randomUUID(),
              });
          }
        }
        const loop = manualCompact
          ? undefined
          : agentLoop(deps.messages, deps.tools, observedCaller, deps.config, {
              systemPrompt,
              maxTurns: args.maxTurns,
              abortSignal: turnAbort.signal,
              queryDeadlineAt,
              askUser,
              hooks: deps.hooks,
              toolContext: {
                ...context,
                modelConfig: deps.config,
                ...(review && { readOnly: true }),
              },
              awaitBackgroundAgent: () =>
                waitForAgentResult(listJobs(context.sessionId), turnAbort?.signal),
              drainNotifications: () => drainNotifications(context.sessionId, "agent"),
              archiveCompactedResults: !args.noSessionPersistence,
              requireToolBatchCheckpoint: args.noSessionPersistence ? undefined : "mutating",
              onToolBatchStart: emitProgress
                ? (toolCount) => {
                    toolBatch = {
                      batch: ++toolBatchSequence,
                      toolCount,
                      started: performance.now(),
                      checkpointCount: 0,
                      checkpointMs: 0,
                      checkpointFailures: 0,
                    };
                    reportToolBatch("started");
                  }
                : undefined,
              saveToolBatchProgress: args.noSessionPersistence
                ? undefined
                : (messages, required) => saveBatch("waiting_for_tool", messages, required),
              saveModelContinuation: args.noSessionPersistence
                ? undefined
                : async (messages) => {
                    try {
                      await deps.save(messages, "waiting_for_model", turnAbort?.signal);
                    } catch (failure) {
                      sessionSaveFailed = !turnAbort?.signal.aborted;
                      throw failure;
                    }
                  },
              onModelRetry: (info) => {
                if (streamJson && args.includePartialMessages)
                  json({
                    type: "system",
                    subtype: "model_retry",
                    session_id: context.sessionId,
                    kind: info.kind,
                    retry_attempt: info.attempt,
                    max_retries: info.max,
                    delay_ms: info.delayMs,
                    error: info.error,
                    uuid: randomUUID(),
                  });
              },
            });
        while (loop) {
          const step = await loop.next();
          if (step.done) {
            turns = step.value.turns;
            continuedResponse = step.value.continuedResponse;
            // The loop also returns max_turns for internal continuation guards,
            // which stop before the configured query ceiling.
            if (step.value.reason === "max_turns" && turns === args.maxTurns)
              errorSubtype = "error_max_turns";
            interrupted = !requiredCheckpointFailed && step.value.reason.startsWith("aborted");
            const deadlineReached =
              interrupted && turnAbort.signal.reason === QUERY_DEADLINE_REACHED;
            const reason = deadlineReached ? QUERY_DEADLINE_REACHED : step.value.error;
            error =
              step.value.reason === "completed" || step.value.reason === "stop_hook_prevented"
                ? undefined
                : `${step.value.reason}${reason ? `: ${String(reason)}` : ""}`;
            break;
          }
          const event = step.value;
          if (event.type === "text_delta") {
            text += event.delta;
            if (args.outputFormat === "stream-json" && args.includePartialMessages)
              json({
                type: "stream_event",
                event: {
                  type: "content_block_delta",
                  delta: { type: "text_delta", text: event.delta },
                },
                session_id: context.sessionId,
                uuid: randomUUID(),
              });
          }
          if (event.type === "model_retry") {
            if (event.continuation) {
              committedTextLength = text.length;
            } else if (text.length > committedTextLength) {
              const discardedChars = text.length - committedTextLength;
              text = text.slice(0, committedTextLength);
              if (streamJson && args.includePartialMessages)
                json({
                  type: "stream_event",
                  event: { type: "model_attempt_discarded", discarded_chars: discardedChars },
                  session_id: context.sessionId,
                  uuid: randomUUID(),
                });
            }
          }
          if (event.type === "error") error = String(event.error);
          // The assistant/tool-result batch is complete at this boundary.
          // Persist it before a new model request can leave the turn in flight.
          if (event.type === "tool_results") {
            await saveBatch(turnAbort.signal.aborted ? "paused" : "waiting_for_model");
            reportToolBatch("finished");
            toolBatch = undefined;
          }
          if (event.type === "aborted") error = event.reason;
          if (event.type === "done") {
            turns = event.turns;
            if (event.finishReason !== "end_turn") error = event.message || event.finishReason;
          }
          if (event.type === "usage") {
            committedTextLength = text.length;
          }
          if (args.outputFormat === "stream-json" && event.type === "tool_use")
            json({
              type: "assistant",
              message: {
                role: "assistant",
                content: [{ type: "tool_use", id: event.id, name: event.name, input: event.input }],
              },
              session_id: context.sessionId,
              uuid: randomUUID(),
            });
          if (args.outputFormat === "stream-json" && event.type === "tool_result")
            json({
              type: "user",
              message: {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: event.id,
                    content: event.result.formatted,
                    is_error: event.result.isError,
                    ...(event.result.outcomeUnknown && { outcome_unknown: true }),
                  },
                ],
              },
              session_id: context.sessionId,
              uuid: randomUUID(),
            });
        }
      } catch (failure) {
        interrupted =
          turnAbort.signal.aborted && (manualCompact || failure === turnAbort.signal.reason);
        error = interrupted ? `aborted: ${String(turnAbort.signal.reason)}` : String(failure);
      }
      if (requiredCheckpointFailed) reportToolBatch("finished");
      const final = deps.messages
        .filter((entry) => !inheritedMessages.has(entry))
        .reverse()
        .find((entry) => entry.role === "assistant" && typeof entry.content === "string");
      if (continuedResponse !== undefined) text = continuedResponse;
      else if (final?.role === "assistant" && typeof final.content === "string")
        text = final.content;
      let structured: unknown;
      if (validator && !error && !manualCompact) {
        try {
          structured = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
          if (!validator(structured))
            error = `Structured output invalid: ${JSON.stringify(validator.errors)}`;
        } catch (failure) {
          error = `Structured output invalid: ${String(failure)}`;
        }
      }
      if (!manualCompact && admitted && !args.noSessionPersistence && !requiredCheckpointFailed) {
        if (!(await saveSession("paused"))) sessionSaveFailed = true;
      }
      const budget = configBudget(deps.config);
      const result = {
        type: "result",
        ...(inputId !== undefined && { input_id: inputId }),
        subtype: error ? errorSubtype : "success",
        is_error: !!error,
        result: text,
        ...(error && { errors: [error] }),
        ...(structured !== undefined && !error && { structured_output: structured }),
        session_id: context.sessionId,
        duration_ms: Date.now() - started,
        num_turns: turns,
        usage: usage.usage,
        prompt_tokens: usage.promptTokens,
        ...(usage.incomplete && { usage_incomplete: true }),
        ...(sessionSaveFailed && { session_save_failed: true }),
        ...(sessionGoal(context.sessionId) && { goal_state: sessionGoal(context.sessionId) }),
        total_cost_usd: sessionUsage.cost(deps.config.model),
        ...(sessionUsage.regularCacheRate && { cache_estimated_at_input_rate: true }),
        ...(budget && {
          budget_remaining_usd: Math.max(0, budget.limit - budget.spent - budget.reserved),
        }),
        uuid: randomUUID(),
      };
      if (streamJson && !manualCompact)
        json({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text }] },
          session_id: context.sessionId,
          uuid: randomUUID(),
        });
      if (args.outputFormat === "text") {
        if (!manualCompact || !error) deps.emit(`${text}${text ? "\n" : ""}`);
        // A text-mode caller only receives stdout and the process status. An
        // elapsed deadline may leave pre-tool commentary as the last output.
        const timedOut = interrupted && turnAbort.signal.reason === QUERY_DEADLINE_REACHED;
        if (error && (manualCompact || timedOut || requiredCheckpointFailed)) console.error(error);
        if (error && timedOut) process.exitCode = 1;
      } else if (streamJson) json(result);
      else jsonResults.push(result);
      // Official emits the prediction AFTER the `result` frame, so a consumer
      // reading frames in order still sees the turn complete first.
      if (
        streamJson &&
        args.promptSuggestions &&
        !manualCompact &&
        !error &&
        !turnAbort.signal.aborted
      ) {
        const suggestion = await generatePromptSuggestion({
          callModel: observedCaller,
          config: deps.config,
          messages: deps.messages,
          finalText: text,
          abortSignal: turnAbort.signal,
        });
        if (suggestion)
          json({
            type: "prompt_suggestion",
            suggestion,
            session_id: context.sessionId,
            uuid: randomUUID(),
          });
      }
      clearTurnDeadline?.();
      clearTurnDeadline = undefined;
      turnAbort = undefined;
      if (error && !interrupted) process.exitCode = 1;
      // The live transcript may contain effects that the save could not confirm.
      // Require a fresh resume before accepting another turn.
      if (requiredCheckpointFailed) break;
    }
  } catch (failure) {
    // Review fix ("畸形行崩溃丢 result 帧"): a malformed stream-json input
    // line (or any other input-side failure) used to propagate out of the
    // for-await and crash the process WITHOUT any terminal result frame —
    // stream-json/json consumers were left waiting forever. Emit an error
    // result frame instead, so the protocol always terminates cleanly.
    const message = failure instanceof Error ? failure.message : String(failure);
    process.exitCode = 1;
    const errorResult = sessionErrorFrame(message, context.sessionId);
    if (streamJson) json(errorResult);
    else if (args.outputFormat === "json") jsonResults.push(errorResult);
    else console.error(`headless: ${message}`);
  } finally {
    if (originalObserver) deps.config.onModelUsage = originalObserver;
    else delete deps.config.onModelUsage;
    clearTurnDeadline?.();
    // Flush buffered json-mode results as ONE document (see jsonResults).
    if (args.outputFormat === "json" && jsonResults.length > 0) {
      deps.emit(`${JSON.stringify(jsonResults.length === 1 ? jsonResults[0] : jsonResults)}\n`);
    }
    if (ownsHookSink) clearHookLifecycleSink();
  }
}
