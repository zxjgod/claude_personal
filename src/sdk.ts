import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, resolve } from "node:path";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { ContentBlock, PermissionMode, ProviderUsage, SubagentUsage } from "./types.js";
import { terminateOwnedProcess } from "./utils/owned-process.js";
import type { WorkflowRecoveryStatus } from "./workflow.js";

/** Per-attempt counts from the partial-message stream. Absent values are unknown. */
export interface ModelOutputMetrics {
  first_text_ms?: number;
  output_tokens?: number;
  text_bytes: number;
  thinking_bytes: number;
  tool_calls: number;
  tool_input_bytes: number;
  edit_old_bytes: number;
  incomplete_tool_input_bytes: number;
}

export interface SDKDiagnostic {
  type: string;
  at: string;
  output_metrics?: ModelOutputMetrics;
  [field: string]: unknown;
}
export interface CanUseToolContext {
  /** The CLI's control request ID for this approval, including its withdrawal. */
  requestId: string;
  signal: AbortSignal;
  suggestions: unknown[];
}
export type CanUseToolResult =
  | { behavior: "allow"; updatedInput?: Record<string, unknown> }
  | { behavior: "deny"; message?: string; interrupt?: boolean };
export type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  context: CanUseToolContext,
) => Promise<CanUseToolResult>;

/** One inline definition accepted by the CLI's --agents JSON object. */
export type SDKAgentDefinition = ({ prompt: string } | { systemPrompt: string }) & {
  description: string;
  whenToUse?: string;
  tools?: readonly string[];
  disallowedTools?: readonly string[];
  model?: string;
  effort?: string;
  skills?: readonly string[];
  permissionMode?: string;
  background?: boolean;
  isolation?: "worktree";
  maxTurns?: number | string;
  memory?: "user" | "project" | "local";
};

export interface QueryOptions {
  cliExecutable?: string;
  cliModule?: string;
  cwd?: string;
  env?: Record<string, string>;
  model?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  jsonSchema?: Record<string, unknown>;
  /** Stream visible text deltas and content-free model-attempt diagnostics. */
  includePartialMessages?: boolean;
  /** Include native hook lifecycle events in stream-json output. */
  includeHookEvents?: boolean;
  /** Observe process lifecycle without affecting query behavior. */
  onDiagnostic?: (event: SDKDiagnostic) => void;
  resume?: string;
  /** Inline agent definitions for this CLI process. Supply them again when resuming. */
  agents?: Readonly<Record<string, SDKAgentDefinition>>;
  /** Model-visible tool selection, passed to --tools. An empty array disables tools. */
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  /** Additional workspace directories explicitly granted through --add-dir. */
  additionalDirectories?: readonly string[];
  /** Additional settings file or JSON string accepted by the selected CLI. */
  settings?: string;
  /** Empty disables user/project/local sources; explicit settings still apply. */
  settingSources?: string[];
  /** Skip automatic instructions, extensions and MCP. Managed policy still applies. */
  bare?: boolean;
  signal?: AbortSignal;
  /** Permission callback; enables the CLI's stdio control protocol. */
  canUseTool?: CanUseTool;
}
export interface SDKWorkflowRecovery {
  tool_use_id: string;
  checkpoint_id: string;
  status: WorkflowRecoveryStatus;
  unconfirmed_workers: Array<{ invocation_id: string; location: string }>;
}

export interface SDKMessage {
  type: string;
  session_id?: string;
  input_id?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  /** Details supplied on a system/compact_boundary frame. Field availability depends on the CLI. */
  compact_metadata?: {
    trigger: string;
    pre_messages?: number;
    post_messages?: number;
    persisted?: boolean;
    [field: string]: unknown;
  };
  usage_incomplete?: true;
  /** Available on model_attempt_finished when partial messages are requested. */
  output_metrics?: ModelOutputMetrics;
  /** Per-input provider totals on results, per-worker totals on subagent_progress. */
  usage?: ProviderUsage | SubagentUsage;
  /** Normalized cumulative input for this result, including cached tokens once. */
  prompt_tokens?: number;
  /** Session estimate through this result. Null when pricing or usage is missing. */
  total_cost_usd?: number | null;
  /** An unlisted cache rate used the model's regular input rate. */
  cache_estimated_at_input_rate?: true;
  budget_remaining_usd?: number;
  /** The turn ran but its final session snapshot could not be saved. */
  session_save_failed?: true;
  /** Published checkpoints for unresolved Workflow calls, on a resumed init frame. */
  workflow_recovery?: SDKWorkflowRecovery[];
  [field: string]: unknown;
}
/** Query generator with mid-turn control methods (official SDK shape). */
export interface Query extends AsyncGenerator<SDKMessage> {
  /** Abort the current turn; the CLI still emits its result frame. */
  interrupt(): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  setModel(model: string): Promise<void>;
}

const CONTROL_TIMEOUT_MS = 60_000;

export type SDKPrompt =
  | string
  | Array<
      | ContentBlock
      | {
          type: "document";
          source: { type: "base64"; media_type: "application/pdf"; data: string };
        }
    >;

/** Programmatic local CLI interface. API keys and provider endpoints are supplied via env. */
export function query(input: {
  prompt: SDKPrompt | AsyncIterable<SDKPrompt>;
  options?: QueryOptions;
}): Query {
  const options = input.options ?? {};
  const diagnostic = (type: string, fields: Record<string, unknown> = {}) => {
    try {
      options.onDiagnostic?.({ type, at: new Date().toISOString(), ...fields });
    } catch {
      // Observability must never change query execution or cleanup.
    }
  };
  // Shared code moves into dist/chunks during the split build; the CLI stays
  // at dist/cli.js. A per-file build still uses the adjacent entry. From source
  // there is no src/cli.js, so preserve the early, descriptive error below.
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const defaultModule = resolve(
    moduleDirectory,
    basename(moduleDirectory) === "chunks" ? "../cli.js" : "cli.js",
  );
  if (!options.cliExecutable && !options.cliModule && !fs.existsSync(defaultModule)) {
    throw new Error(
      `SDK query() found no CLI entry at ${defaultModule}. ` +
        "Build the project first, or pass options.cliModule / options.cliExecutable.",
    );
  }
  // Spawn stays lazy (first iteration) so an unconsumed query leaks nothing;
  // control methods report a clear error when used before iteration starts.
  let child: ChildProcessWithoutNullStreams | undefined;
  let inputExhausted = false;
  let promptsSent = 0;
  let resultsSeen = 0;
  const pendingInputIds = new Map<number, string>();
  let controlSeq = 0;
  let closing = false;
  let sessionFailed = false;
  let outputEnded = false;
  let wake: (() => void) | undefined;
  const inputAbort = new AbortController();
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const pendingControl = new Map<
    string,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  const activePermissionCallbacks = new Map<string, AbortController>();
  const abortPermissionCallbacks = (reason: string) => {
    for (const controller of activePermissionCallbacks.values()) controller.abort(reason);
    activePermissionCallbacks.clear();
  };
  const queryAbortError = () =>
    Object.assign(new Error("The operation was aborted", { cause: options.signal?.reason }), {
      name: "AbortError",
      code: "ABORT_ERR",
    });
  const writeLine = (value: unknown) => {
    if (options.signal?.aborted) throw queryAbortError();
    if (sessionFailed) throw new Error("CLI session failed");
    if (outputEnded) throw new Error("CLI output ended");
    if (inputAbort.signal.aborted || !child || child.stdin.destroyed || child.stdin.writableEnded)
      throw new Error("CLI stdin is not writable (query not started or already finished)");
    child.stdin.write(`${JSON.stringify(value)}\n`);
  };
  const writeControl = (request: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const requestId = `sdk-${++controlSeq}-${Date.now().toString(36)}`;
      const timer = setTimeout(() => {
        pendingControl.delete(requestId);
        reject(new Error(`Control request ${String(request.subtype)} timed out`));
      }, CONTROL_TIMEOUT_MS);
      pendingControl.set(requestId, { resolve, reject, timer });
      try {
        writeLine({ type: "control_request", request_id: requestId, request });
      } catch (error) {
        clearTimeout(timer);
        pendingControl.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  const rejectAllPending = (reason: string | Error) => {
    for (const pending of pendingControl.values()) {
      clearTimeout(pending.timer);
      pending.reject(typeof reason === "string" ? new Error(reason) : reason);
    }
    pendingControl.clear();
  };
  const finishOutput = () => {
    if (outputEnded) return;
    outputEnded = true;
    inputAbort.abort("CLI output ended");
    abortPermissionCallbacks("CLI output ended");
    rejectAllPending("CLI output ended before the control response arrived");
  };
  let shutdownSent = false;
  const requestShutdown = () => {
    if (shutdownSent || !child || child.stdin.destroyed || child.stdin.writableEnded) return;
    shutdownSent = true;
    diagnostic("shutdown_requested", { pid: child.pid });
    child.stdin.write(
      `${JSON.stringify({ type: "control_request", request_id: "sdk-shutdown", request: { subtype: "shutdown" } })}\n`,
    );
  };
  const requestClose = () => {
    closing = true;
    inputAbort.abort("query closed");
    abortPermissionCallbacks("query closed");
    rejectAllPending("query closed before the control response arrived");
    if (resultsSeen < promptsSent) requestShutdown();
    notify();
  };
  // Stdin must outlive the prompts: control methods (interrupt) and permission
  // responses write mid-turn. The CLI guarantees one result frame per turn, so
  // close stdin only after the input side is exhausted AND every sent prompt
  // has produced its result frame.
  const maybeEndInput = () => {
    if (
      !sessionFailed &&
      inputExhausted &&
      resultsSeen >= promptsSent &&
      child &&
      !child.stdin.writableEnded
    )
      child.stdin.end();
  };

  const generator = (async function* (): AsyncGenerator<SDKMessage> {
    const argv = [
      "--print",
      "--verbose",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ];
    if (!options.cliExecutable) argv.unshift(options.cliModule ?? defaultModule);
    for (const [flag, value] of [
      ["--max-turns", options.maxTurns],
      ["--max-budget-usd", options.maxBudgetUsd],
    ] as const)
      if (value !== undefined) argv.push(flag, String(value));
    if (options.resume !== undefined) {
      // Keep a malformed value from turning into an independent CLI flag.
      if (!options.resume || options.resume.startsWith("-"))
        argv.push(`--resume=${options.resume}`);
      else argv.push("--resume", options.resume);
    }
    if (options.bare) argv.push("--bare");
    if (options.jsonSchema) argv.push("--json-schema", JSON.stringify(options.jsonSchema));
    if (options.includePartialMessages) argv.push("--include-partial-messages");
    if (options.includeHookEvents) argv.push("--include-hook-events");
    if (options.model) argv.push("--model", options.model);
    if (options.agents !== undefined) argv.push("--agents", JSON.stringify(options.agents));
    if (options.tools !== undefined) argv.push("--tools", options.tools.join(","));
    if (options.allowedTools?.length) argv.push("--allowedTools", options.allowedTools.join(","));
    if (options.disallowedTools?.length)
      argv.push("--disallowedTools", options.disallowedTools.join(","));
    for (const directory of options.additionalDirectories ?? []) argv.push("--add-dir", directory);
    if (options.settings) argv.push("--settings", options.settings);
    if (options.settingSources) argv.push("--setting-sources", options.settingSources.join(","));
    if (options.canUseTool) argv.push("--permission-prompt-tool", "stdio");
    const proc = spawn(options.cliExecutable ?? process.execPath, argv, {
      cwd: options.cwd,
      env: {
        ...process.env,
        ...options.env,
        ...(options.model ? { LLM_MODEL: options.model } : {}),
      },
      windowsHide: true,
      stdio: "pipe",
    });
    child = proc;
    diagnostic("process_spawned", { pid: proc.pid });
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    proc.stdin.on("error", () => {});
    const finished = new Promise<number | null>((resolve, reject) => {
      proc.once("close", resolve);
      proc.once("error", reject);
    });
    const closed = new Promise<void>((resolve) => proc.once("close", () => resolve()));
    proc.once("error", (error) =>
      diagnostic("process_error", { pid: proc.pid, error: String(error) }),
    );
    proc.once("close", (code, signal) => {
      diagnostic("process_closed", { pid: proc.pid, exit_code: code, signal });
      inputAbort.abort("CLI closed");
    });
    const hasExited = () => proc.exitCode !== null || proc.signalCode !== null;
    const waitForClose = async (timeoutMs: number): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          closed.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    let termination: Promise<void> | undefined;
    let nativeTerminationStarted = false;
    const terminate = () =>
      (termination ??= (async () => {
        diagnostic("termination_started", { pid: proc.pid });
        requestShutdown();
        if (!(await waitForClose(250)) && !hasExited()) {
          nativeTerminationStarted = true;
          diagnostic("native_termination_started", { pid: proc.pid });
          try {
            await terminateOwnedProcess(proc);
            diagnostic("native_termination_finished", { pid: proc.pid });
          } catch (error) {
            diagnostic("native_termination_failed", { pid: proc.pid, error: String(error) });
            throw error;
          }
        }
      })());
    const abortInput = () => {
      inputAbort.abort(options.signal?.reason);
      rejectAllPending(queryAbortError());
      abortPermissionCallbacks("query aborted");
      requestShutdown();
      // Cleanup proceeds even when the consumer is paused. The local shutdown
      // frame cancels execution before native tree termination can finish.
      void terminate().catch(() => {});
    };
    options.signal?.addEventListener("abort", abortInput, { once: true });
    if (options.signal?.aborted) abortInput();
    const stopOwnedProcess = async (cause?: unknown): Promise<void> => {
      // EOF drains queued turns. Only idle/completed queries may use it;
      // closing an unfinished query must stop execution instead.
      const pendingResults = resultsSeen < promptsSent;
      if (pendingResults || sessionFailed || options.signal?.aborted || inputFailed)
        await terminate();
      else if (!proc.stdin.destroyed && !proc.stdin.writableEnded) proc.stdin.end();
      if (await waitForClose(1000)) return;
      if (!pendingResults) {
        await terminate();
        if (await waitForClose(1000)) return;
      }
      await terminate();
      if (await waitForClose(1000)) return;
      if (hasExited()) {
        // A descendant may still hold an inherited pipe after the CLI has exited.
        proc.stdin.destroy();
        proc.stdout.destroy();
        proc.stderr.destroy();
        if (await waitForClose(1000)) return;
      }
      throw new Error("CLI process did not close after termination", { cause });
    };
    void finished.catch(() => {});
    let inputFailed = false;
    let inputFailure: unknown;
    const feeder = (async () => {
      let iterator: AsyncIterator<SDKPrompt> | Iterator<SDKPrompt> | undefined;
      let exhausted = false;
      const stopped = Symbol("input stopped");
      let releaseInput!: () => void;
      const stop = new Promise<typeof stopped>((resolve) => {
        releaseInput = () => resolve(stopped);
      });
      inputAbort.signal.addEventListener("abort", releaseInput, { once: true });
      try {
        iterator =
          typeof input.prompt === "string" || Array.isArray(input.prompt)
            ? [input.prompt][Symbol.iterator]()
            : input.prompt[Symbol.asyncIterator]();
        while (!inputAbort.signal.aborted) {
          const next = await Promise.race([Promise.resolve(iterator.next()), stop]);
          if (next === stopped || inputAbort.signal.aborted) break;
          if (next.done) {
            exhausted = true;
            break;
          }
          const inputId = randomUUID();
          const writable = proc.stdin.write(
            `${JSON.stringify({
              type: "user",
              input_id: inputId,
              message: { role: "user", content: next.value },
            })}\n`,
          );
          pendingInputIds.set(promptsSent, inputId);
          promptsSent++;
          if (!writable)
            await new Promise<void>((resolve) => {
              const done = () => {
                proc.stdin.off("drain", done);
                proc.stdin.off("close", done);
                proc.stdin.off("error", done);
                inputAbort.signal.removeEventListener("abort", done);
                resolve();
              };
              proc.stdin.once("drain", done);
              proc.stdin.once("close", done);
              proc.stdin.once("error", done);
              inputAbort.signal.addEventListener("abort", done, { once: true });
              if (
                inputAbort.signal.aborted ||
                proc.stdin.destroyed ||
                !proc.stdin.writableNeedDrain
              )
                done();
            });
        }
      } catch (error) {
        inputFailed = true;
        inputFailure = error;
        inputAbort.abort("prompt input failed");
        abortPermissionCallbacks("prompt input failed");
        rejectAllPending("Prompt input failed before the control response arrived");
        void terminate().catch(() => {});
      } finally {
        inputAbort.signal.removeEventListener("abort", releaseInput);
        if (!exhausted && iterator?.return) {
          // Async generators cannot preempt an arbitrary await inside next().
          // Request cleanup without letting uncooperative producers block exit.
          try {
            void Promise.resolve(iterator.return()).catch(() => {});
          } catch {
            // A producer cleanup failure must not replace the query's failure.
          }
        }
        inputExhausted = true;
        maybeEndInput();
      }
    })();
    const answerControl = (requestId: string, response: Record<string, unknown>) => {
      try {
        writeLine({ type: "control_response", response: { request_id: requestId, ...response } });
      } catch {
        // stdin already closed — the CLI fails parked asks closed on EOF.
      }
    };
    let resultSeen = false;
    let expectsInputIds = false;
    const legacyResultUuids = new Set<string>();
    const seenControlRequests = new Set<string>();
    const lines = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    // The reader runs independently of the consumer: control responses and
    // permission callbacks are serviced even while the consumer is blocked
    // (e.g. awaiting interrupt() inside the message loop). Conversation
    // messages queue for the yield loop below.
    const queue: SDKMessage[] = [];
    let readerDone = false;
    let readerFailed = false;
    let readerError: unknown;
    const push = (message: SDKMessage) => {
      const streamEvent = message.event as
        | { type?: unknown; delta?: { type?: unknown; text?: unknown } }
        | undefined;
      const delta = streamEvent?.delta;
      diagnostic("message_received", {
        message_type: message.type,
        message_subtype: message.subtype,
        session_id: message.session_id,
        event_type: message.event_type ?? streamEvent?.type,
        event_count: message.event_count,
        output_metrics:
          message.subtype === "model_attempt_finished" ? message.output_metrics : undefined,
        last_event_at: message.last_event_at,
        attempt: message.attempt,
        provider: message.provider,
        model: message.model,
        outcome: message.outcome,
        kind: message.kind,
        retry_attempt: message.retry_attempt,
        max_retries: message.max_retries,
        delay_ms: message.delay_ms,
        model_error: message.error,
        agent_id: message.agent_id,
        subagent_name: message.subagent_name,
        phase: message.phase,
        resumed: message.resumed,
        elapsed_ms: message.elapsed_ms,
        budget_ms: message.budget_ms,
        budget_exhausted: message.budget_exhausted,
        isolation_enforced: message.isolation_enforced,
        reason: message.reason,
        tool_name: message.tool_name,
        result_count: message.result_count,
        tool_batch: message.tool_batch,
        result_is_error: message.type === "result" ? message.is_error === true : undefined,
        result_text:
          message.type === "result" ? String(message.result ?? "").slice(-4000) : undefined,
        result_errors:
          message.type === "result" && Array.isArray(message.errors)
            ? message.errors.map(String)
            : undefined,
        usage:
          message.type === "result" || message.subtype === "subagent_progress"
            ? message.usage
            : undefined,
        cost_usd: message.type === "result" ? (message.total_cost_usd ?? null) : undefined,
        text_delta:
          streamEvent?.type === "content_block_delta" &&
          delta?.type === "text_delta" &&
          typeof delta.text === "string"
            ? delta.text
            : undefined,
      });
      queue.push(message);
      notify();
    };
    const reader = (async () => {
      try {
        for await (const line of lines) {
          if (!line.trim()) continue;
          let message: SDKMessage;
          try {
            message = JSON.parse(line) as SDKMessage;
          } catch {
            // A stray non-JSON line on stdout (a hook/tool printing directly, a
            // banner, a partial line after a kill) used to throw out of the
            // generator: the caller lost every already-yielded message AND got an
            // opaque SyntaxError instead of the CLI's own result frame. Report it
            // as a protocol message and keep reading.
            push({
              type: "system",
              subtype: "non_json_stdout",
              is_error: true,
              message: line.slice(0, 2000),
            });
            continue;
          }
          if (
            !message ||
            typeof message !== "object" ||
            Array.isArray(message) ||
            typeof message.type !== "string" ||
            !message.type
          ) {
            push({
              type: "system",
              subtype: "invalid_protocol_message",
              is_error: true,
              message: line.slice(0, 2000),
            });
            continue;
          }
          // Control protocol frames are SDK plumbing, not conversation messages.
          if (message.type === "control_cancel_request") {
            const requestId = message.request_id;
            if (typeof requestId !== "string" || !requestId) {
              push({
                type: "system",
                subtype: "invalid_protocol_message",
                is_error: true,
                message: line.slice(0, 2000),
              });
            } else {
              const callback = activePermissionCallbacks.get(requestId);
              activePermissionCallbacks.delete(requestId);
              callback?.abort("CLI withdrew the permission request");
            }
            continue;
          }
          if (message.type === "control_request") {
            if (sessionFailed) {
              push({
                type: "system",
                subtype: "invalid_protocol_message",
                is_error: true,
                message: "Control request after CLI session failure",
              });
              continue;
            }
            if (inputAbort.signal.aborted) continue;
            const requestId = message.request_id;
            const request = message.request as
              | {
                  subtype?: string;
                  tool_name?: string;
                  input?: Record<string, unknown>;
                  permission_suggestions?: unknown[];
                }
              | undefined;
            if (
              typeof requestId !== "string" ||
              !requestId ||
              !request ||
              typeof request !== "object" ||
              Array.isArray(request)
            ) {
              push({
                type: "system",
                subtype: "invalid_protocol_message",
                is_error: true,
                message: line.slice(0, 2000),
              });
              continue;
            }
            // Request identity belongs to the process, across turn boundaries.
            if (seenControlRequests.has(requestId)) {
              push({
                type: "system",
                subtype: "invalid_protocol_message",
                is_error: true,
                message: `Duplicate control request: ${requestId.slice(0, 1900)}`,
              });
              continue;
            }
            seenControlRequests.add(requestId);
            if (request?.subtype === "can_use_tool" && options.canUseTool) {
              const canUseTool = options.canUseTool;
              const callbackController = new AbortController();
              activePermissionCallbacks.set(requestId, callbackController);
              const callbackSignal = options.signal
                ? AbortSignal.any([options.signal, callbackController.signal])
                : callbackController.signal;
              // Do not await: a slow callback must not block reading (an
              // interrupt can arrive while an approval is pending).
              void (async () => {
                try {
                  const decision = await canUseTool(request.tool_name ?? "", request.input ?? {}, {
                    requestId,
                    signal: callbackSignal,
                    suggestions: request.permission_suggestions ?? [],
                  });
                  if (!callbackSignal.aborted)
                    answerControl(requestId, { subtype: "success", response: decision });
                } catch (error) {
                  if (!callbackSignal.aborted)
                    answerControl(requestId, {
                      subtype: "error",
                      error: error instanceof Error ? error.message : String(error),
                    });
                } finally {
                  activePermissionCallbacks.delete(requestId);
                }
              })();
            } else {
              answerControl(requestId, {
                subtype: "error",
                error: `Unsupported control request: ${request?.subtype ?? "(missing)"}`,
              });
            }
            continue;
          }
          if (message.type === "control_response") {
            const response = message.response as
              | {
                  subtype?: string;
                  request_id?: string;
                  response?: Record<string, unknown>;
                  error?: string;
                }
              | undefined;
            const pending = response?.request_id
              ? pendingControl.get(response.request_id)
              : undefined;
            if (pending && response?.request_id) {
              pendingControl.delete(response.request_id);
              clearTimeout(pending.timer);
              if (response.subtype === "error")
                pending.reject(new Error(response.error ?? "control request failed"));
              else if (response.subtype === "success") pending.resolve(response.response ?? {});
              else pending.reject(new Error("Invalid control response subtype"));
            }
            continue;
          }
          if (
            message.type === "system" &&
            message.subtype === "init" &&
            (message.capabilities as { result_input_id?: unknown } | undefined)?.result_input_id ===
              true
          ) {
            expectsInputIds = true;
          }
          if (message.type === "result") {
            if (
              !sessionFailed &&
              message.error_scope === "session" &&
              message.is_error === true &&
              message.input_id === undefined
            ) {
              sessionFailed = true;
              resultSeen = true;
              pendingInputIds.clear();
              inputAbort.abort("CLI session failed");
              abortPermissionCallbacks("CLI session failed");
              rejectAllPending("CLI session failed before the control response arrived");
              push(message);
              // Even a peer that leaves its pipes open cannot keep a failed
              // session alive or drain queued inputs through EOF.
              void terminate().catch(() => {});
              continue;
            }
            const tagged = message.input_id !== undefined;
            const legacyUuid = !tagged && typeof message.uuid === "string" && message.uuid;
            if (
              sessionFailed ||
              message.error_scope === "session" ||
              resultsSeen >= promptsSent ||
              ((tagged || expectsInputIds) &&
                message.input_id !== pendingInputIds.get(resultsSeen)) ||
              (legacyUuid && legacyResultUuids.has(legacyUuid))
            ) {
              push({
                type: "system",
                subtype: "invalid_protocol_message",
                is_error: true,
                message: `Unexpected result: ${line.slice(0, 1900)}`,
              });
              continue;
            }
            if (tagged) expectsInputIds = true;
            if (legacyUuid) legacyResultUuids.add(legacyUuid);
            pendingInputIds.delete(resultsSeen);
            abortPermissionCallbacks("turn ended before approval completed");
            resultSeen = true;
            resultsSeen++;
            maybeEndInput();
          }
          push(message);
        }
        finishOutput();
        await feeder;
        // Replies can no longer arrive. Close the owned process independently
        // of the consumer, while retaining messages already queued for delivery.
        const missingResults = !sessionFailed && resultsSeen < promptsSent;
        const eofNeedsCleanup = !closing && !(await waitForClose(0));
        if (eofNeedsCleanup) await stopOwnedProcess();
        const code = await finished;
        if (inputFailed) throw inputFailure;
        if (options.signal?.aborted) throw queryAbortError();
        // Review fix ("异常终止被当作正常结束"): signal kills surface as
        // code === null and were silently treated as success; and once ANY result
        // frame had been seen, later non-zero exits were ignored too. Both paths
        // now report: no result yet → throw; result seen but the CLI still died
        // non-zero (or was signalled, unless WE aborted it) → emit an error frame
        // so consumers can distinguish complete from truncated runs.
        const abortedByUs = code === null && options.signal?.aborted === true;
        const forcedIncompleteExit = missingResults && eofNeedsCleanup && nativeTerminationStarted;
        if (code !== 0 && !abortedByUs) {
          if (!resultSeen && !forcedIncompleteExit)
            throw new Error(`CLI exited ${code ?? "on a signal"}: ${stderr}`);
          const boundary = resultSeen ? "after the result frame" : "after stdout closed";
          push({
            type: "system",
            subtype: "abnormal_exit",
            is_error: true,
            message: `CLI exited ${code ?? "on a signal"} ${boundary}: ${stderr.slice(-500)}`,
          });
        }
        if (missingResults && !options.signal?.aborted && !closing)
          throw new Error(`CLI closed before all query results (${resultsSeen}/${promptsSent})`);
      } catch (error) {
        if (!outputEnded) {
          finishOutput();
          if (!closing) void terminate().catch(() => {});
        }
        readerFailed = true;
        readerError = error;
      } finally {
        finishOutput();
        readerDone = true;
        notify();
      }
    })();
    // The reader never rejects: failures surface through the yield loop below.
    void reader;
    let queryFailure: unknown;
    try {
      while (!closing) {
        while (!closing) {
          const frame = queue.shift();
          if (frame === undefined) break;
          yield frame;
        }
        if (closing) return;
        if (readerFailed) throw readerError;
        if (readerDone) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } catch (error) {
      queryFailure = error;
      throw error;
    } finally {
      // Release the stdout pipe even when the consumer abandons the generator
      // early (otherwise the readline handle and the child both stay alive).
      requestClose();
      options.signal?.removeEventListener("abort", abortInput);
      lines.close();
      await stopOwnedProcess(queryFailure).catch((error) => {
        diagnostic("cleanup_failed", { pid: proc.pid, error: String(error) });
        throw error;
      });
      diagnostic("cleanup_finished", {
        pid: proc.pid,
        exit_code: proc.exitCode,
        signal: proc.signalCode,
      });
    }
  })();

  const requireStarted = () => {
    if (!child) throw new Error("query control methods require the generator to be iterating");
  };
  const returnQuery = generator.return.bind(generator);
  const throwQuery = generator.throw.bind(generator);
  return Object.assign(generator, {
    return: (value: unknown) => {
      requestClose();
      return returnQuery(value);
    },
    throw: (error: unknown) => {
      requestClose();
      return throwQuery(error);
    },
    interrupt: async () => {
      requireStarted();
      abortPermissionCallbacks("interrupted via SDK");
      await writeControl({ subtype: "interrupt" });
    },
    setPermissionMode: async (mode: PermissionMode) => {
      requireStarted();
      await writeControl({ subtype: "set_permission_mode", mode });
    },
    setModel: async (model: string) => {
      requireStarted();
      await writeControl({ subtype: "set_model", model });
    },
  });
}
