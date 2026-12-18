import { withLoopBudget } from "./loop-budget.js";
import { withModelBudget } from "./model-budget.js";
// ============================================================
// Multi-Provider LLM Client Adapter
// ============================================================

// Provider SDKs are loaded lazily (pillar C, startup cost): each SDK is
// ~100 ESM files, and a session only ever needs ONE of them. `openai` is
// dynamic-imported inside openAICompatibleCaller's first invocation and
// @anthropic-ai/sdk likewise inside the anthropic branch of
// createModelCaller — type positions keep the type-only imports below.
import type OpenAI from "openai";
import { isCloudGateway, resolveGateway } from "./cloud-gateway.js";
import {
  getEffort,
  getEffortStrategy,
  modelSupportsReasoningEffort,
  openaiReasoningEffort,
  resolveModelOutputLimit,
} from "./effort.js";
import {
  IncompleteModelStreamError,
  isTransientConnectionError,
} from "./model-error-diagnostics.js";
import { DEFAULT_ANTHROPIC_MODEL, isOpenAIReasoningModel } from "./model-metadata.js";
import { prepareMultimodalMessages } from "./multimodal.js";
import { openCodeGoConversation, openCodeGoRequestOptions } from "./opencode-go.js";
import { modelToolResultText } from "./tools/truncation.js";
import type { Message, ModelCaller, ModelConfig, StreamEvent, Tool } from "./types.js";
import { createStallController } from "./utils/cancellation.js";

// --- Provider Default Configurations ---

// Default models refreshed 2026-09 (Top10 follow-up A11): the old defaults
// (gpt-4o / glm-4 / moonshot-v1-128k) were generations behind. Third-party
// defaults are best-effort — verify against the provider's current catalog if
// a default 404s; LLM_MODEL / provider profiles always override them.
const PROVIDER_CONFIGS: Record<string, { baseURL: string; defaultModel: string }> = {
  anthropic: {
    baseURL: "https://api.anthropic.com",
    defaultModel: DEFAULT_ANTHROPIC_MODEL,
  },
  openai: {
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-5",
  },
  deepseek: {
    baseURL: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
  },
  qwen: {
    baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
  },
  moonshot: {
    baseURL: "https://api.moonshot.cn/v1",
    defaultModel: "moonshot-v1-auto",
  },
  zhipu: {
    baseURL: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4-plus",
  },
  custom: {
    baseURL: "http://localhost:11434/v1",
    defaultModel: "llama3",
  },
};

/** Provider defaults shared with the model command. */
export const PROVIDER_DEFAULTS = PROVIDER_CONFIGS;

// --- Message Conversion (Internal → OpenAI) ---

function convertToOpenAIMessage(
  msg: Message,
  tools: Tool[],
): OpenAI.Chat.Completions.ChatCompletionMessageParam {
  switch (msg.role) {
    case "user":
      return {
        role: "user",
        content: msg.content.map((block) => {
          if (block.type === "text") {
            return { type: "text", text: block.text } as const;
          }
          if (block.type === "audio") {
            return {
              type: "input_audio",
              input_audio: {
                data: block.source.data,
                format: block.source.media_type === "audio/wav" ? "wav" : "mp3",
              },
            } as const;
          }
          if (block.type === "image") {
            // PDFs are rendered locally before conversion. Reject other
            // non-image MIME types rather than putting them in image_url.
            if (
              block.source.type === "base64" &&
              block.source.media_type &&
              !block.source.media_type.startsWith("image/")
            ) {
              throw new Error(
                `Unsupported image media type: ${block.source.media_type}. Read the document as text/images.`,
              );
            }
            const url =
              block.source.type === "base64"
                ? `data:${block.source.media_type};base64,${block.source.data}`
                : block.source.url;
            if (!url) throw new Error("Image URL is required.");
            return {
              type: "image_url",
              image_url: { url },
            } as const;
          }
          throw new Error(`Unknown content type: ${(block as { type: string }).type}`);
        }),
      };

    case "assistant":
      return {
        role: "assistant",
        content: msg.content,
        tool_calls: msg.tool_calls,
      };

    case "tool": {
      // P0-1 Fix: truncate tool result at API-call time, not in message history.
      // The full result is preserved in messages[] for session snapshot / resume.
      const apiContent = modelToolResultText(msg, tools);
      return {
        role: "tool",
        tool_call_id: msg.tool_call_id,
        content: apiContent,
      };
    }

    case "system":
      return {
        role: "system",
        content: msg.content,
      };
  }
}

// --- OpenAI-Compatible Streaming Caller ---

async function* openAICompatibleCaller(
  messages: Message[],
  tools: Tool[],
  systemPrompt: string,
  config: ModelConfig,
  abortSignal?: AbortSignal,
): AsyncGenerator<StreamEvent> {
  const { default: OpenAIClient } = await import("openai");
  const client = new OpenAIClient({
    apiKey: config.apiKey,
    baseURL:
      config.baseURL || PROVIDER_CONFIGS[config.provider]?.baseURL || "https://api.openai.com/v1",
    // The agent loop owns retry policy (error-recovery.ts). The SDK default
    // maxRetries:2 multiplied with the loop's budgets — worst case ~12
    // requests for one logical call on a sustained 429 (Top10 follow-up A4).
    maxRetries: 0,
  });

  const model = config.model || PROVIDER_CONFIGS[config.provider]?.defaultModel || "gpt-4o";
  const preparedMessages = await prepareMultimodalMessages(messages, config, abortSignal);

  const requestMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: systemPrompt },
    ...preparedMessages.map((m) => convertToOpenAIMessage(m, tools)),
  ];

  // Reasoning effort (/effort). Only reasoning-capable models accept
  // `reasoning_effort`; sending it to a plain chat model can 400 on strict
  // providers, so gate it behind a model-capability check. The same gate
  // suppresses `temperature` — reasoning models (DeepSeek R1, o1/o3, QwQ)
  // reject it, so we must omit it rather than default it.
  const isReasoningModel = modelSupportsReasoningEffort(config.provider, model);
  const reasoningEffort = isReasoningModel
    ? openaiReasoningEffort(getEffort(config.options))
    : undefined;
  const effort = getEffortStrategy(config.options);
  // OpenAI's own o-series / gpt-5 REJECT `max_tokens` (400) and require
  // `max_completion_tokens` (Top10 follow-up A12). Third-party
  // OpenAI-COMPATIBLE endpoints (DeepSeek/Qwen reasoners) still take
  // max_tokens, so the switch is gated on provider==="openai" — not on the
  // reasoning flag alone.
  const useMaxCompletionTokens = config.provider === "openai" && isOpenAIReasoningModel(model);
  const maxOutputTokens = resolveModelOutputLimit(
    model,
    getEffort(config.options),
    config.maxTokens,
  );

  // Compose the caller's AbortSignal (Ctrl+C / turn abort) with a STALL
  // timeout so a hung provider stream can't pin the loop indefinitely —
  // without killing a slow-but-progressing long turn (review follow-up #3,
  // same fix as the Anthropic path: the old wall-clock cap aborted 128K-output
  // generations at 5:00). The chunk loop rearms the timer per event. The
  // OpenAI SDK forwards `signal` to fetch, aborting the in-flight request.
  const STREAM_STALL_TIMEOUT_MS = 5 * 60 * 1000;
  const USAGE_TRAILER_TIMEOUT_MS = 2_000;
  const combined = createStallController(abortSignal, STREAM_STALL_TIMEOUT_MS);
  const combinedSignal = combined.signal;
  let finishReason: string | undefined;
  let incompleteToolInputBytes = 0;
  let usage: Extract<StreamEvent, { type: "done" }>["usage"] | undefined;

  try {
    const stream = await client.chat.completions.create(
      {
        model,
        messages: requestMessages,
        tools: tools.length > 0 ? formatToolsForOpenAI(tools) : undefined,
        tool_choice: tools.length > 0 ? "auto" : undefined,
        ...(useMaxCompletionTokens
          ? { max_completion_tokens: maxOutputTokens }
          : { max_tokens: maxOutputTokens }),
        temperature: isReasoningModel ? undefined : (config.temperature ?? effort.temperature),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        stream: true,
        // Ask the provider to emit a final usage chunk. Without this, streamed
        // responses carry no token counts and usage stays at zero — breaking
        // both the CLI token display and the auto-compaction threshold.
        stream_options: { include_usage: true },
      },
      { signal: combinedSignal, ...openCodeGoRequestOptions(config) },
    );

    // Parse streaming response
    const toolCallBuffers: Map<number, { id: string; name: string; arguments: string }> = new Map();

    let toolCallsEmitted = false;

    const emitToolCalls = function* (): Generator<StreamEvent> {
      if (toolCallsEmitted) return;
      toolCallsEmitted = true;
      for (const [, buf] of [...toolCallBuffers].sort(([a], [b]) => a - b)) {
        try {
          // Some gateways omit arguments for a completed zero-parameter call.
          // At the output limit the name alone can be the start of a call.
          const raw = buf.arguments.trim();
          if (!raw && finishReason === "length") continue;
          const input = raw === "" ? {} : JSON.parse(raw);
          if (
            finishReason === "length" &&
            (!input || typeof input !== "object" || Array.isArray(input))
          )
            continue;
          yield { type: "tool_use", id: buf.id, name: buf.name, input };
        } catch {
          // A truncated stream (finish_reason === "length") leaves tool-call
          // arguments incomplete. That is recoverable — drop the partial call and
          // let the loop continue from the accumulated text — not a fatal error.
          if (finishReason === "length") {
            incompleteToolInputBytes += Buffer.byteLength(buf.arguments);
            continue;
          }
          // Preserve malformed JSON for a paired error result; the next model
          // call can correct its arguments without losing the whole response.
          yield {
            type: "tool_use",
            id: buf.id,
            name: buf.name,
            input: {},
            rawArguments: buf.arguments,
          };
        }
      }
    };

    for await (const chunk of stream) {
      if (abortSignal?.aborted) break;
      if (!finishReason) combined.touch();
      // Usage may arrive with the terminal chunk or in its own trailer.
      // OpenAI's prompt_tokens includes cached tokens; the breakdown is additional.
      if (
        chunk.usage &&
        Number.isFinite(chunk.usage.prompt_tokens) &&
        chunk.usage.prompt_tokens >= 0 &&
        Number.isFinite(chunk.usage.completion_tokens) &&
        chunk.usage.completion_tokens >= 0
      ) {
        const details = chunk.usage as typeof chunk.usage & {
          prompt_cache_hit_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
        usage = {
          input_tokens: chunk.usage.prompt_tokens,
          output_tokens: chunk.usage.completion_tokens,
          cache_read_input_tokens:
            details.prompt_tokens_details?.cached_tokens ??
            details.prompt_cache_hit_tokens ??
            details.cache_read_input_tokens ??
            0,
          ...(details.cache_creation_input_tokens !== undefined && {
            cache_creation_input_tokens: details.cache_creation_input_tokens,
          }),
        };
      }
      if (finishReason) {
        if (usage) break;
        continue;
      }
      const delta = chunk.choices[0]?.delta;

      // Text delta
      if (delta?.content) {
        yield { type: "text_delta", delta: delta.content };
      }

      // Reasoning delta (DeepSeek/Qwen and other OpenAI-compatible reasoning
      // models stream their chain of thought as `reasoning_content`). It used
      // to be dropped entirely — reasoning was invisible in the UI and absent
      // from the transcript (Top10 follow-up A12). Map it onto the same
      // thinking event the Anthropic path emits. Not in the OpenAI SDK types.
      const reasoningDelta = (delta as { reasoning_content?: string } | undefined)
        ?.reasoning_content;
      if (reasoningDelta) {
        yield { type: "thinking", delta: reasoningDelta };
      }

      // Tool call delta
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          let buf = toolCallBuffers.get(tc.index);
          if (!buf) {
            buf = {
              id: tc.id || "",
              name: tc.function?.name || "",
              arguments: "",
            };
            toolCallBuffers.set(tc.index, buf);
          }
          if (tc.id) buf.id = tc.id;
          if (tc.function?.name) buf.name = tc.function.name;
          if (tc.function?.arguments) buf.arguments += tc.function.arguments;
        }
      }

      // Confirm tool calls at the finish boundary and allow a usage trailer.
      if (chunk.choices[0]?.finish_reason) {
        finishReason = chunk.choices[0].finish_reason;
        // Keep a fixed window for usage once output is confirmed. Empty chunks
        // from an open connection must not extend this wait.
        if (!usage) combined.touch(USAGE_TRAILER_TIMEOUT_MS);
        yield* emitToolCalls();
        if (usage) break;
      }
    }
  } catch (error) {
    if (abortSignal?.aborted) throw error;
    // A transport failure while waiting for optional usage does not undo an
    // acknowledged response. Before confirmation the loop must retry it.
    const stalled = combinedSignal.aborted;
    if (!finishReason && stalled) {
      const timeoutError = new Error("Request timed out");
      timeoutError.name = "TimeoutError";
      throw timeoutError;
    }
    if (!finishReason || (!stalled && !isTransientConnectionError(error))) throw error;
  } finally {
    combined.cleanup();
  }
  if (abortSignal?.aborted) {
    yield { type: "error", error: new Error("Aborted") };
    return;
  }
  if (!finishReason) throw new IncompleteModelStreamError("finish_reason");
  yield {
    type: "done",
    usage: usage ?? { input_tokens: 0, output_tokens: 0 },
    usageIncomplete: !usage || undefined,
    finish_reason: finishReason,
    ...(incompleteToolInputBytes > 0 && { incompleteToolInputBytes }),
  };
}

// --- Format Tools for OpenAI ---

function formatToolsForOpenAI(tools: Tool[]): OpenAI.Chat.Completions.ChatCompletionTool[] {
  return tools
    .filter((t) => t.isEnabled())
    .map((t) => ({
      type: "function" as const,
      function: {
        name: t.name,
        description: t.promptDescription,
        parameters: t.inputSchema,
      },
    }));
}

// --- Model Caller Factory ---

// Import the Anthropic SDK lazily, only when an Anthropic request is made.
const lazyAnthropic: ModelCaller = async function* (...args) {
  const { anthropicCaller } = await import("./anthropic-adapter.js");
  yield* anthropicCaller(...args);
};

export function createModelCaller(cfg: ModelConfig): ModelCaller {
  const adapter = cfg.provider === "anthropic" ? lazyAnthropic : openAICompatibleCaller;
  const call = withLoopBudget(withModelBudget(adapter));
  return (messages, tools, prompt, config, signal) => {
    // /model mutates the live config. Capture the endpoint and credentials
    // before any SDK imports or attachment processing can yield. Bind the
    // conversation before usage/budget wrappers copy anonymous configs.
    const request = { ...config };
    const id = openCodeGoConversation(config);
    if (id) request.getSessionId = () => id;
    return call(messages, tools, prompt, request, signal);
  };
}

// --- Error Detection Helpers ---

/**
 * Minimal structural view of provider/SDK errors for status/message probing.
 * Errors arrive as `unknown` from catch sites; only these two fields are read.
 */
type ApiErrorShape = { status?: number; message?: string } | null;

export function isRateLimitError(error: unknown): boolean {
  return (error as ApiErrorShape)?.status === 429;
}

// NOTE: context-length detection lives ONLY in error-recovery.ts
// (isContextLengthError, shared CONTEXT_LENGTH_RE covering both the OpenAI and
// Anthropic wordings). A duplicate copy here drifted out of sync and was
// dead code — removed under Top10 #3. Import it from error-recovery.js.

export function isAuthError(error: unknown): boolean {
  const status = (error as ApiErrorShape)?.status;
  return status === 401 || status === 403;
}

export function isProviderError(error: unknown): boolean {
  return ((error as ApiErrorShape)?.status ?? 0) >= 500;
}

// --- Provider Resolution ---

export function resolveProviderConfig(
  partial: Partial<ModelConfig> & { apiKey: string },
): ModelConfig {
  const provider = partial.provider || "openai";
  const defaults = PROVIDER_CONFIGS[provider] || PROVIDER_CONFIGS.custom;

  // Cloud gateway routing (11.3). When `options.gateway` names a managed
  // gateway, resolve its OpenAI-compatible base URL from region/project. An
  // explicit baseURL still wins so users can point at a private proxy.
  let baseURL = partial.baseURL || defaults.baseURL;
  let model = partial.model || defaults.defaultModel;
  const gateway = partial.options?.gateway as string | undefined;
  if (isCloudGateway(gateway)) {
    const resolved = resolveGateway(gateway, {
      region: partial.options?.gatewayRegion as string | undefined,
      project: partial.options?.gatewayProject as string | undefined,
      apiVersion: partial.options?.gatewayApiVersion as string | undefined,
    });
    if (!partial.baseURL) baseURL = resolved.baseURL;
    if (!partial.model) model = resolved.defaultModel;
  }

  return {
    provider,
    model,
    apiKey: partial.apiKey,
    ...(partial.getSessionId && { getSessionId: partial.getSessionId }),
    baseURL,
    maxTokens: partial.maxTokens,
    temperature: partial.temperature,
    options: partial.options,
  };
}

export { PROVIDER_CONFIGS };
