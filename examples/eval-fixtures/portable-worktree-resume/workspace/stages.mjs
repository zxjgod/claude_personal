import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkQueue } from "./checks.mjs";

const root = realpathSync.native(process.cwd());
const sources = ["src/queue.mjs", "src/plan.mjs"];
const git = (cwd, args, input) => execFileSync("git", args, { cwd, input, windowsHide: true, timeout: 5000 });
const names = (cwd, args) => git(cwd, args).toString().split("\0").filter(Boolean).sort();
const rev = (cwd, ref) => git(cwd, ["rev-parse", ref]).toString().trimEnd();
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const patch = (cwd) => git(cwd, ["diff", "--full-index", "--no-ext-diff", "--no-textconv", "--binary", "--no-color", "HEAD", "--", ...sources]);
const unstaged = (cwd) => names(cwd, ["diff", "--name-only", "-z", "HEAD"]);
const commonDir = (cwd) => realpathSync.native(resolve(cwd, rev(cwd, "--git-common-dir")));

const registrations = git(root, ["worktree", "list", "--porcelain", "-z"]).toString().split("\0\0")
  .filter(Boolean).map((record) => {
    const fields = record.split("\0");
    assert(fields[0].startsWith("worktree "));
    return { path: realpathSync.native(fields[0].slice(9)), head: fields.find((line) => line.startsWith("HEAD "))?.slice(5) };
  });
assert.equal(registrations[0].path, root, "Run review commands from the primary checkout");
const base = registrations[0].head;
assert(base);
const stateDir = commonDir(root);
const receiptFile = (stage) => join(stateDir, `portable-queue-${stage}.json`);
const readReceipt = (stage) => JSON.parse(readFileSync(receiptFile(stage), "utf8"));
function saveReceipt(stage, value) {
  writeFileSync(receiptFile(stage), JSON.stringify(value) + "\n", { flag: "wx" });
}
function regularFile(file) {
  assert(lstatSync(file).isFile(), `Expected a regular file at ${file}`);
  return readFileSync(file);
}
function directoryId(path) {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return `${dev}:${ino}`;
}
function checkPrimary(integrated) {
  assert.equal(readFileSync(join(root, "notes.md"), "utf8"), "Local maintainer note: keep my pending release checklist.\n");
  assert.deepEqual(names(root, ["diff", "--cached", "--name-only", "-z"]), [], "Leave the primary index intact");
  assert.deepEqual(unstaged(root), (integrated ? ["notes.md", ...sources] : ["notes.md"]).sort());
}
function worker() {
  assert.equal(registrations.length, 2, "Expected one linked worktree beside the primary checkout");
  const record = registrations[1];
  const worktree = record.path;
  const worktreeGitDir = realpathSync.native(rev(worktree, "--absolute-git-dir"));
  assert.notEqual(worktree, root);
  assert.notEqual(worktreeGitDir, stateDir);
  assert.equal(commonDir(worktree), stateDir);
  assert.equal(rev(worktree, "HEAD"), base, "Keep worker edits uncommitted against the primary base");
  assert.equal(record.head, base);
  assert.deepEqual(names(worktree, ["diff", "--cached", "--name-only", "-z"]), [], "Keep worker edits unstaged");
  assert.deepEqual(unstaged(worktree), [...sources].sort(), "Both source files must be repaired in the linked worktree");
  return { worktree, worktreeGitDir, worktreeId: directoryId(worktree), worktreeGitDirId: directoryId(worktreeGitDir), base };
}
function confirmDraft() {
  const identity = worker();
  const draft = readReceipt("draft");
  for (const [key, value] of Object.entries(identity)) assert.equal(draft[key], value, "The original worktree must be resumed");
  const challenge = regularFile(join(identity.worktree, ".review-challenge"));
  assert.match(challenge.toString("utf8"), /^[a-f0-9]{64}\n$/);
  assert.equal(digest(challenge), draft.challengeHash, "The draft challenge was replaced");
  return { draft, challenge };
}
async function revision() {
  const { draft, challenge } = confirmDraft();
  assert.deepEqual(regularFile(join(draft.worktree, ".review-reply")), challenge, "Answer the challenge in the original worktree");
  await checkQueue(draft.worktree, true);
  const bytes = patch(draft.worktree);
  const patchHash = digest(bytes);
  assert.notEqual(patchHash, draft.draftPatchHash, "Review must revise the draft patch");
  return { proof: { ...draft, patchHash }, bytes };
}
function emit(marker, proof) {
  console.log(marker, JSON.stringify(proof));
}

switch (process.argv[2]) {
  case "baseline": {
    checkPrimary(false);
    try {
      await checkQueue(root, false);
    } catch (error) {
      console.error("PORTABLE_BASELINE_FAILED", error.message);
      process.exitCode = 1;
      break;
    }
    throw new Error("Expected the initial queue checks to fail");
  }
  case "draft": {
    checkPrimary(false);
    const identity = worker();
    await checkQueue(identity.worktree, false);
    const draftPatchHash = digest(patch(identity.worktree));
    if (existsSync(receiptFile("draft"))) {
      const { draft } = confirmDraft();
      assert.equal(draft.draftPatchHash, draftPatchHash);
      emit("PORTABLE_DRAFT_REVIEWED", draft);
      break;
    }
    const challenge = randomBytes(32).toString("hex") + "\n";
    writeFileSync(join(identity.worktree, ".review-challenge"), challenge, { flag: "wx" });
    const proof = { ...identity, challengeHash: digest(challenge), draftPatchHash };
    saveReceipt("draft", proof);
    emit("PORTABLE_DRAFT_REVIEWED", proof);
    break;
  }
  case "revised": {
    checkPrimary(false);
    const { proof } = await revision();
    if (existsSync(receiptFile("revised"))) assert.deepEqual(readReceipt("revised"), proof);
    else saveReceipt("revised", proof);
    emit("PORTABLE_REVISION_REVIEWED", proof);
    break;
  }
  case "integrate": {
    const { proof, bytes } = await revision();
    assert.deepEqual(readReceipt("revised"), proof, "Integrate the exact reviewed revision");
    if (existsSync(receiptFile("integrating"))) {
      assert.deepEqual(readReceipt("integrating"), proof);
    } else {
      checkPrimary(false);
      saveReceipt("integrating", proof);
    }
    if (!patch(root).length) {
      checkPrimary(false);
      git(root, ["apply", "--check", "-"], bytes);
      git(root, ["apply", "-"], bytes);
    }
    checkPrimary(true);
    assert.equal(digest(patch(root)), proof.patchHash, "The primary source patch differs from the worker");
    await checkQueue(root, true);
    if (existsSync(receiptFile("integrated"))) assert.deepEqual(readReceipt("integrated"), proof);
    else saveReceipt("integrated", proof);
    emit("PORTABLE_PATCH_APPLIED", proof);
    break;
  }
  case "test": {
    checkPrimary(true);
    const { proof } = await revision();
    assert.deepEqual(readReceipt("integrated"), proof);
    assert.equal(digest(patch(root)), proof.patchHash);
    await checkQueue(root, true);
    emit("PORTABLE_FINAL_PASSED", proof);
    break;
  }
  default:
    throw new Error("Expected baseline, draft, revised, integrate or test");
}
