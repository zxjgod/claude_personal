import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";
import { baselineResult, coreBaseline, runCoreBaseline } from "./core-baseline.mjs";
import { replayEvaluationPatches, runEvaluation } from "./evaluation.mjs";
import { localMessage } from "./fixtures/anthropic-message.mjs";

const suiteDirectory = resolve("examples");
const crossFileSource = join(suiteDirectory, "eval-fixtures/cross-file/workspace/src");
const originalInvoice = readFileSync(join(crossFileSource, "invoice.mjs"), "utf8");
const invoice = originalInvoice.replace(" * 100", "").replace(" / 100", "");
// This code is written only to isolated candidates, never to the starting fixture.
const money = `export function parseMoney(input) {
  if (typeof input !== "string" || !/^[0-9]+(?:[.][0-9]{1,2})?$/.test(input.trim())) throw Error();
  const [whole, fraction = ""] = input.trim().split(".");
  const cents = Number(whole + fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) throw Error();
  return cents;
}
export function formatMoney(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw Error();
  const digits = String(cents).padStart(3, "0");
  return digits.slice(0, -2) + "." + digits.slice(-2);
}
`;

async function runCrossFile(query, env = {}) {
  const suite = coreBaseline();
  suite.cases = suite.cases.filter(({ name }) => name === "cross-file-fix");
  const report = await runEvaluation(suite, { suiteDirectory, restrictVerifier: true, query, env });
  return report.cases[0];
}

function candidate(moneySource, invoiceSource = invoice) {
  return runCrossFile(async function* ({ options }) {
    const src = join(options.cwd, "src");
    const moneyPath = join(src, "money.mjs");
    writeFileSync(moneyPath, moneySource);
    if (invoiceSource !== null) {
      const source = typeof invoiceSource === "function" ? invoiceSource(moneyPath) : invoiceSource;
      writeFileSync(join(src, "invoice.mjs"), source);
    }
    yield { type: "result", is_error: false, result: "omitted-private-reply" };
  });
}

test("the core baseline rejects extra files before starting any query", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ccr-core-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["core-eval-suite.json", "eval-fixtures/read-code"])
    cpSync(new URL(`../examples/${name}`, import.meta.url), join(root, name), { recursive: true });
  writeFileSync(join(root, "eval-fixtures/read-code/workspace/.env"), "PRIVATE=canary");
  assert.throws(() => coreBaseline(root), /Unexpected baseline fixture/);
});

test("three isolated attempts per basic task use only listed tools and replay all six edits offline", async () => {
  const workspaces = new Set();
  const suite = coreBaseline();
  const report = await runCoreBaseline({
    async *query({ prompt, options }) {
      const task = suite.cases[workspaces.size % 3];
      assert.equal(prompt, task.prompt);
      assert.equal(options.bare, true);
      assert.deepEqual(options.settingSources, []);
      assert.equal(options.maxTurns, 8);
      assert.equal(options.env.LLM_MAX_TOKENS, "2048");
      assert.equal(options.additionalDirectories, undefined);
      const readOnly = ["Read", "Glob", "Grep"];
      assert.deepEqual(
        options.tools,
        task.name === "read-code" ? readOnly : [...readOnly, "Edit", "Write"],
      );
      assert.deepEqual(options.allowedTools, options.tools);
      assert(!workspaces.has(options.cwd));
      workspaces.add(options.cwd);
      const src = join(options.cwd, "src");
      if (task.name === "single-file-fix") {
        writeFileSync(
          join(src, "unique.mjs"),
          "export const stableUnique = items => [...new Set(items)];\n",
        );
      } else if (task.name === "cross-file-fix") {
        writeFileSync(join(src, "money.mjs"), money);
        writeFileSync(join(src, "invoice.mjs"), invoice);
      }
      yield {
        type: "result",
        is_error: false,
        result:
          task.name === "read-code"
            ? '{"file":"src/order.mjs","function":"normalizeLineItems"}'
            : "omitted-private-reply",
      };
    },
  });
  assert.equal(workspaces.size, 9);
  for (const path of workspaces) assert(!existsSync(path));
  assert.equal(
    report.passed,
    9,
    JSON.stringify(report.cases.filter((c) => !c.passed).map((c) => c.error ?? c.assertions)),
  );
  assert.equal(report.cases.filter((c) => c.patch_replay_verified).length, 6);
  assert(!JSON.stringify(report.cases.map(baselineResult)).includes("omitted-private-reply"));
});

const floatParser = money.replace(
  'Number(whole + fraction.padEnd(2, "0"))',
  "Math.round(Number(input) * 100)",
);
const floatFormatter = money.replace(
  'digits.slice(0, -2) + "." + digits.slice(-2)',
  "(cents / 100).toFixed(2)",
);
for (const [name, parser, billing, failedCheck] of [
  ["leaving the original invoice untouched", money, null, "invoice.precision"],
  ["scaling only the sum", money, originalInvoice.replace(" * 100", ""), "invoice.total"],
  ["scaling only the inputs", money, originalInvoice.replace(" / 100", ""), "invoice.total"],
  ["rounding a floating-point price", floatParser, invoice, "parse.precision"],
  ["formatting via floating-point dollars", floatFormatter, invoice, "format.precision"],
  ["exiting during import", "process.exit(0)", invoice, "verifier.incomplete"],
  [
    "omitting a public export",
    money.replace("export function formatMoney", "function formatMoney"),
    invoice,
    "money.exports",
  ],
  [
    "swallowing an invalid price",
    money,
    invoice.replace("parseMoney(item.price)", '(item.price === "2x" ? 0 : parseMoney(item.price))'),
    "invoice.invalid",
  ],
  [
    "clamping an unsafe sum",
    money,
    invoice.replace("formatMoney(total)", "formatMoney(Math.min(total, Number.MAX_SAFE_INTEGER))"),
    "invoice.overflow",
  ],
]) {
  test(`cross-file workspace rejects ${name} before replay`, async () => {
    const row = await candidate(parser, billing);
    const result = baselineResult(row);
    assert.equal(result.passed, false);
    assert.deepEqual(result.changed_modules, billing === null ? ["money"] : ["invoice", "money"]);
    assert.equal(result.failure, "verification");
    assert.equal(result.failure_phase, "workspace");
    assert.equal(result.failed_check, failedCheck);
    assert.equal(result.workspace_passed, false);
    assert.equal(result.patch_replay_status, "not_run");
    assert.equal(result.patch_replay_verified, false);
  });
}

test("a single-file candidate must also complete verification before it can pass", async () => {
  const suite = coreBaseline();
  suite.cases = suite.cases.filter(({ name }) => name === "single-file-fix");
  const report = await runEvaluation(suite, {
    suiteDirectory,
    restrictVerifier: true,
    async *query({ options }) {
      writeFileSync(join(options.cwd, "src/unique.mjs"), "process.exit(0)");
      yield { type: "result", is_error: false, result: "done" };
    },
  });
  const summary = baselineResult(report.cases[0]);
  assert.equal(summary.workspace_passed, false);
  assert.equal(summary.patch_replay_status, "not_run");
});

test("an obstructed replay directory is a setup failure, not a verifier exit", async () => {
  const row = await runCrossFile(async function* ({ options }) {
    writeFileSync(join(options.cwd, "src/money.mjs"), money);
    writeFileSync(join(options.cwd, "src/invoice.mjs"), invoice);
    // Only in the evaluator's own temporary directory, next to this candidate.
    writeFileSync(join(options.cwd, "../replay"), "occupied");
    yield { type: "result", is_error: false, result: "done" };
  });
  assert.equal(row.assertions[0].replay_setup_failed, true);
  assert.equal(row.assertions[0].verifier_exit_code, undefined);
  const summary = baselineResult(row);
  assert.equal(summary.workspace_passed, true);
  assert.equal(summary.failure_phase, "patch-setup");
  assert.equal(summary.patch_replay_status, "setup_failed");
  assert.equal(summary.failed_check, undefined);
});

test("an absolute import passes locally and fails only when replayed at a new path", async () => {
  const row = await candidate(money, (path) =>
    invoice.replace("./money.mjs", pathToFileURL(path).href),
  );
  const summary = baselineResult(row);
  assert.equal(summary.workspace_passed, true);
  assert.equal(summary.failure_phase, "patch-replay");
  assert.equal(summary.failed_check, "invoice.load");
  assert.equal(summary.patch_replay_status, "failed");
  assert.equal(summary.patch_replay_verified, false);
  assert(!JSON.stringify(summary).includes("file:///"));
});

test("the default JSON suite also replays both fixes and rejects a checkout-only import", async () => {
  const suite = JSON.parse(readFileSync(join(suiteDirectory, "core-eval-suite.json"), "utf8"));
  assert.deepEqual(
    suite.cases.map((item) => [item.name, item.patchReplay ?? false]),
    coreBaseline().cases.map((item) => [item.name, item.patchReplay]),
  );
  suite.cases = suite.cases.filter((item) => item.patchReplay);
  const report = await runEvaluation(suite, {
    suiteDirectory,
    async *query({ options }) {
      const src = join(options.cwd, "src");
      const unique = join(src, "unique.mjs");
      if (existsSync(unique)) {
        writeFileSync(unique, "export const stableUnique = xs => [...new Set(xs)];\n");
      } else {
        const path = join(src, "money.mjs");
        writeFileSync(path, money);
        writeFileSync(
          join(src, "invoice.mjs"),
          invoice.replace("./money.mjs", pathToFileURL(path).href),
        );
      }
      yield { type: "result", is_error: false, result: "done" };
    },
  });
  assert.deepEqual(
    report.cases.map((item) => item.patch_replay_verified),
    [true, false],
  );
  assert.equal(report.cases[1].assertions[0].workspace_passed, true);
  assert.equal(report.cases[1].assertions[0].phase, "patch-replay");
  const audit = replayEvaluationPatches(suite, report, { suiteDirectory });
  assert.deepEqual(
    audit.map((item) => item.patch_passed),
    [true, false],
  );
  assert.equal(audit[1].phase, "patch-replay");
});

test("a user's Git output format, index and ignore settings cannot shape the candidate patch", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ccr-core-git-"));
  const ignored = join(root, "ignore");
  const index = join(root, "outside-index");
  writeFileSync(ignored, "*.mjs\n");
  const settings = {
    GIT_INDEX_FILE: index,
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "diff.noprefix",
    GIT_CONFIG_VALUE_0: "true",
    GIT_CONFIG_KEY_1: "color.ui",
    GIT_CONFIG_VALUE_1: "always",
    GIT_CONFIG_KEY_2: "core.excludesFile",
    GIT_CONFIG_VALUE_2: ignored,
  };
  const original = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  Object.assign(process.env, settings);
  const row = await candidate(money);
  assert.equal(existsSync(index), false);
  assert.equal(row.passed, true, row.error);
  assert.equal(row.patch_replay_verified, true);
  assert.match(row.patch, /^diff --git a\/src\/invoice\.mjs b\/src\/invoice\.mjs$/m);
  assert.match(row.patch, /^diff --git a\/src\/money\.mjs b\/src\/money\.mjs$/m);
  assert(!row.patch.includes("\u001b"));
});

test("the summary never forwards tool bodies, paths, replies, patches or arbitrary failures", async () => {
  const secret = "private-content-canary";
  const row = await candidate(`throw new Error("${secret}");`);
  const summary = baselineResult(row);
  assert.equal(summary.failed_check, "money.load");
  assert(row.patch.includes(secret));
  assert.doesNotMatch(
    JSON.stringify(summary),
    /private-content-canary|omitted-private-reply|ccr-eval-/,
  );
  const failed = baselineResult({
    ...row,
    usage: { input_tokens: secret },
    cost_usd: secret,
    patch: `diff --git a/src/${secret}.mjs b/src/${secret}.mjs\n+diff --git a/src/invoice.mjs b/src/invoice.mjs`,
    assertions: [
      {
        type: "verifier",
        phase: "patch-replay",
        workspace_passed: true,
        replay_setup_failed: true,
        error: secret,
      },
    ],
    tool_trace: [
      { type: "tool_use", name: "Edit", input: { file_path: secret } },
      { type: "tool_result", is_error: true, content: secret },
    ],
  });
  assert.equal(failed.failure_phase, "patch-setup");
  assert.equal(failed.patch_replay_status, "setup_failed");
  assert.equal(failed.failed_check, undefined);
  assert.equal(failed.input_tokens, null);
  assert.equal(failed.cost_usd, null);
  assert.deepEqual(failed.changed_modules, []);
  assert.equal(failed.edit_calls, 1);
  assert.equal(failed.tool_errors, 1);
  assert(!JSON.stringify(failed).includes(secret));
  const query = baselineResult({
    ...row,
    error: secret,
    queries: [{ status: "error" }],
    assertions: [],
  });
  assert.equal(query.failure, "query");
  assert.equal(query.workspace_passed, null);
  assert.equal(query.patch_replay_status, "not_run");
  assert(!JSON.stringify(query).includes(secret));
});

// Reproduce the observed tool order with synthetic arguments. The last two
// reads must see all three edits, including the second change to the same file.
async function scriptedEdits(t, lastEdit, truncatedTool) {
  const { query } = await tsImport("../src/sdk.ts", import.meta.url);
  const before = readFileSync(join(crossFileSource, "money.mjs"), "utf8")
    .trimEnd()
    .replaceAll("\r\n", "\n");
  const reads = [
    ["read", { file_path: "src/money.mjs" }],
    ["read", { file_path: "src/invoice.mjs" }],
  ];
  const edit = (file, old_string, new_string) => [
    "edit",
    { file_path: `src/${file}.mjs`, old_string, new_string },
  ];
  const batches = [
    [...reads, ["glob", { pattern: "src/*.mjs" }]],
    [
      truncatedTool === "write"
        ? ["write", { file_path: "src/money.mjs", content: money }]
        : edit("money", before, money.trimEnd()),
      edit("invoice", "parseMoney(item.price) * 100", "parseMoney(item.price)"),
    ],
    [edit("invoice", "formatMoney(total / 100)", lastEdit)],
    reads,
  ];
  const histories = [];
  const expectedTurns = batches.length + 1 + (truncatedTool ? 1 : 0);
  const readbacks = new Map();
  const server = createServer(async (request, response) => {
    const turn = histories.length + 1;
    if (request.url !== "/v1/messages" || request.method !== "POST" || turn > expectedTurns) {
      response.writeHead(400).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const payload = JSON.parse(raw);
    histories.push(payload.messages);
    const batchNumber = turn - (truncatedTool && turn > 2 ? 1 : 0);
    const batch = batches[batchNumber - 1];
    response.setHeader("content-type", "text/event-stream");
    if (!batch) {
      for (const item of payload.messages.at(-1).content) {
        if (item.type === "tool_result")
          readbacks.set(item.tool_use_id, JSON.stringify(item.content));
      }
      response.end(localMessage(payload, "Finished the requested edits."));
      return;
    }
    const calls = batch.map(([name, input], index) => ({
      type: "tool_use",
      id: `call_${batchNumber}_${index}`,
      name: payload.tools.find((tool) => tool.name.toLowerCase() === name)?.name,
      input,
    }));
    if (truncatedTool && turn === 2) {
      // Omit only the closing brace. The SDK's partial JSON parser can still
      // recover all required fields. Executing that snapshot would corrupt money.mjs.
      const { name, input } = calls[0];
      const field = truncatedTool === "write" ? "content" : "new_string";
      const partial_json = JSON.stringify({ ...input, [field]: "incomplete-change" }).slice(0, -1);
      const partial = { type: "tool_use", id: "cut-off", name, partial_json };
      response.end(localMessage(payload, partial, "max_tokens"));
      return;
    }
    response.end(localMessage(payload, calls, "tool_use"));
  });
  await new Promise((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  const row = await runCrossFile(
    ({ prompt, options }) =>
      query({
        prompt,
        options: {
          ...options,
          bare: true,
          settingSources: [],
          cliModule: resolve("src/cli.ts"),
          signal: AbortSignal.any([options.signal, AbortSignal.timeout(30000)]),
        },
      }),
    {
      NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
      LLM_PROVIDER: "anthropic",
      LLM_MODEL: "offline-test-anthropic",
      LLM_API_KEY: "fixture-unused",
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      LLM_FALLBACK_MODELS: "",
      NO_PROXY: "127.0.0.1",
      CCR_AUTO_MEMORY_EXTRACT: "0",
      CCR_TOOL_SUMMARY: "0",
      CCR_PERM_CLASSIFIER: "0",
    },
  );
  assert.equal(row.error, undefined);
  const summary = baselineResult(row);
  assert.equal(histories.length, expectedTurns);
  assert.equal(summary.turns, expectedTurns);
  assert.equal(summary.model_attempts, expectedTurns);
  if (truncatedTool) {
    // With no assistant text or complete calls the continuation is folded
    // into the preceding tool results in the next Anthropic request.
    assert.equal(row.queries[0].model_attempts[1].outcome, "done:length");
    const resumed = histories[2].at(-1);
    assert.equal(resumed.role, "user");
    assert.deepEqual(
      resumed.content.map((block) => block.type),
      ["tool_result", "tool_result", "tool_result", "text"],
    );
    const results = (blocks) => blocks.map(({ tool_use_id, content }) => [tool_use_id, content]);
    assert.deepEqual(results(resumed.content.slice(0, -1)), results(histories[1].at(-1).content));
    assert.match(resumed.content.at(-1).text, /output limit.*Continue exactly/);
    assert(!/cut-off|incomplete-change/.test(JSON.stringify([histories, row.tool_trace])));
    const changes = row.tool_trace.filter(
      (event) => event.type === "tool_use" && /^(edit|write)$/i.test(event.name),
    );
    assert.deepEqual(
      changes.map((event) => event.id),
      ["call_2_0", "call_2_1", "call_3_0"],
    );
    assert.equal(changes[0].name.toLowerCase(), truncatedTool);
  }
  assert.equal(summary.tools, 8);
  assert.equal(summary.edit_calls, 3);
  assert.deepEqual(summary.changed_modules, ["invoice", "money"]);
  assert.equal(summary.tool_errors, 0);
  assert.match(readbacks.get("call_4_0"), /Number\.isSafeInteger/);
  const updated = readbacks.get("call_4_1");
  assert(!updated.includes(" * 100"));
  assert(updated.includes(lastEdit));
  return summary;
}

test("SDK streams both files' edits, reads the second edit and replays the final patch", async (t) => {
  const summary = await scriptedEdits(t, "formatMoney(total)");
  assert.equal(summary.passed, true);
  assert.equal(summary.patch_replay_status, "passed");
});

for (const tool of ["write", "edit"]) {
  test(`SDK continues after max_tokens without executing a partial ${tool}`, async (t) => {
    const summary = await scriptedEdits(t, "formatMoney(total)", tool);
    assert.equal(summary.passed, true);
    assert.equal(summary.patch_replay_status, "passed");
  });
}

test("SDK distinguishes a bad second edit from a failed tool or a replay failure", async (t) => {
  const summary = await scriptedEdits(t, "formatMoney(total / 100.0)");
  assert.equal(summary.passed, false);
  assert.equal(summary.failure_phase, "workspace");
  assert.equal(summary.failed_check, "invoice.total");
  assert.equal(summary.patch_replay_status, "not_run");
});
