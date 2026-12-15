import assert from "node:assert/strict";
import test from "node:test";
import "tsx/esm";
import { evaluationUsage } from "./evaluation-usage.mjs";
import {
  evaluateReviews,
  reviewCases,
  reviewOptions,
  reviewPlan,
  scoreReview,
} from "./review-evaluate.mjs";

const first = {
  calls: 1,
  unreported: 0,
  input: 100,
  output: 5,
  cacheRead: 60,
  cacheWrite: 10,
  costUsd: 0.01,
};
const second = { ...first, calls: 2, input: 120, output: 10, costUsd: 0.03 };

test("handoff usage counts cumulative reports once, including final and resumed runs", () => {
  const events = [
    { agentId: "one", phase: "started" },
    { agentId: "one", phase: "progress", usage: first },
    { agentId: "two", phase: "started" },
    { agentId: "one", phase: "progress", usage: second },
    { agentId: "two", phase: "done", usage: first },
    { agentId: "one", phase: "progress" },
    { agentId: "one", phase: "done", usage: second },
    { agentId: "one", phase: "started", resumed: true },
    { agentId: "one", phase: "done", usage: first },
  ];
  const combined = evaluationUsage(events, { metadata: { agentId: "one", usage: first } });
  assert.deepEqual(combined.usage, {
    calls: 4,
    unreported: 0,
    input_tokens: 320,
    output_tokens: 20,
    cache_read_input_tokens: 180,
    cache_creation_input_tokens: 30,
    missing_invocations: 0,
  });
  assert.equal(combined.cost_usd, 0.05);
});

test("missing counters, incomplete usage and unavailable rates never become zero dollars", () => {
  assert.deepEqual(evaluationUsage([]), { usage: null, cost_usd: null });
  for (const usage of [undefined, { ...first, unreported: 1 }, { ...first, costUsd: undefined }]) {
    const combined = evaluationUsage([
      { agentId: "1", usage: first },
      { agentId: "2", usage },
    ]);
    assert.equal(combined.cost_usd, null);
    assert.equal(combined.usage.input_tokens, usage ? 200 : 100);
  }
  assert.equal(evaluationUsage([{ usage: { ...first, costUsd: 0 } }]).cost_usd, 0);
});

test("offline review uses fixed samples with the same comparison hash and fewer repeated blocks", async () => {
  const report = await evaluateReviews(reviewOptions([]));
  assert.equal(report.mode, "offline-replay");
  assert.equal(report.total, 9);
  assert.equal(report.passed, 9);
  for (const sample of reviewCases()) {
    const [single, full, scoped] = report.cases.filter((c) => c.name === sample.name);
    assert.equal(single.input_hash, full.input_hash);
    assert.equal(full.input_hash, scoped.input_hash);
    assert.equal(single.model_calls, 0);
    assert.equal(single.usage, null);
    assert.equal(single.cost_usd, null);
    assert.equal(single.estimated_repeated_input_tokens, 0);
    assert(full.estimated_repeated_input_tokens > scoped.estimated_repeated_input_tokens);
    assert.equal(full.duplicate_findings, single.confirmed.length);
    assert.equal(scoped.duplicate_findings, 0);
  }
  const jobs = reviewPlan(reviewCases()[2], "scoped");
  assert.match(JSON.stringify(jobs[0]), /image\/png/);
  assert.doesNotMatch(JSON.stringify(jobs[0]), /Archive note/);
  assert.doesNotMatch(JSON.stringify(jobs[1]), /image\/png/);
  assert(jobs[1].messages.length > 50);
});

test("requires exact observed evidence, counts false reports and records the earliest valid result", () => {
  const sample = reviewCases()[1];
  const ids = ["B1", "B2", "B3", "B4"];
  const scored = scoreReview(sample, [
    { ids, elapsed_ms: 20, findings: [{ id: "B1", actual: 100000 }] },
    { ids, elapsed_ms: 9, findings: [{ id: "B1", actual: 100000 }] },
    {
      ids,
      elapsed_ms: 1,
      findings: [
        { id: "B2", actual: 10 },
        { id: "B3", actual: 6 },
      ],
    },
  ]);
  assert.deepEqual(scored, {
    confirmed: ["B1"],
    false_positives: ["B2", "B3"],
    missed: ["B3"],
    first_valid_ms: 9,
    duplicate_findings: 1,
  });
});

test("rejects unknown flags and a request limit below the whole comparison before dispatch", async () => {
  for (const arg of ["--live=true", "--repeat=0", "--repeat=4", "--file=private", "--max-calls=46"])
    assert.throws(() => reviewOptions([arg]));
  const options = reviewOptions(["--repeat=2", "--max-calls=29"]);
  await assert.rejects(evaluateReviews({ ...options, live: true }, {}), /30 requests/);
});

test("simulated provider calls are tool-free and preserve measured usage while redacting failed responses", async () => {
  const marker = "a-secret-that-must-not-appear";
  let calls = 0;
  const config = {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    apiKey: marker,
    options: { supportsImages: true },
  };
  const caller = async function* (messages, tools, system, _cfg, signal) {
    calls++;
    assert(signal instanceof AbortSignal);
    assert.deepEqual(tools, []);
    const payload = JSON.stringify([messages, system]);
    assert(!payload.includes(marker));
    assert(!payload.includes(JSON.stringify(process.cwd()).slice(1, -1)));
    if (calls === 1) throw new Error(marker);
    yield { type: "text_delta", delta: calls === 2 ? marker : '{"findings":[]}' };
    yield {
      type: "done",
      finish_reason: "end_turn",
      usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 },
    };
  };
  const original = process.env.LLM_SUPPORTS_IMAGES;
  try {
    delete process.env.LLM_SUPPORTS_IMAGES;
    const report = await evaluateReviews({ ...reviewOptions([]), live: true }, { config, caller });
    assert.equal(calls, 15);
    assert(!JSON.stringify(report).includes(marker));
    assert.deepEqual(report.cases[0].errors, ["provider-error"]);
    assert.equal(report.cases[0].cost_usd, null);
    assert.deepEqual(report.cases[1].errors, ["invalid-json"]);
    assert.equal(report.cases[1].usage.input_tokens, 24);
    assert.equal(report.cases[1].usage.output_tokens, 10);
    assert(report.cases[1].cost_usd > 0);
    assert.equal(report.passed, 0);
  } finally {
    if (original === undefined) delete process.env.LLM_SUPPORTS_IMAGES;
    else process.env.LLM_SUPPORTS_IMAGES = original;
  }
});
