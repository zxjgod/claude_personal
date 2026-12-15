import { type ModelPricing, modelCacheRates, modelPricing } from "./model-metadata.js";
import type { ModelCaller, ProviderUsage } from "./types.js";

/** A provider's prompt token count, split into disjoint billable categories.
 * A TTL breakdown takes precedence over the requested default. */
export function usageBreakdown(usage: ProviderUsage, provider: string) {
  const read = usage.cache_read_input_tokens ?? 0;
  const short = usage.cache_creation?.ephemeral_5m_input_tokens ?? 0;
  const long = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? short + long;
  const write1h = long + (process.env.CCR_CACHE_TTL_1H === "1" ? write - short - long : 0);
  const write5m = write - write1h;
  const plain = provider === "anthropic" ? usage.input_tokens : usage.input_tokens - read - write;
  const prompt = plain + read + write;
  const valid = [
    usage.input_tokens,
    plain,
    read,
    short,
    long,
    write,
    write - short - long,
    prompt,
    usage.output_tokens,
  ].every((value) => Number.isSafeInteger(value) && value >= 0);
  return { plain, read, write, write5m, write1h, prompt, valid };
}

/** Local estimate in USD. Callers enforcing a limit must retain their
 * reservation for missing or malformed reports. */
export function estimateUsageCost(
  usage: ProviderUsage,
  provider: string,
  model: string,
  prices: ModelPricing | null = modelPricing(model),
): number | null {
  if (!prices) return null;
  const { plain, read, write5m, write1h, valid } = usageBreakdown(usage, provider);
  if (!valid) return null;
  const rates = modelCacheRates(provider, model);
  const weighted = plain + read * rates.read + write5m * rates.write5m + write1h * rates.write1h;
  const usd = (weighted * prices.input + usage.output_tokens * prices.output) / 1e6;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/** Assume a cold prefix for reservations, including extended cache writes. */
export function reservedInputPrice(provider: string, model: string, prices: ModelPricing) {
  const rates = modelCacheRates(provider, model);
  return prices.input * (process.env.CCR_CACHE_TTL_1H === "1" ? rates.write1h : rates.write5m);
}

/** Observe confirmed calls, including compaction and delegated work. Strip
 * the observer from the inner config so a nested adapter cannot count twice. */
export function withModelUsage(caller: ModelCaller): ModelCaller {
  return async function* (messages, tools, prompt, config, signal) {
    if (!config.onModelUsage) {
      yield* caller(messages, tools, prompt, config, signal);
      return;
    }
    const { onModelUsage, ...request } = config;
    const { model, provider } = request;
    for await (const event of caller(messages, tools, prompt, request, signal)) {
      if (event.type === "done")
        onModelUsage(event.usage, provider, model, event.usageIncomplete, event.costUsd);
      yield event;
    }
  };
}
