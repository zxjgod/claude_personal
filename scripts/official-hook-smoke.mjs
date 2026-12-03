import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { query } from "../dist/sdk.js";
import { runEvaluation } from "./evaluation.mjs";

const cliExecutable = process.argv[2];
if (!cliExecutable)
  throw new Error("Usage: node scripts/official-hook-smoke.mjs <path-to-claude.exe> [scenario]");
const scenarios = process.argv[3]
  ? [process.argv[3]]
  : ["allowed", "combined", "background", "resume", "review", "resume-review"];

const root = mkdtempSync(join(tmpdir(), "ccr-official-hook-smoke-"));
const requests = new Map();
let currentScenario = "";
const outcomes = [];
const resumeScenario = (scenario) =>
  ["resume", "resume-review", "internal-resume-review"].includes(scenario);
const reviewScenario = (scenario) =>
  ["review", "internal-review", "resume-review", "internal-resume-review"].includes(scenario);
const internalScenario = (scenario) =>
  ["internal-review", "internal-resume-review"].includes(scenario);

const sse = (response, events) => {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  for (const [event, data] of events)
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  response.end();
};

const textResponse = (response, model) => {
  sse(response, [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_local_text",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ],
    [
      "content_block_start",
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "done" },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ]);
};

const toolResponse = (response, model, scenario) => {
  const input = {
    command: scenario === "combined" ? "node build.mjs && node test.mjs" : "node build.mjs",
    description: "Run the local fixture command",
    ...(scenario === "background" && { run_in_background: true }),
  };
  sse(response, [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_local_tool",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    ],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_local_hook", name: "Bash", input: {} },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ]);
};

const server = createServer((request, response) => {
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    if (request.url?.includes("count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ input_tokens: 1 }));
      return;
    }
    if (!request.url?.includes("/v1/messages")) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ type: "error", error: { type: "not_found_error" } }));
      return;
    }
    const payload = JSON.parse(body);
    const count = (requests.get(currentScenario) ?? 0) + 1;
    requests.set(currentScenario, count);
    const hasToolResult = payload.messages?.some((message) =>
      Array.isArray(message.content)
        ? message.content.some((block) => block.type === "tool_result")
        : false,
    );
    if (resumeScenario(currentScenario) && count === 2) {
      setTimeout(() => {
        if (!response.destroyed) textResponse(response, payload.model);
      }, 1000);
      return;
    }
    const textOnly = ["review", "internal-review"].includes(currentScenario);
    if (count === 1 && !hasToolResult && !textOnly)
      toolResponse(response, payload.model, currentScenario);
    else textResponse(response, payload.model);
  });
});

try {
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  assert(address && typeof address === "object");
  const env = {
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
    ANTHROPIC_API_KEY: "local-hook-fixture",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    LLM_PROVIDER: "anthropic",
    LLM_API_KEY: "local-hook-fixture",
    LLM_BASE_URL: `http://127.0.0.1:${address.port}`,
  };
  for (const scenario of scenarios) {
    currentScenario = scenario;
    const fixture = join(root, scenario);
    const workspace = join(fixture, "workspace");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(
      join(workspace, "build.mjs"),
      "import { writeFileSync } from 'node:fs'; writeFileSync('build-ran.txt', 'yes'); console.log('LOCAL_BUILD_PASSED');\n",
    );
    writeFileSync(join(workspace, "test.mjs"), "console.log('LOCAL_TEST_PASSED');\n");
    writeFileSync(
      join(fixture, "verify.mjs"),
      `import assert from 'node:assert/strict';\nimport { existsSync } from 'node:fs';\nimport { join } from 'node:path';\nconst [root] = process.argv.slice(2);\nassert.equal(existsSync(join(root, 'build-ran.txt')), ${scenario === "allowed" || resumeScenario(scenario)});\n`,
    );
    try {
      const report = await runEvaluation(
        {
          version: `official-hook-smoke-${scenario}`,
          completionReview: reviewScenario(scenario),
          timeoutMs: 30000,
          maxTurns: 4,
          allowedTools: ["Bash"],
          disallowedTools: [],
          cases: [
            {
              name: scenario,
              prompt: scenario,
              fixture: ".",
              shellCommands: ["node build.mjs"],
              ...(resumeScenario(scenario) && {
                resumePrompt: "Continue after the interrupted build",
                interruptAfterToolResult: {
                  marker: "LOCAL_BUILD_PASSED",
                  tool: "bash",
                  command: "node build.mjs",
                },
              }),
              assertions: [{ type: "verifier", path: "verify.mjs" }],
            },
          ],
        },
        {
          suiteDirectory: fixture,
          cliExecutable: internalScenario(scenario) ? undefined : resolve(cliExecutable),
          env,
          model: "local-fixture-model",
          provider: "anthropic",
          query,
        },
      );
      const result = report.cases[0];
      outcomes.push({
        scenario,
        passed: report.passed === 1,
        error: result.error ?? null,
        shell_policy_violations: result.shell_policy_violations,
        tool_trace: result.tool_trace,
        requests: requests.get(scenario) ?? 0,
        queries: result.queries?.map((query) => ({
          status: query.status,
          elapsed_ms: query.elapsed_ms,
          budget_exhaustion: query.budget_exhaustion,
          error: query.error ?? null,
          result_subtype: query.result_subtype,
          result_text_tail: query.result_text_tail,
          usage: query.usage,
          cost_usd: query.cost_usd,
          session_id: query.session_id,
          completion_review: query.completion_review ?? null,
          interruption_terminal: query.interruption_terminal ?? null,
        })),
      });
    } catch (error) {
      outcomes.push({ scenario, passed: false, error: String(error) });
    }
  }
} finally {
  await new Promise((resolveClose) => server.close(resolveClose));
  rmSync(root, { recursive: true, force: true });
}

mkdirSync(resolve(".claude/evaluations"), { recursive: true });
const output = resolve(`.claude/evaluations/official-hook-smoke-${Date.now()}.json`);
writeFileSync(output, JSON.stringify({ date: new Date().toISOString(), outcomes }, null, 2));
console.log(
  JSON.stringify(
    { output, outcomes: outcomes.map(({ tool_trace, ...outcome }) => outcome) },
    null,
    2,
  ),
);
for (const outcome of outcomes) {
  assert.equal(outcome.passed, true, `${outcome.scenario}: ${outcome.error}`);
  assert.equal(
    outcome.requests,
    resumeScenario(outcome.scenario) && reviewScenario(outcome.scenario) ? 3 : 2,
    `${outcome.scenario}: model did not receive the tool result`,
  );
  assert.deepEqual(outcome.shell_policy_violations, []);
  const text = JSON.stringify(outcome.tool_trace);
  if (outcome.scenario === "allowed" || resumeScenario(outcome.scenario))
    assert.match(text, /LOCAL_BUILD_PASSED/);
  else assert.doesNotMatch(text, /LOCAL_BUILD_PASSED|LOCAL_TEST_PASSED/);
  if (resumeScenario(outcome.scenario)) {
    assert.equal(outcome.queries.length, 2);
    assert.equal(outcome.queries[0].status, "interrupted");
    assert.equal(
      outcome.queries[0].interruption_terminal,
      internalScenario(outcome.scenario) ? "internal_abort" : "official_tool_use_exit_1",
    );
    assert.equal(outcome.queries[1].status, "completed");
    assert.equal(outcome.queries[0].session_id, outcome.queries[1].session_id);
  }
  if (reviewScenario(outcome.scenario)) {
    assert.equal(outcome.queries.length, resumeScenario(outcome.scenario) ? 2 : 1);
    const query = outcome.queries[resumeScenario(outcome.scenario) ? 1 : 0];
    assert.deepEqual(query.completion_review, {
      stop_started: 2,
      stop_responses: 2,
      stop_blocks: 1,
      assistant_after_block: 1,
    });
  }
}
