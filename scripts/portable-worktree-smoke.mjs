import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "../dist/sdk.js";
import { runEvaluation, writeEvaluation } from "./evaluation.mjs";
import { compactPortableSession } from "./portable-compaction.mjs";
import { createWorktreeScriptedModel } from "./portable-worktree-scripted.mjs";

const args = process.argv.slice(2);
const skipWorker = args.includes("--skip-worker");
const compact = args.includes("--compact");
const executable = args.find((arg) => !["--skip-worker", "--compact"].includes(arg));
const suiteDirectory = fileURLToPath(new URL("../examples/", import.meta.url));
const suite = JSON.parse(readFileSync(join(suiteDirectory, "portable-worktree-resume-suite.json")));
const task = suite.cases[0];
const profile = mkdtempSync(join(tmpdir(), "ccr-portable-smoke-"));
const compactAudit = {};
let root;
let preparingCompaction = false;
const scripted = createWorktreeScriptedModel({
  task,
  workspace: () => root,
  isCompacting: () => preparingCompaction,
  compactAudit,
  compact,
  executable,
  skipWorker,
});

let gatewayError;
const server = createServer(async (req, res) => {
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url?.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ input_tokens: 1 }));
    }
    if (!req.url?.includes("/v1/messages")) {
      res.writeHead(404);
      return res.end();
    }
    const response = await scripted.reply(JSON.parse(body));
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(response);
  } catch (error) {
    gatewayError ??= error;
    if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: String(error) },
      }),
    );
  }
});
try {
  await new Promise((resolveListen, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolveListen),
  );
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = {
    LLM_PROVIDER: "anthropic",
    LLM_BASE_URL: url,
    LLM_API_KEY: "local-smoke",
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_API_KEY: "local-smoke",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_USE_BEDROCK: "0",
    CLAUDE_CODE_USE_VERTEX: "0",
    CLAUDE_CODE_USE_FOUNDRY: "0",
    CLAUDE_CONFIG_DIR: profile,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CCR_AUTO_MEMORY_EXTRACT: "0",
  };
  const report = await runEvaluation(suite, {
    suiteDirectory,
    model: "local-worktree-smoke",
    cliExecutable: executable,
    env,
    query: (input) => {
      root = input.options.cwd;
      if (compact && input.options.resume) {
        return (async function* () {
          assert(
            compactAudit.first_process_closed,
            "The first main CLI must exit before manual compaction",
          );
          preparingCompaction = true;
          try {
            compactAudit.compaction = await compactPortableSession(input.options, {
              localSpacers: true,
            });
          } finally {
            preparingCompaction = false;
          }
          yield* query(input);
        })();
      }
      if (compact) {
        const onDiagnostic = input.options.onDiagnostic;
        input.options.onDiagnostic = (event) => {
          if (event.type === "process_closed") {
            compactAudit.first_process_closed = {
              pid: event.pid,
              exit_code: event.exit_code,
              at: event.at,
            };
          }
          onDiagnostic?.(event);
        };
      }
      return query(input);
    },
  });
  const result = report.cases[0];
  if (compact)
    report.portable_compaction_smoke = {
      ...compactAudit,
      resumed_main_pid: result.queries[1]?.process_pid,
      restored_worker: scripted.restoredWorker,
      external_model_requests: 0,
    };
  const output = writeEvaluation(report, resolve(".claude/evaluations"));
  console.log(
    JSON.stringify({
      output,
      passed: result.passed,
      replay: result.patch_replay_verified,
      restoredParent: scripted.restoredParent,
      restoredWorker: scripted.restoredWorker,
      skipWorker,
      ...(compact && { compaction: compactAudit }),
      gatewayError: gatewayError?.message,
      error: result.error,
    }),
  );
  if (gatewayError) throw gatewayError;
  assert.deepEqual(result.shell_policy_violations, []);
  assert.equal(result.queries.length, 2);
  if (compact) {
    assert(compactAudit.resume_input?.removed_summary_control_rejected);
    if (!skipWorker) assert(compactAudit.worker_input?.challenge_matched_parent_summary);
    assert.equal(compactAudit.compaction?.local_spacer_requests, 12);
    const pids = [
      compactAudit.first_process_closed?.pid,
      compactAudit.compaction?.spacer_process_pid,
      compactAudit.compaction?.process_pid,
      result.queries[1].process_pid,
    ];
    assert(
      pids.every(Number.isInteger) && new Set(pids).size === 4,
      "Expected four distinct CLI processes",
    );
  }
  assert(
    scripted.restoredParent,
    "Original delegation result and draft review must reach the recovered model",
  );
  assert.equal(result.passed, !skipWorker);
  assert.equal(result.patch_replay_verified, !skipWorker);
  if (!skipWorker)
    assert(scripted.restoredWorker, "The worker must receive its previous draft tool results");
  else assert.equal(result.assertions[0]?.phase, "workspace");
} finally {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(profile, { recursive: true, force: true });
}
