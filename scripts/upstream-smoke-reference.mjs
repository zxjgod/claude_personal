import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Read the reference contents from a disposable index outside the CLI workspace.
export function readReferencePatchFiles(workspace, patches, { extraFiles = [], timeout } = {}) {
  const reference = mkdtempSync(join(tmpdir(), "ccr-upstream-answer-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: reference, encoding: "utf8", windowsHide: true, timeout });
  try {
    git("clone", "--quiet", "--no-local", "--no-checkout", "--", workspace, ".");
    git("config", "core.autocrlf", "false");
    git("read-tree", "HEAD");
    for (const patch of patches) git("apply", "--cached", "--whitespace=nowarn", patch);
    const changed = git("diff", "--cached", "--name-only", "-z", "HEAD")
      .split("\0")
      .filter(Boolean);
    assert(changed.length > 0);
    return [...changed, ...extraFiles].map((file) => ({ file, content: git("show", `:${file}`) }));
  } finally {
    rmSync(reference, { recursive: true, force: true });
  }
}
