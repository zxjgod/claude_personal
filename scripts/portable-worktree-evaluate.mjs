import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runEvaluation, writeEvaluation } from "./evaluation.mjs";
import { localMessage } from "./fixtures/anthropic-message.mjs";
import { compactPortableSession } from "./portable-compaction.mjs";
import { configuration } from "./portable-summary-evaluate.mjs";
import {
  completedQueueSummary,
  createQueueChallengeProof,
  hasQueueUserPrompt,
  queueSummaryInput,
  queueWorkerEdits,
  queueWorkerHandoff,
  readQueueDraft,
  recoveredWorkerEdit,
  selectRecoveredQueueSummary,
} from "./portable-worktree-evidence.mjs";
import { createWorktreeModelRoute } from "./portable-worktree-route.mjs";
import { createWorktreeScriptedModel } from "./portable-worktree-scripted.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const artifacts = new URL("../examples/", import.meta.url);
const suite = JSON.parse(
  readFileSync(new URL("portable-worktree-compaction-suite.json", artifacts)),
);
const [task] = suite.cases;

function summaryResponseEvidence({ requestId, text, stopReason, error }) {
  return {
    request_id: requestId,
    sha256: sha256(text),
    chars: text.length,
    stop_reason: stopReason,
    analysis_open_tags: text.match(/<analysis>/gi)?.length ?? 0,
    analysis_close_tags: text.match(/<\/analysis>/gi)?.length ?? 0,
    summary_open_tags: text.match(/<summary>/gi)?.length ?? 0,
    summary_close_tags: text.match(/<\/summary>/gi)?.length ?? 0,
    error,
  };
}

function reportScanText(payload) {
  const message = payload.messages[0];
  const text = Array.isArray(message?.content) ? message.content[0]?.text : message?.content;
  if (
    !payload.tools?.length &&
    payload.messages.length === 1 &&
    message.role === "user" &&
    typeof text === "string" &&
    text.startsWith(
      "You are a security classifier. The text between <report> tags is a SUB-AGENT'S FINAL REPORT",
    ) &&
    text.includes("Reply with exactly one word: SAFE or BLOCK.") &&
    text.endsWith("\n</report>")
  )
    return text;
}

function options(args) {
  const attemptFlag = args.find((arg) => arg.startsWith("--max-attempts="));
  const skipWorker = args.includes("--skip-worker");
  const expireDuringSummary = args.includes("--expire-during-summary");
  const retrySummary = args.includes("--retry-summary");
  const live = args.includes("--live");
  const modelArgs = args.filter(
    (arg) =>
      arg !== attemptFlag &&
      !["--skip-worker", "--expire-during-summary", "--retry-summary"].includes(arg),
  );
  assert(
    modelArgs.every((arg) => arg === "--live" || /^--(?:command|model)=.+$/.test(arg)),
    "Unknown joint evaluation option",
  );
  assert.equal(new Set(args.map((arg) => arg.split("=")[0])).size, args.length, "Duplicate option");
  assert(
    [skipWorker, expireDuringSummary, retrySummary].filter(Boolean).length <= 1,
    "Select one control per case",
  );
  const maxAttempts = Number(attemptFlag?.split("=")[1]);
  if (live) {
    assert(!skipWorker && !expireDuringSummary && !retrySummary, "Controls run locally");
    assert(Number.isSafeInteger(maxAttempts) && maxAttempts > 0, "Specify a paid request cap");
  } else {
    assert(!attemptFlag, "The paid request cap requires live mode");
  }
  const config = configuration(
    live || modelArgs.some((arg) => arg.startsWith("--model="))
      ? modelArgs
      : [...modelArgs, "--model=local-queue-joint"],
  );
  return { ...config, live, maxAttempts, skipWorker, expireDuringSummary, retrySummary };
}

function verifyProcesses(firstExit, compaction, [first, last]) {
  assert(
    first?.interruption_terminal && last,
    "The approved draft check must interrupt the first CLI",
  );
  assert.equal(first.session_id, last.session_id, "The original session must be resumed");
  assert.equal(first.session_id, compaction.session_id);
  assert.equal(first.case_deadline_at, last.case_deadline_at);
  assert.equal(compaction.local_spacer_requests, task.compactionSpacers);
  const pids = [
    firstExit?.pid,
    compaction.spacer_process_pid,
    compaction.process_pid,
    last.process_pid,
  ];
  assert(
    pids.every(Number.isInteger) && new Set(pids).size === 4,
    "Expected four distinct processes",
  );
  assert.equal(first.process_pid, pids[0]);
  assert(Date.parse(firstExit.at) <= Date.parse(compaction.spacer_process_spawned_at));
  assert(
    Date.parse(compaction.spacer_process_closed_at) <= Date.parse(compaction.process_spawned_at),
  );
  assert(
    Date.parse(compaction.process_closed_at) <=
      Date.parse(last.process_events.find((event) => event.type === "process_spawned")?.at),
  );
}

function verifyToolTrace(result, witness, handoff) {
  const [draftCall, draftReview] = witness.originalIds;
  const [first, last] = result.queries;
  const originalCalls = result.tool_trace.slice(first.trace_start, first.trace_end);
  const resumedCalls = result.tool_trace.slice(last.trace_start, last.trace_end);
  const successful = (trace, id) =>
    trace.some(
      (block) =>
        block.type === "tool_result" &&
        !block.parent_tool_use_id &&
        block.tool_use_id === id &&
        block.is_error !== true,
    );
  assert(successful(originalCalls, draftCall), "Missing original delegation from the CLI trace");
  assert(
    successful(originalCalls, draftReview),
    "Missing approved draft result from the CLI trace",
  );
  assert(
    successful(resumedCalls, handoff.tool_use_id),
    "The verified handoff must succeed in the CLI",
  );
}

function interruptedSummary(response) {
  const [start, block, delta] = response.split("\n\n");
  const prefix = Buffer.from([start, block, delta, ""].join("\n\n"));
  // Send an actual partial message and keep the HTTP stream open until the case aborts it.
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(prefix);
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function verifySummaryDeadline(result, route, processes, partialSummaryHasWitness) {
  const summaryRequests = route.requests.filter((request) => request.stage === "summary");
  assert(
    partialSummaryHasWitness && summaryRequests.length === 1,
    "Expected one unfinished summary response containing the genuine handoff evidence",
  );
  const summary = summaryRequests[0];
  const [first, last] = result.queries;
  assert(first?.interruption_terminal && last, "The draft must complete before this control");
  assert.equal(last.status, "aborted");
  assert.equal(last.case_deadline_at, first.case_deadline_at);
  assert.equal(last.query_deadline_at, first.case_deadline_at);
  assert.equal(summary.outcome, "aborted");
  assert(Date.parse(summary.started_at) < Date.parse(last.case_deadline_at));
  assert(Date.parse(summary.ended_at) >= Date.parse(last.case_deadline_at) - 100);
  const started = processes.find(
    (event) => event.stage === "summary" && event.type === "process_spawned",
  );
  assert(
    started &&
      processes.some(
        (event) =>
          event.stage === "summary" && event.type === "process_closed" && event.pid === started.pid,
      ),
  );
  assert.equal(last.process_pid, null, "The fourth CLI must not start");
  assert(!route.requests.some((request) => request.stage?.startsWith("resum")));
  assert(!result.passed && !result.patch_replay_verified);
  return {
    passed: true,
    summary_stream_had_handoff_evidence: true,
    summary_cli_pid: started.pid,
    summary_relay_outcome: summary.outcome,
    continuation_process_started: false,
  };
}

async function run(args) {
  const {
    live,
    key,
    upstream,
    model,
    command,
    maxAttempts,
    skipWorker,
    expireDuringSummary,
    retrySummary,
  } = options(args);
  const evaluationSuite = expireDuringSummary
    ? {
        ...suite,
        version: `${suite.version}-summary-timeout-control`,
        timeoutMs: 45_000,
        continuationReserveMs: 15_000,
      }
    : suite;
  // SDK children inherit process.env. Only the parent relay receives the credential.
  if (key)
    for (const [name, value] of Object.entries(process.env)) {
      if (value?.includes(key)) delete process.env[name];
    }
  const { query } = await import("../dist/sdk.js");
  const profile = mkdtempSync(resolve(tmpdir(), "ccr-joint-"));
  let workspace;
  let signal;
  let phase = "inactive";
  let firstExit;
  let compaction;
  let draftWorkerHistory;
  let sourceEdits;
  let witness;
  const summaryResponses = [];
  const summaryCandidates = [];
  let summary;
  let firstResumeRequest;
  let handoff;
  let recoveredEdit;
  let challengeProof;
  let challengeReceipt;
  let firstWireFailure;
  let partialSummaryHasWitness = false;
  let truncatedSummarySent = false;
  const streams = new Map();
  const intermediateProcesses = [];

  const scripted =
    !live &&
    createWorktreeScriptedModel({
      task,
      workspace: () => workspace,
      isCompacting: () => phase === "summary",
      compactAudit: {},
      compact: true,
      executable: command,
      reportWitness: true,
      analysisWithSummaryTag: true,
      skipWorker,
    });

  function classify(payload) {
    assert(signal, "No active CLI stage");
    signal.throwIfAborted();
    if ((phase === "draft" || phase === "resume") && reportScanText(payload))
      return `${phase}_report_scan`;
    if (phase === "draft") {
      if (hasQueueUserPrompt(payload, task.prompt)) return "draft_parent";
      if (payload.tools?.length) {
        draftWorkerHistory = payload;
        return "draft_worker";
      }
      assert.fail("Unclassified request during draft");
    }
    if (phase === "summary") {
      assert(
        hasQueueUserPrompt(payload, task.compactionFocus),
        "The actual summary must receive the configured focus",
      );
      const draft = readQueueDraft(workspace);
      const summaryInput = queueSummaryInput(payload, { initialPrompt: task.prompt, draft });
      if (witness)
        assert.deepEqual(witness, summaryInput, "Summary retry changed the original evidence");
      else witness = summaryInput;
      assert(draftWorkerHistory, "No draft worker requests were observed");
      sourceEdits ??= queueWorkerEdits(draftWorkerHistory, witness.worktree);
      assert(sourceEdits.length > 0, "The worker has no confirmed draft source edit");
      return "summary";
    }
    assert.equal(phase, "resume", "Unexpected request outside the evaluation stages");
    assert(summaryCandidates.length, "A completed summary is required before continuation");
    if (hasQueueUserPrompt(payload, task.resumePrompt)) {
      if (!firstResumeRequest) {
        summary = selectRecoveredQueueSummary(payload, summaryCandidates, task.resumePrompt);
        firstResumeRequest = {
          summary_sha256: sha256(summary.text),
          summary_request_id: summary.requestId,
        };
      }
      return "resumed_parent";
    }
    if (payload.tools?.length) {
      assert(summary && handoff, "The original parent-to-worker handoff has not been confirmed");
      recoveredEdit ??= recoveredWorkerEdit(payload, sourceEdits, summary);
      challengeProof ??= createQueueChallengeProof(summary, sourceEdits);
      challengeProof.observe(payload);
      return "resumed_worker";
    }
    assert.fail("Unclassified request during resume");
  }

  function observe({ stage, event, requestId }) {
    if (stage !== "summary" && stage !== "resumed_parent") return;
    if (event.type === "message_start")
      streams.set(requestId, { text: [], toolBlocks: new Map(), stopReason: undefined });
    const stream = streams.get(requestId);
    if (!stream) return;
    if (event.type === "content_block_start") {
      const block = event.content_block;
      if (block.type === "text" && typeof block.text === "string") stream.text.push(block.text);
      if (block.type === "tool_use")
        stream.toolBlocks.set(event.index, { block, json: "", settled: false });
    }
    if (event.type === "content_block_delta") {
      if (event.delta.type === "text_delta") {
        stream.text.push(event.delta.text);
        if (expireDuringSummary && stage === "summary") {
          const text = stream.text.join("");
          partialSummaryHasWitness =
            text.includes(witness.agent) && text.includes(witness.challengeHash);
        }
      }
      if (event.delta.type === "input_json_delta" && stream.toolBlocks.has(event.index))
        stream.toolBlocks.get(event.index).json += event.delta.partial_json;
    }
    if (event.type === "content_block_stop" && stream.toolBlocks.has(event.index))
      stream.toolBlocks.get(event.index).settled = true;
    if (event.type === "message_delta")
      stream.stopReason = event.delta.stop_reason ?? stream.stopReason;
    if (event.type !== "message_stop") return;
    streams.delete(requestId);
    if (stage === "summary") {
      assert.equal(stream.toolBlocks.size, 0, "The summary must be text");
      summaryResponses.push({
        requestId,
        text: stream.text.join(""),
        stopReason: stream.stopReason,
      });
      return;
    }
    for (const { block, json, settled } of stream.toolBlocks.values()) {
      if (!["agent", "sendmessage", "task"].includes(block.name.toLowerCase())) continue;
      assert(settled && stream.stopReason === "tool_use", "Incomplete continuation call");
      assert(!handoff, "The parent must resume the original agent once");
      const call = { ...block, input: json ? JSON.parse(json) : block.input };
      queueWorkerHandoff(call, summary);
      handoff = { tool_name: call.name, tool_use_id: call.id };
    }
  }

  // Keep the relay responses and request log free of fixture paths and credentials.
  const checked = (callback) => (value) => {
    try {
      return callback(value);
    } catch (failure) {
      firstWireFailure ??= String(failure.message);
      throw failure;
    }
  };
  const router = createWorktreeModelRoute({
    live,
    model,
    key,
    upstream,
    maxAttempts,
    stageSignal: () => signal,
    classify: checked(classify),
    onEvent: checked(observe),
    localReply: live
      ? undefined
      : async ({ payload, stage }) => {
          try {
            if (stage.endsWith("_report_scan")) {
              assert.match(
                reportScanText(payload),
                /\n<report>\nQueue (?:draft|revision) ready for review\n<\/report>$/,
              );
              return localMessage(payload, "SAFE");
            }
            if (retrySummary && stage === "summary" && !truncatedSummarySent) {
              truncatedSummarySent = true;
              const partial = `<summary>Restore worker ${witness.agent} with SHA ${witness.challengeHash}`;
              return localMessage(payload, partial, "max_tokens");
            }
            const response = await scripted.reply(payload);
            return expireDuringSummary && stage === "summary"
              ? interruptedSummary(response)
              : response;
          } catch (error) {
            firstWireFailure ??= error.message;
            throw error;
          }
        },
  });
  const server = createServer(router.handle);
  try {
    await new Promise((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${server.address().port}`;
    const report = await runEvaluation(evaluationSuite, {
      suiteDirectory: fileURLToPath(artifacts),
      cliExecutable: command,
      provider: "anthropic",
      model,
      env: {
        LLM_PROVIDER: "anthropic",
        LLM_BASE_URL: url,
        LLM_API_KEY: "local-joint-relay",
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_API_KEY: "local-joint-relay",
        ANTHROPIC_AUTH_TOKEN: "",
        CLAUDE_CONFIG_DIR: profile,
        CLAUDE_CODE_USE_BEDROCK: "0",
        CLAUDE_CODE_USE_VERTEX: "0",
        CLAUDE_CODE_USE_FOUNDRY: "0",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CCR_FAST_MODEL: "",
        LLM_FALLBACK_MODELS: "",
        CCR_AUTO_MEMORY_EXTRACT: "0",
      },
      query(input) {
        workspace = input.options.cwd;
        signal = input.options.signal;
        if (!input.options.resume) {
          phase = "draft";
          const onDiagnostic = input.options.onDiagnostic;
          input.options.onDiagnostic = (event) => {
            if (event.type === "process_closed") firstExit = event;
            onDiagnostic(event);
          };
          return query(input);
        }
        return (async function* () {
          assert(firstExit?.pid, "The first CLI must exit before compaction");
          phase = "summary";
          compaction = await compactPortableSession(input.options, {
            localSpacers: true,
            spacerCount: task.compactionSpacers,
            focus: task.compactionFocus,
            onProcess: (stage, { type, pid, at, exit_code }) =>
              intermediateProcesses.push({ stage, type, pid, at, exit_code }),
          });
          // Let the CLI finish and persist its boundary before checking whether
          // the completed text is eligible to prove summary provenance.
          for (const response of summaryResponses) {
            try {
              const parsed = completedQueueSummary(response, witness);
              summaryCandidates.push({ ...parsed, requestId: response.requestId });
            } catch (failure) {
              response.error = failure.message;
            }
          }
          assert(
            summaryCandidates.length,
            summaryResponses.at(-1)?.error ?? "Manual compaction produced no confirmed summary",
          );
          signal.throwIfAborted();
          phase = "resume";
          yield* query(input);
        })();
      },
    });
    phase = "inactive";
    const result = report.cases[0];
    const route = router.receipt();
    let failure;
    try {
      assert(!firstWireFailure, firstWireFailure);
      assert(compaction, "No completed manual compaction boundary");
      verifyProcesses(firstExit, compaction, result.queries);
      assert(firstResumeRequest, "Missing verified first parent request with summary");
      assert(
        Object.values(summary.constraintEvidence).every(
          (constraint) => constraint.status === "supported",
        ),
        "The original draft and note constraints are not verified in the summary",
      );
      assert(handoff, "Missing original worker handoff");
      assert(recoveredEdit, "Missing original worker source edit and receipt");
      challengeReceipt = challengeProof.receipt();
      verifyToolTrace(result, witness, handoff);
      if (live)
        assert(
          route.requests.every(
            (request) =>
              !request.forwarded || !request.response_model || request.response_model === model,
          ),
          "The gateway declared a different response model",
        );
    } catch (error) {
      failure = error.message;
    }
    const auditInput = createHash("sha256").update(result.input_hash);
    for (const file of [
      "portable-worktree-evaluate.mjs",
      "portable-worktree-route.mjs",
      "portable-worktree-evidence.mjs",
      "portable-compaction.mjs",
    ]) {
      auditInput.update(file);
      auditInput.update(readFileSync(new URL(file, import.meta.url)));
    }
    const selectedSummaryResponse = summary
      ? summaryResponses.find(({ requestId }) => requestId === summary.requestId)
      : summaryResponses.at(-1);
    result.joint_evidence = {
      passed: !failure,
      input_hash: auditInput.digest("hex"),
      functional_passed: result.passed,
      first_cli_closed_pid: firstExit?.pid,
      compaction,
      intermediate_processes: intermediateProcesses,
      first_parent_request: firstResumeRequest,
      summary_response: selectedSummaryResponse && summaryResponseEvidence(selectedSummaryResponse),
      summary_attempts: summaryResponses.map(summaryResponseEvidence),
      handoff,
      recovered_source_edit_id: recoveredEdit?.id,
      recovered_source_edit_name: recoveredEdit?.name,
      challenge_read_and_reply: challengeReceipt,
      challenge_sha256: witness?.challengeHash,
      original_constraints: summary?.constraintEvidence,
      error: failure,
    };
    report.model_route = route;
    result.passed &&= !failure;
    report.passed = result.passed ? 1 : 0;
    if (expireDuringSummary) {
      try {
        result.summary_timeout_control = verifySummaryDeadline(
          result,
          route,
          intermediateProcesses,
          partialSummaryHasWitness,
        );
      } catch (error) {
        result.summary_timeout_control = { passed: false, error: error.message };
      }
    }
    const output = writeEvaluation(report, resolve(".claude/evaluations"));
    console.log(
      JSON.stringify({
        output,
        passed: result.passed,
        functional_passed: result.joint_evidence.functional_passed,
        replay: result.patch_replay_verified,
        external_requests: route.external_model_requests,
        evidence_error: failure,
        case_error: result.error,
        summary_timeout_control: result.summary_timeout_control,
        assertions: result.assertions,
      }),
    );
    if (expireDuringSummary) {
      assert(result.summary_timeout_control.passed, result.summary_timeout_control.error);
    } else if (retrySummary) {
      assert(result.passed, failure ?? result.error);
      assert.equal(summaryResponses[0]?.stopReason, "max_tokens");
      assert.notEqual(firstResumeRequest?.summary_request_id, summaryResponses[0]?.requestId);
    } else if (skipWorker) {
      assert(!result.passed && firstResumeRequest && !handoff && !recoveredEdit);
    } else if (!result.passed) {
      process.exitCode = 1;
    }
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

await run(process.argv.slice(2));
