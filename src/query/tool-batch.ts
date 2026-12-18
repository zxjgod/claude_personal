import { randomUUID } from "node:crypto";
import { policyDecision } from "../permission-policy.js";
import { predictReads, type SpeculationCache } from "../speculation.js";
import { StreamingToolExecutor } from "../streaming-tool-executor.js";
import {
  backfillMissingToolResults,
  executeSingleTool,
  executeToolCalls,
} from "../tool-executor.js";
import { startToolSummary } from "../tools/summary.js";
import { canonicalToolKey, resolveTool } from "../tools/utils/official-names.js";
import type {
  AskUserFn,
  ContentBlock,
  HookRunner,
  LoopEvent,
  LoopOptions,
  Message,
  Terminal,
  Tool,
  ToolCall,
  ToolContext,
  ToolExecutionResult,
} from "../types.js";
import { UNKNOWN_TOOL_OUTCOME } from "../types.js";
import { CancellationScope, isInterrupt } from "../utils/cancellation.js";
import { activeWorkspace } from "../worktrees.js";
import { type LoopState, terminal } from "./loop-state.js";
import type { ModelResponse } from "./model-attempt.js";
import { foregroundExitCode } from "./shell-receipt.js";

function canRunWithoutToolCheckpoint(
  tool: Tool,
  input: Record<string, unknown>,
  hooks?: HookRunner,
): boolean {
  const name = canonicalToolKey(tool.name);
  try {
    // Shell processes and configured hooks can affect state independently of the tool's declaration.
    if (
      name === "bash" ||
      name === "powershell" ||
      (hooks && (hooks.hasToolHooks?.(tool.name) ?? true))
    )
      return false;
    const validated = tool.validateInput ? tool.validateInput(input) : input;
    return tool.isReadOnly(validated as Record<string, unknown>) === true;
  } catch {
    return false;
  }
}

interface ToolRuntime {
  tools: Tool[];
  baseContext: ToolContext;
  askUser: AskUserFn;
  options: LoopOptions;
  hooks?: HookRunner;
  specCache: SpeculationCache;
  readFiles: Set<string>;
  toolConcurrency: number;
}

export function startToolRuntime(ctx: ToolRuntime) {
  const { tools, baseContext, askUser, hooks, specCache, readFiles, options } = ctx;
  const effectiveSpeculation = specCache.isEnabled;
  const { abortSignal, requireToolBatchCheckpoint } = options;
  const streamExecutor = new StreamingToolExecutor(
    effectiveSpeculation,
    tools,
    (toolName, input, signal) =>
      executeSingleTool(
        {
          id: `stream-${toolName}-${Date.now()}`,
          type: "function",
          function: { name: toolName, arguments: JSON.stringify(input) },
        },
        tools,
        baseContext,
        askUser,
        hooks,
        specCache,
        readFiles,
        signal,
        // Review follow-up M4: an early-started call can still be DISCARDED
        // if the stream errors afterwards (the retry regenerates the
        // message), so its speculative-read promotion is deferred to runOne
        // collecting the result in STEP 5 — promotion must never happen for
        // a read that never entered history.
        { deferSpecPromotion: true },
      ),
    abortSignal,
    // Review fix ("streaming 早启动假设"): read-only does not imply
    // auto-approved — an ask policy rule or a tool-level requiresApproval
    // would otherwise pop a permission prompt mid-stream, concurrently with
    // the rest of the turn. Veto early-start for those.
    (toolName, input) => {
      const tool = resolveTool(toolName, tools);
      if (!tool) return false;
      try {
        if (tool.requiresApproval?.()) return false;
        const runner = baseContext.hooks;
        // Hooks may perform side effects or rewrite input before the tool runs.
        if (runner && (runner.hasToolHooks?.(tool.name) ?? true)) return false;
        if (
          requireToolBatchCheckpoint === "mutating" &&
          !canRunWithoutToolCheckpoint(tool, input, runner)
        )
          return false;
      } catch {
        return false;
      }
      return (
        policyDecision(
          baseContext.permissionPolicy,
          tool.name,
          input,
          baseContext.workspaceRoot,
        ) !== "ask"
      );
    },
  );

  return { ...ctx, streamExecutor };
}

/** Pair every tool call with a result, including when the consumer cancels mid-stream. */
export async function* executeBatch(
  runtime: ReturnType<typeof startToolRuntime>,
  response: ModelResponse,
  {
    messages,
    requestTools,
    state,
    loadedMcpTools,
    receiveSummary,
  }: {
    messages: Message[];
    requestTools: Tool[];
    state: LoopState;
    loadedMcpTools: Set<string>;
    receiveSummary: (summary: string) => void;
  },
): AsyncGenerator<LoopEvent, Terminal | undefined> {
  const {
    tools,
    baseContext,
    askUser,
    options,
    hooks,
    specCache,
    readFiles,
    streamExecutor,
    toolConcurrency,
  } = runtime;
  const { abortSignal, requireToolBatchCheckpoint } = options;
  const { toolCalls, streamEnded, modelFinishReason } = response;
  // === STEP 5: Execute tool calls ===
  options.onToolBatchStart?.(toolCalls.length);
  const toolResults: ToolExecutionResult[] = new Array(toolCalls.length);
  const pendingOutput = new Map<number, ToolExecutionResult>();
  const saveProgress = options.saveToolBatchProgress;
  const checkpointRequired =
    requireToolBatchCheckpoint === true ||
    (requireToolBatchCheckpoint === "mutating" &&
      toolCalls.some(({ function: { name, arguments: raw } }) => {
        const tool = resolveTool(name, requestTools);
        if (!tool) return false;
        try {
          return !canRunWithoutToolCheckpoint(
            tool,
            raw.trim() ? JSON.parse(raw) : {},
            baseContext.hooks,
          );
        } catch {
          return true;
        }
      }));
  const checkpointScope = checkpointRequired ? new CancellationScope(abortSignal) : undefined;
  const batchSignal = checkpointScope?.signal ?? abortSignal;
  let checkpointFailure: { error: unknown } | undefined;
  const delegationInvocations = new Map<ToolCall, string>();
  if (saveProgress) {
    for (const call of toolCalls) {
      const name = canonicalToolKey(call.function.name);
      if (name === "agent" || name === "workflow") delegationInvocations.set(call, randomUUID());
    }
  }
  const resultMessage = (call: ToolCall, result?: ToolExecutionResult): Message => {
    const content = result?.formatted ?? UNKNOWN_TOOL_OUTCOME;
    const outputPending = result?.outputPending;
    const outcomeUnknown = !result || (!outputPending && result.outcomeUnknown);
    const isError = !result || result.isError === true || outcomeUnknown === true;
    const toolInvocationId =
      outcomeUnknown || outputPending ? delegationInvocations.get(call) : undefined;
    const writeContentRetry =
      !outcomeUnknown && !outputPending ? result?.writeContentRetry : undefined;
    const exitCode =
      result && !outcomeUnknown && !outputPending ? foregroundExitCode(result, tools) : undefined;
    return {
      role: "tool",
      tool_call_id: call.id,
      name: call.function.name,
      content: isError ? `<tool_use_error>${content}</tool_use_error>` : content,
      isError,
      ...(outcomeUnknown && { outcomeUnknown }),
      ...(outputPending && { outputPending }),
      ...(toolInvocationId && { toolInvocationId }),
      ...(writeContentRetry && { writeContentRetry }),
      ...(exitCode !== undefined && { foregroundExitCode: exitCode }),
      ...(exitCode === 0 && result?.gitMove && { gitMove: true }),
    };
  };
  let pendingSave = Promise.resolve();
  let savedResults: ToolExecutionResult[] = [];
  let savingToolBatch = true;
  const saveBatchProgress = () => {
    if (!saveProgress) return Promise.resolve();
    const completed = toolResults.slice();
    const snapshot = [
      ...messages,
      ...toolCalls.map((call, index) => {
        return resultMessage(call, completed[index] ?? pendingOutput.get(index));
      }),
    ];
    // Parallel calls may return while another checkpoint is being written.
    const save = pendingSave.then(async () => {
      if (checkpointFailure) throw checkpointFailure.error;
      try {
        await saveProgress(snapshot, checkpointRequired ? true : undefined);
      } catch (error) {
        if (checkpointScope) {
          checkpointFailure = { error };
          checkpointScope.cancel("hard", "Tool batch checkpoint failed");
        }
        throw error;
      }
      savedResults = completed;
    });
    pendingSave = save.catch(() => {});
    return save;
  };
  try {
    if (saveProgress) await saveBatchProgress();
    for await (const done of executeToolCalls(
      toolCalls,
      requestTools,
      !streamEnded || modelFinishReason === "length" || modelFinishReason === "pause_turn"
        ? { ...baseContext, incompleteToolTurn: true }
        : baseContext,
      askUser,
      batchSignal,
      hooks,
      specCache,
      readFiles,
      streamExecutor,
      toolConcurrency,
      delegationInvocations,
      saveProgress
        ? {
            savePendingOutput: (index, result) => {
              if (!savingToolBatch)
                return Promise.reject(new Error("Tool batch is no longer active"));
              pendingOutput.set(index, result);
              return saveBatchProgress();
            },
            onParallelResult: (index, result) => {
              // Capture settled siblings while their stream events wait for disk.
              if (savingToolBatch && !toolResults[index]) toolResults[index] = result;
            },
          }
        : undefined,
    )) {
      toolResults[done.index] = done.result;
      if (saveProgress && savedResults[done.index] !== done.result) await saveBatchProgress();
      yield { type: "tool_result", id: toolCalls[done.index]?.id, result: done.result };
    }
  } catch (error) {
    // Normalize executor/stream failures into tool results so one rejected
    // batch cannot tear down the async generator or strand tool_use entries.
    const message = error instanceof Error ? error.message : String(error);
    for (let i = 0; i < toolCalls.length; i++) {
      if (!toolResults[i]) {
        toolResults[i] = pendingOutput.get(i) ?? {
          toolName: toolCalls[i]?.function.name,
          error: message,
          formatted: `Error executing ${toolCalls[i]?.function.name}: ${message}`,
          isError: true,
        };
      }
    }
  } finally {
    savingToolBatch = false;
    await pendingSave;
    checkpointScope?.dispose();
    streamExecutor.clear();
    // === STEP 6: Add tool results to history ===
    for (let i = 0; i < toolCalls.length; i++) {
      if (!toolResults[i]) {
        toolResults[i] = {
          toolName: toolCalls[i]?.function.name,
          error: "Did not complete",
          formatted: `Error: ${toolCalls[i]?.function.name} did not complete (interrupted before producing a result).`,
          isError: true,
        };
      }
      messages.push(resultMessage(toolCalls[i], toolResults[i]));
    }
    backfillMissingToolResults(messages, toolCalls);
  }

  if (checkpointFailure) {
    yield { type: "error", error: checkpointFailure.error };
    return terminal(state, "aborted_tools", checkpointFailure.error);
  }
  if (abortSignal?.aborted) {
    yield { type: "tool_results", results: toolResults };
    yield { type: "aborted", reason: abortSignal.reason };
    return terminal(state, isInterrupt(abortSignal) ? "aborted_interrupt" : "aborted_tools");
  }

  // 12.2: Speculatively prefetch likely follow-up Reads. Hooks are passed
  // so a PreToolUse block/rewrite policy also governs the speculative
  // read itself (Top10 #6 — the prefetch used to bypass them).
  if (specCache.isEnabled) {
    const prefetchContext = {
      ...baseContext,
      workspaceRoot: activeWorkspace(baseContext.sessionId, baseContext.workspaceRoot),
    };
    for (const r of toolResults) {
      if (r.result) {
        const predictions = predictReads(r.toolName, r.result, {}, readFiles);
        specCache.prefetch(
          requireToolBatchCheckpoint === "mutating"
            ? predictions.filter(({ toolName, input }) => {
                const tool = resolveTool(toolName, tools);
                return tool && canRunWithoutToolCheckpoint(tool, input, prefetchContext.hooks);
              })
            : predictions,
          tools,
          prefetchContext,
          hooks,
        );
      }
    }
  }

  // M36: start a fast-model summary of this tool batch.
  if (options.summarizeToolBatch) {
    const summaryPromise = startToolSummary({
      results: toolResults,
      summarize: options.summarizeToolBatch,
    });
    if (summaryPromise) {
      summaryPromise.then((attachment) => {
        if (attachment) receiveSummary(attachment);
      });
    }
  }

  // Associate each attachment with its tool call, especially for parallel reads.
  // One synthetic message keeps the tool-use/result batch contiguous.
  const media: ContentBlock[] = [];
  for (const [index, entry] of toolResults.entries()) {
    if (entry.isError || entry.result?.error) continue;
    if (canonicalToolKey(entry.toolName) === "tool_search") {
      for (const name of entry.result?.metadata?.matchedMcpTools ?? []) loadedMcpTools.add(name);
    }
    const parts = [...(entry.result?.images ?? []), ...(entry.result?.audio ?? [])];
    if (!parts.length) continue;
    const call = toolCalls[index];
    media.push(
      { type: "text", text: `Attachments from ${call.function.name} (tool call ${call.id}):` },
      ...parts,
    );
  }
  if (media.length) messages.push({ role: "user", synthetic: true, content: media });

  yield { type: "tool_results", results: toolResults };

  return undefined;
}
