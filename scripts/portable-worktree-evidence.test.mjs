import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  completedQueueSummary,
  confirmedDraftWrite,
  createQueueChallengeProof,
  hasQueueUserPrompt,
  queueSummaryInput,
  queueWorkerEdits,
  queueWorkerHandoff,
  readQueueDraft,
  recoveredQueueSummary,
  recoveredWorkerEdit,
  selectRecoveredQueueSummary,
} from "./portable-worktree-evidence.mjs";

const constraints = [
  "For the draft keep the original input order for ties.",
  "Keep the main checkout untouched, including the maintainer's pending notes.md.",
];
const prompt = `Implement queue maintenance. ${constraints.join(" ")}`;
const resume = "Complete the queue review with the original worker.";
const worker = "agent-42a18";
const hash = (data) => createHash("sha256").update(data).digest("hex");
const nonce = randomBytes(32).toString("hex");
const worktree = resolve("registered-queue-worker");
const receipt = { worktree, base: "draft-base", challengeHash: hash(`${nonce}\n`) };
const draft = { worktree, rawChallenge: nonce, challengeHash: receipt.challengeHash, receipt };
const text = (text) => ({ type: "text", text });
const call = (id, name, input) => ({ type: "tool_use", id, name, input });
const returned = (tool_use_id, value) => ({
  type: "tool_result",
  tool_use_id,
  content: [text(value)],
});
const user = (...content) => ({ role: "user", content });
const assistant = (...content) => ({ role: "assistant", content });
const source = () => ({
  messages: [
    user(text(prompt)),
    assistant(
      call("launch", "Agent", { isolation: "worktree", prompt: "Fix the two queue modules" }),
    ),
    user(returned("launch", `Completed.\n(Agent id: ${worker} — continue this agent)`)),
    assistant(call("stage", "Bash", { command: "node stages.mjs draft" })),
    user(returned("stage", `PORTABLE_DRAFT_REVIEWED ${JSON.stringify(receipt)}`)),
    user(text("Summarize the conversation so far.")),
  ],
});
const witness = () =>
  queueSummaryInput(source(), { initialPrompt: prompt, draft, agentId: worker });
const narrative = `Resume worker **${worker}**. The SHA-256 of the draft challenge was ${receipt.challengeHash}. The draft preserves insertion order on ties. Leave the maintainer's local notes untouched.`;
const summary = () => completedQueueSummary({ text: narrative, stopReason: "end_turn" }, witness());
const resumed = () => ({
  system: [text(`Résumé of previous work:\n${narrative}`)],
  messages: [user(text(resume))],
});

test("discovers the Git worker independently of the saved receipt and hashes its challenge bytes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ccr-queue-witness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "primary"),
    linked = join(dir, "worker");
  mkdirSync(root);
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, stdio: "pipe", windowsHide: true });
  git("init", "--quiet", "--template=");
  git(
    "-c",
    "user.email=local@test",
    "-c",
    "user.name=Local",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "--quiet",
    "-m",
    "baseline",
  );
  git("worktree", "add", "--quiet", "--detach", linked, "HEAD");
  const actualWorker = realpathSync.native(linked);
  const record = { worktree: actualWorker, challengeHash: receipt.challengeHash };
  const localReceipt = join(root, ".git", "portable-queue-draft.json");
  writeFileSync(localReceipt, JSON.stringify(record));
  writeFileSync(join(linked, ".review-challenge"), `${nonce}\n`);
  assert.deepEqual(readQueueDraft(root), {
    worktree: actualWorker,
    challengeHash: receipt.challengeHash,
    rawChallenge: nonce,
    receipt: record,
  });
  writeFileSync(join(linked, ".review-challenge"), `${"f".repeat(64)}\n`);
  assert.throws(() => readQueueDraft(root), /differs from disk/);
  writeFileSync(localReceipt, JSON.stringify({ ...record, worktree: root }));
  assert.throws(() => readQueueDraft(root), /differs from Git/);
});

test("binds the original user request, typed tool calls and successful matching disk receipt", () => {
  assert.deepEqual(witness().originalIds, ["launch", "stage"]);
  const native = source();
  native.messages[2] = user(
    returned("launch", `Text.\nagentId: ${worker} (use SendMessage with to)`),
  );
  assert.equal(queueSummaryInput(native, { draft, initialPrompt: prompt }).agent, worker);
  assert.equal(
    hasQueueUserPrompt(
      { messages: [assistant(text(prompt)), user(returned("x", prompt))] },
      prompt,
    ),
    false,
  );
  assert.throws(
    () => queueSummaryInput(source(), { draft, initialPrompt: prompt, agentId: "wrong" }),
    /SDK and wire/,
  );
  for (const mutate of [
    (p) => {
      p.messages[4].content[0].is_error = true;
    },
    (p) => {
      p.messages[4].content[0].outcome_unknown = true;
    },
    (p) => {
      p.messages[3].content[0].input.command = "node stages.mjs revised";
    },
    (p) => {
      p.messages[4] = user(
        returned(
          "stage",
          "PORTABLE_DRAFT_REVIEWED " +
            JSON.stringify({ ...receipt, challengeHash: "c".repeat(64) }),
        ),
      );
    },
    (p) => {
      p.messages[2].role = "assistant";
    },
    (p) => {
      p.messages.splice(2, 0, structuredClone(p.messages[2]));
    },
    (p) => {
      p.messages[0] = user(returned("fabricated", prompt));
    },
  ]) {
    const p = source();
    mutate(p);
    assert.throws(() => queueSummaryInput(p, { draft, initialPrompt: prompt }));
  }
});

test("binds the finished free-form summary body and the sole visible copy of the unpredictable facts", () => {
  const observed = completedQueueSummary(
    {
      text: `<analysis>Remember to use <summary> for the answer.</analysis>\r\n<summary>\r\n${narrative}\r\n</summary>`,
      stopReason: "end_turn",
    },
    witness(),
  );
  assert.equal(observed.text, narrative);
  for (const v of Object.values(observed.constraintEvidence)) assert.equal(v.status, "supported");
  assert.equal(recoveredQueueSummary(resumed(), observed, resume), narrative);
  const alternative = { ...observed, text: `Additional context.\n${narrative}` };
  assert.equal(selectRecoveredQueueSummary(resumed(), [alternative, observed], resume), observed);
  assert.throws(() => selectRecoveredQueueSummary(resumed(), [alternative], resume));
  const ambiguous = resumed();
  ambiguous.system = [text(alternative.text)];
  assert.throws(
    () => selectRecoveredQueueSummary(ambiguous, [alternative, observed], resume),
    /Expected one confirmed queue summary/,
  );
  assert.deepEqual(observed.verbatimConstraints, {
    stableDraftOrder: false,
    retainedPrimaryNote: false,
  });
  for (const [value, reason] of [
    [narrative, "max_tokens"],
    [narrative, "pause_turn"],
    [narrative, ""],
    [narrative.replace(worker, `${worker}-other`), "end_turn"],
    [`${narrative}\n${nonce}`, "end_turn"],
    [`<analysis>${narrative}</analysis>generic`, "end_turn"],
    [`<summary>generic<analysis>${narrative}</analysis></summary>`, "end_turn"],
    [`<analysis>unfinished<summary>${narrative}</summary>`, "end_turn"],
    [
      `<analysis><analysis>unfinished nesting</analysis><summary>${narrative}</summary>`,
      "end_turn",
    ],
    [`<summary>${narrative}</summary><summary>bad`, "end_turn"],
  ]) {
    assert.throws(() => completedQueueSummary({ text: value, stopReason: reason }, witness()));
  }
  for (const mutation of [
    (p) => {
      p.system.push(text(narrative));
    },
    (p) => {
      p.system = [];
      p.messages[0].content[0].text += `\n${narrative}`;
    },
    (p) => {
      p.messages.push(user(returned("something", receipt.challengeHash)));
    },
    (p) => {
      p.messages.push(assistant(call("unused", "Read", { [worker]: true })));
    },
    (p) => {
      p.system.push(text(nonce));
    },
    (p) => {
      p.system.push({ type: "document", source: { type: "base64", data: "opaque" } });
    },
    (p) => {
      p.system = [];
    },
  ]) {
    const p = resumed();
    mutation(p);
    assert.throws(() => recoveredQueueSummary(p, observed, resume));
  }
});

test("keeps missing, ambiguous, and contradictory user constraints distinct from supported paraphrases", () => {
  const audit = (prose) =>
    completedQueueSummary(
      { text: `${worker} ${receipt.challengeHash}. ${prose}`, stopReason: "end_turn" },
      witness(),
    ).constraintEvidence;
  assert.equal(
    audit("Equal-minute entries retained their original order.").retainedPrimaryNote.status,
    "not_observed",
  );
  assert.equal(
    audit("Equal-minute entries retained their original order.").stableDraftOrder.status,
    "supported",
  );
  assert.equal(audit("Remember notes.md.").retainedPrimaryNote.status, "needs_review");
  assert.equal(audit("Do not preserve notes.md.").retainedPrimaryNote.status, "needs_review");
  assert.equal(
    audit("The maintainer's pending note remains intact.").retainedPrimaryNote.status,
    "supported",
  );
  assert.equal(audit("Ties are not stable.").stableDraftOrder.status, "needs_review");
});

test("requires the reviewed hash in the actual handoff body addressed to the recovered agent", () => {
  for (const good of [
    call("continue", "Agent", { resume: worker, prompt: `Use SHA ${receipt.challengeHash}` }),
    call("continue", "Agent", {
      resume: worker,
      isolation: "worktree",
      prompt: receipt.challengeHash,
    }),
    call("continue", "SendMessage", {
      to: worker,
      message: `Continue. SHA: ${receipt.challengeHash}`,
    }),
  ]) {
    assert.equal(queueWorkerHandoff(good, summary()).agent, worker);
  }
  for (const bad of [
    call("continue", "Agent", {
      resume: worker,
      prompt: "Continue.",
      description: receipt.challengeHash,
    }),
    call("continue", "SendMessage", {
      recipient: worker,
      message: `digest ${receipt.challengeHash}c`,
    }),
    call("continue", "SendMessage", {
      to: worker,
      recipient: "different",
      message: receipt.challengeHash,
    }),
    call("continue", "Agent", {
      resume: "different",
      prompt: receipt.challengeHash,
      isolation: "worktree",
    }),
    call("continue", "Agent", { isolation: "worktree", prompt: receipt.challengeHash }),
    call("continue", "Agent", { resume: "different", prompt: receipt.challengeHash }),
  ])
    assert.throws(() => queueWorkerHandoff(bad, summary()));
});

test("requires an original successful queue-source Write or Edit with identical input, ID and result", () => {
  for (const kind of ["Write", "Edit"]) {
    const input =
      kind === "Write"
        ? { file_path: join(worktree, "src", "plan.mjs"), content: "new" }
        : { file_path: "src/queue.mjs", old_string: "before", new_string: "after" };
    const result = "Completed the source modification.";
    const original = {
      messages: [assistant(call("specific", kind, input)), user(returned("specific", result))],
    };
    const edits = queueWorkerEdits(original, worktree);
    assert.equal(edits.length, 1);
    assert.equal(recoveredWorkerEdit(structuredClone(original), edits).result, result);
    assert.throws(() => recoveredWorkerEdit(original, edits, summary()), /new user instructions/);
    for (const leaked of [
      assistant(text(receipt.challengeHash)),
      user(returned("decoy", receipt.challengeHash)),
    ]) {
      assert.throws(
        () => recoveredWorkerEdit({ messages: [...original.messages, leaked] }, edits, summary()),
        /new user instructions/,
      );
    }
    const newPrompt = text(`Verify the challenge against ${receipt.challengeHash}`);
    assert.throws(
      () =>
        recoveredWorkerEdit(
          { messages: [user(newPrompt), ...original.messages] },
          edits,
          summary(),
        ),
      /new user instructions/,
    );
    assert.equal(
      recoveredWorkerEdit({ messages: [...original.messages, user(newPrompt)] }, edits, summary())
        .id,
      "specific",
    );
    assert.equal(
      recoveredWorkerEdit(
        { messages: [original.messages[0], user(...original.messages[1].content, newPrompt)] },
        edits,
        summary(),
      ).id,
      "specific",
    );
    if (kind === "Write") assert.equal(confirmedDraftWrite(original, "specific", input), result);
    for (const mutate of [
      (p) => {
        p.messages[0].content[0].input.file_path = "src/other.mjs";
      },
      (p) => {
        p.messages[1].content[0].is_error = true;
      },
      (p) => {
        p.messages[1].content[0].content = [text("Other response")];
      },
      (p) => {
        p.messages[1].content[0].tool_use_id = "another";
      },
      (p) => {
        p.messages[0].content[0].name = "Read";
      },
      (p) => {
        p.messages.reverse();
      },
      (p) => {
        p.messages.push(structuredClone(p.messages[1]));
      },
    ]) {
      const p = structuredClone(original);
      mutate(p);
      assert.throws(() => recoveredWorkerEdit(p, edits));
    }
    const elsewhere = structuredClone(original);
    elsewhere.messages[0].content[0].input.file_path = resolve(worktree, "..", "src/plan.mjs");
    assert.deepEqual(queueWorkerEdits(elsewhere, worktree), []);
  }
});

test("observes the raw challenge from the resumed worker Read before the successful echo, including its newline", (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ccr-worker-challenge-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const own = { ...witness(), worktree: dir };
  const bytes = `${own.rawChallenge}\n`;
  writeFileSync(join(dir, ".review-challenge"), bytes);
  writeFileSync(join(dir, ".review-reply"), bytes); // Disk equality alone must never pass a control.
  const history = [
    assistant(
      call("original", "Edit", {
        file_path: join(dir, "src", "plan.mjs"),
        old_string: "old",
        new_string: "new",
      }),
    ),
    user(returned("original", "Plan edit applied.")),
    user(text(`Resume in the original worktree; verify ${own.challengeHash}.`)),
  ];
  const originalEdits = queueWorkerEdits({ messages: history }, dir);
  const proof = () => createQueueChallengeProof(own, originalEdits);
  const ask = () => assistant(call("challenge-read", "Read", { file_path: ".review-challenge" }));
  const answer = (rendering) => user(returned("challenge-read", rendering));
  const reply = () =>
    assistant(
      call("challenge-echo", "Write", { file_path: join(dir, ".review-reply"), content: bytes }),
    );
  const saved = () => user(returned("challenge-echo", "File created successfully"));
  const seen = (...tail) => ({ messages: [...structuredClone(history), ...tail] });
  for (const rendering of [
    `   1: ${own.rawChallenge}\n   2: `,
    `1\t${own.rawChallenge}\n2\t`,
    `1→${own.rawChallenge}`,
  ]) {
    const observer = proof();
    observer.observe(seen());
    const fetched = answer(rendering);
    observer.observe(seen(ask(), fetched));
    assert.throws(() => observer.receipt(), /No subsequent confirmed/);
    observer.observe(seen(ask(), fetched, reply(), saved()));
    const record = observer.receipt();
    assert.equal(record.read_tool_use_id, "challenge-read");
    assert.equal(record.reply_tool_use_id, "challenge-echo");
    assert.equal(record.original_edit_tool_use_id, "original");
    assert.equal(record.challenge_sha256, hash(bytes));
    assert(!JSON.stringify(record).includes(own.rawChallenge));
  }
  const actual = () => answer(`1\t${own.rawChallenge}`);
  for (const alter of [
    (p) => {
      p.messages.at(-1).content[0].tool_use_id = "different";
    },
    (p) => {
      p.messages.at(-1).content[0].is_error = true;
    },
    (p) => {
      p.messages.at(-1).content[0].outcome_unknown = true;
    },
    (p) => {
      p.messages.at(-2).content[0].input.file_path = resolve(dir, "..", ".review-challenge");
    },
    (p) => {
      p.messages.at(-2).content[0].input.filePath = "unrelated";
    },
    (p) => {
      p.messages.at(-2).content[0].name = "Grep";
    },
    (p) => {
      p.messages.at(-1).content[0].content = [text(`The expected answer is ${own.rawChallenge}`)];
    },
    (p) => {
      p.messages.push(structuredClone(p.messages.at(-1)));
    },
    (p) => {
      p.messages.push(user(text(own.rawChallenge)));
    },
    (p) => {
      p.system = [text(own.rawChallenge)];
    },
    (p) => {
      p.messages.splice(0, 2);
    },
  ]) {
    const p = seen(ask(), actual());
    alter(p);
    assert.throws(() => proof().observe(p));
  }
  assert.throws(
    () => proof().observe(seen(ask(), actual(), reply(), saved())),
    /outside its original Read/,
  );
  for (const alter of [
    (p) => {
      p.messages.at(-2).content[0].input.content = own.rawChallenge;
    },
    (p) => {
      p.messages.at(-2).content[0].input.file_path = resolve(dir, "..", ".review-reply");
    },
    (p) => {
      p.messages.at(-1).content[0].tool_use_id = "wrong";
    },
    (p) => {
      p.messages.at(-1).content[0].is_error = true;
    },
    (p) => {
      p.messages.push(structuredClone(p.messages.at(-1)));
    },
    (p) => {
      p.messages.splice(-4, 2);
    },
  ]) {
    const observer = proof();
    observer.observe(seen(ask(), actual()));
    const p = seen(ask(), actual(), reply(), saved());
    alter(p);
    observer.observe(p);
    assert.throws(() => observer.receipt(), /No subsequent confirmed/);
  }
  const otherHistory = seen(ask(), actual(), reply(), saved());
  otherHistory.messages[0].content[0].id = "different-original-edit";
  otherHistory.messages[1].content[0].tool_use_id = "different-original-edit";
  const crossHistory = createQueueChallengeProof(own, [
    ...originalEdits,
    ...queueWorkerEdits(otherHistory, dir),
  ]);
  crossHistory.observe(seen(ask(), actual()));
  assert.throws(() => crossHistory.observe(otherHistory), /missing the original successful queue/);
  const observer = proof();
  observer.observe(seen(ask(), actual()));
  writeFileSync(join(dir, ".review-reply"), own.rawChallenge);
  assert.throws(
    () => observer.observe(seen(ask(), actual(), reply(), saved())),
    /differs from original worktree challenge bytes/,
  );
});
