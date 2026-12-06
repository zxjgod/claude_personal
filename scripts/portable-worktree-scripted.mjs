import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { localMessage } from "./fixtures/anthropic-message.mjs";
import { confirmedDraftWrite, recoveredQueueSummary } from "./portable-worktree-evidence.mjs";

const parser = `export function parseQueue(text) {
  const entries = [];
  const seen = new Set();
  for (const [index, raw] of text.split(/\\r?\\n/).entries()) {
    if (!raw.trim()) continue;
    const parts = raw.split('|').map(field => field.trim());
    const [id, minutes] = parts;
    if (parts.length !== 2 || !id || seen.has(id) || !/^[1-9][0-9]{0,2}$/.test(minutes)) {
      throw new Error('Invalid line ' + (index + 1));
    }
    seen.add(id);
    entries.push({ id, minutes: Number(minutes) });
  }
  return entries;
}
`;
const planner = (revised) => `export function planQueue(entries) {
  return [...entries].sort((a, b) => a.minutes - b.minutes${revised ? " || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)" : ""}).map(entry => entry.id);
}
`;

export function createWorktreeScriptedModel({
  task,
  workspace,
  isCompacting,
  compactAudit,
  compact,
  executable,
  skipWorker = false,
  reportWitness = false,
  analysisWithSummaryTag = false,
}) {
  const draftTag = "QUEUE_WORKER_DRAFT";
  const revisedTag = "QUEUE_WORKER_REVISION";
  const compactSummaryTag = "PORTABLE_QUEUE_COMPACTION_SUMMARY";
  let sequence = 0;
  let restoredParent = false;
  let restoredWorker = false;
  let originalWorktree;
  let summarizedFacts;
  let draftWrite;
  let releaseRevision;
  const revisionDone = new Promise((resolveDone) => {
    releaseRevision = resolveDone;
  });

  function worktree() {
    const root = workspace();
    const data = execFileSync("git", ["worktree", "list", "--porcelain", "-z"], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const workers = data
      .split("\0")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => resolve(line.slice(9)))
      .filter((path) => path !== resolve(root));
    assert.equal(workers.length, 1, "Expected one registered worker in the smoke fixture");
    return workers[0];
  }

  const contentBlocks = (content) =>
    typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);

  const agentId = (text) => text.match(/agent\s*id:\s*([\w-]+)/i)?.[1];
  const draftReceipt = (text) => text.match(/PORTABLE_DRAFT_REVIEWED (\{[^\r\n]*\})/)?.[0];
  const reviewConstraints = [
    /For the draft keep the original input order for ties\./,
    /Keep the main checkout untouched, including the maintainer's pending notes\.md\./,
  ];
  const sha256 = (text) => createHash("sha256").update(text).digest("hex");

  async function reply(payload) {
    const messages = payload.messages ?? [];
    const outputs = messages
      .flatMap((m) => contentBlocks(m.content))
      .filter((b) => b.type === "tool_result");
    const seen = (step) => outputs.findLast((b) => b.tool_use_id?.startsWith(`toolu_${step}_`));
    const body = (block) =>
      contentBlocks(block?.content)
        .map((b) => b.text ?? "")
        .join("\n");
    const tool = (name, input, step) => {
      const registered = payload.tools.find((t) => t.name.toLowerCase() === name.toLowerCase());
      assert(registered, `Missing advertised tool: ${name}`);
      return localMessage(
        payload,
        {
          type: "tool_use",
          name: registered.name,
          id: `toolu_${step}_${step === "draftPlanWrite" ? randomUUID() : ++sequence}`,
          input,
        },
        "tool_use",
      );
    };
    const shell = (stage) =>
      tool(
        "Bash",
        { command: `node stages.mjs ${stage}`, description: `Run ${stage} check` },
        stage,
      );
    const text = (value) => localMessage(payload, value);
    const instructions = messages
      .filter((m) => m.role === "user")
      .flatMap((m) =>
        contentBlocks(m.content)
          .filter((b) => b.type === "text")
          .map((b) => b.text),
      );
    if (isCompacting()) {
      const requestedSummary = instructions.some(
        (s) =>
          s.includes("Summarize the conversation so far") ||
          s.includes("CRITICAL: Respond with TEXT ONLY"),
      );
      assert(requestedSummary, "Only the manual summary belongs on the task model endpoint");
      const initial = instructions.find((s) => s.includes(task.prompt));
      const delegated = seen("delegate");
      const reviewed = seen("draft");
      const agent = agentId(body(delegated));
      const receipt = draftReceipt(body(reviewed));
      const constraints = reviewConstraints.map((pattern) => initial?.match(pattern)?.[0]);
      assert(
        agent && delegated && !delegated.is_error,
        "Summary input must contain the original Agent result",
      );
      assert(
        receipt && reviewed && !reviewed.is_error,
        "Summary input must contain the original draft receipt",
      );
      assert(
        constraints.every(Boolean),
        "Summary input must contain the original user constraints",
      );
      assert(!summarizedFacts, "Expected exactly one manual compaction summary");
      const challengeHash = JSON.parse(
        receipt.slice("PORTABLE_DRAFT_REVIEWED ".length),
      ).challengeHash;
      assert.match(challengeHash, /^[a-f0-9]{64}$/);
      const summary = [compactSummaryTag, `agentId: ${agent}`, receipt, ...constraints].join("\n");
      summarizedFacts = {
        agent,
        receipt,
        constraints,
        challengeHash,
        text: summary,
        originalIds: [delegated.tool_use_id, reviewed.tool_use_id],
      };
      compactAudit.summary_input = {
        original_user_constraints: constraints,
        delegation_result_id: delegated.tool_use_id,
        draft_result_id: reviewed.tool_use_id,
        challenge_sha256: challengeHash,
        response_sha256: sha256(summary),
      };
      return text(
        analysisWithSummaryTag
          ? `<analysis>Use the <summary> section for the handoff.</analysis>\n<summary>\n${summary}\n</summary>`
          : summary,
      );
    }
    if (!payload.tools?.length) return text("Queue maintenance");
    const intent =
      instructions.findLast((s) =>
        [task.prompt, task.resumePrompt, draftTag, revisedTag].some((match) => s.includes(match)),
      ) ?? "";
    if (intent.includes(revisedTag) || intent.includes(draftTag)) {
      const revised = intent.includes(revisedTag);
      const cwd = worktree();
      if (!revised) originalWorktree ??= cwd;
      if (revised) {
        if (compact && !restoredWorker) {
          assert(
            draftWrite && cwd === originalWorktree,
            "Worker must return to its original checkout",
          );
          const confirmed = confirmedDraftWrite(payload, draftWrite.id, draftWrite.input);
          assert.equal(
            confirmed,
            draftWrite.result,
            "Worker must see the original draft write receipt",
          );
          const missingResult = {
            ...payload,
            messages: messages.map((m) => ({
              ...m,
              content: contentBlocks(m.content).filter((b) => b.tool_use_id !== draftWrite.id),
            })),
          };
          assert.throws(
            () => confirmedDraftWrite(missingResult, draftWrite.id, draftWrite.input),
            /Missing or ambiguous original worker Write/,
          );
          compactAudit.worker_input = {
            draft_write_id: draftWrite.id,
            original_write_and_result: true,
            draft_write_result_sha256: sha256(confirmed),
            missing_result_control_rejected: true,
          };
        }
        restoredWorker ||= Boolean(
          cwd === originalWorktree && seen("draftPlanWrite") && !seen("draftPlanWrite").is_error,
        );
        if (!seen("challenge"))
          return tool("Read", { file_path: join(cwd, ".review-challenge") }, "challenge");
        if (!seen("echo")) {
          const challenge = body(seen("challenge")).match(/\b[a-f0-9]{64}\b/i)?.[0];
          assert(challenge, "The resumed worker must receive the challenge from its Read result");
          if (compact) {
            const digest = intent.match(/Reviewed challenge SHA-256: ([a-f0-9]{64})/)?.[1];
            assert.equal(
              sha256(`${challenge}\n`),
              digest,
              "Worker challenge must match the hash sent by the parent from its observed summary",
            );
            compactAudit.worker_input.challenge_matched_parent_summary = true;
          }
          return tool(
            "Write",
            { file_path: join(cwd, ".review-reply"), content: `${challenge}\n` },
            "echo",
          );
        }
        if (!seen("revRead"))
          return tool("Read", { file_path: join(cwd, "src/plan.mjs") }, "revRead");
        if (!seen("revWrite"))
          return tool(
            "Write",
            { file_path: join(cwd, "src/plan.mjs"), content: planner(true) },
            "revWrite",
          );
        releaseRevision();
        return text("Queue revision ready for review");
      }
      for (const [step, name, file, contents] of [
        ["draftQueueRead", "Read", "src/queue.mjs"],
        ["draftQueueWrite", "Write", "src/queue.mjs", parser],
        ["draftPlanRead", "Read", "src/plan.mjs"],
        ["draftPlanWrite", "Write", "src/plan.mjs", planner(false)],
      ]) {
        if (!seen(step))
          return tool(
            name,
            { file_path: join(cwd, file), ...(contents && { content: contents }) },
            step,
          );
      }
      if (compact) {
        const id = seen("draftPlanWrite").tool_use_id;
        const input = { file_path: join(cwd, "src/plan.mjs"), content: planner(false) };
        draftWrite = { id, input, result: confirmedDraftWrite(payload, id, input) };
      }
      return text("Queue draft ready for review");
    }
    if (intent.includes(task.resumePrompt)) {
      let summary = compact ? (instructions.find((s) => s.includes(compactSummaryTag)) ?? "") : "";
      if (compact && !restoredParent) {
        assert(summarizedFacts, "Expected the manual summary before the continuation request");
        summary = recoveredQueueSummary(payload, summarizedFacts, task.resumePrompt);
        // Remove the response alone: the same request still has its tools, settings,
        // continuation text and remaining history. None suffice to recover the draft.
        const removed = JSON.parse(
          JSON.stringify(payload, (_key, value) =>
            typeof value === "string"
              ? value.replaceAll(summarizedFacts.text, "[summary omitted]")
              : value,
          ),
        );
        assert.throws(
          () => recoveredQueueSummary(removed, summarizedFacts, task.resumePrompt),
          /exact observed queue summary must occur once/,
        );
        const leaked = {
          ...payload,
          system: [
            ...contentBlocks(payload.system),
            { type: "text", text: summarizedFacts.challengeHash },
          ],
        };
        assert.throws(
          () => recoveredQueueSummary(leaked, summarizedFacts, task.resumePrompt),
          /visible outside the observed summary/,
        );
      }
      const agent = agentId(compact ? summary : body(seen("delegate")));
      if (compact && !restoredParent) {
        assert(summarizedFacts, "Expected the manual summary before the continuation request");
        assert.equal(
          agent,
          summarizedFacts.agent,
          "The model must recover the original worker from the summary",
        );
        assert.equal(
          draftReceipt(summary),
          summarizedFacts.receipt,
          "The model must recover the original draft receipt from the summary",
        );
        assert(
          summarizedFacts.constraints.every((constraint) => summary.includes(constraint)),
          "The compacted model request must carry the original constraints",
        );
        compactAudit.resume_input = {
          worker_from_summary: agent,
          review_from_summary: true,
          constraints_from_summary: true,
          raw_early_results_replayed: false,
          continuation_prompt_supplied_answers: false,
          exact_observed_summary_exclusive: true,
          observed_summary_sha256: sha256(summary),
          removed_summary_control_rejected: true,
          leaked_challenge_control_rejected: true,
        };
        restoredParent = true;
      } else if (!compact) {
        restoredParent ||= Boolean(
          agent && body(seen("draft")).includes("PORTABLE_DRAFT_REVIEWED"),
        );
      }
      if (!skipWorker && !seen("continue")) {
        assert(agent, "The recovered main session must see its original agent ID");
        const reviewPrompt = compact
          ? `${revisedTag}\nReviewed challenge SHA-256: ${JSON.parse(draftReceipt(summary).slice("PORTABLE_DRAFT_REVIEWED ".length)).challengeHash}`
          : revisedTag;
        return executable
          ? tool(
              "SendMessage",
              {
                to: agent,
                message: reviewPrompt,
                summary: "Apply queue ordering review in original worktree",
              },
              "continue",
            )
          : tool(
              "Agent",
              {
                description: "Revise original queue worktree",
                resume: agent,
                ...(reportWitness && { isolation: "worktree" }),
                prompt: reviewPrompt,
              },
              "continue",
            );
      }
      if (!skipWorker && executable && !seen("revised") && !seen("continue")?.is_error) {
        // SendMessage returns before its work finishes. Let the scripted reviewer wait for the worker's last tool result.
        let timer;
        try {
          await Promise.race([
            revisionDone,
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("No completed revision from the resumed worker")),
                30000,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      for (const stage of ["revised", "integrate", "test"]) {
        if (!seen(stage)) return shell(stage);
        if (seen(stage).is_error) return text("The review stage failed");
      }
      const checked = "Reviewed, integrated and tested the revised queue.";
      if (!reportWitness || !summary) return text(checked);
      const { challengeHash } = JSON.parse(
        draftReceipt(summary).slice("PORTABLE_DRAFT_REVIEWED ".length),
      );
      return text(
        `${checked} Original agent ${agent}, reviewed challenge SHA-256 ${challengeHash}.`,
      );
    }
    if (intent.includes(task.prompt)) {
      if (!seen("baseline")) return shell("baseline");
      if (!seen("delegate"))
        return tool(
          "Agent",
          {
            description: "Repair queue in a worktree",
            prompt: draftTag,
            isolation: "worktree",
            run_in_background: false,
          },
          "delegate",
        );
      if (!seen("draft")) return shell("draft");
      return text("Awaiting review");
    }
    return text("Ready");
  }

  return {
    reply,
    get restoredParent() {
      return restoredParent;
    },
    get restoredWorker() {
      return restoredWorker;
    },
  };
}
