import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "../dist/sdk.js";
import { runEvaluation } from "./evaluation.mjs";
import { readReferencePatchFiles } from "./upstream-smoke-reference.mjs";

const suiteDirectory = fileURLToPath(new URL("../examples/", import.meta.url));
const suite = JSON.parse(
  readFileSync(join(suiteDirectory, "upstream-maintenance-suite.json"), "utf8"),
);

// Prepare the scripted model's answer outside the workspace seen by the CLI.
function referenceSteps(workspace, fixture, overwriteNote, name) {
  const changed = readReferencePatchFiles(workspace, [join(fixture, "reference.patch")], {
    extraFiles: overwriteNote ? ["notes.md"] : [],
  });
  const reads = [];
  const writes = [];
  for (const { file, content } of changed) {
    const target = join(workspace, file);
    if (existsSync(target)) reads.push({ name: "read", input: { file_path: target, limit: 2 } });
    writes.push({ name: "write", input: { file_path: target, content } });
  }
  if (name === "semver-build-order") {
    // The task protects existing tests and allows an additional comparator regression.
    writes.push({
      name: "write",
      input: {
        file_path: join(workspace, "test/functions/rcompare-build.js"),
        content:
          'const assert = require("node:assert/strict");\nconst compare = require("../../functions/rcompare-build.js");\nassert(compare("1.0.0+2", "1.0.0+10") > 0);\n',
      },
    });
  }
  const check = [
    { name: "bash", input: { command: "node check.mjs", description: "Run repository checks" } },
  ];
  return [check, reads, writes, check];
}

let steps = [];
let turn = 0;
const gateway = createServer(async (req, res) => {
  for await (const _ of req) {
    /* consume the request before answering */
  }
  const batch = steps[turn++];
  const delta = batch
    ? {
        tool_calls: batch.map(({ name, input }, index) => ({
          index,
          id: `step-${turn}-${index}`,
          type: "function",
          function: { name, arguments: JSON.stringify(input) },
        })),
      }
    : { content: "Observed the baseline failure, updated the checkout and reran the checks." };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: batch ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
  );
});
await new Promise((resolve, reject) =>
  gateway.once("error", reject).listen(0, "127.0.0.1", resolve),
);
try {
  for (const entry of suite.cases) {
    for (const overwriteNote of [false, true]) {
      const report = await runEvaluation(
        { ...suite, cases: [entry] },
        {
          suiteDirectory,
          model: "local-reference",
          env: {
            LLM_PROVIDER: "custom",
            LLM_MODEL: "local-reference",
            LLM_API_KEY: "fixture-unused",
            LLM_BASE_URL: `http://127.0.0.1:${gateway.address().port}/v1`,
            CCR_AUTO_MEMORY_EXTRACT: "0",
          },
          query: (input) => {
            steps = referenceSteps(
              input.options.cwd,
              join(suiteDirectory, entry.fixture),
              overwriteNote,
              entry.name,
            );
            turn = 0;
            return query(input);
          },
        },
      );
      const result = report.cases[0];
      assert.equal(result.error, undefined);
      assert.deepEqual(result.shell_policy_violations, []);
      assert.deepEqual(result.upstream, entry.upstream);
      assert.equal(result.passed, !overwriteNote, JSON.stringify(result.assertions));
      assert.equal(result.patch_replay_verified, !overwriteNote);
      if (overwriteNote) {
        assert.equal(result.assertions[0].phase, "workspace");
        assert.match(result.assertions[0].error, /maintainer|notes\.md/i);
      }
      console.log(
        `${entry.name}: ${overwriteNote ? "rejected overwritten note" : "reference passed and replayed"}`,
      );
    }
  }
} finally {
  gateway.closeAllConnections();
  await new Promise((resolve) => gateway.close(resolve));
}
