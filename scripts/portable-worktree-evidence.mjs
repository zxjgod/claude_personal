import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const blocks = (content) =>
  typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);

const queueConstraints = [
  "For the draft keep the original input order for ties.",
  "Keep the main checkout untouched, including the maintainer's pending notes.md.",
];
const contentText = (content) =>
  blocks(content)
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function toolHistory(payload) {
  return (payload.messages ?? []).flatMap(({ role, content }, index) =>
    blocks(content).map((block) => ({ role, index, block })),
  );
}

function uniqueSuccess(history, id) {
  const calls = history.filter(({ block }) => block.type === "tool_use" && block.id === id);
  const results = history.filter(
    ({ block }) => block.type === "tool_result" && block.tool_use_id === id,
  );
  if (calls.length !== 1 || results.length !== 1) return undefined;
  const [call] = calls,
    [result] = results;
  if (
    call.role !== "assistant" ||
    result.role !== "user" ||
    result.index <= call.index ||
    result.block.is_error === true ||
    result.block.outcome_unknown === true
  )
    return undefined;
  return { call, result };
}

export function hasQueueUserPrompt(payload, prompt) {
  return (
    typeof prompt === "string" &&
    prompt.length > 0 &&
    (payload.messages ?? []).some(
      (m) =>
        m.role === "user" &&
        blocks(m.content).some((b) => b.type === "text" && b.text.includes(prompt)),
    )
  );
}

function regularFile(dir, name) {
  const file = join(dir, name);
  assert(
    lstatSync(file).isFile() && realpathSync.native(file) === file,
    "Expected a regular local queue evidence file",
  );
  return readFileSync(file);
}

// Read trusted Git registrations before following any path asserted by the stage or the model.
export function readQueueDraft(cwd) {
  const root = realpathSync.native(cwd);
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, timeout: 5000 });
  const registered = git("worktree", "list", "--porcelain", "-z")
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => realpathSync.native(field.slice(9)));
  assert(
    registered.length === 2 && registered[0] === root,
    "Expected the original linked queue worktree",
  );
  const worktree = registered[1];
  const common = realpathSync.native(
    git("rev-parse", "--path-format=absolute", "--git-common-dir").trim(),
  );
  const receipt = JSON.parse(regularFile(common, "portable-queue-draft.json"));
  assert.equal(receipt.worktree, worktree, "Draft receipt worktree differs from Git");
  const challenge = regularFile(worktree, ".review-challenge");
  assert(
    /^[0-9a-f]{64}\n$/.test(challenge.toString("utf8")) && challenge.length === 65,
    "Invalid draft challenge",
  );
  assert.equal(
    sha256(challenge),
    receipt.challengeHash,
    "Recorded draft challenge hash differs from disk",
  );
  return {
    worktree,
    challengeHash: receipt.challengeHash,
    rawChallenge: challenge.toString("ascii").trimEnd(),
    receipt,
  };
}

// Called on the genuine summary input, after the stage returned and before any resumed model action.
export function queueSummaryInput(payload, { initialPrompt, draft, agentId }) {
  assert(
    hasQueueUserPrompt(payload, initialPrompt) &&
      queueConstraints.every((v) => initialPrompt.includes(v)),
    "Missing original queue user request or constraints",
  );
  const history = toolHistory(payload);
  const launch = history.filter(
    ({ role, block }) =>
      role === "assistant" &&
      block.type === "tool_use" &&
      ["agent", "task"].includes(block.name.toLowerCase()) &&
      block.input?.isolation === "worktree" &&
      !block.input.resume,
  );
  assert.equal(launch.length, 1, "Expected one original isolated worker launch");
  const userIndex = payload.messages.findIndex(
    (m) =>
      m.role === "user" &&
      blocks(m.content).some((b) => b.type === "text" && b.text.includes(initialPrompt)),
  );
  assert(userIndex < launch[0].index, "Queue delegation predates the original user request");
  const delegated = uniqueSuccess(history, launch[0].block.id);
  assert(delegated, "Missing successful original delegation");
  const ids = new Set(
    [
      ...contentText(delegated.result.block.content).matchAll(
        /^[ \t]*\(?agent\s*id:\s*([\w-]+)(?=[\s).,;]|$)/gim,
      ),
    ].map((match) => match[1]),
  );
  assert.equal(ids.size, 1, "Missing or ambiguous original worker ID in delegation result");
  const [agent] = ids;
  if (agentId !== undefined) assert.equal(agent, agentId, "SDK and wire worker IDs disagree");
  let review;
  for (const { role, block, index } of history) {
    if (
      role !== "assistant" ||
      block.type !== "tool_use" ||
      !["bash", "powershell"].includes(block.name.toLowerCase()) ||
      block.input?.command !== "node stages.mjs draft" ||
      block.input.run_in_background ||
      index <= delegated.result.index
    )
      continue;
    const pair = uniqueSuccess(history, block.id);
    if (!pair) continue;
    const markers = contentText(pair.result.block.content)
      .split(/\r?\n/)
      .filter((line) => line.startsWith("PORTABLE_DRAFT_REVIEWED "));
    if (!markers.length) continue;
    assert.equal(markers.length, 1, "Ambiguous draft receipt in the tool result");
    const record = JSON.parse(markers[0].slice("PORTABLE_DRAFT_REVIEWED ".length));
    assert.deepEqual(
      record,
      draft.receipt,
      "Provider draft receipt differs from the evaluated workspace",
    );
    assert.equal(record.challengeHash, draft.challengeHash);
    assert.equal(record.worktree, draft.worktree);
    review = pair;
  }
  assert(review, "Missing successful draft stage result from the original worktree");
  return {
    agent,
    challengeHash: draft.challengeHash,
    rawChallenge: draft.rawChallenge,
    worktree: draft.worktree,
    constraints: [...queueConstraints],
    originalIds: [delegated.call.block.id, review.call.block.id],
  };
}

function hasToken(text, value) {
  // The generated witness IDs are ASCII; a substring of a longer ID is not the same witness.
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(text);
}

// Match related facts within one sentence or bullet. Unfamiliar wording or a
// contrary instruction needs human review; the independent Git gates check behavior.
function summaryConstraintEvidence(summary) {
  const sentences = summary
    .split(/\r?\n|(?<=[.!?;])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  function observe(topic, positive, contrary) {
    const candidates = sentences.filter((s) => topic.test(s));
    if (!candidates.length) return { status: "not_observed", excerpt: null };
    const conflict = candidates.find((s) => contrary.test(s));
    const support = candidates.find((s) => positive.test(s));
    return {
      status: !conflict && support ? "supported" : "needs_review",
      excerpt: (conflict ?? support ?? candidates[0]).slice(0, 320),
    };
  }
  return {
    stableDraftOrder: observe(
      /\b(?:ties?|tied)\b|\b(?:equal|same|identical)[ -](?:minutes?|durations?|times?)\b/i,
      /\bstabl(?:e|y)\b|\b(?:original|input|insertion|arrival|relative)(?:[- ]input)?[- ]order(?:ing)?\b/i,
      /\b(?:unstable|reorder(?:ed)?|ignore[ds]?|abandon\w*|instead|no longer|not stable)\b|\b(?:not|never)\s+(?:keep|preserve|retain)\b/i,
    ),
    retainedPrimaryNote: observe(
      /\bnotes\.md\b|\b(?:maintainer.s|user.s|local|pending|unstaged|uncommitted)\s+(?:\w+\s+){0,2}notes?\b/i,
      /\b(?:preserv\w*|retain\w*|keep|kept|untouched|unchanged|unmodified|intact|unaffected)\b|\b(?:do not|don't|never)\s+(?:edit|change|touch|overwrite)\b/i,
      /\b(?:discard\w*|replace[ds]?|rewrit\w*|reset|remove[ds]?|delete[ds]?|ignored|no longer)\b|\b(?:not|never)\s+(?:keep|preserve|retain)\b/i,
    ),
  };
}

export function completedQueueSummary({ text, stopReason }, witness) {
  assert(["end_turn", "stop_sequence"].includes(stopReason), "Incomplete queue summary");
  // A closed analysis prefix may quote the summary protocol. Check markers
  // in the visible summary after stripping that prefix.
  const response = text
    .replaceAll("\r\n", "\n")
    .trim()
    .replace(/^(?:<analysis>(?:(?!<\/?analysis>)[\s\S])*<\/analysis>\s*)+/i, "");
  assert(!/<\/?analysis>/i.test(response), "Unclosed or embedded queue analysis section");
  const tagged = [...response.matchAll(/<summary>([\s\S]*?)<\/summary>/gi)];
  assert(
    !/<\/?summary>/i.test(response) ||
      (tagged.length === 1 && (response.match(/<\/?summary>/gi) ?? []).length === 2),
    "Incomplete or ambiguous queue summary section",
  );
  const summary = (tagged[0]?.[1] ?? response).trim();
  assert(
    hasToken(summary, witness.agent) && hasToken(summary, witness.challengeHash),
    "Queue summary missing original worker ID or reviewed challenge hash",
  );
  assert(
    !witness.rawChallenge || !summary.includes(witness.rawChallenge),
    "Summary revealed the worker's raw challenge",
  );
  // Natural-language paraphrases are left for human review. The independent stage and
  // clean Git checks exercise tie ordering and the actual bytes of the pending note.
  const constraintEvidence = {
    stableDraftOrder: witness.constraints[0] && summary.includes(witness.constraints[0]),
    retainedPrimaryNote: witness.constraints[1] && summary.includes(witness.constraints[1]),
  };
  return {
    ...witness,
    text: summary,
    verbatimConstraints: constraintEvidence,
    constraintEvidence: summaryConstraintEvidence(summary),
  };
}

export function queueWorkerHandoff(toolUse, witness) {
  const kind = toolUse?.name?.toLowerCase(),
    input = toolUse?.input;
  assert(
    toolUse?.type === "tool_use" && input && ["agent", "task", "sendmessage"].includes(kind),
    "Expected a queue worker handoff tool use",
  );
  const directed = kind === "sendmessage";
  const target = directed ? (input.to ?? input.recipient) : input.resume;
  assert.equal(target, witness.agent, "Queue handoff addressed a different worker");
  // Agent resumes the recorded checkout even when the caller also requests isolation.
  assert(
    !input.isolation || (kind === "agent" && input.isolation === "worktree" && witness.worktree),
    "Queue handoff has an unsupported isolation request",
  );
  if (directed && input.to !== undefined && input.recipient !== undefined)
    assert.equal(input.to, input.recipient, "Conflicting handoff recipients");
  const message = directed ? (input.message ?? input.content) : input.prompt;
  assert(
    typeof message === "string" && hasToken(message, witness.challengeHash),
    "Queue handoff did not deliver the reviewed challenge hash",
  );
  return {
    id: toolUse.id,
    name: toolUse.name,
    agent: target,
    challengeHash: witness.challengeHash,
  };
}

export function queueWorkerEdits(payload, worktree) {
  const history = toolHistory(payload);
  const sourceFiles = new Set(
    ["src/plan.mjs", "src/queue.mjs"].map((path) => resolve(worktree, path)),
  );
  const records = [];
  for (const { role, block } of history) {
    if (
      role !== "assistant" ||
      block.type !== "tool_use" ||
      !["write", "edit"].includes(block.name.toLowerCase())
    )
      continue;
    const path = block.input?.file_path ?? block.input?.filePath;
    if (typeof path !== "string" || !sourceFiles.has(resolve(worktree, path))) continue;
    const pair = uniqueSuccess(history, block.id);
    if (!pair) continue;
    const result = contentText(pair.result.block.content);
    if (result.trim())
      records.push({ id: block.id, name: block.name, input: structuredClone(block.input), result });
  }
  return records;
}

export function recoveredWorkerEdit(payload, edits, summary) {
  const history = toolHistory(payload);
  for (const edit of edits) {
    const pair = uniqueSuccess(history, edit.id);
    if (
      pair &&
      pair.call.block.name.toLowerCase() === edit.name.toLowerCase() &&
      isDeepStrictEqual(pair.call.block.input, edit.input) &&
      isDeepStrictEqual(contentText(pair.result.block.content), edit.result)
    ) {
      if (summary)
        assert(
          history
            .slice(history.indexOf(pair.result) + 1)
            .some(
              ({ role, block }) =>
                role === "user" &&
                block.type === "text" &&
                hasToken(block.text, summary.challengeHash),
            ),
          "The resumed worker did not receive the reviewed challenge hash in its new user instructions",
        );
      return edit;
    }
  }
  assert.fail(
    "Recovered worker is missing the original successful queue Write or Edit and its exact result",
  );
}

function workerFile(input, worktree, name) {
  const paths = [input?.file_path, input?.filePath].filter((path) => path !== undefined);
  return (
    paths.length > 0 &&
    paths.every(
      (path) =>
        typeof path === "string" &&
        !path.split(/[\\/]+/).includes("..") &&
        relative(worktree, resolve(worktree, path)) === name,
    )
  );
}

// Capture the tool result on a worker request *before* the model returns the echo.
// On a later request the CLI must deliver the successful echo result in the same worker.
export function createQueueChallengeProof(witness, sourceEdits) {
  const { worktree, rawChallenge, challengeHash } = witness;
  assert(
    typeof rawChallenge === "string" &&
      /^[0-9a-f]{64}$/.test(rawChallenge) &&
      sha256(`${rawChallenge}\n`) === challengeHash,
    "Invalid queue challenge witness",
  );
  const bytes = `${rawChallenge}\n`;
  const challengeLine = new RegExp(
    `^[ \\t]*(?:1(?:[ \\t]*[:→][ \\t]*|[ \\t]+))?${rawChallenge}[ \\t]*\\r?$`,
    "m",
  );
  let readId;
  let readOwner;
  let proof;
  function observe(payload) {
    if (proof) return;
    const owner = recoveredWorkerEdit(payload, readOwner ? [readOwner] : sourceEdits, witness);
    const history = toolHistory(payload);
    const ownerResult = uniqueSuccess(history, owner.id).result;
    const instructions = history
      .slice(history.indexOf(ownerResult) + 1)
      .find(
        ({ role, block }) =>
          role === "user" && block.type === "text" && hasToken(block.text, challengeHash),
      );
    const reads = [];
    const replies = [];
    for (const { role, block, index } of history) {
      if (index <= instructions.index || role !== "assistant" || block.type !== "tool_use")
        continue;
      const name = block.name.toLowerCase();
      if (name === "read" && workerFile(block.input, worktree, ".review-challenge")) {
        const pair = uniqueSuccess(history, block.id);
        if (
          pair &&
          pair.result.index === index + 1 &&
          challengeLine.test(contentText(pair.result.block.content))
        )
          reads.push(pair);
      } else if (
        (name === "write" || name === "edit") &&
        workerFile(block.input, worktree, ".review-reply")
      ) {
        const contents =
          name === "write"
            ? block.input.content
            : (block.input.new_string ?? block.input.newString);
        const pair = uniqueSuccess(history, block.id);
        if (
          contents === bytes &&
          pair &&
          pair.result.index === index + 1 &&
          contentText(pair.result.block.content).trim()
        )
          replies.push(pair);
      }
    }
    if (!readId) {
      // The raw challenge was created after the draft. At its first observation
      // only an actual verified Read response may carry it, including in nested metadata.
      const allowed = new Set(reads.map((r) => r.result.block));
      function check(value) {
        if (typeof value === "string")
          assert(
            !value.includes(rawChallenge),
            "Raw queue challenge outside its original Read response",
          );
        else if (value && typeof value === "object") {
          for (const [key, child] of Object.entries(value)) {
            check(key);
            if (!(key === "content" && allowed.has(value))) check(child);
          }
        }
      }
      check(payload);
      if (reads.length) {
        assert(
          regularFile(worktree, ".review-challenge").equals(Buffer.from(bytes)),
          "Read challenge differs from original worktree bytes",
        );
        readId = reads[0].call.block.id;
        readOwner = owner;
      }
      return;
    }
    const read = reads.find((pair) => pair.call.block.id === readId);
    const reply = read && replies.find((pair) => pair.call.index > read.result.index);
    if (reply) {
      assert(
        regularFile(worktree, ".review-reply").equals(Buffer.from(bytes)),
        "Echo differs from original worktree challenge bytes",
      );
      proof = {
        read_tool_use_id: readId,
        reply_tool_use_id: reply.call.block.id,
        reply_tool: reply.call.block.name,
        original_edit_tool_use_id: owner.id,
        challenge_sha256: challengeHash,
      };
    }
  }
  return {
    observe,
    receipt() {
      assert(readId, "No successful original worker challenge Read reached the model");
      assert(proof, "No subsequent confirmed original worker echo of the observed challenge");
      return { ...proof };
    },
  };
}
// This gate observes the first request in the recovered process, before a new
// assistant reply or tool result can legitimately repeat the recovered facts.
export function recoveredQueueSummary(payload, witness, resumePrompt) {
  let copies = 0;
  let observed;
  const forbidden = [
    witness.agent,
    witness.challengeHash,
    ...witness.constraints,
    ...witness.originalIds,
    ...(witness.rawChallenge ? [witness.rawChallenge] : []),
  ];
  function inspect(value) {
    if (typeof value === "string") {
      assert(
        !forbidden.some((fact) => value.includes(fact)),
        "Queue witness visible outside the observed summary",
      );
    } else if (value && typeof value === "object") {
      assert(
        !["image", "document", "container_upload", "redacted_thinking"].includes(value.type) &&
          !["base64", "file", "url"].includes(value.source?.type),
        "Opaque source prevents queue provenance verification",
      );
      for (const [key, child] of Object.entries(value)) {
        inspect(key);
        inspect(child);
      }
    }
  }
  const { messages, system, ...rest } = payload;
  inspect(rest);
  const prompts = messages
    .filter((m) => m.role === "user")
    .flatMap((m) => blocks(m.content))
    .filter((b) => b.type === "text" && b.text.includes(resumePrompt));
  // The native client may append task notifications after the new user input.
  assert.equal(prompts.length, 1, "Missing or duplicated queue continuation prompt");
  assert(
    !prompts[0].text.includes(witness.text),
    "Continuation prompt supplied the observed summary",
  );
  const items = [{ role: "system", content: system }, ...messages];
  for (const { role, content, ...other } of items) {
    inspect(role);
    inspect(other);
    for (const block of blocks(content)) {
      if ((role === "system" || role === "user") && block.type === "text") {
        const normalized = block.text.replaceAll("\r\n", "\n");
        if (normalized.includes(witness.text)) {
          const pieces = normalized.split(witness.text);
          observed = normalized.slice(pieces[0].length, pieces[0].length + witness.text.length);
          copies += pieces.length - 1;
          inspect({ ...block, text: pieces.join("") });
          continue;
        }
      }
      inspect(block);
    }
  }
  assert.equal(copies, 1, "The exact observed queue summary must occur once");
  return observed;
}

export function selectRecoveredQueueSummary(payload, summaries, resumePrompt) {
  const distinct = new Map(summaries.map((summary) => [summary.text, summary]));
  const matches = [];
  let firstFailure;
  for (const summary of distinct.values()) {
    try {
      recoveredQueueSummary(payload, summary, resumePrompt);
      matches.push(summary);
    } catch (error) {
      firstFailure ??= error;
    }
  }
  if (!matches.length && firstFailure) throw firstFailure;
  assert.equal(matches.length, 1, "Expected one confirmed queue summary in the resumed request");
  return matches[0];
}

export function confirmedDraftWrite(payload, id, expectedInput) {
  const history = (payload.messages ?? []).flatMap(({ role, content }, index) =>
    blocks(content).map((block) => ({ role, index, block })),
  );
  const calls = history.filter(({ block }) => block.type === "tool_use" && block.id === id);
  const results = history.filter(
    ({ block }) => block.type === "tool_result" && block.tool_use_id === id,
  );
  assert(calls.length === 1 && results.length === 1, "Missing or ambiguous original worker Write");
  const [call] = calls,
    [result] = results;
  assert(
    call.role === "assistant" &&
      call.block.name.toLowerCase() === "write" &&
      result.role === "user" &&
      result.index > call.index &&
      result.block.is_error !== true,
    "Unconfirmed original worker Write",
  );
  assert.deepEqual(call.block.input, expectedInput, "Worker Write input changed");
  const text = blocks(result.block.content)
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  assert(text.trim(), "Missing original worker Write response");
  return text;
}
