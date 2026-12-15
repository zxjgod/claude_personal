import { expect, it } from "vitest";
import { type ModelBudget, withModelBudget } from "../model-budget.js";
import type { Message, ModelCaller, ModelConfig } from "../types.js";
import { makePdf } from "./fixtures/pdf.js";

it("reserves for rendered pages, reuses them on retry, and keeps original PDFs for model switches", async () => {
  const source = makePdf(5).toString("latin1").replaceAll("200 200", "800 800");
  const messages: Message[] = [
    {
      role: "user",
      content: [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: Buffer.from(source, "latin1").toString("base64"),
          },
        },
      ],
    },
  ];
  const budget = { limit: 0.01, spent: 0, reserved: 0 };
  const config: ModelConfig = {
    provider: "openai",
    model: "gpt-4o",
    apiKey: "test",
    maxTokens: 20,
    options: { ccrBudget: budget },
  };
  const calls: Message[][] = [];
  const caller: ModelCaller = async function* (sent) {
    calls.push(sent);
    yield { type: "done", usage: { input_tokens: 10, output_tokens: 1 }, finish_reason: "stop" };
  };
  const guarded = withModelBudget(caller);
  await expect(guarded(messages, [], "", config).next()).rejects.toThrow(/budget/);
  expect(calls).toHaveLength(0);
  expect(budget).toMatchObject({ spent: 0, reserved: 0 });
  for (const model of ["deepseek-chat", "gpt-4o", "gpt-4o"]) {
    if (model === "gpt-4o") budget.limit = 1;
    for await (const _event of guarded(messages, [], "", { ...config, model })) {
      /* drain */
    }
  }
  expect(JSON.stringify(calls[0])).toContain("Page 1 content");
  expect(JSON.stringify(calls[0])).not.toContain("image/png");
  expect(JSON.stringify(calls[1])).toContain("image/png");
  expect(calls[1][0]).toBe(calls[2][0]);
  expect(JSON.stringify(messages)).toContain("application/pdf");
  const cancelled = AbortSignal.abort(new Error("stopped before reservation"));
  await expect(guarded(messages, [], "", config, cancelled).next()).rejects.toThrow(/stopped/);
  expect(calls).toHaveLength(3);
  expect(budget.reserved).toBe(0);
}, 15_000);

it("reserves shared budget across concurrent callers and reconciles actual usage", async () => {
  const budget: ModelBudget = { limit: 0.005, spent: 0, reserved: 0 };
  const config = {
    provider: "openai" as const,
    model: "gpt-4o",
    apiKey: "unused",
    options: { ccrBudget: budget },
  };
  let release: () => void = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const caller: ModelCaller = async function* () {
    await wait;
    yield { type: "done", usage: { input_tokens: 10, output_tokens: 5 }, finish_reason: "stop" };
  };
  const guarded = withModelBudget(caller);
  const iterator = guarded([], [], "", config);
  const first = iterator.next();
  expect(budget.reserved).toBeGreaterThan(0);
  const second = guarded([], [], "", config);
  await expect(second.next()).rejects.toThrow("budget");
  release();
  await first;
  // The yielded usage event is charged; closing the generator releases the reservation.
  expect(budget.spent).toBeGreaterThan(0);
  await iterator.return(undefined);
  expect(budget.reserved).toBe(0);
});
it("does not charge an already-budgeted underlying caller twice", async () => {
  const budget: ModelBudget = { limit: 1, spent: 0, reserved: 0 };
  const caller: ModelCaller = async function* () {
    yield { type: "done", usage: { input_tokens: 10, output_tokens: 5 }, finish_reason: "stop" };
  };
  for await (const _event of withModelBudget(withModelBudget(caller))([], [], "", {
    provider: "openai",
    model: "gpt-4o",
    apiKey: "unused",
    options: { ccrBudget: budget },
  })) {
    /* drain */
  }
  expect(budget.reserved).toBe(0);
  expect(budget.spent).toBeLessThan(0.001);
});

it("charges the reservation for a completed response with unreported usage", async () => {
  const budget: ModelBudget = { limit: 1, spent: 0, reserved: 0 };
  let reservation = 0;
  const caller: ModelCaller = async function* () {
    reservation = budget.reserved;
    yield {
      type: "done",
      usage: { input_tokens: 0, output_tokens: 0 },
      usageIncomplete: true,
      finish_reason: "stop",
    };
  };
  for await (const _event of withModelBudget(caller)([], [], "", {
    provider: "openai",
    model: "gpt-4o",
    apiKey: "unused",
    options: { ccrBudget: budget },
  })) {
    /* drain */
  }
  expect(reservation).toBeGreaterThan(0);
  expect(budget.spent).toBe(reservation);
  expect(budget.reserved).toBe(0);
});
