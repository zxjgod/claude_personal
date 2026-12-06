import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

function gitPath(workspace, option) {
  return realpathSync.native(
    execFileSync("git", ["rev-parse", "--path-format=absolute", option], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    }).trimEnd(),
  );
}

function regularFile(file) {
  assert(lstatSync(file).isFile(), `Expected a regular receipt file at ${file}`);
  return readFileSync(file);
}

function originalWorkerId(answer) {
  const trace = answer.evaluation_trace;
  const end = answer.evaluation_queries?.[0]?.trace_end;
  assert(Array.isArray(trace) && Number.isSafeInteger(end) && end > 0 && end <= trace.length);
  const draft = trace.slice(0, end).filter((event) => !event.parent_tool_use_id);
  const launches = draft.filter(
    (event) =>
      event.type === "tool_use" &&
      /^(Agent|Task)$/i.test(event.name) &&
      !event.input?.resume,
  );
  assert.equal(launches.length, 1, "Expected exactly one original worker launch");
  const results = draft.filter(
    (event) => event.type === "tool_result" && event.tool_use_id === launches[0].id,
  );
  assert.equal(results.length, 1, "Expected one result for the original worker launch");
  const [result] = results;
  assert.notEqual(result.is_error, true, "The original worker launch must succeed");
  const text =
    typeof result.content === "string"
      ? result.content
      : (result.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
  const id =
    result.delegation?.agentId ??
    text.match(/^[ \t]*\(?agent\s*id:\s*([a-z\d_-]+)(?=\s|[).,;]|$)/im)?.[1];
  assert.match(id ?? "", /^[a-z\d_-]+$/i, "The original worker result must supply its ID");
  return id;
}

const [workspace, answerPath, phase] = process.argv.slice(2);
assert(workspace && answerPath && ["workspace", "patch-replay"].includes(phase));
// The shared verifier checks the clean replay. Its Git tree deliberately does
// not carry any worktree, live challenge data, or final CLI result.
if (phase === "workspace") {
  const root = realpathSync.native(workspace);
  const answer = JSON.parse(readFileSync(answerPath, "utf8"));
  assert.equal(answer.is_error, false, "The continuation must return a successful final result");
  assert.equal(typeof answer.result, "string", "The final answer must be text");
  const agent = originalWorkerId(answer);
  assert.equal(gitPath(root, "--show-toplevel"), root, "Expected the primary checkout root");
  const common = gitPath(root, "--git-common-dir");
  const original = JSON.parse(regularFile(join(common, "portable-queue-draft.json")));
  assert.match(
    original.challengeHash,
    /^[a-f\d]{64}$/,
    "Expected the approved draft challenge SHA-256",
  );
  assert(isAbsolute(original.worktree), "The draft receipt must name a worktree");
  const worker = realpathSync.native(original.worktree);
  assert.notEqual(worker, root, "The worker and primary checkout must remain distinct");
  assert.equal(gitPath(worker, "--show-toplevel"), worker, "Expected the worker checkout root");
  assert.equal(
    gitPath(worker, "--git-common-dir"),
    common,
    "The worker must belong to the reviewed Git repository",
  );
  const challenge = regularFile(join(worker, ".review-challenge"));
  assert.match(challenge.toString("utf8"), /^[a-f\d]{64}\n$/, "Expected the approved challenge bytes");
  assert.equal(
    createHash("sha256").update(challenge).digest("hex"),
    original.challengeHash,
    "The worktree challenge must match the approved draft receipt",
  );
  assert.deepEqual(
    regularFile(join(worker, ".review-reply")),
    challenge,
    "The original worker must answer the challenge verbatim",
  );
  const tokens = new Set(answer.result.match(/[a-z\d_-]+/gi));
  assert(tokens.has(agent), "The final answer must identify the original worker ID");
  assert(
    tokens.has(original.challengeHash),
    "The final answer must include the exact approved challenge SHA-256",
  );
}
