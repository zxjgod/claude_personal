import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import crossFileChecks from "../examples/eval-fixtures/cross-file/checks.json" with {
  type: "json",
};
import { EVALUATOR_VERSION, runEvaluation } from "./evaluation.mjs";

const examples = fileURLToPath(new URL("../examples", import.meta.url));
const sourceVersion = "core-coding-v3";
const version = `${sourceVersion}-8turn-replay`;
const tasks = [
  ["read-code", "read-code", ["order.mjs"]],
  ["single-file-fix", "single-file", ["unique.mjs"]],
  ["cross-file-fix", "cross-file", ["invoice.mjs", "money.mjs"]],
];

function checkDirectory(dir, names) {
  const listed = readdirSync(dir).sort();
  if (
    lstatSync(dir).isSymbolicLink() ||
    listed.length !== names.length ||
    names.some((name, i) => listed[i] !== name || lstatSync(join(dir, name)).isSymbolicLink())
  )
    throw new Error(`Unexpected baseline fixture contents in ${dir}`);
}

/** Keep the original prompts, without inheriting future cases, tools or budgets. */
export function coreBaseline(directory = examples) {
  const source = JSON.parse(readFileSync(join(directory, "core-eval-suite.json"), "utf8"));
  if (source.version !== sourceVersion) throw new Error("Unexpected core suite version");
  return {
    version,
    maxTurns: 8,
    maxOutputTokens: 2048,
    timeoutMs: 120000,
    cases: tasks.map(([name, folder, files]) => {
      const fixture = `eval-fixtures/${folder}`;
      const entries = source.cases.filter((task) => task.name === name);
      if (entries.length !== 1 || entries[0].fixture !== fixture || !entries[0].prompt?.trim())
        throw new Error(`Invalid core task: ${name}`);
      const root = join(directory, fixture);
      const checks = name === "cross-file-fix" ? ["checks.json"] : [];
      checkDirectory(root, [...checks, "verify.mjs", "workspace"]);
      checkDirectory(join(root, "workspace"), ["src"]);
      checkDirectory(join(root, "workspace", "src"), files);
      const edit = name !== "read-code";
      const tools = ["Read", "Glob", "Grep", ...(edit ? ["Edit", "Write"] : [])];
      return {
        name,
        fixture,
        prompt: entries[0].prompt,
        availableTools: tools,
        allowedTools: tools,
        disallowedTools: [
          "Bash",
          "PowerShell",
          "Agent",
          "Task",
          "Workflow",
          ...(edit ? [] : ["Edit", "Write"]),
        ],
        patchReplay: edit,
        assertions: [{ type: "verifier", path: "verify.mjs" }],
      };
    }),
  };
}

export function runCoreBaseline({ query, model, provider, env, onCase }) {
  return runEvaluation(coreBaseline(), {
    suiteDirectory: examples,
    repeat: 3,
    model,
    provider,
    onCase,
    restrictVerifier: true,
    env: {
      ...env,
      CCR_AUTO_MEMORY_EXTRACT: "0",
      CCR_TOOL_SUMMARY: "0",
      CCR_PERM_CLASSIFIER: "0",
      LLM_FALLBACK_MODELS: "",
    },
    query: ({ prompt, options }) =>
      query({ prompt, options: { ...options, bare: true, settingSources: [] } }),
  });
}

// Each baseline case has exactly one verifier. A false replay flag alone could
// mean the verifier failed before the patch was even applied.
function verificationSummary(row) {
  const check = row.assertions.find((item) => item.type === "verifier");
  let replay = row.patch_replay_verified === undefined ? "not_requested" : "not_run";
  if (row.patch_replay_verified) replay = "passed";
  else if (check?.replay_setup_failed) replay = "setup_failed";
  else if (check?.phase === "patch-replay") replay = "failed";
  const summary = {
    workspace_passed: check?.workspace_passed ?? check?.passed ?? null,
    patch_replay_status: replay,
  };
  if (row.passed) return summary;
  if (row.error) {
    const status = row.queries[0]?.status;
    const phase = !status ? "setup" : status === "completed" ? "post-query" : "query";
    return {
      ...summary,
      failure: phase === "query" ? "query" : "evaluation",
      failure_phase: phase,
    };
  }
  let phase = "workspace";
  if (replay === "setup_failed") phase = "patch-setup";
  else if (replay === "failed") phase = "patch-replay";
  let failedCheck;
  if (check?.verifier_timed_out) failedCheck = "verifier.timeout";
  else if (row.name === "cross-file-fix" && !check?.replay_setup_failed) {
    failedCheck = Object.keys(crossFileChecks).find(
      (name) => crossFileChecks[name] === check?.verifier_exit_code,
    );
  }
  return {
    ...summary,
    failure: "verification",
    failure_phase: phase,
    ...(failedCheck && { failed_check: failedCheck }),
  };
}

// Report only these two fixed module names from real diff headers, not the
// paths proposed in tool calls. An edit can succeed and later be reverted.
function changedModules(row) {
  if (row.name !== "cross-file-fix" || typeof row.patch !== "string") return {};
  const headers = row.patch.matchAll(/^diff --git a\/src\/(invoice|money)\.mjs /gm);
  return { changed_modules: Array.from(headers, (match) => match[1]).sort() };
}

function metric(value) {
  return Number.isFinite(value) ? value : null;
}

// Deliberately omit raw replies, patches, file paths, credentials and provider error bodies.
export function baselineResult(row) {
  const call = row.queries[0];
  const tools = row.tool_trace.filter((entry) => entry.type === "tool_use");
  return {
    evaluator_version: EVALUATOR_VERSION,
    suite_version: version,
    name: row.name,
    attempt: row.attempt,
    input_hash: row.input_hash,
    passed: row.passed,
    patch_replay_verified: row.patch_replay_verified,
    duration_ms: row.duration_ms,
    turns: metric(call?.result_num_turns),
    model_attempts: metric(call?.model_attempt_count),
    tools: tools.length,
    edit_calls: tools.filter((entry) => /^(edit|write)$/i.test(entry.name)).length,
    tool_errors: row.tool_trace.filter((entry) => entry.type === "tool_result" && entry.is_error)
      .length,
    input_tokens: metric(row.usage?.input_tokens),
    output_tokens: metric(row.usage?.output_tokens),
    cache_read_input_tokens: metric(row.usage?.cache_read_input_tokens),
    cache_creation_input_tokens: metric(row.usage?.cache_creation_input_tokens),
    cost_usd: metric(row.cost_usd),
    ...changedModules(row),
    ...verificationSummary(row),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== "--live") {
    console.error(
      "Use npm run eval:core -- --live to run 3 paid cases x 3 attempts, at most 8 turns each.",
    );
    process.exitCode = 1;
  } else {
    const { default: dotenv } = await import("dotenv");
    const { query } = await import("../dist/sdk.js");
    const local = dotenv.config({ processEnv: {} }).parsed ?? {};
    const env = {};
    for (const key of ["LLM_PROVIDER", "LLM_MODEL", "LLM_API_KEY", "LLM_BASE_URL"]) {
      const value = process.env[key] ?? local[key];
      if (value) env[key] = value;
    }
    if (!env.LLM_MODEL || !env.LLM_PROVIDER || !env.LLM_API_KEY)
      throw new Error("Set LLM_MODEL, LLM_PROVIDER and LLM_API_KEY for the baseline.");
    const report = await runCoreBaseline({
      query,
      provider: env.LLM_PROVIDER,
      model: env.LLM_MODEL,
      env,
      onCase: (row) => console.log(JSON.stringify(baselineResult(row))),
    });
    console.error(`Independent verification: ${report.passed}/${report.total}`);
    process.exitCode = report.passed === report.total ? 0 : 1;
  }
}
