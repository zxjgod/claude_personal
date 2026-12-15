import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withLoopBudget } from "../loop-budget.js";
import { withLoopExecution } from "../loop-execution-context.js";
import {
  beginLoopRound,
  type LoopScope,
  resetLoopsForTests,
  startLoop,
  stopLoop,
  takeDueLoop,
} from "../loop-runtime.js";
import { defaultLoopConfig } from "../loop-settings.js";
import { SessionStats } from "../tui/session-stats.js";
import type { ModelCaller, ModelConfig } from "../types.js";

let scope: LoopScope;
beforeEach(() => {
  scope = { workspaceRoot: mkdtempSync(join(tmpdir(), "ccr-loop-budget-")), sessionId: "budget" };
  resetLoopsForTests();
});
afterEach(() => {
  resetLoopsForTests();
  rmSync(scope.workspaceRoot, { recursive: true, force: true });
});
const config: ModelConfig = {
  provider: "openai",
  model: "unknown-model",
  apiKey: "test",
  maxTokens: 100,
};
const caller: ModelCaller = async function* () {
  yield { type: "done", usage: { input_tokens: 10, output_tokens: 5 }, finish_reason: "stop" };
};
function prepare(partial = {}) {
  const record = startLoop(scope, "Work", { ...defaultLoopConfig(), ...partial });
  const controller = new AbortController();
  const ticket = beginLoopRound(scope, takeDueLoop(scope) ?? "", controller);
  if (!ticket) throw new Error("Missing ticket");
  return { record, ticket, controller };
}

describe("shared loop budgets", () => {
  it("uses full prompt traffic for tokens, split cache rates for USD, and charges once", async () => {
    const { record, ticket } = prepare({ usdBudget: 1 });
    const stats = new SessionStats();
    const measured: ModelCaller = async function* () {
      yield {
        type: "done",
        finish_reason: "stop",
        usage: {
          input_tokens: 1,
          output_tokens: 10,
          cache_creation_input_tokens: 10_000,
          cache_creation: { ephemeral_5m_input_tokens: 10_000 },
        },
      };
    };
    const guarded = withLoopBudget(withLoopBudget(measured));
    for await (const _event of guarded([], [], "", {
      ...config,
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      options: { ccrLoopExecution: ticket },
      onModelUsage: stats.observer(),
    })) {
      /* drain */
    }
    expect(record.inputTokens).toBe(10_001);
    expect(record.outputTokens).toBe(10);
    expect(record.estimatedUsd).toBeCloseTo(0.037653, 10);
    expect(stats.cost(config.model)).toBe(record.estimatedUsd);
    expect(record.reservedTokens).toBe(0);
    expect(record.reservedUsd).toBe(0);
  });
  it("reserves a shared token pool for concurrent model requests", async () => {
    const { record, ticket } = prepare({ tokenBudget: 160 });
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: ModelCaller = async function* () {
      await waiting;
      yield { type: "done", usage: { input_tokens: 10, output_tokens: 5 }, finish_reason: "stop" };
    };
    const guarded = withLoopBudget(slow);
    const callConfig = { ...config, options: { ccrLoopExecution: ticket } };
    const first = guarded([], [], "", callConfig);
    const pending = first.next();
    expect(record.reservedTokens).toBe(160);
    const second = guarded([], [], "", callConfig);
    await expect(second.next()).rejects.toThrow("Loop budget");
    release();
    await pending;
    await first.return(undefined);
    expect(record.reservedTokens).toBe(0);
  });
  it("accounts descendant callers exactly once and releases reservations", async () => {
    const { record, ticket } = prepare();
    await withLoopExecution(ticket, async () => {
      for await (const _event of withLoopBudget(withLoopBudget(caller))([], [], "test", config)) {
      }
    });
    expect(record.inputTokens).toBe(10);
    expect(record.outputTokens).toBe(5);
    expect(record.reservedTokens).toBe(0);
    expect(record.costKnown).toBe(false);
  });
  it("refuses requests that exceed the remaining token budget", async () => {
    const { ticket } = prepare({ tokenBudget: 1 });
    const actual = vi.fn(caller);
    await expect(
      withLoopExecution(ticket, async () => {
        for await (const _event of withLoopBudget(actual)([], [], "large prompt", config)) {
        }
      }),
    ).rejects.toThrow("Loop budget:");
    expect(actual).not.toHaveBeenCalled();
  });
  it("requires prices before enforcing a USD budget on an unknown model", async () => {
    const { ticket } = prepare({ usdBudget: 1 });
    await expect(
      withLoopExecution(ticket, async () => {
        for await (const _event of withLoopBudget(caller)([], [], "test", config)) {
        }
      }),
    ).rejects.toThrow("requires model prices");
  });
  it("supports explicit third-party prices and accumulates estimated cost", async () => {
    const { record, ticket } = prepare({ usdBudget: 1, inputPrice: 2, outputPrice: 4 });
    const stats = new SessionStats();
    await withLoopExecution(ticket, async () => {
      for await (const _event of withLoopBudget(caller)([], [], "test", {
        ...config,
        onModelUsage: stats.observer(),
      })) {
      }
    });
    expect(record.estimatedUsd).toBeCloseTo(0.00004, 10);
    expect(stats.cost(config.model)).toBe(record.estimatedUsd);
  });
  it("rejects stale calls after stopping without making another API request", async () => {
    const { ticket } = prepare();
    stopLoop(scope);
    const actual = vi.fn(caller);
    await expect(
      withLoopExecution(ticket, async () => {
        for await (const _event of withLoopBudget(actual)([], [], "", config)) {
        }
      }),
    ).rejects.toThrow("no longer active");
    expect(actual).not.toHaveBeenCalled();
  });
  it("releases reservation without charging full maxTokens when a call fails before output (F4)", async () => {
    const { record, ticket } = prepare({ usdBudget: 1, inputPrice: 2, outputPrice: 4 });
    // biome-ignore lint/correctness/useYield: must throw before producing any event to exercise the pre-output failure path
    const failingCaller: ModelCaller = async function* () {
      throw new Error("HTTP 429 rate limited");
    };
    await expect(
      withLoopExecution(ticket, async () => {
        for await (const _event of withLoopBudget(failingCaller)([], [], "test", config)) {
        }
      }),
    ).rejects.toThrow("429");
    expect(record.reservedTokens).toBe(0);
    expect(record.reservedUsd).toBe(0);
    expect(record.inputTokens).toBe(0);
    expect(record.outputTokens).toBe(0);
    expect(record.estimatedUsd).toBe(0);
  });
});
