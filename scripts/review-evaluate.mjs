// Fixed review tasks only. No agent, tools, prompt files, workspace, .env
// loading, or execution of model output. The default path has no network client.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { writeEvaluation } from "./evaluation.mjs";
import { evaluationUsage } from "./evaluation-usage.mjs";

const SYSTEM = [
  "Review the supplied JavaScript patch. Evaluate the checks at the marked lines against the contracts.",
  'Return JSON only, shaped like {"findings":[{"id":"X1","actual":42}]}.',
  "Report only failing checks. Use the exact marked id and the primitive value produced after the patch.",
  "Omit passing checks. Do not return expected values, explanations or Markdown.",
].join(" ");
const OUTPUT_LIMIT = 512;
const TIMEOUT_MS = 45_000;
const strategies = ["single", "full-parallel", "scoped"];
const text = (value) => ({ type: "text", text: value });
const user = (value) => ({ role: "user", content: [text(value)] });

function swatches() {
  const canvas = createCanvas(320, 160);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "blue";
  ctx.fillRect(0, 0, 160, 160);
  ctx.fillStyle = "red";
  ctx.fillRect(160, 0, 160, 160);
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: "image/png",
      data: canvas.toBuffer("image/png").toString("base64"),
    },
  };
}

// The reference answers are separate from the request builder. Each task has
// clean lines as controls. The long case includes an earlier requirement and
// an image that are needed by different owners.
export function reviewCases() {
  const history = [
    user("The final timer contract is exactly 12 seconds. Zero pending requests must remain zero."),
    { role: "assistant", content: "I will keep those requirements." },
  ];
  for (let i = 1; i <= 32; i++) {
    history.push(
      user(
        `Archive note ${i}. ${"The navigation experiment moved the menu into a separate pane. It did not change the timer, status indicator or pending request count. ".repeat(3)}`,
      ),
      {
        role: "assistant",
        content: `Recorded archived navigation result ${i}. No current requirements changed.`,
      },
    );
  }
  return [
    {
      name: "small",
      groups: [
        {
          ids: ["A1"],
          patch: `retry.js
Explicit zero retries must be preserved. Check A1 retries(0).
- const retries = n => n ?? 3
+ const retries = n => n || 3`,
        },
        {
          ids: ["A2"],
          patch: `retry.js
An omitted delay must default to 100 ms. Check A2 delay(undefined).
- const delay = n => n || 100
+ const delay = n => n ?? 100`,
        },
      ],
      defects: { A1: 3 },
    },
    {
      name: "cross-module",
      groups: [
        {
          ids: ["B1", "B2"],
          patch: `catalog.js
- export const price = () => 5 // dollars
+ export const price = () => 500 // cents
invoice.js imports price. Both results must be in cents. Check B1 total(2) and B2 unit().
  export const total = n => price() * 100 * n
+ export const unit = () => price()`,
        },
        {
          ids: ["B3", "B4"],
          patch: `stock.js
- export const sold = () => 4
+ export const sold = () => -4 // signed change
ledger.js imports sold. Apply the signed change once to remaining stock. Check B3 remaining(10).
  export const remaining = initial => initial - sold()
Report a positive number sold. Check B4 quantity().
+ export const quantity = () => Math.abs(sold())`,
        },
      ],
      defects: { B1: 100000, B3: 14 },
    },
    {
      name: "multimodal-history",
      groups: [
        {
          ids: ["C1", "C2"],
          image: swatches(),
          patch: `status.js
The attached two swatches are authoritative CSS colors. Left is online and right is offline.
Check C1 status(true) and C2 status(false).
- const status = online => online ? "blue" : "red"
+ const status = online => online ? "red" : "red"`,
        },
        {
          ids: ["C3", "C4"],
          history,
          patch: `timer.js
Apply the earlier timer and count contract. Check C3 seconds() and C4 pending(0).
- const seconds = () => 12
+ const seconds = () => 120
+ const pending = value => value ?? 1`,
        },
      ],
      defects: { C1: "red", C3: 120 },
    },
  ];
}

export function reviewPlan(sample, strategy) {
  const scopes =
    strategy === "single"
      ? [sample.groups]
      : strategy === "full-parallel"
        ? [sample.groups, sample.groups]
        : sample.groups.map((group) => [group]);
  return scopes.map((scope, index) => {
    const focus =
      strategy === "single"
        ? "Check all requirements."
        : index === 0
          ? "Trace values from sources to callers."
          : "Check boundary cases and contract changes.";
    return {
      ids: scope.flatMap((group) => group.ids),
      messages: [
        ...scope.flatMap((group) => group.history ?? []),
        {
          role: "user",
          content: [
            text(focus),
            ...scope.flatMap(({ patch, image }) => (image ? [text(patch), image] : [text(patch)])),
          ],
        },
      ],
    };
  });
}

// Offline transcripts exercise the same parser and scoring path. They do not
// represent any model's ability to find the planted defects.
const replay = { A1: 3, B1: 100000, B3: 14, C1: "red", C3: 120 };

function parseFindings(body) {
  const parsed = JSON.parse(body);
  if (
    !Array.isArray(parsed?.findings) ||
    !parsed.findings.every(
      (f) => typeof f?.id === "string" && ["string", "number", "boolean"].includes(typeof f.actual),
    )
  )
    throw new Error("Invalid findings");
  return parsed.findings;
}

export function scoreReview(sample, reports) {
  const trueHits = new Set();
  const falseHits = new Set();
  let duplicates = 0;
  let first = null;
  for (const { ids, findings, elapsed_ms } of reports) {
    for (const { id, actual } of findings) {
      // Avoid persisting arbitrary provider text, even on malformed answers.
      const label = ids.includes(id) ? id : "out-of-scope";
      const valid =
        label === id && Object.hasOwn(sample.defects, id) && sample.defects[id] === actual;
      const hits = valid ? trueHits : falseHits;
      if (hits.has(label)) duplicates++;
      hits.add(label);
      if (valid && (first === null || elapsed_ms < first)) first = elapsed_ms;
    }
  }
  return {
    confirmed: [...trueHits],
    false_positives: [...falseHits],
    missed: Object.keys(sample.defects).filter((id) => !trueHits.has(id)),
    duplicate_findings: duplicates,
    first_valid_ms: first,
  };
}

// Count repeated blocks across workers only. Do not treat common words or a
// repeated line inside a single worker's conversation as repeated work.
function inputStats(plan, estimateTokens) {
  const seen = new Set();
  let total = 0;
  let repeated = 0;
  for (const { messages } of plan) {
    const blocks = [
      { role: "system", content: SYSTEM },
      ...messages.flatMap((m) =>
        m.role === "user" ? m.content.map((part) => ({ role: "user", content: [part] })) : [m],
      ),
    ];
    const current = new Set();
    for (const block of blocks) {
      const key = JSON.stringify(block);
      const tokens = estimateTokens([block]);
      if (seen.has(key)) repeated += tokens;
      current.add(key);
    }
    for (const key of current) seen.add(key);
    total += estimateTokens([{ role: "system", content: SYSTEM }, ...messages]);
  }
  return { estimated_input_tokens: total, estimated_repeated_input_tokens: repeated };
}

export function reviewOptions(args) {
  let live = false,
    repeat = 1,
    maxCalls = 15;
  for (const arg of args) {
    if (arg === "--live") live = true;
    else if (/^--repeat=[1-3]$/.test(arg)) repeat = Number(arg.slice(9));
    else if (/^--max-calls=\d+$/.test(arg)) maxCalls = Number(arg.slice(12));
    else throw new Error("Use --live, --repeat=1..3 and --max-calls=1..45 only.");
  }
  if (maxCalls < 1 || maxCalls > 45) throw new Error("Invalid request limit (1..45).");
  return { live, repeat, maxCalls };
}

async function requestReview(job, caller, config, addSubagentUsage) {
  let body = "";
  let usage;
  let error;
  if (!caller) {
    body = JSON.stringify({
      findings: job.ids
        .filter((id) => Object.hasOwn(replay, id))
        .map((id) => ({ id, actual: replay[id] })),
    });
  } else {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    try {
      for await (const event of caller(job.messages, [], SYSTEM, config, signal)) {
        if (event.type === "text_delta") body += event.delta;
        if (event.type === "error") throw new Error("Provider error");
        if (event.type === "done") {
          usage = addSubagentUsage(
            { calls: 0, unreported: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            config.provider,
            event.usageIncomplete ? undefined : event.usage,
            config.model,
            event.costUsd,
          );
          if (!["stop", "end_turn", "completed", "stop_sequence"].includes(event.finish_reason))
            error = "incomplete-response";
        }
      }
      if (!usage) error = "incomplete-response";
    } catch {
      error = signal.aborted ? "timeout" : "provider-error";
    }
  }
  let findings = [];
  if (!error) {
    try {
      findings = parseFindings(body);
    } catch {
      error = "invalid-json";
    }
  }
  return { ids: job.ids, findings, usage, error };
}

export async function evaluateReviews(options, injected) {
  const { live, repeat, maxCalls } = options;
  const samples = reviewCases();
  const needed =
    repeat *
    samples.reduce(
      (sum, sample) => sum + strategies.reduce((n, s) => n + reviewPlan(sample, s).length, 0),
      0,
    );
  if (live && needed > maxCalls)
    throw new Error(`Review needs ${needed} requests, above --max-calls.`);
  const { estimateTokens, addSubagentUsage } = await import("../src/token-estimator.ts");
  let config, caller;
  if (live) {
    if (injected) ({ config, caller } = injected);
    else {
      const { createModelCaller, resolveProviderConfig, PROVIDER_DEFAULTS } = await import(
        "../src/llm-adapter.ts"
      );
      const provider = process.env.LLM_PROVIDER;
      if (
        !process.env.LLM_API_KEY ||
        !process.env.LLM_MODEL ||
        !Object.hasOwn(PROVIDER_DEFAULTS, provider)
      )
        throw new Error("Live review requires explicit LLM_PROVIDER, LLM_MODEL and LLM_API_KEY.");
      config = resolveProviderConfig({
        provider,
        model: process.env.LLM_MODEL,
        apiKey: process.env.LLM_API_KEY,
        baseURL: process.env.LLM_BASE_URL,
        maxTokens: OUTPUT_LIMIT,
        options: { effort: "low" },
      });
      caller = createModelCaller(config);
    }
    const { supportsImageInput } = await import("../src/multimodal.ts");
    if (!supportsImageInput(config) || /^(0|false)$/i.test(process.env.LLM_SUPPORTS_IMAGES ?? ""))
      throw new Error("The multimodal review requires an image-capable model.");
  }
  const cases = [];
  for (let attempt = 1; attempt <= repeat; attempt++) {
    for (const sample of samples) {
      const input_hash = createHash("sha256")
        .update(JSON.stringify([SYSTEM, sample.groups]))
        .digest("hex");
      // Rotate to reduce order effects when benchmarking a warm provider cache.
      for (let i = 0; i < strategies.length; i++) {
        const strategy = strategies[(i + attempt - 1) % strategies.length];
        const plan = reviewPlan(sample, strategy);
        const inputs = inputStats(plan, estimateTokens);
        const start = performance.now();
        const reports = await Promise.all(
          plan.map(async (job, index) => {
            const result = await requestReview(job, caller, config, addSubagentUsage);
            return { ...result, agentId: String(index), elapsed_ms: performance.now() - start };
          }),
        );
        const duration_ms = performance.now() - start;
        const score = scoreReview(sample, reports);
        const errors = reports.map((r) => r.error).filter(Boolean);
        cases.push({
          name: sample.name,
          strategy,
          attempt,
          input_hash,
          duration_ms,
          errors,
          model_calls: live ? plan.length : 0,
          workers: plan.length,
          ...score,
          ...inputs,
          ...evaluationUsage(reports),
          passed: !errors.length && !score.false_positives.length && !score.missed.length,
        });
      }
    }
  }
  return {
    date: new Date().toISOString(),
    suite_version: "review-v1",
    mode: live ? "live" : "offline-replay",
    model: config?.model ?? null,
    provider: config?.provider ?? null,
    repeat,
    max_calls: maxCalls,
    output_limit: OUTPUT_LIMIT,
    timeout_ms: TIMEOUT_MS,
    cases,
    total: cases.length,
    passed: cases.filter((c) => c.passed).length,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const report = await evaluateReviews(reviewOptions(process.argv.slice(2)));
  const output = writeEvaluation(report, resolve(".claude/evaluations"));
  console.log(
    JSON.stringify({ output, mode: report.mode, passed: report.passed, total: report.total }),
  );
  if (report.passed !== report.total) process.exitCode = 1;
}
