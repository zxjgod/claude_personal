import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { parseCliArgs } from "../cli-args.js";
import { costCommand } from "../commands/cost.js";
import { runHeadless } from "../headless.js";
import { withLoopBudget } from "../loop-budget.js";
import { withModelBudget } from "../model-budget.js";
import { estimateUsageCost, usageBreakdown } from "../model-cost.js";
import { addSubagentUsage } from "../token-estimator.js";
import { SessionStats } from "../tui/session-stats.js";
import type { ModelCaller, ProviderUsage } from "../types.js";

const model = "claude-sonnet-4-6";
const config = { provider: "anthropic" as const, model, apiKey: "test" };
const usage: ProviderUsage = {
  input_tokens: 1,
  output_tokens: 10,
  cache_creation_input_tokens: 10_000,
};
const worker = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unreported: 0 };
const caller: ModelCaller = async function* () {
  yield { type: "text_delta", delta: "ok" };
  yield { type: "done", finish_reason: "stop", usage };
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = 0;
});

it("charges writes exactly once in nested guards, /cost and worker snapshots", async () => {
  vi.stubEnv("CCR_CACHE_TTL_1H", "0");
  const stats = new SessionStats();
  const budget = { limit: 1, spent: 0, reserved: 0 };
  const callModel = withLoopBudget(withModelBudget(withLoopBudget(withModelBudget(caller))));
  for await (const _event of callModel([], [], "", {
    ...config,
    options: { ccrBudget: budget },
    onModelUsage: stats.observer(),
  })) {
    /* drain */
  }
  expect(budget.reserved).toBe(0);
  expect(budget.spent).toBeCloseTo(0.037653, 10);
  expect(stats.apiCalls).toBe(1);
  expect(stats.totalTokens).toBe(10_011);
  expect(stats.cost("other-model")).toBe(budget.spent);
  const first = addSubagentUsage(worker, config.provider, usage, model);
  expect(first).toMatchObject({
    input: 10_001,
    output: 10,
    cacheWrite: 10_000,
    costUsd: budget.spent,
  });
  expect(addSubagentUsage(first, "anthropic", undefined, model).costUsd).toBeUndefined();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await costCommand.run("", {
    stats,
    modelConfig: config,
    callModel,
    messages: [],
    workspaceRoot: process.cwd(),
    sessionId: "cost",
  });
  const output = log.mock.calls.flat().join("\n");
  expect(output).toContain("$0.037653");
  expect(output).toContain("Uncached:");
  expect(output).toContain("cumulative traffic");
});

it.each([
  false,
  true,
])("reports per-input traffic and cumulative cost with a budget=%s", async (budgeted) => {
  vi.stubEnv("CCR_CACHE_TTL_1H", "0");
  const frames: string[] = [];
  await runHeadless({
    args: parseCliArgs([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      ...(budgeted ? ["--max-budget-usd", "1"] : []),
    ]),
    input: Readable.from(
      ["first", "next"].map((content) => `${JSON.stringify({ type: "user", content })}\n`),
    ),
    emit: (value) => frames.push(value),
    config: { ...config },
    context: { sessionId: "test-cost", workspaceRoot: process.cwd(), permissionMode: "default" },
    messages: [],
    tools: [],
    callModel: withLoopBudget(withModelBudget(caller)),
    systemPrompt: "",
    save: async () => {},
  });
  const results = frames.map((line) => JSON.parse(line)).filter((frame) => frame.type === "result");
  expect(results).toHaveLength(2);
  for (const [i, result] of results.entries()) {
    expect(result).toMatchObject({ usage, prompt_tokens: 10_001, is_error: false });
    expect(result.total_cost_usd).toBeCloseTo(0.037653 * (i + 1), 10);
    if (budgeted) expect(result.budget_remaining_usd).toBeCloseTo(1 - result.total_cost_usd, 10);
  }
});

it("uses the observed TTL mix first and only applies the default to unspecified writes", () => {
  vi.stubEnv("CCR_CACHE_TTL_1H", "1");
  expect(estimateUsageCost(usage, "anthropic", model)).toBeCloseTo(0.060153, 10);
  const mixed = {
    ...usage,
    cache_read_input_tokens: 500,
    cache_creation: { ephemeral_1h_input_tokens: 2_000, ephemeral_5m_input_tokens: 8_000 },
  };
  const cost = (3 + 150 + 500 * 0.3 + 2_000 * 6 + 8_000 * 3.75) / 1e6;
  expect(estimateUsageCost(mixed, "anthropic", model)).toBeCloseTo(cost, 10);
  const stats = new SessionStats();
  stats.record(mixed, "anthropic", model);
  vi.stubEnv("CCR_CACHE_TTL_1H", "0");
  expect(stats.cost(model)).toBeCloseTo(cost, 10);
  expect(stats.usage).toEqual(mixed);
});

it("discounts inclusive OpenAI cache hits only once and marks regular-rate gateway estimates", () => {
  const report = { input_tokens: 100, output_tokens: 2, cache_read_input_tokens: 60 };
  expect(usageBreakdown(report, "openai")).toMatchObject({ prompt: 100, plain: 40, read: 60 });
  expect(estimateUsageCost(report, "openai", "gpt-4o")).toBeCloseTo(0.000195, 10);
  expect(estimateUsageCost(report, "openai", "gpt-4.1-mini")).toBeCloseTo(0.0000252, 10);
  expect(estimateUsageCost(report, "openai", "gpt-4.1-nano")).toBeCloseTo(0.0000063, 10);
  const stats = new SessionStats();
  stats.record(report, "custom", "gpt-4o");
  expect(stats.regularCacheRate).toBe(true);
  expect(stats.cost("other")).toBeCloseTo(0.00027, 10);
  stats.record(report, "custom", "unpriced");
  expect(stats.cost("gpt-4o")).toBeNull();
});

it("rejects inconsistent reports without poisoning later reservations or sessions", () => {
  const stats = new SessionStats();
  const observe = stats.observer();
  observe({ ...usage, cache_read_input_tokens: Number.NaN }, "anthropic", model);
  expect(stats.cost(model)).toBeNull();
  expect(stats.totalTokens).toBe(0);
  expect(estimateUsageCost(usage, "openai", "gpt-4o")).toBeNull();
  stats.reset();
  observe(usage, "anthropic", model);
  expect(stats.apiCalls).toBe(0);
  expect(stats.cost(model)).toBe(0);
});
