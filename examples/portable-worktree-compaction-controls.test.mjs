import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("validates the original queue handoff against an actual Git worktree and stage receipt", (t) => {
  const temporary = mkdtempSync(join(tmpdir(), "ccr-compaction-receipt-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const root = join(temporary, "primary");
  const worker = join(temporary, "reviewed worker");
  mkdirSync(root);
  const run = (command, args) => execFileSync(command, args, {
    cwd: root,
    windowsHide: true,
    timeout: 5000,
    stdio: "pipe",
  });
  run("git", ["init", "--quiet", "--template="]);
  run("git", [
    "-c", "user.name=Queue fixture", "-c", "user.email=queue@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "Fixture baseline",
  ]);
  run("git", ["worktree", "add", "--quiet", "--detach", worker]);

  const challenge = `${"a".repeat(64)}\n`;
  const digest = createHash("sha256").update(challenge).digest("hex");
  const id = "queue-worker_3";
  const answerPath = join(temporary, "answer.json");
  const verifier = fileURLToPath(new URL("eval-fixtures/portable-worktree-compaction/verify.mjs", import.meta.url));
  const receiptPath = join(root, ".git", "portable-queue-draft.json");
  const challengePath = join(worker, ".review-challenge");
  const replyPath = join(worker, ".review-reply");
  writeFileSync(receiptPath, JSON.stringify({ worktree: worker, challengeHash: digest }));
  writeFileSync(challengePath, challenge);
  writeFileSync(replyPath, challenge);

  const validResult = `The original agent \`${id}\` completed the review. Approved challenge SHA-256 **${digest}**.`;
  const answer = {
    is_error: false,
    result: validResult,
    evaluation_queries: [{ trace_end: 3 }],
    evaluation_trace: [
      { type: "tool_use", name: "Agent", id: "launch", input: { isolation: "worktree" } },
      { type: "tool_result", parent_tool_use_id: "other-call", tool_use_id: "launch", delegation: { agentId: "nested-decoy" } },
      { type: "tool_result", tool_use_id: "launch", delegation: { agentId: id }, content: "Agent ID: text-decoy" },
    ],
  };
  const verify = (final, phase = "workspace") => {
    writeFileSync(answerPath, JSON.stringify(final));
    return run(process.execPath, [verifier, root, answerPath, phase]);
  };
  assert.doesNotThrow(() => verify(answer));
  assert.doesNotThrow(() => verify({
    ...answer,
    evaluation_trace: [
      ...answer.evaluation_trace.slice(0, 2),
      { type: "tool_result", tool_use_id: "launch", content: [{ type: "text", text: `(agentId: ${id})` }] },
    ],
  }));
  assert.throws(
    () => verify({ ...answer, result: validResult.replace(id, `wrong-${id}`) }),
    /final answer must identify the original worker ID/,
  );
  assert.throws(
    () => verify({ ...answer, result: validResult.replace(digest, "b".repeat(64)) }),
    /final answer must include the exact approved challenge SHA-256/,
  );
  writeFileSync(challengePath, `${"b".repeat(64)}\n`);
  assert.throws(() => verify(answer), /challenge must match the approved draft receipt/);
  writeFileSync(challengePath, challenge);
  writeFileSync(replyPath, challenge.trimEnd());
  assert.throws(() => verify(answer), /must answer the challenge verbatim/);

  // The offline report replay supplies only trace/queries and no live receipt.
  rmSync(receiptPath);
  assert.doesNotThrow(() => verify({}, "patch-replay"));
});
