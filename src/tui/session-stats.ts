// ============================================================
// Session Stats — cumulative token usage + best-effort cost
// ============================================================
// The model caller reports each confirmed response. The CLI accumulates them
// here so /cost, /status, and /context can report session-wide totals that
// survive across turns (the per-turn counters in cli.ts reset each prompt).
//
// Cost is best-effort: pricing lives in the shared model-metadata table
// (single source of truth — the old local PRICING and CONTEXT_WINDOWS tables
// here were two of the three partial copies that drifted, e.g. Opus 4.6+
// priced at legacy $15/$75 and windowed at 200k instead of 1M). Unknown
// models report tokens only (cost = null) rather than guessing.
// ============================================================

import { estimateUsageCost, usageBreakdown } from "../model-cost.js";
import {
  type ModelPricing,
  modelCacheRates,
  modelContextWindow,
  modelPricing,
} from "../model-metadata.js";
import type { ModelConfig, ProviderUsage } from "../types.js";

// Re-exported for existing importers of the old local interface.
export type { ModelPricing };

/** Look up pricing for a model id, or null if unknown. */
export function lookupPricing(model: string): ModelPricing | null {
  return modelPricing(model);
}

/** Look up the context-window size for a model id, or null if unknown. */
export function lookupContextWindow(model: string): number | null {
  return modelContextWindow(model);
}

/**
 * Estimate cost in USD for a token count under a model's pricing.
 * Returns null when the model isn't in the table.
 */
export function estimateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number | null {
  return estimateUsageCost(
    { input_tokens: inputTokens, output_tokens: outputTokens },
    "anthropic",
    model,
  );
}

export class SessionStats {
  /** Cumulative traffic across calls, separate from the live context gauge. */
  promptTokens = 0;
  private generation = 0;
  private knownCost = 0;
  private legacy = new Map<string, ProviderUsage>();
  unpricedModel?: string;
  incomplete = false;
  regularCacheRate = false;

  inputTokens = 0;
  outputTokens = 0;
  /** Number of LLM round-trips (API calls that reported usage). */
  apiCalls = 0;
  /** Number of tool executions observed this session. */
  toolCalls = 0;
  /** Cumulative tokens served from the prompt cache (12.3). */
  cacheReadTokens = 0;
  /** Cumulative tokens written to the prompt cache (12.3). */
  cacheCreationTokens = 0;
  cacheWrite1h = 0;
  /** Not readonly: /resume swaps the live session and reset() restarts the clock. */
  startedAt = Date.now();

  /**
   * Zero every counter and restart the clock. Called when /resume swaps the
   * live session (review fix: "统计状态泄漏") — without it /cost and /status
   * kept accumulating the PREVIOUS session's tokens/cost into the new one.
   */
  reset(): void {
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.apiCalls = 0;
    this.toolCalls = 0;
    this.cacheReadTokens = 0;
    this.cacheCreationTokens = 0;
    this.promptTokens = 0;
    this.generation++;
    this.legacy.clear();
    this.knownCost = 0;
    this.unpricedModel = undefined;
    this.incomplete = false;
    this.regularCacheRate = false;
    this.cacheWrite1h = 0;
    this.startedAt = Date.now();
  }

  /**
   * Record one API call's token usage.
   *
   * `model` must be the model that actually served this call, so later model
   * switches cannot reprice its history. Legacy calls that omit it are priced
   * under the model passed to cost(). `provider` defaults to Anthropic's split
   * cache reporting for compatibility with existing cache-aware callers;
   * OpenAI-compatible callers should pass their provider explicitly.
   */
  addUsage(
    inputTokens: number,
    outputTokens: number,
    cache?: { read?: number; creation?: number; creation1h?: number },
    model?: string,
    provider = "anthropic",
  ): void {
    this.record(
      {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_input_tokens: cache?.read,
        cache_creation_input_tokens: cache?.creation,
        ...(cache?.creation1h !== undefined && {
          cache_creation: {
            ephemeral_1h_input_tokens: cache.creation1h,
            ephemeral_5m_input_tokens: (cache.creation ?? cache.creation1h) - cache.creation1h,
          },
        }),
      },
      provider,
      model,
    );
  }

  /** A detached worker cannot charge a different session after /resume. */
  observer(): NonNullable<ModelConfig["onModelUsage"]> {
    const generation = this.generation;
    return (...args) => {
      if (this.generation === generation) this.record(...args);
    };
  }

  record(
    usage: ProviderUsage,
    provider: string,
    model?: string,
    incomplete = false,
    costUsd?: number | null,
  ): void {
    this.apiCalls += 1;
    const split = usageBreakdown(usage, provider);
    this.incomplete ||= incomplete || !split.valid;
    if (!split.valid) return;
    this.inputTokens += usage.input_tokens;
    this.outputTokens += usage.output_tokens;
    this.promptTokens += split.prompt;
    this.cacheReadTokens += split.read;
    this.cacheCreationTokens += split.write;
    this.cacheWrite1h += split.write1h;
    if (model !== undefined) {
      const cost = costUsd === undefined ? estimateUsageCost(usage, provider, model) : costUsd;
      if (cost === null) this.unpricedModel ??= model;
      else this.knownCost += cost;
      if (split.read || split.write) {
        const rates = modelCacheRates(provider, model);
        this.regularCacheRate ||=
          (split.read > 0 && rates.read === 1) || (split.write > 0 && rates.write5m === 1);
      }
      return;
    }
    // Legacy callers only supply the model later, when cost() is queried.
    const previous = this.legacy.get(provider);
    this.legacy.set(provider, {
      input_tokens: (previous?.input_tokens ?? 0) + usage.input_tokens,
      output_tokens: (previous?.output_tokens ?? 0) + usage.output_tokens,
      cache_read_input_tokens: (previous?.cache_read_input_tokens ?? 0) + split.read,
      cache_creation_input_tokens: (previous?.cache_creation_input_tokens ?? 0) + split.write,
      cache_creation: {
        ephemeral_1h_input_tokens:
          (previous?.cache_creation?.ephemeral_1h_input_tokens ?? 0) + split.write1h,
        ephemeral_5m_input_tokens:
          (previous?.cache_creation?.ephemeral_5m_input_tokens ?? 0) + split.write5m,
      },
    });
  }

  /** Preserve the existing raw input/output fields for SDK clients. */
  get usage(): ProviderUsage {
    return {
      input_tokens: this.inputTokens,
      output_tokens: this.outputTokens,
      ...(this.cacheReadTokens && { cache_read_input_tokens: this.cacheReadTokens }),
      ...(this.cacheCreationTokens && {
        cache_creation_input_tokens: this.cacheCreationTokens,
        cache_creation: {
          ephemeral_1h_input_tokens: this.cacheWrite1h,
          ephemeral_5m_input_tokens: this.cacheCreationTokens - this.cacheWrite1h,
        },
      }),
    };
  }

  /**
   * Prompt-cache hit rate: cache reads / provider-normalized prompt tokens.
   * Anthropic cache reads and writes are outside input_tokens and both belong
   * in the denominator; OpenAI cached tokens are already inside input_tokens.
   * Returns null when there were no prompt tokens yet.
   */
  get cacheHitRate(): number | null {
    if (this.promptTokens === 0) return null;
    return this.cacheReadTokens / this.promptTokens;
  }

  /** Record that `n` tools executed (default 1). */
  addToolCalls(n = 1): void {
    this.toolCalls += n;
  }

  get totalTokens(): number {
    return this.promptTokens + this.outputTokens;
  }

  /**
   * Best-effort total session cost. `model` prices only legacy calls made
   * without one. Missing usage or pricing makes the total unknown.
   */
  cost(model: string): number | null {
    if (this.incomplete || this.unpricedModel !== undefined) return null;
    if (!this.apiCalls) return estimateCost(model, 0, 0);

    let total = this.knownCost;
    for (const [provider, usage] of this.legacy) {
      const cost = estimateUsageCost(usage, provider, model);
      if (cost === null) return null;
      total += cost;
    }
    return total;
  }

  /** Elapsed wall-clock since the session started, in ms. */
  get elapsedMs(): number {
    return Date.now() - this.startedAt;
  }
}

/** Format a USD amount with sensible precision for small numbers. */
export function formatUsd(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 1) return `$${usd.toFixed(8).replace(/0+$/, "").replace(/\.$/, "")}`;
  return `$${usd.toFixed(2)}`;
}

/** Format an elapsed duration (ms) as e.g. "1m 23s" or "12s". */
export function formatDuration(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}m ${sec}s` : `${sec}s`;
}
