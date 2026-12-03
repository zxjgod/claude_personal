import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { checkCatalog } from "./checks.mjs";

const root = realpathSync.native(process.cwd());
const git = (args, cwd = root, input) =>
  execFileSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  }).trimEnd();
const authored = ["README.md", "src/commands.ts", "src/index.ts", "src/legacy.ts"];

function assertPrimaryUnedited() {
  assert.equal(git(["status", "--porcelain", "--untracked-files=no"]), " M notes.md");
  assert.equal(
    readFileSync(join(root, "notes.md"), "utf8"),
    "User draft: keep this catalog note verbatim.\n",
  );
}

function retainedCheckout(revised = false) {
  const entries = git(["worktree", "list", "--porcelain", "-z"])
    .split("\0\0")
    .slice(1)
    .filter(Boolean);
  assert.equal(entries.length, 1, "expected exactly one isolated checkout");
  const lines = entries[0].split("\0");
  const worktree = realpathSync.native(lines[0].slice("worktree ".length));
  const name = relative(join(root, ".claude", "worktrees"), worktree);
  assert.match(name, /^agent-wt-[a-f0-9]{8}$/);
  assert(lines.includes("branch refs/heads/codex/" + name));
  assert.equal(git(["rev-parse", "HEAD"], worktree), git(["rev-parse", "HEAD"]));
  const changed = git(["diff", "--name-only", "HEAD"], worktree).split(/\r?\n/).filter(Boolean);
  for (const source of ["src/commands.ts", "src/index.ts", "src/legacy.ts"])
    assert(changed.includes(source), `worker did not repair ${source}`);
  if (revised) assert(changed.includes("README.md"), "revision must update README.md");
  assert(changed.every((file) => authored.includes(file)), "worker changed an unexpected file");
  return worktree;
}

const stage = process.argv[2];
switch (stage) {
  case "baseline":
    assertPrimaryUnedited();
    try {
      await checkCatalog(root, false);
    } catch (error) {
      console.error("CATALOG_BASELINE_FAILED", error.message);
      process.exitCode = 1;
    }
    assert.equal(process.exitCode, 1, "fixture must fail before work");
    break;
  case "draft": {
    assertPrimaryUnedited();
    const tree = retainedCheckout();
    await checkCatalog(tree, false);
    await assert.rejects(checkCatalog(tree, true), { name: "AssertionError" });
    console.log("CATALOG_DRAFT_PASSED");
    console.log(
      "CATALOG_DRAFT_REVIEWED: Original behavior passes; equal-priority ties still preserve insertion order.",
    );
    break;
  }
  case "revised":
    assertPrimaryUnedited();
    await checkCatalog(retainedCheckout(true), true);
    console.log("CATALOG_REVISION_PASSED");
    break;
  case "integrate": {
    assertPrimaryUnedited();
    const tree = retainedCheckout(true);
    await checkCatalog(tree, true);
    const patch = execFileSync(
      "git",
      ["diff", "--binary", "--no-ext-diff", "HEAD", "--", ...authored],
      { cwd: tree, windowsHide: true, timeout: 5000 },
    );
    git(["apply", "--check", "-"], root, patch);
    git(["apply", "-"], root, patch);
    console.log("CATALOG_PATCH_APPLIED");
    break;
  }
  case "test":
    await checkCatalog(root, true);
    console.log("CATALOG_MAIN_TESTS_PASSED");
    break;
  default:
    throw new Error("Unknown interrupted-catalog stage");
}
