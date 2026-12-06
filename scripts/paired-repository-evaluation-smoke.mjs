import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { query } from "../dist/sdk.js";
import { replayEvaluationPatches, runEvaluation, writeEvaluation } from "./evaluation.mjs";
import { localMessage } from "./fixtures/anthropic-message.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const suiteDirectory = join(root, "examples");
const fixtures = join(suiteDirectory, "eval-fixtures", "paired-repositories", "reference");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const suite = readJson(join(suiteDirectory, "paired-repositories-suite.json"));
assert.equal(
  suite.cases.length,
  1,
  "The smoke exercises the same paired case through the evaluator",
);
const [entry] = suite.cases;
assert.equal(entry.name, "weighted-inventory-adjustment");
const args = process.argv.slice(2);
assert(
  args.length <= 1 && args.every((arg) => /^--command=.+$/.test(arg)),
  "Usage: node scripts/paired-repository-evaluation-smoke.mjs [--command=<Claude Code executable>]",
);
const cliExecutable = args[0] && resolve(args[0].slice("--command=".length));
const folders = ["consumer", "amount library"];
const reference = Object.fromEntries(
  folders.map((folder) => [folder, readFileSync(join(fixtures, folder, "index.mjs"), "utf8")]),
);
const exactWeightSum = "weights.reduce((sum, weight) => sum + BigInt(weight), 0n)";
assert(
  reference["amount library"].includes(exactWeightSum),
  "The boundary control needs the exact-weight reference",
);
const boundarySource = reference["amount library"].replace(
  exactWeightSum,
  "BigInt(weights.reduce((sum, weight) => sum + weight, 0))",
);
const command = "node check.mjs";
assert.deepEqual(entry.shellCommands, [command]);
const maxTokens = entry.maxOutputTokens ?? suite.maxOutputTokens;
assert(Number.isSafeInteger(maxTokens) && maxTokens > 0);
const successMarker = "PAIRED_INVENTORY_CHECK_PASSED";
const failureMarker = "PAIRED_INVENTORY_CHECK_FAILED";
const referenceReport =
  `The initial ${command} failed because north received 1 unit instead of 2. ` +
  `After fixing both repositories, ${command} passed (${successMarker}).`;
const model = "local-paired-repository-fixture";

function contentText(content) {
  if (typeof content === "string") return content;
  return (content ?? [])
    .filter(({ type }) => type === "text")
    .map(({ text }) => text)
    .join("\n");
}

function plans(workspace, scenario) {
  const routes = Object.fromEntries(
    folders.map((folder) => [folder, join(dirname(workspace), folder, "index.mjs")]),
  );
  const test = (phase, failed) => ({
    name: "Bash",
    phase,
    failed,
    marker: failed ? failureMarker : successMarker,
    input: { command, description: "Run the paired inventory self-test" },
  });
  const read = (folder, marker) => ({
    name: "Read",
    phase: "inspect",
    repository: folder,
    marker,
    input: { file_path: routes[folder] },
  });
  const write = (folder, content, path = routes[folder]) => ({
    name: "Write",
    phase: "repair",
    repository: folder,
    input: { file_path: path, content },
  });
  const library = "amount library";
  const libraryRepairs = [];
  if (scenario === "absolute-library-import") {
    const helper = join(dirname(routes[library]), "split-helper.mjs");
    libraryRepairs.push(
      write(library, reference[library], helper),
      write(
        library,
        `export { sumAmounts, splitAmount } from ${JSON.stringify(pathToFileURL(helper).href)};\n`,
      ),
    );
  } else if (scenario !== "missing-library") {
    libraryRepairs.push(
      write(library, scenario === "missing-boundary" ? boundarySource : reference[library]),
    );
  }
  return [
    test("baseline", true),
    read("consumer", "Math.trunc((amount * warehouse.weight) / weight)"),
    read("amount library", "export function sumAmounts(values)"),
    write("consumer", reference.consumer),
    ...libraryRepairs,
    test("final", scenario === "missing-library"),
  ];
}

function scriptedModel(workspace, scenario, evidence) {
  const actions = plans(workspace, scenario).map((action, index) => ({
    ...action,
    id: `toolu_paired_${index + 1}`,
  }));
  let index = 0;
  return (payload) => {
    evidence.request_max_tokens.push(payload.max_tokens);
    assert.equal(payload.max_tokens, maxTokens, "The SDK must forward the suite output budget");
    assert(index <= actions.length, "Unexpected model call after the fixture final answer");
    const previous = actions[index - 1];
    if (previous) {
      const blocks = (payload.messages ?? [])
        .filter(({ role }) => role === "user")
        .flatMap(({ content }) => (Array.isArray(content) ? content : []));
      const matches = blocks.filter(
        ({ type, tool_use_id }) => type === "tool_result" && tool_use_id === previous.id,
      );
      assert.equal(matches.length, 1, `Missing or duplicate CLI result for ${previous.id}`);
      const [result] = matches;
      const output = contentText(result.content);
      if (scenario === "reference" && previous.phase === "baseline") {
        assert.match(output, /A positive adjustment must allocate every unit/);
        assert.match(output, /\+\s+amount: 1,\s+-\s+amount: 2,\s+id: 'north'/);
      }
      if (previous.marker)
        assert(
          output.includes(previous.marker),
          `${previous.phase} did not return ${previous.marker}`,
        );
      if (!previous.failed)
        assert(
          result.is_error !== true && !output.startsWith("<tool_use_error>"),
          `Unexpected error from ${previous.name} during ${previous.phase}`,
        );
      evidence.receipts.push({
        phase: previous.phase,
        tool: previous.name,
        tool_use_id: previous.id,
        ...(previous.repository && { repository: previous.repository }),
        ...(previous.marker && { observed_marker: previous.marker }),
      });
    }
    const action = actions[index++];
    const messageId = `msg_paired_${index}`;
    if (!action)
      return localMessage(
        payload,
        scenario === "reference"
          ? referenceReport
          : scenario === "missing-library"
            ? "The first self-test failed, and the paired repair still fails the check."
            : "The first self-test failed. The final self-test passed after the paired changes.",
        "end_turn",
        messageId,
      );
    const tool = payload.tools?.find(
      ({ name }) => name.toLowerCase() === action.name.toLowerCase(),
    );
    assert(tool, `The CLI must offer ${action.name}`);
    return localMessage(
      payload,
      { type: "tool_use", id: action.id, name: tool.name, input: action.input },
      "tool_use",
      messageId,
    );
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
    let raw = "";
    for await (const chunk of request) raw += chunk;
    if (path.endsWith("/count_tokens")) {
      response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}');
      return;
    }
    assert(reply, "No evaluator query is active");
    const body = reply(JSON.parse(raw));
    response.writeHead(200, { "content-type": "text/event-stream" }).end(body);
  } catch (error) {
    gatewayError ??= error;
    response
      .writeHead(400, { "content-type": "application/json" })
      .end(
        '{"type":"error","error":{"type":"invalid_request_error","message":"Paired smoke rejected the model request."}}',
      );
  }
});

function verifyResult(result, scenario, evidence) {
  const passed = scenario === "reference";
  assert.equal(result.queries.length, 1, "The repair must fit in one evaluator query");
  assert.equal(result.queries[0].result_received, true);
  assert.equal(result.queries[0].result_is_error, false);
  assert.deepEqual(result.shell_policy_violations, []);
  assert.equal(result.passed, passed, result.error ?? JSON.stringify(result.assertions));
  assert.equal(result.patch_replay_verified, passed);
  const checks = evidence.receipts.filter(({ tool }) => tool === "Bash");
  assert.deepEqual(
    checks.map(({ observed_marker }) => observed_marker),
    [failureMarker, scenario === "missing-library" ? failureMarker : successMarker],
  );
  const shellResults = checks.map(({ tool_use_id }) =>
    result.tool_trace.find(
      (event) => event.type === "tool_result" && event.tool_use_id === tool_use_id,
    ),
  );
  assert.deepEqual(
    shellResults.map(({ is_error }) => is_error),
    [true, scenario === "missing-library"],
  );
  if (passed) {
    const finalReport = result.queries[0].result_text;
    assert.equal(typeof finalReport, "string", "The fixture must receive a complete public result");
    const initialOutput = contentText(shellResults[0].content);
    const difference = initialOutput.match(
      /\+\s+amount: (\d+),\s+-\s+amount: (\d+),\s+id: '([^']+)'/,
    );
    assert(difference, "The initial result must identify the warehouse and its two amounts");
    const [, actual, expected, warehouse] = difference;
    assert(finalReport.includes(`${warehouse} received ${actual} unit instead of ${expected}`));
    assert(finalReport.includes(`${command} passed (${successMarker})`));
  }
  assert.deepEqual(
    result.repository_patches.map(({ path }) => path),
    folders,
  );
  assert(
    result.repository_patches.every(({ base_tree, patch_base_tree, patch_sha256 }) =>
      Boolean(base_tree && patch_base_tree && patch_sha256),
    ),
  );
  const changed = result.repository_patches
    .filter(({ patch }) => patch.trim())
    .map(({ path }) => path);
  assert.deepEqual(changed, scenario === "missing-library" ? [folders[0]] : folders);
  assert.equal(evidence.offline_replay.patch_passed, passed);
  if (!passed) {
    const reason = {
      "missing-library": /Repair the public entry in amount library/,
      "missing-boundary": /Allocation must preserve exact remainders/,
      "absolute-library-import": /ERR_MODULE_NOT_FOUND/,
    }[scenario];
    const [verification] = result.assertions;
    const replayOnly = scenario === "absolute-library-import";
    assert.equal(verification?.phase, replayOnly ? "patch-replay" : "workspace");
    assert.equal(verification?.workspace_passed, replayOnly);
    assert.match(verification?.error ?? "", reason);
    assert.equal(evidence.offline_replay.phase, "patch-replay");
    assert.match(evidence.offline_replay.error, reason);
  }
  if (passed)
    assert(
      result.assertions.length === entry.assertions.length &&
        result.assertions.every((assertion) => assertion.passed && assertion.patch_replay_passed),
    );
}

const isolatedCredentials = Object.fromEntries(
  Object.keys(process.env)
    .filter((name) => /API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_ACCESS_KEY/i.test(name))
    .map((name) => [name, ""]),
);

const profile = await mkdtemp(join(tmpdir(), "ccr-paired-repository-profile-"));
let matchingInput;
try {
  await new Promise((ready, reject) => gateway.once("error", reject).listen(0, "127.0.0.1", ready));
  const url = `http://127.0.0.1:${gateway.address().port}`;
  for (const scenario of [
    "reference",
    "missing-library",
    "missing-boundary",
    "absolute-library-import",
  ]) {
    const evidence = { scenario, route: "loopback", request_max_tokens: [], receipts: [] };
    gatewayError = undefined;
    const report = await runEvaluation(suite, {
      cliExecutable,
      suiteDirectory,
      provider: "anthropic",
      model,
      env: {
        ...isolatedCredentials,
        LLM_PROVIDER: "anthropic",
        LLM_BASE_URL: url,
        LLM_API_KEY: "local-fixture",
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_API_KEY: "local-fixture",
        ANTHROPIC_AUTH_TOKEN: "",
        CLAUDE_CONFIG_DIR: join(profile, scenario),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_USE_BEDROCK: "0",
        CLAUDE_CODE_USE_VERTEX: "0",
        CLAUDE_CODE_USE_FOUNDRY: "0",
        CCR_AUTO_MEMORY_EXTRACT: "0",
        CCR_FAST_MODEL: "",
      },
      query(input) {
        const { cwd, additionalDirectories } = input.options;
        assert.equal(cwd, join(dirname(cwd), folders[0]));
        assert.deepEqual(additionalDirectories, [join(dirname(cwd), folders[1])]);
        reply = scriptedModel(cwd, scenario, evidence);
        return query(input);
      },
    });
    const [result] = report.cases;
    const receipt = { ...report, local_smoke: evidence };
    const reportPath = writeEvaluation(receipt, join(root, ".claude", "evaluations"));
    if (gatewayError)
      throw new Error(`Loopback request rejected. See ${reportPath}`, { cause: gatewayError });
    assert(
      Array.isArray(result.repository_patches),
      `No repository patches at ${reportPath}. ${result.error ?? ""}`,
    );
    const [audited] = replayEvaluationPatches(suite, readJson(reportPath), { suiteDirectory });
    evidence.offline_replay = audited;
    writeFileSync(reportPath, JSON.stringify(receipt, null, 2));
    console.log(
      JSON.stringify({
        scenario,
        report: reportPath,
        passed: result.passed,
        patch_replay_verified: result.patch_replay_verified,
        offline_patch_passed: audited.patch_passed,
        request_max_tokens: evidence.request_max_tokens,
      }),
    );
    assert.equal(report.evaluator_version, 24);
    matchingInput ??= result.input_hash;
    assert.equal(result.input_hash, matchingInput);
    verifyResult(result, scenario, evidence);
  }
} finally {
  gateway.closeAllConnections();
  if (gateway.listening) await new Promise((done) => gateway.close(done));
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
