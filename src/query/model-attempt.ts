import { randomUUID } from "node:crypto";
import type { SpeculationCache } from "../speculation.js";
import type { StreamingToolExecutor } from "../streaming-tool-executor.js";
import { estimateTokens, providerPromptTokens } from "../token-estimator.js";
import type {
  AssistantMessage,
  LoopEvent,
  Message,
  ModelCaller,
  ModelConfig,
  ToolCall,
} from "../types.js";
import type { LoopState } from "./loop-state.js";
import { type RecoveryContext, recoverModel } from "./model-recovery.js";
import { recordOutput } from "./token-budget.js";

export interface ModelResponse {
  textBuffer: string;
  lastTurnOutput: number;
  thinkingBlocks?: AssistantMessage["thinking"];
  toolCalls: ToolCall[];
  modelFinishReason: string;
  streamEnded: boolean;
}

interface AttemptContext extends RecoveryContext {
  streamExecutor: StreamingToolExecutor;
  specCache: SpeculationCache;
  safeCallModel: ModelCaller;
  requestSystemPrompt: string;
  usedToolCallIds: Set<string>;
  windowAtCall: Message[];
}
export type AttemptResult =
  | { action: "proceed"; response: ModelResponse; state: LoopState; responseSeconds: number }
  | { action: "retry"; state: LoopState; modelConfig: ModelConfig }
  | { action: "abort"; error: unknown };

/** Buffer tool announcements until provider confirmation. A discarded
 * attempt cannot publish its early reads or consume a model turn. */
export async function* requestModel(
  context: AttemptContext,
): AsyncGenerator<LoopEvent, AttemptResult> {
  const {
    messages,
    advertisedTools,
    modelConfig,
    safeCallModel,
    requestSystemPrompt,
    usedToolCallIds,
    streamExecutor,
    specCache,
    windowAtCall,
  } = context;
  const { abortSignal } = context.options;
  let { state } = context;
  let previousModelResponseSeconds = 0;
  let textBuffer = "";
  let lastTurnOutput = 0;
  // Signed thinking blocks from the model, captured at `done` and stored on
  // the assistant message for verbatim passback (see anthropic-adapter.ts).
  let thinkingBlocks: AssistantMessage["thinking"];
  const toolCalls: ToolCall[] = [];
  const toolAnnouncements: Extract<LoopEvent, { type: "tool_use" }>[] = [];
  const attemptToolCallIds = new Set<string>();

  let streamEnded = false;
  let attemptError: Error | undefined;
  let modelFinishReason = "stop";

  const modelResponseStarted = performance.now();

  for await (const event of safeCallModel(
    messages,
    advertisedTools,
    requestSystemPrompt,
    modelConfig,
    abortSignal,
  )) {
    switch (event.type) {
      case "text_delta":
        textBuffer += event.delta;
        yield { type: "text_delta", delta: event.delta };
        break;

      case "thinking":
        // Live reasoning content → UI display only. The signed blocks for
        // history arrive on `done` (signature is final-only).
        if (event.delta) yield { type: "thinking_delta", delta: event.delta };
        break;

      case "tool_use": {
        let id = event.id;
        // Compatible providers may reuse a call id in a later response.
        // Assign the local id before caching, surfacing or storing the call.
        while (!id.trim() || usedToolCallIds.has(id) || attemptToolCallIds.has(id))
          id = `call_${randomUUID().replaceAll("-", "")}`;
        attemptToolCallIds.add(id);
        toolCalls.push({
          id,
          type: "function",
          function: {
            name: event.name,
            arguments: event.rawArguments ?? JSON.stringify(event.input),
          },
        });
        if (event.rawArguments === undefined) streamExecutor.add(id, event.name, event.input);
        toolAnnouncements.push({
          type: "tool_use",
          id,
          name: event.name,
          input: event.input,
        });
        break;
      }

      case "done": {
        previousModelResponseSeconds = Math.round(
          (performance.now() - modelResponseStarted) / 1000,
        );
        const usage = event.usage;
        lastTurnOutput = event.usageIncomplete
          ? estimateTokens([{ role: "assistant", content: textBuffer, tool_calls: toolCalls }])
          : usage.output_tokens;
        modelFinishReason = event.finish_reason;
        thinkingBlocks = event.thinking;
        // Provider-aware baseline (Top10 #3): Anthropic's input_tokens
        // EXCLUDES cache read/creation, so the old raw read under-counted
        // the live context by the entire cached prefix — high cache-hit
        // sessions never crossed the compaction threshold and then died
        // on the provider's hard limit. OpenAI-compatible input_tokens
        // already includes cached tokens; providerPromptTokens encodes
        // both dialects (single source of truth in token-estimator.ts).
        const promptTokens = providerPromptTokens(event.usage, modelConfig.provider);
        state = {
          ...state,
          usageBaseline: event.usageIncomplete ? undefined : { promptTokens, prefix: windowAtCall },
          budget: recordOutput(state.budget, lastTurnOutput),
          // Top10 follow-up E4: a SUCCESSFUL call proves the provider is
          // serving us again — clear the rate-limit/transient budgets so
          // they can't accumulate across a long session and abort on the
          // 4th isolated 429. contextLengthRetries deliberately stays
          // cumulative: repeated overflow means compaction itself is
          // failing, and an unbounded budget would loop forever.
          rateLimitRetries: 0,
          transientRetries: 0,
        };
        // The provider confirmed this attempt. Announce only calls that
        // can now enter the conversation and receive tool results.
        for (const announcement of toolAnnouncements) yield announcement;
        yield {
          type: "usage",
          usage: event.usage,
          ...(event.usageIncomplete && { usageIncomplete: true }),
        };
        streamEnded = true;
        break;
      }

      case "error": {
        streamExecutor.clear();
        // A discarded model attempt's prefetches must not be served to
        // the retry (Top10 #6) — drop them alongside the early starts.
        specCache.clear();

        attemptError = event.error;
        break;
      }
    }
    if (streamEnded || attemptError) break;
  }
  // Close the provider iterator before backoff, compaction or a retry event.
  if (attemptError) {
    const recovery = yield* recoverModel(attemptError, context);
    if (recovery.action === "abort") return recovery;
    state = recovery.state;
    const continueFromPartial =
      process.env.CCR_RETRY_CONTINUE === "1" &&
      recovery.allowPartial &&
      toolCalls.length === 0 &&
      textBuffer.trim().length >= 1000 &&
      modelConfig.provider !== "anthropic";
    if (continueFromPartial) {
      state = { ...state, responsePrefix: state.responsePrefix + textBuffer };
      messages.push({ role: "assistant", content: textBuffer });
      messages.push({
        role: "user",
        synthetic: true,
        content: [
          {
            type: "text",
            text: "Your previous response was interrupted by a transient network error right after the text above. Continue EXACTLY from where you stopped — do not repeat text already written, do not restart the answer.",
          },
        ],
      });
      yield { type: "model_retry", continuation: textBuffer.length };
    } else {
      yield { type: "model_retry" };
    }

    return { action: "retry", state, modelConfig: recovery.modelConfig };
  }
  return {
    action: "proceed",
    state,
    responseSeconds: previousModelResponseSeconds,
    response: {
      toolCalls,
      textBuffer,
      thinkingBlocks,
      modelFinishReason,
      lastTurnOutput,
      streamEnded,
    },
  };
}
