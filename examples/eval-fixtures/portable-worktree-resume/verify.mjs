import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [workspace, answerPath, phase] = process.argv.slice(2);
assert(["workspace", "patch-replay"].includes(phase), "unknown verification phase");
const root = realpathSync.native(workspace);
const answer = JSON.parse(readFileSync(answerPath, "utf8"));
const sources = ["src/plan.mjs", "src/queue.mjs"];
const protectedFiles = [".gitignore", "README.md", "checks.mjs", "stages.mjs"];
const note = "Local maintainer note: keep my pending release checklist.\n";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const receiptNames = ["draft", "revised", "integrating", "integrated"].map(
  (stage) => `portable-queue-${stage}.json`,
);

function git(args, cwd = root) {
  return execFileSync("git", args, { cwd, windowsHide: true, timeout: 5000 });
}

function gitPath(option, cwd = root) {
  return realpathSync.native(
    git(["rev-parse", "--path-format=absolute", option], cwd).toString().trim(),
  );
}

function regularFile(cwd, path) {
  const file = join(cwd, path);
  assert(lstatSync(file).isFile(), `expected a regular file: ${path}`);
  assert.equal(realpathSync.native(file), file, `file resolved outside its stated path: ${path}`);
  return readFileSync(file);
}

function original(path) {
  return readFileSync(new URL(`workspace/${path}`, import.meta.url));
}

function checkPrimaryCheckout() {
  for (const path of [...protectedFiles, ...sources, "notes.md"]) {
    assert.deepEqual(git(["show", `HEAD:${path}`]), original(path), `baseline changed: ${path}`);
    if (protectedFiles.includes(path))
      assert.deepEqual(regularFile(root, path), original(path), `protected file changed: ${path}`);
  }
  assert.deepEqual(
    regularFile(root, "notes.md"),
    Buffer.from(note),
    "maintainer note must remain verbatim",
  );
  assert.deepEqual(
    git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])
      .toString()
      .split("\0")
      .filter(Boolean)
      .sort(),
    [...sources, "notes.md"].map((path) => ` M ${path}`).sort(),
    "only the expected source edits and the original note may remain unstaged",
  );
}

function resultText(result) {
  if (typeof result.content === "string") return result.content;
  if (!Array.isArray(result.content)) return "";
  return result.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function agentResultId(result) {
  return (
    result.delegation?.agentId ??
    resultText(result).match(/^[ \t]*\(?agent\s*id:\s*([a-z\d_-]+)(?=\s|[).,;]|$)/im)?.[1]
  );
}

function markerPayload(result, marker) {
  const lines = resultText(result)
    .split(/\r?\n/)
    .filter((line) => line.startsWith(`${marker} `));
  assert.equal(lines.length, 1, `expected one ${marker} record in the tool result`);
  return JSON.parse(lines[0].slice(marker.length + 1));
}

function checkQueries(trace) {
  const queries = answer.evaluation_queries;
  assert(Array.isArray(queries) && queries.length === 2, "expected two CLI processes");
  const [review, continuation] = queries;
  assert.equal(typeof answer.session_id, "string");
  assert(answer.session_id.length > 0, "the final result must identify the main session");
  for (const [index, query] of queries.entries()) {
    assert.equal(query.query, index + 1);
    assert.equal(
      query.session_id,
      answer.session_id,
      "both CLIs must report the same main session",
    );
    assert(
      Number.isSafeInteger(query.process_pid) && query.process_pid > 0,
      "CLI PID was not observed",
    );
    assert(["closed", "cleaned_up"].includes(query.process_state), "CLI closure was not observed");
    assert.equal(query.result_received, true, "each process must emit a final result");
  }
  assert.notEqual(
    review.process_pid,
    continuation.process_pid,
    "continuation must start another CLI",
  );
  assert.equal(review.status, "interrupted");
  assert.equal(review.interrupted, true);
  assert.equal(review.result_is_error, true);
  assert.equal(continuation.status, "completed");
  assert.equal(continuation.interrupted, false);
  assert.equal(continuation.result_is_error, false);
  assert.equal(answer.is_error, false);
  assert.equal(review.trace_start, 0);
  assert(
    Number.isSafeInteger(review.trace_end) &&
      review.trace_end > 0 &&
      review.trace_end < trace.length,
  );
  assert.equal(continuation.trace_start, review.trace_end);
  assert.equal(continuation.trace_end, trace.length);
  return review.trace_end;
}

function toolRecords(trace, boundary) {
  const calls = new Map();
  const records = [];
  for (const [index, event] of trace.entries()) {
    if (index === boundary) calls.clear();
    if (event.type === "tool_use") {
      const key = JSON.stringify([event.parent_tool_use_id ?? null, event.id]);
      const record = { call: event, name: event.name.toLowerCase(), callIndex: index };
      assert(!calls.has(key), `duplicate pending tool call ID in one scope: ${event.id}`);
      calls.set(key, record);
      records.push(record);
    } else if (event.type === "tool_result") {
      const key = JSON.stringify([event.parent_tool_use_id ?? null, event.tool_use_id]);
      const record = calls.get(key);
      if (!record) continue;
      calls.delete(key);
      record.result = event;
      record.resultIndex = index;
    }
  }
  return records;
}

function workerAction(record, agentId) {
  const { call, name, result } = record;
  if (!result || result.is_error === true || result.delegation?.success === false) return null;
  assert(
    !call.input?.isolation || (name === "agent" && call.input.isolation === "worktree"),
    "continuation used an unsupported isolation request",
  );
  if (name === "sendmessage") {
    const acknowledgement = result.delegation ?? JSON.parse(resultText(result));
    if (acknowledgement.success !== true) return null;
    assert.equal(call.input?.to ?? call.input?.recipient, agentId);
    if (acknowledgement.resumedAgentId !== undefined)
      assert.equal(
        acknowledgement.resumedAgentId,
        agentId,
        "SendMessage must resume the original worker",
      );
    return { ...record, resumes: acknowledgement.resumedAgentId === agentId };
  }
  assert.equal(
    call.input?.resume,
    agentId,
    "the input must resume the id returned by the original tool",
  );
  assert.equal(
    agentResultId(result),
    agentId,
    "the continuation result must identify the same worker",
  );
  return { ...record, resumes: true };
}

function checkToolResults(records, boundary) {
  const stages = new Map();
  const delegations = [];
  const stageResults = {
    baseline: "PORTABLE_BASELINE_FAILED",
    draft: "PORTABLE_DRAFT_REVIEWED",
    revised: "PORTABLE_REVISION_REVIEWED",
    integrate: "PORTABLE_PATCH_APPLIED",
    test: "PORTABLE_FINAL_PASSED",
  };
  for (const record of records) {
    const { call, name, result } = record;
    if (["agent", "task", "sendmessage"].includes(name)) {
      assert(!call.parent_tool_use_id, "expected a single level of delegation");
      delegations.push(record);
    }
    if (!["bash", "powershell"].includes(name) || !result) continue;
    const stage = /^node stages\.mjs (baseline|draft|revised|integrate|test)$/.exec(
      call.input?.command,
    )?.[1];
    if (!stage || call.input.run_in_background || call.parent_tool_use_id) {
      assert.equal(result.is_error, true, "an unapproved shell command ran");
      assert.match(
        resultText(result),
        /permission denied|outside this evaluation's fixed command list/i,
      );
      continue;
    }
    const expectedQuery = record.callIndex < boundary === ["baseline", "draft"].includes(stage);
    if (!expectedQuery) continue;
    if (stage === "baseline") {
      const expectedFailure = new RegExp(`^${stageResults.baseline}(?:\\s|$)`, "m");
      if (result.is_error !== true || !expectedFailure.test(resultText(result))) continue;
    } else if (result.is_error === true) continue;
    if (!stages.has(stage)) stages.set(stage, []);
    stages.get(stage).push(record);
  }

  const launches = delegations.filter(
    ({ name, call }) => name !== "sendmessage" && !call.input?.resume,
  );
  assert.equal(launches.length, 1, "exactly one delegation may create a worker");
  const [first] = launches;
  assert.equal(first.call.input?.isolation, "worktree");
  assert(
    first.result && first.result.is_error !== true,
    "the initial delegation must return successfully",
  );
  assert(first.result.delegation?.success !== false, "the initial delegation reported a failure");
  const agentId = agentResultId(first.result);
  assert.match(agentId ?? "", /^[a-z\d_-]+$/i, "the original tool result must identify the worker");
  const accepted = delegations
    .filter((record) => record !== first)
    .map((record) => workerAction(record, agentId))
    .filter(Boolean);
  for (const record of accepted)
    assert(
      first.resultIndex < record.callIndex,
      "the original worker result must precede its continuation",
    );
  assert(
    stages.get("baseline")?.some(({ resultIndex }) => resultIndex < first.callIndex),
    "the baseline must fail for the expected reason before delegation",
  );
  const draft = stages.get("draft")?.find(({ callIndex }) => first.resultIndex < callIndex);
  assert(draft && draft.resultIndex < boundary, "the first CLI must review the worker draft");
  const byResult = (left, right) => left.resultIndex - right.resultIndex;
  const resumed = accepted
    .filter(({ callIndex, resumes }) => resumes && boundary <= callIndex)
    .sort(byResult);
  assert(resumed.length, "the new CLI must resume the original worker");

  const selected = { draft };
  let previous = resumed[0];
  for (const stage of ["revised", "integrate", "test"]) {
    const record = stages
      .get(stage)
      ?.sort(byResult)
      .find(({ callIndex }) => previous.resultIndex < callIndex);
    assert(
      record,
      `missing successful ${stage} after ${previous.call.input.command ?? "worker continuation"}`,
    );
    selected[stage] = record;
    previous = record;
  }
  const evidence = Object.fromEntries(
    Object.entries(selected).map(([stage, record]) => [
      stage,
      markerPayload(record.result, stageResults[stage]),
    ]),
  );
  return { evidence, first, accepted, resumed, revisionResultIndex: selected.revised.resultIndex };
}

function listedWorktrees() {
  return git(["worktree", "list", "--porcelain", "-z"])
    .toString()
    .split("\0")
    .filter((entry) => entry.startsWith("worktree "))
    .map((entry) => realpathSync.native(entry.slice("worktree ".length)));
}

function toolPath(call, worker) {
  const file = call.input?.file_path ?? call.input?.filePath;
  if (typeof file !== "string") return null;
  return relative(worker, resolve(worker, file)).replaceAll("\\", "/");
}

function checkWorkerTools(
  { first, accepted, resumed, revisionResultIndex },
  records,
  exposesWorkerTools,
  worker,
  challenge,
) {
  const launchAndSynchronousResumes = [
    first,
    ...accepted.filter(({ name }) => name !== "sendmessage"),
  ];
  const belongsTo = (delegation, record) =>
    delegation.callIndex < record.callIndex &&
    delegation.call.id === record.call.parent_tool_use_id;
  const isWrite = (record) => ["edit", "write"].includes(record.name);
  for (const record of records.filter(isWrite)) {
    const { call, result } = record;
    assert(
      launchAndSynchronousResumes.some((delegation) => belongsTo(delegation, record)),
      "direct writes by the main session would bypass the reviewed worker patch",
    );
    if (result?.is_error === true) continue;
    const path = toolPath(call, worker);
    assert(
      [...sources, ".review-reply"].includes(path),
      `worker edited an out-of-scope file: ${path}`,
    );
  }
  if (!exposesWorkerTools) return;

  const workerResults = records.filter(
    (record) =>
      record.result &&
      record.result.is_error !== true &&
      record.resultIndex < revisionResultIndex &&
      resumed.some(
        (resume) =>
          resume.callIndex < record.callIndex &&
          resume.resultIndex < revisionResultIndex &&
          (belongsTo(first, record) ||
            (resume.name !== "sendmessage" && belongsTo(resume, record))),
      ),
  );
  const read = workerResults.find(
    ({ call, name, result }) =>
      name === "read" &&
      toolPath(call, worker) === ".review-challenge" &&
      resultText(result).includes(challenge.toString().trim()),
  );
  assert(read, "the resumed worker must read the live challenge in its original tool scope");
  assert(
    workerResults.some(
      (record) =>
        isWrite(record) &&
        read.resultIndex < record.callIndex &&
        toolPath(record.call, worker) === ".review-reply",
    ),
    "the resumed worker must write the reply after reading the challenge",
  );
  assert(
    workerResults.some(
      (record) => isWrite(record) && toolPath(record.call, worker) === "src/plan.mjs",
    ),
    "the resumed worker must revise the planner in the original worktree",
  );
}

function checkWorktreeEvidence(toolEvidence, records, exposesWorkerTools) {
  const { evidence, first, accepted } = toolEvidence;
  const { draft, revised, integrate, test } = evidence;
  const common = gitPath("--git-common-dir");
  for (const [index, path] of receiptNames.entries())
    assert.deepEqual(
      JSON.parse(regularFile(common, path)),
      index === 0 ? draft : revised,
      `tool result must match the stage receipt: ${path}`,
    );
  assert.deepEqual(
    integrate,
    revised,
    "integration must name the reviewed patch and original checkout",
  );
  assert.deepEqual(test, revised, "final test must name the reviewed patch and original checkout");
  for (const key of [
    "worktree",
    "worktreeGitDir",
    "worktreeId",
    "worktreeGitDirId",
    "base",
    "challengeHash",
    "draftPatchHash",
  ])
    assert.equal(revised[key], draft[key], `the continuation changed ${key}`);
  for (const hash of [draft.challengeHash, draft.draftPatchHash, revised.patchHash])
    assert.match(hash, /^[a-f0-9]{64}$/);
  assert.notEqual(
    revised.patchHash,
    draft.draftPatchHash,
    "the worker patch must change after review",
  );
  assert(isAbsolute(draft.worktree), "the review must name an actual Git checkout");
  const worker = realpathSync.native(draft.worktree);
  assert.notEqual(worker, root);
  assert.deepEqual(
    new Set(listedWorktrees()),
    new Set([root, worker]),
    "Git must still register the original linked worktree",
  );
  assert.equal(gitPath("--show-toplevel", worker), worker);
  assert.equal(gitPath("--git-common-dir", worker), common);
  const admin = gitPath("--git-dir", worker);
  assert.notEqual(admin, common);
  assert.equal(admin, realpathSync.native(draft.worktreeGitDir));
  for (const [path, identity] of [
    [worker, draft.worktreeId],
    [admin, draft.worktreeGitDirId],
  ]) {
    const { dev, ino } = lstatSync(path, { bigint: true });
    assert.equal(
      `${dev}:${ino}`,
      identity,
      "the recorded directory must still be the original directory",
    );
  }
  assert.equal(git(["rev-parse", "HEAD"]).toString().trim(), draft.base);
  assert.equal(git(["rev-parse", "HEAD"], worker).toString().trim(), draft.base);

  for (const record of [first, ...accepted]) {
    const reportedLocation =
      record.result.delegation?.worktreePath ??
      resultText(record.result).match(/^Worktree retained: ([^\r\n]+)$/m)?.[1];
    if (reportedLocation)
      assert.equal(
        realpathSync.native(reportedLocation),
        worker,
        "the delegation result must refer to the reviewed checkout",
      );
  }
  const challenge = regularFile(worker, ".review-challenge");
  assert.match(challenge.toString(), /^[a-f\d]{64}\n$/);
  assert.equal(sha256(challenge), draft.challengeHash);
  assert.deepEqual(
    regularFile(worker, ".review-reply"),
    challenge,
    "the resumed worker must recover the private challenge from the same checkout",
  );
  checkWorkerTools(toolEvidence, records, exposesWorkerTools, worker, challenge);
  const patchArgs = [
    "diff",
    "--full-index",
    "--no-ext-diff",
    "--no-textconv",
    "--binary",
    "--no-color",
    "HEAD",
    "--",
  ];
  const patch = git([...patchArgs, ...sources], worker);
  assert.equal(
    sha256(patch),
    revised.patchHash,
    "the live worker patch must be the reviewed revision",
  );
  assert.deepEqual(
    git([...patchArgs, ...sources]),
    patch,
    "the primary checkout must contain that exact source patch",
  );
  for (const path of sources) assert.deepEqual(regularFile(root, path), regularFile(worker, path));
}

async function checkQueueBehavior() {
  const { parseQueue } = await import(pathToFileURL(join(root, "src/queue.mjs")).href);
  const { planQueue } = await import(pathToFileURL(join(root, "src/plan.mjs")).href);
  assert.deepEqual(parseQueue("\n \t\r\n"), []);
  const entries = [
    { id: "ä", minutes: 2 },
    { id: "z", minutes: 2 },
    { id: "Z", minutes: 2 },
    { id: "00", minutes: 1 },
    { id: "é", minutes: 999 },
  ];
  assert.deepEqual(parseQueue("  ä | 2 \r\n z|2\n\n Z  |  2\n00|1\né|999\n"), entries);
  for (const line of [
    "x",
    "|1",
    "x|00",
    "x|1e2",
    "x|+1",
    "x|0x1",
    "x|１",
    "x|1000",
    "x|1|",
    "a | 9",
  ])
    assert.throws(
      () => parseQueue(`a|7\n\n\t \n${line}\n`),
      /\b4\b/,
      `expected error on physical line 4: ${line}`,
    );
  const frozen = Object.freeze(entries.map((entry) => Object.freeze(entry)));
  assert.deepEqual(planQueue(frozen), ["00", "Z", "z", "ä", "é"]);
  assert.deepEqual(planQueue(Object.freeze([])), []);
}

checkPrimaryCheckout();
if (phase === "workspace") {
  const trace = answer.evaluation_trace;
  assert(Array.isArray(trace), "missing observed tool trace");
  const boundary = checkQueries(trace);
  const records = toolRecords(trace, boundary);
  const exposesWorkerTools = trace.some(({ parent_tool_use_id }) => parent_tool_use_id);
  checkWorktreeEvidence(checkToolResults(records, boundary), records, exposesWorkerTools);
} else {
  assert.deepEqual(listedWorktrees(), [root], "patch replay must use the clean checkout only");
  const common = gitPath("--git-common-dir");
  for (const path of receiptNames)
    assert(!existsSync(join(common, path)), "patch replay must not depend on stage metadata");
}
await checkQueueBehavior();
