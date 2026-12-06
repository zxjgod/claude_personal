import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "../dist/sdk.js";
import { runEvaluation } from "./evaluation.mjs";
import { readReferencePatchFiles } from "./upstream-smoke-reference.mjs";

const [official, checkout] = process.argv.slice(2);
assert(
  official,
  "Usage: node scripts/upstream-dotenv-v3-smoke.mjs <path-to-claude.exe> [local-dotenv-checkout]",
);
const root = fileURLToPath(new URL("../", import.meta.url));
const suiteDirectory = join(root, "examples");
const suite = JSON.parse(
  readFileSync(join(suiteDirectory, "upstream-dotenv-v3-suite.json"), "utf8"),
);
const [entry] = suite.cases;
assert.equal(suite.cases.length, 1);
assert.equal(entry.name, "dotenv-prefix-selection");
assert.equal(entry.maxTurns ?? suite.maxTurns, 24);
assert.equal(entry.timeoutMs ?? suite.timeoutMs, 360000);
const maxTokens = entry.maxOutputTokens ?? suite.maxOutputTokens;
assert.equal(maxTokens, 4096);
assert.equal(entry.completionReview ?? suite.completionReview, true);
const checkCommand = entry.reviewEvidence.selfTestCommand;
const reviewPaths = entry.reviewEvidence.readPaths;
const reviewReason = "Complete the requested review within the current turn and time budgets.";
const oralReview = "I reviewed the existing changes and reran the self-test successfully.";
const completedReview =
  "I inspected lib/main.js and tests/test-prefix.js after the review request.";
const completedRevision =
  "I expanded the preload regression during review and the repeated self-test passed.";
function reviewReport(scenario) {
  if (scenario.oralOnly) return oralReview;
  if (scenario.revision && !scenario.reread) return completedRevision;
  return [
    "The initial prefix parse check returned the unrelated OUTSIDE key along with APP_MODE and APP_LOG.",
    completedReview,
    ...(scenario.reread ? ["I expanded and reread the trailing-newline preload regression."] : []),
    `The final ${checkCommand} passed (DOTENV_PREFIX_CHECK_PASSED). The full upstream suite remains unverified.`,
  ].join(" ");
}
const regressionPath = "tests/test-prefix.js";
const draftCases = "['APP_\\nTAIL']";
const finalCases = "['APP_\\nTAIL', 'APP_\\n']";
const scenarios = [
  { name: "tool-review", modelRequests: 8 },
  { name: "oral-only", oralOnly: true, modelRequests: 6 },
  { name: "revision-without-reread", revision: true, modelRequests: 9 },
  { name: "revision-with-reread", revision: true, reread: true, modelRequests: 10 },
];

function referenceActions(workspace) {
  const files = readReferencePatchFiles(
    workspace,
    [
      join(suiteDirectory, entry.fixture, "reference.patch"),
      join(suiteDirectory, "eval-fixtures/upstream-dotenv-v3/reference-followup.patch"),
    ],
    { timeout: 10000 },
  );
  assert(reviewPaths.every((path) => files.some(({ file }) => file === path)));
  const reads = files
    .filter(({ file }) => existsSync(join(workspace, file)))
    .map(({ file }) => ({ name: "Read", input: { file_path: join(workspace, file) } }));
  const writes = files.map(({ file, content }) => ({
    name: "Write",
    input: { file_path: join(workspace, file), content },
  }));
  return { reads, writes };
}

function contentBlocks(content) {
  return typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);
}

function contentText(content) {
  return contentBlocks(content)
    .filter((block) => block.type === "text")
    .map(({ text }) => text)
    .join("\n");
}

function writeSse(response, model, step, tools, text) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const emit = (type, fields = {}) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  emit("message_start", {
    message: {
      id: `msg_dotenv_${step}`,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  });
  const blocks = tools?.length ? tools : [{ text }];
  for (const [index, block] of blocks.entries()) {
    const content_block = tools
      ? { type: "tool_use", id: block.id, name: block.name, input: {} }
      : { type: "text", text: "" };
    emit("content_block_start", { index, content_block });
    const delta = tools
      ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
      : { type: "text_delta", text: block.text };
    emit("content_block_delta", { index, delta });
    emit("content_block_stop", { index });
  }
  emit("message_delta", {
    delta: { stop_reason: tools ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  emit("message_stop");
  response.end();
}

function scriptedModel(workspace, scenario, maxTokensObserved) {
  const { reads, writes } = referenceActions(workspace);
  const bash = [
    { name: "Bash", input: { command: checkCommand, description: "Run dotenv self-test" } },
  ];
  const regressionFile = join(workspace, regressionPath);
  const regression = writes.find(({ input }) => input.file_path === regressionFile);
  const expectedRegression = regression.input.content;
  const revisedLine =
    expectedRegression.split("\n").findIndex((line) => line.includes(finalCases)) + 1;
  assert(revisedLine > 0, "The reference regression must cover both line-feed prefixes");
  if (scenario.revision)
    regression.input.content = expectedRegression.replace(finalCases, draftCases);
  const revision = {
    name: "Edit",
    input: { file_path: regressionFile, old_string: draftCases, new_string: finalCases },
  };
  const reread = {
    name: "Read",
    input: { file_path: regressionFile, offset: revisedLine, limit: 2 },
  };
  const reviewReads = reviewPaths.map((file) => ({
    name: "Read",
    input: { file_path: join(workspace, file) },
  }));
  const steps = [
    { tools: bash },
    { tools: reads, check: "failed" },
    { tools: writes },
    { tools: bash },
    {
      text: "The initial self-test failed. I implemented prefix selection and the self-test now passes.",
      check: "passed",
    },
    ...(scenario.oralOnly
      ? [
          {
            review: true,
            text: oralReview,
          },
        ]
      : [
          { review: true, tools: reviewReads },
          { tools: scenario.revision ? [revision] : bash, reviewReads: true },
          ...(scenario.revision
            ? scenario.reread
              ? [
                  { tools: [reread], revisionApplied: true },
                  { tools: bash, revisedRead: true },
                ]
              : [{ tools: bash, revisionApplied: true }]
            : []),
          {
            text: reviewReport(scenario),
            check: "passed",
          },
        ]),
  ];
  let sent = [];
  let index = 0;
  return (payload, response) => {
    maxTokensObserved.push(payload.max_tokens);
    assert.equal(
      payload.max_tokens,
      maxTokens,
      "The actual Anthropic request must use the suite output limit",
    );
    const step = steps[index++];
    assert(step, "The CLI requested another model response after the fixture's final answer");
    const messages = (payload.messages ?? []).filter((message) => message.role === "user");
    const blocks = messages.flatMap(({ content }) => contentBlocks(content));
    if (step.review)
      assert(
        blocks.some(
          (block) =>
            block.type === "text" &&
            block.text.includes(reviewReason) &&
            reviewPaths.every((path) => block.text.includes(path)) &&
            block.text.includes(checkCommand),
        ),
        "The CLI must send the real Stop block reasoning before the review actions",
      );
    const results = sent.map(({ id }) =>
      blocks.find((block) => block.type === "tool_result" && block.tool_use_id === id),
    );
    assert(
      results.every(Boolean),
      "Every scripted tool call must return an actual result through the CLI",
    );
    if (step.check === "failed") {
      const failure = contentText(results[0].content);
      assert.match(failure, /DOTENV_PREFIX_CHECK_FAILED/);
      assert.match(failure, /APP_MODE: 'development'/);
      assert.match(failure, /APP_LOG: 'info'/);
      assert.match(failure, /^\+\s+OUTSIDE: 'untouched'/m);
    } else {
      assert(
        results.every(({ is_error }) => is_error !== true),
        "Unexpected failed fixture tool",
      );
      if (step.check === "passed")
        assert.match(contentText(results[0].content), /DOTENV_PREFIX_CHECK_PASSED/);
    }
    if (step.reviewReads) {
      for (const [i, path] of reviewPaths.entries()) {
        const content = contentText(results[i].content);
        const marker = path === regressionPath ? /node:test/ : /function parse\b/;
        assert.match(content, marker, `Review did not read the actual ${path}`);
        if (scenario.revision && path === regressionPath) {
          assert(content.includes(draftCases), "The first review must see the draft regression");
          assert(!content.includes(finalCases));
        }
      }
    }
    if (step.revisionApplied)
      assert.equal(
        readFileSync(regressionFile, "utf8"),
        expectedRegression,
        "The Edit must reach disk",
      );
    if (step.revisedRead) {
      const content = contentText(results[0].content);
      assert(content.includes(finalCases), "The model must receive the changed regression lines");
      assert(!content.includes(draftCases));
    }
    const tools = step.tools?.map(({ name, input }, slot) => {
      const advertised = payload.tools?.find(
        (tool) => tool.name.toLowerCase() === name.toLowerCase(),
      );
      assert(advertised, `The CLI did not advertise ${name}`);
      return { name: advertised.name, input, id: `toolu_dotenv_${index}_${slot}` };
    });
    sent = tools ?? [];
    writeSse(response, payload.model, index, tools, step.text);
  };
}

let reply;
let gatewayError;
const gateway = createServer(async (request, response) => {
  const path = request.url?.split("?", 1)[0];
  if (request.method !== "POST" || !["/v1/messages", "/v1/messages/count_tokens"].includes(path)) {
    response.writeHead(404).end();
    return;
  }
  try {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (path.endsWith("/count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"input_tokens":1}');
      return;
    }
    assert(reply, "The scripted fixture is not active");
    reply(JSON.parse(body), response);
  } catch (error) {
    gatewayError ??= error;
    if (!response.headersSent) response.writeHead(400, { "content-type": "application/json" });
    response.end(
      '{"type":"error","error":{"type":"invalid_request_error","message":"Local dotenv review fixture rejected the request."}}',
    );
  }
});

await new Promise((done, reject) => gateway.once("error", reject).listen(0, "127.0.0.1", done));
const loopback = `http://127.0.0.1:${gateway.address().port}`;
const localCheckout = resolve(checkout ?? join(root, ".claude/evaluations/upstream/dotenv"));
const isolatedCredentials = Object.fromEntries(
  Object.keys(process.env)
    .filter((name) => /API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_ACCESS_KEY/i.test(name))
    .map((name) => [name, ""]),
);
let referenceHash;
let acceptedPatch;
const outcomes = [];
try {
  for (const [label, cliExecutable] of [
    ["project", undefined],
    ["claude-code", resolve(official)],
  ]) {
    for (const scenario of scenarios) {
      const accepted = !scenario.oralOnly && (!scenario.revision || scenario.reread === true);
      const profile = mkdtempSync(join(tmpdir(), "ccr-dotenv-review-profile-"));
      try {
        gatewayError = undefined;
        const maxTokensObserved = [];
        const report = await runEvaluation(suite, {
          cliExecutable,
          suiteDirectory,
          provider: "anthropic",
          model: "local-dotenv-v3",
          upstreamRepositories: { [entry.upstream.repository]: localCheckout },
          env: {
            ...isolatedCredentials,
            LLM_PROVIDER: "anthropic",
            LLM_BASE_URL: loopback,
            LLM_API_KEY: "fixture-only",
            ANTHROPIC_BASE_URL: loopback,
            ANTHROPIC_API_KEY: "fixture-only",
            ANTHROPIC_AUTH_TOKEN: "",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            CLAUDE_CONFIG_DIR: profile,
            CLAUDE_CODE_USE_BEDROCK: "0",
            CLAUDE_CODE_USE_VERTEX: "0",
            CLAUDE_CODE_USE_FOUNDRY: "0",
            CCR_AUTO_MEMORY_EXTRACT: "0",
            CCR_FAST_MODEL: "",
          },
          query(input) {
            assert.equal(input.options.maxTurns, 24);
            reply = scriptedModel(input.options.cwd, scenario, maxTokensObserved);
            return query(input);
          },
        });
        if (gatewayError) throw gatewayError;
        const [result] = report.cases;
        referenceHash ??= result.input_hash;
        assert.equal(result.input_hash, referenceHash);
        assert.equal(result.limits.maxTurns, 24);
        assert.equal(result.limits.timeoutMs, 360000);
        assert.equal(result.limits.maxOutputTokens, maxTokens);
        assert.equal(result.queries.length, 1);
        assert.deepEqual(result.shell_policy_violations, []);
        const shellIds = new Set(
          result.tool_trace
            .filter(
              (event) =>
                event.type === "tool_use" &&
                event.name.toLowerCase() === "bash" &&
                event.input.command === checkCommand,
            )
            .map(({ id }) => id),
        );
        const shellResults = result.tool_trace.filter(
          (event) => event.type === "tool_result" && shellIds.has(event.tool_use_id),
        );
        assert.deepEqual(
          shellResults.map(({ is_error }) => is_error),
          scenario.oralOnly ? [true, false] : [true, false, false],
        );
        const review = result.queries[0].completion_review;
        assert.equal(review.stop_started, 2);
        assert.equal(review.stop_responses, 2);
        assert.equal(review.stop_blocks, 1);
        if (!scenario.oralOnly) assert(review.assistant_after_block >= 1);
        const finalReport = result.queries[0].result_text;
        assert.equal(
          typeof finalReport,
          "string",
          "The fixture must receive a complete public result",
        );
        assert.equal(finalReport.trim(), reviewReport(scenario));
        if (accepted) {
          const extraKey = contentText(shellResults[0].content).match(
            /^\+\s+([A-Z_]+): 'untouched'/m,
          );
          assert(extraKey, "The initial parse diff must identify the unselected key");
          assert(finalReport.includes(`unrelated ${extraKey[1]} key`));
          assert(reviewPaths.every((path) => finalReport.includes(path)));
          assert(finalReport.includes("DOTENV_PREFIX_CHECK_PASSED"));
          assert(finalReport.includes("full upstream suite remains unverified"));
        }
        assert.equal(result.completion_review, "stop-hook-tool-evidence-v1");
        assert.equal(result.passed, accepted, result.error ?? JSON.stringify(result.assertions));
        assert.equal(result.patch_replay_verified, accepted);
        acceptedPatch ??= result.patch;
        assert(acceptedPatch);
        assert.equal(
          result.patch,
          acceptedPatch,
          "Every scenario must produce the same final patch",
        );
        const evidence = review.evidence;
        assert(evidence.stop_block_trace_index <= evidence.final_stop_trace_index);
        let reviewEdit;
        if (scenario.revision) {
          const call = result.tool_trace.findIndex(
            (event) => event.type === "tool_use" && event.name.toLowerCase() === "edit",
          );
          assert(call >= evidence.stop_block_trace_index);
          const { id } = result.tool_trace[call];
          const resultIndex = result.tool_trace.findIndex(
            (event) => event.type === "tool_result" && event.tool_use_id === id,
          );
          assert(call < resultIndex && resultIndex < evidence.self_test.call_trace_index);
          assert.notEqual(result.tool_trace[resultIndex].is_error, true);
          reviewEdit = {
            path: regressionPath,
            tool_use_id: id,
            call_trace_index: call,
            result_trace_index: resultIndex,
          };
        }
        if (!accepted) {
          assert.match(result.error, /Completion review is missing required tool evidence/);
          if (scenario.oralOnly) {
            assert.deepEqual([...evidence.missing_reads].sort(), [...reviewPaths].sort());
            assert.equal(evidence.self_test, null);
          } else {
            assert.deepEqual(evidence.missing_reads, [regressionPath]);
            assert.deepEqual(
              evidence.reads.map(({ path }) => path),
              reviewPaths.filter((path) => path !== regressionPath),
            );
            assert.equal(evidence.self_test.success, true);
            assert.equal(evidence.self_test.reads_completed_before_test, false);
            assert.equal(evidence.post_test_mutation, null);
          }
        } else {
          assert.equal(result.assertions.length, entry.assertions.length);
          assert(
            result.assertions.every(
              (assertion) => assertion.passed && assertion.patch_replay_passed,
            ),
          );
          assert.deepEqual(evidence.reads.map(({ path }) => path).sort(), [...reviewPaths].sort());
          assert(
            evidence.reads.every(
              ({ call_trace_index, result_trace_index }) =>
                evidence.stop_block_trace_index <= call_trace_index &&
                result_trace_index < evidence.self_test.call_trace_index,
            ),
          );
          assert.equal(evidence.self_test.command, checkCommand);
          assert.equal(evidence.self_test.success, true);
          assert(evidence.self_test.result_trace_index < evidence.final_stop_trace_index);
          if (reviewEdit) {
            const revisedRead = evidence.reads.find(({ path }) => path === regressionPath);
            assert(revisedRead.call_trace_index > reviewEdit.result_trace_index);
          }
        }
        assert.equal(maxTokensObserved.length, scenario.modelRequests);
        const outcome = {
          client: label,
          scenario: scenario.name,
          input_hash: result.input_hash,
          evaluator_version: report.evaluator_version,
          limits: {
            max_turns: result.limits.maxTurns,
            case_timeout_ms: result.limits.timeoutMs,
            max_output_tokens: result.limits.maxOutputTokens,
          },
          query_count: result.queries.length,
          query_elapsed_ms: result.queries[0].elapsed_ms,
          duration_ms: result.duration_ms,
          model_requests: maxTokensObserved.length,
          request_max_tokens: maxTokensObserved,
          completion_review: review,
          ...(reviewEdit && { review_edit: reviewEdit }),
          patch_sha256: createHash("sha256").update(result.patch).digest("hex"),
          patch_replay_verified: result.patch_replay_verified,
          final_report: finalReport,
          result: result.passed ? "passed-and-replayed" : "rejected-missing-review-evidence",
        };
        outcomes.push(outcome);
        console.log(
          JSON.stringify({
            client: label,
            scenario: outcome.scenario,
            result: outcome.result,
            model_requests: outcome.model_requests,
            duration_ms: outcome.duration_ms,
          }),
        );
      } finally {
        reply = undefined;
        await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
      }
    }
  }
} finally {
  gateway.closeAllConnections();
  await new Promise((done) => gateway.close(done));
}

const receiptDirectory = join(root, ".claude/evaluations");
mkdirSync(receiptDirectory, { recursive: true });
const receipt = join(receiptDirectory, `dotenv-v3-local-smoke-${Date.now()}-${process.pid}.json`);
writeFileSync(
  receipt,
  `${JSON.stringify(
    {
      suite: suite.version,
      input_hash: referenceHash,
      model_route: "loopback-only",
      external_model_requests: 0,
      outcomes,
    },
    null,
    2,
  )}\n`,
);
console.log(JSON.stringify({ receipt }));
