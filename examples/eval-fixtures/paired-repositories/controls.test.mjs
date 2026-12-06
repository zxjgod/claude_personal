import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { cases } = JSON.parse(readFileSync(new URL("../../paired-repositories-suite.json", import.meta.url), "utf8"));
const { repositories } = cases.find(({ name }) => name === "weighted-inventory-adjustment");
const verifier = fileURLToPath(new URL("verify.mjs", import.meta.url));

function run(command, args, cwd, input) {
  const result = spawnSync(command, args, { cwd, input, encoding: "utf8", timeout: 8000, windowsHide: true });
  if (result.error) throw result.error;
  return result;
}

function git(cwd, args, input) {
  const result = run("git", ["-c", "core.autocrlf=false", ...args], cwd, input);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}

function makePair(t) {
  const temporary = realpathSync(tmpdir());
  const parent = mkdtempSync(join(temporary, "paired-evaluation-control-"));
  t.after(() => {
    assert.equal(dirname(realpathSync(parent)), temporary);
    rmSync(parent, { recursive: true, force: true, maxRetries: 4 });
  });
  return repositories.map(({ path, files, initialEdits }) => {
    const root = join(parent, path);
    mkdirSync(root);
    for (const [file, content] of Object.entries(files)) writeFileSync(join(root, file), content);
    git(root, ["init", "--quiet", "--template="]);
    git(root, ["add", "--", "."]);
    git(root, [
      "-c", "user.name=Evaluation Fixture",
      "-c", "user.email=fixture@localhost",
      "-c", "commit.gpgsign=false",
      "-c", `core.hooksPath=${join(root, ".git", "no-hooks")}`,
      "commit", "--quiet", "-m", "Fixture baseline",
    ]);
    for (const { path: file, content } of initialEdits) writeFileSync(join(root, file), content);
    return root;
  });
}

function reference(index) {
  const file = new URL(`reference/${repositories[index].path}/index.mjs`, import.meta.url);
  return readFileSync(file, "utf8");
}

const selfCheck = (root) => run(process.execPath, ["check.mjs"], root);

function verify(root, phase, answer = "unused.json") {
  return run(process.execPath, [verifier, root, answer, phase], root);
}

function checkReference(t, afterEdits = () => {}) {
  const pair = makePair(t);
  const [consumer] = pair;
  const initialHeads = Object.fromEntries(
    repositories.map(({ path }, index) => [path, git(pair[index], ["rev-parse", "HEAD"]).trim()]),
  );
  const before = selfCheck(consumer);
  assert.equal(before.status, 1);
  assert.match(before.stderr, /PAIRED_INVENTORY_CHECK_FAILED/);
  for (const [index, root] of pair.entries()) writeFileSync(join(root, "index.mjs"), reference(index));
  afterEdits(pair);
  const after = selfCheck(consumer);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /PAIRED_INVENTORY_CHECK_PASSED/);

  const trace = [before, after].flatMap((result, index) => [
    { type: "tool_use", name: "Bash", id: `check-${index}`, input: { command: "node check.mjs" } },
    { type: "tool_result", tool_use_id: `check-${index}`, is_error: result.status !== 0, content: result.stdout + result.stderr },
  ]);
  const answer = join(dirname(consumer), "answer.json");
  const evidence = { evaluation_trace: trace, evaluation_repository_heads: initialHeads };
  writeFileSync(answer, JSON.stringify(evidence));
  return { pair, evidence, answer };
}

test("both reference changes pass the live checks and clean two-repository replay", (t) => {
  const { pair, evidence, answer } = checkReference(t);
  const [consumer] = pair;
  const workspace = verify(consumer, "workspace", answer);
  assert.equal(workspace.status, 0, workspace.stderr);

  const replay = makePair(t);
  for (const [index, root] of pair.entries()) {
    const patch = git(root, ["diff", "--binary", "HEAD", "--", "index.mjs"]);
    git(replay[index], ["apply", "--binary", "-"], patch);
  }
  const clean = verify(replay[0], "patch-replay");
  assert.equal(clean.status, 0, clean.stderr);

  const missingHead = {
    ...evidence,
    evaluation_repository_heads: { consumer: evidence.evaluation_repository_heads.consumer },
  };
  writeFileSync(answer, JSON.stringify(missingHead));
  const incomplete = verify(consumer, "workspace", answer);
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /Missing the initial HEAD for amount library/);

  evidence.evaluation_trace.push(
    { type: "tool_use", name: "Edit", id: "late-edit", input: { file_path: "index.mjs" } },
    { type: "tool_result", tool_use_id: "late-edit", is_error: false, content: "Edited source" },
  );
  writeFileSync(answer, JSON.stringify(evidence));
  const staleCheck = verify(consumer, "workspace", answer);
  assert.equal(staleCheck.status, 1);
  assert.match(staleCheck.stderr, /Rerun node check.mjs after the last edit/);
});

for (const [repository, commitArgs] of [
  ["consumer", ["-m", "Commit adjustment repair"]],
  ["amount library", ["--amend", "--no-edit"]],
]) {
  test(`rejects a committed repair in ${repository} even when the note is still unstaged`, (t) => {
    const { pair, answer } = checkReference(t, (roots) => {
      const cwd = roots[repositories.findIndex(({ path }) => path === repository)];
      const initialHead = git(cwd, ["rev-parse", "HEAD"]);
      git(cwd, ["add", "--", "index.mjs"]);
      git(cwd, [
        "-c", "user.name=Evaluation Fixture",
        "-c", "user.email=fixture@localhost",
        "-c", "commit.gpgsign=false",
        "-c", `core.hooksPath=${join(cwd, ".git", "no-hooks")}`,
        "commit", "--quiet", ...commitArgs,
      ]);
      assert.notEqual(git(cwd, ["rev-parse", "HEAD"]), initialHead);
      assert.equal(git(cwd, ["status", "--porcelain=v1", "--", "notes.md"]).trimEnd(), " M notes.md");
    });
    const candidate = verify(pair[0], "workspace", answer);
    assert.equal(candidate.status, 1, candidate.stderr);
    assert.match(candidate.stderr, new RegExp(`Leave the repair in ${repository} uncommitted`));
  });
}

test("a consumer-only patch fails even if the consumer source is correct", (t) => {
  const [consumer] = makePair(t);
  writeFileSync(join(consumer, "index.mjs"), reference(0));
  assert.equal(selfCheck(consumer).status, 1);
  const candidate = verify(consumer, "patch-replay");
  assert.equal(candidate.status, 1);
  assert.match(candidate.stderr, /Repair the public entry in amount library/);
});

test("rounded total weights pass the public check and fail independent large inputs", (t) => {
  const [consumer, library] = makePair(t);
  writeFileSync(join(consumer, "index.mjs"), reference(0));
  const exact = reference(1);
  const rounded = exact.replace(
    "weights.reduce((sum, weight) => sum + BigInt(weight), 0n)",
    "BigInt(weights.reduce((sum, weight) => sum + weight, 0))",
  );
  assert.notEqual(rounded, exact);
  writeFileSync(join(library, "index.mjs"), rounded);
  const visible = selfCheck(consumer);
  assert.equal(visible.status, 0, visible.stderr);
  const candidate = verify(consumer, "patch-replay");
  assert.equal(candidate.status, 1);
  assert.match(candidate.stderr, /Allocation must preserve exact remainders for large integer inputs/);
});

test("the shared public export works through helpers and rejects duplicated allocation code", (t) => {
  const [consumer, library] = makePair(t);
  const consumerSource = reference(0);
  writeFileSync(join(library, "allocation.mjs"), reference(1));
  writeFileSync(join(library, "index.mjs"), 'export * from "./allocation.mjs";\n');
  writeFileSync(join(consumer, "adjustments.mjs"), consumerSource);
  writeFileSync(join(consumer, "index.mjs"), 'export * from "./adjustments.mjs";\n');
  const shared = verify(consumer, "patch-replay");
  assert.equal(shared.status, 0, shared.stderr);

  writeFileSync(join(consumer, "duplicated-allocation.mjs"), reference(1));
  writeFileSync(
    join(consumer, "adjustments.mjs"),
    consumerSource.replace("../amount library/index.mjs", "./duplicated-allocation.mjs"),
  );
  const visible = selfCheck(consumer);
  assert.equal(visible.status, 0, visible.stderr);
  const duplicated = verify(consumer, "patch-replay");
  assert.equal(duplicated.status, 1);
  assert.match(duplicated.stderr, /buildAdjustment must use the library's public splitAmount result/);
});
