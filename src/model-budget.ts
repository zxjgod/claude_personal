import { estimateUsageCost, reservedInputPrice } from "./model-cost.js";
import { modelPricing } from "./model-metadata.js";
import { prepareMultimodalMessages } from "./multimodal.js";
import { estimateTokens } from "./token-estimator.js";
import type { Message, ModelCaller, ModelConfig, Tool } from "./types.js";
export interface ModelBudget {
  limit: number;
  spent: number;
  reserved: number;
}
export function configBudget(config: ModelConfig): ModelBudget | undefined {
  const budget = config.options?.ccrBudget as ModelBudget | undefined;
  return budget && Number.isFinite(budget.limit) ? budget : undefined;
}
/** Both budget guards reserve against the same prepared payload. Include
 * tool names/descriptions, message framing and headroom for tokenization. */
export function estimateBudgetInput(messages: Message[], tools: Tool[], prompt: string) {
  const schemas = tools.map(({ name, promptDescription, inputSchema }) => ({
    name,
    description: promptDescription,
    input_schema: inputSchema,
  }));
  return (
    64 +
    Math.ceil(
      (estimateTokens(messages) + (prompt.length + JSON.stringify(schemas).length) / 2) * 1.25,
    )
  );
}
/** Shared reservation state prevents concurrent workers from each spending the entire remainder. */
export function withModelBudget(caller: ModelCaller): ModelCaller {
  return async function* (messages, tools, prompt, config, signal) {
    const budget = configBudget(config);
    if (!budget || config.options?.ccrBudgetHandled) {
      yield* caller(messages, tools, prompt, config, signal);
      return;
    }
    const pricing = modelPricing(config.model);
    if (!pricing) throw new Error("Budget enforcement requires known pricing for this model");
    if (messages.length) messages = await prepareMultimodalMessages(messages, config, signal);
    signal?.throwIfAborted();
    const inputTokens = estimateBudgetInput(messages, tools, prompt);
    const inputPrice = reservedInputPrice(config.provider, config.model, pricing);
    const remaining = budget.limit - budget.spent - budget.reserved;
    // A non-finite remaining means the accumulator was poisoned by an earlier
    // invalid usage report — fail closed instead of letting NaN comparisons
    // silently disable the budget for every subsequent request.
    if (!Number.isFinite(remaining))
      throw new Error("Budget accounting is corrupted (non-finite spent/reserved)");
    const outputPrice = pricing.output > 0 ? pricing.output : 0;
    const maxOutput =
      outputPrice > 0
        ? Math.min(
            config.maxTokens ?? 4096,
            Math.floor((remaining * 1e6 - inputTokens * inputPrice) / outputPrice),
          )
        : (config.maxTokens ?? 4096);
    if (!Number.isFinite(maxOutput) || maxOutput < 1)
      throw new Error("Remaining budget cannot cover this request");
    const reservation = (inputTokens * inputPrice + maxOutput * pricing.output) / 1e6;
    budget.reserved += reservation;
    const limited = {
      ...config,
      maxTokens: maxOutput,
      options: { ...config.options, ccrBudgetHandled: true },
    };
    let usageReported = false;
    try {
      for await (const event of caller(messages, tools, prompt, limited, signal)) {
        if (event.type === "done" && !usageReported) {
          usageReported = true;
          const cost = event.usageIncomplete
            ? null
            : estimateUsageCost(event.usage, limited.provider, limited.model, pricing);
          budget.spent += cost ?? reservation;
        }
        yield event;
      }
    } finally {
      if (!usageReported) budget.spent += reservation;
      budget.reserved = Math.max(0, budget.reserved - reservation);
    }
  };
}
