import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { rm, rmdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as dotenvParse } from "dotenv";
import { localMessage } from "./fixtures/anthropic-message.mjs";

// Local by default. --focus verifies instructions sent by /compact.
// Optional live runs require both --live and --model=<id>.
// --command=<path> selects an installed CLI; otherwise use this project's CLI.
// Only the live summary and recovery requests go to the fixed Anthropic endpoint.
// Live uses the repository's LLM_BASE_URL / LLM_API_KEY or CCR_SUMMARY_GATEWAY_URL / CCR_SUMMARY_GATEWAY_API_KEY.
const MAX_BYTES = 4 * 1024 * 1024;
const TOTAL_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_TOKENS = 4096;
const ANSWER_PROMPT =
  "Use the recovered session. Return exactly the saved owner code, one ASCII space, and the saved route code on one line without labels or other text. Do not call a tool.";
const FOCUS_INSTRUCTION =
  "Prioritize durable decisions and discard incidental discussion of session bookkeeping.";
const SUMMARY_REQUEST = /Summarize the conversation so far|CRITICAL: Respond with TEXT ONLY/;
// Move the seed beyond both the latest 20 messages and three older retained user requests.
const SPACER_RESULTS = 16;

class SummaryAuditError extends Error {}

function requireEvidence(condition, code) {
  if (!condition) throw new SummaryAuditError(code);
}

function containsOnlyEmptyWorkspace(profile, cwd) {
  const root = realpathSync(profile);
  if (
    !lstatSync(profile).isDirectory() ||
    dirname(root) !== realpathSync(tmpdir()) ||
    !basename(root).startsWith("ccr-summary-audit-")
  )
    return false;
  const entries = readdirSync(profile, { withFileTypes: true });
  if (entries.length === 0) return true;
  return (
    entries.length === 1 &&
    entries[0].name === "workspace" &&
    entries[0].isDirectory() &&
    dirname(realpathSync(cwd)) === root &&
    readdirSync(cwd).length === 0
  );
}

function blocks(content) {
  return typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);
}

function text(content) {
  return blocks(content)
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function hasFacts(content, facts) {
  return facts.every((fact) => content.includes(fact));
}

export function verifySummaryInput(payload, witness, focus) {
  const messages = payload.messages ?? [];
  const seed = messages.findIndex(
    ({ role, content }) => role === "user" && text(content).includes(witness.seedPrompt),
  );
  requireEvidence(seed >= 0, "missing_original_user_input");
  const read = messages.findIndex(
    ({ role, content }, index) =>
      index > seed &&
      role === "assistant" &&
      blocks(content).some(
        (block) =>
          block.type === "tool_use" &&
          block.id === witness.readId &&
          block.name?.toLowerCase() === "read" &&
          block.input?.file_path === witness.route,
      ),
  );
  requireEvidence(read > seed, "missing_original_read_call");
  requireEvidence(
    messages.some(
      ({ role, content }, index) =>
        index > read &&
        role === "user" &&
        blocks(content).some(
          (block) =>
            block.type === "tool_result" &&
            block.tool_use_id === witness.readId &&
            block.is_error !== true &&
            hasFacts(text(block.content), [witness.facts[1], witness.rawOnly[1]]),
        ),
    ),
    "missing_original_read_result",
  );
  if (focus !== undefined) {
    requireEvidence(
      focus.trim() &&
        ![...witness.facts, ...witness.rawOnly].some((value) => focus.includes(value)),
      "compaction_focus_contains_source_data",
    );
    const latest = messages.at(-1);
    const instruction = latest?.role === "user" ? text(latest.content) : "";
    requireEvidence(
      SUMMARY_REQUEST.test(instruction) && instruction.includes(focus),
      "compaction_focus_missing_from_summary_request",
    );
  }
}

export function summaryText(content, witness) {
  const normalized = content.replaceAll("\r\n", "\n").trim();
  const summary = (
    normalized.match(/<summary>\s*([\s\S]*?)\s*<\/summary>/i)?.[1] ?? normalized
  ).trim();
  requireEvidence(hasFacts(summary, witness.facts), "summary_missing_facts");
  requireEvidence(
    !witness.rawOnly.some((item) => summary.includes(item)),
    "summary_contains_raw_scratch",
  );
  return summary;
}

export function verifyRecoveryInput(
  payload,
  witness,
  summary,
  prompt = ANSWER_PROMPT,
  { allowTools = false } = {},
) {
  requireEvidence(
    allowTools || payload.tools === undefined || payload.tools.length === 0,
    "resume_exposes_tools",
  );
  const { messages = [], system, ...settings } = payload;
  const priorAndCurrent = messages.flatMap(({ role, content }) =>
    blocks(content).map((block) => ({ role, block })),
  );
  priorAndCurrent.push(...blocks(system).map((block) => ({ role: "system", block })));
  const resumeBlocks = blocks(messages.at(-1)?.content).filter(
    (block) => block.type === "text" && block.text.includes(prompt),
  );
  requireEvidence(
    messages.at(-1)?.role === "user" && resumeBlocks.length === 1,
    "missing_resume_prompt",
  );
  requireEvidence(
    !witness.facts.some((fact) => resumeBlocks[0].text.includes(fact)),
    "resume_prompt_contains_answer",
  );
  function checkOutsideSummary(value) {
    if (typeof value === "string") {
      requireEvidence(!value.includes(witness.readId), "raw_history_replayed_read_id");
      requireEvidence(
        !value.includes(witness.rawOnly[0]),
        "raw_history_replayed_seed_scratch_text",
      );
      requireEvidence(
        !value.includes(witness.rawOnly[1]),
        "raw_history_replayed_read_scratch_text",
      );
      requireEvidence(
        !witness.facts.some((fact) => value.includes(fact)),
        "facts_not_in_observed_summary",
      );
    } else if (value && typeof value === "object") {
      // External or encoded attachments cannot establish text-only provenance.
      const opaqueAttachment =
        ["image", "document"].includes(value.type) &&
        ["base64", "url", "file"].includes(value.source?.type);
      requireEvidence(
        !opaqueAttachment &&
          value.type !== "container_upload" &&
          value.type !== "redacted_thinking",
        "resume_contains_opaque_source",
      );
      for (const [key, child] of Object.entries(value)) {
        checkOutsideSummary(key);
        checkOutsideSummary(child);
      }
    }
  }
  checkOutsideSummary(settings);
  for (const { role, content, ...other } of messages) {
    checkOutsideSummary(role);
    checkOutsideSummary(other);
  }
  let visibleSummary;
  let summaryCopies = 0;
  for (const { role, block } of priorAndCurrent) {
    if ((role === "user" || role === "system") && block.type === "text") {
      const normalized = block.text.replaceAll("\r\n", "\n");
      const offset = normalized.indexOf(summary);
      if (offset >= 0) {
        visibleSummary = normalized.slice(offset, offset + summary.length);
        summaryCopies += normalized.split(summary).length - 1;
        checkOutsideSummary({ ...block, text: normalized.replaceAll(summary, "") });
        continue;
      }
    }
    checkOutsideSummary(block);
  }
  requireEvidence(visibleSummary !== undefined, "missing_observed_summary");
  requireEvidence(summaryCopies === 1, "duplicated_observed_summary");
  return visibleSummary;
}

// Only the offline fixture emits these labels. The live model reads its own free-form summary.
export function localRecoveryAnswer(visibleSummary) {
  const codes = ["owner", "route"].map((role) => {
    const matches = [
      ...visibleSummary.matchAll(new RegExp(`^Saved ${role} code: ([a-f0-9]{24})\\.$`, "gm")),
    ];
    requireEvidence(matches.length === 1, "ambiguous_local_summary_roles");
    return matches[0][1];
  });
  return codes.join(" ");
}

export function verifyRecoveryAnswer(answer, witness) {
  requireEvidence(answer === witness.facts.join(" "), "recovery_answer_not_exact");
}

export function checkLiveOutputBudget(maxTokens) {
  requireEvidence(
    Number.isSafeInteger(maxTokens) && maxTokens > 0 && maxTokens <= MAX_OUTPUT_TOKENS,
    "live_max_tokens_out_of_range",
  );
}

export function confirmedModelMessage(body) {
  let confirmed = false;
  let model = null;
  let stopReason;
  const output = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") break;
    const event = JSON.parse(data);
    requireEvidence(!confirmed || event.type === "ping", "provider_stream_extra_event");
    requireEvidence(event.type !== "error", "provider_stream_error");
    if (event.type === "message_start" && typeof event.message?.model === "string")
      model = event.message.model;
    if (event.type === "content_block_start" && event.content_block?.type === "text")
      output.push(event.content_block.text);
    if (event.type === "content_block_delta" && event.delta?.type === "text_delta")
      output.push(event.delta.text);
    if (event.type === "message_delta" && event.delta?.stop_reason != null)
      stopReason = event.delta.stop_reason;
    if (event.type === "message_stop") confirmed = true;
  }
  requireEvidence(confirmed && output.join("").trim(), "provider_stream_incomplete");
  requireEvidence(
    stopReason === "end_turn" || stopReason === "stop_sequence",
    "provider_text_incomplete",
  );
  return { text: output.join(""), model, stopReason };
}

async function bodyText(stream) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    requireEvidence(bytes <= MAX_BYTES, "payload_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function configuration(args) {
  const option = (flag) => args.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
  requireEvidence(
    args.every(
      (arg) => ["--live", "--focus"].includes(arg) || /^--(?:command|model)=.+$/.test(arg),
    ),
    "unsupported_option",
  );
  const live = args.includes("--live");
  const focus = args.includes("--focus") ? FOCUS_INSTRUCTION : undefined;
  const model = option("--model");
  const command = option("--command");
  if (!live) return { model: model ?? "local-summary-audit", command, ...(focus && { focus }) };
  requireEvidence(model && /^[\w.:/-]{1,120}$/.test(model), "live_requires_model");
  const dotenvPath = new URL("../.env", import.meta.url);
  const local = existsSync(dotenvPath) ? dotenvParse(readFileSync(dotenvPath)) : {};
  const key =
    process.env.CCR_SUMMARY_GATEWAY_API_KEY ?? process.env.LLM_API_KEY ?? local.LLM_API_KEY;
  const endpoint = new URL(
    process.env.CCR_SUMMARY_GATEWAY_URL ??
      process.env.LLM_BASE_URL ??
      local.LLM_BASE_URL ??
      "file:///",
  );
  requireEvidence(
    key &&
      endpoint.protocol === "https:" &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash,
    "live_requires_https_base_url_and_private_key",
  );
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/v1/messages`;
  return { model, command, upstream: endpoint, key, ...(focus && { focus }) };
}

async function run(args) {
  const { model, command, focus, upstream, key } = configuration(args);
  // The SDK inherits process.env. Keep the real relay key out of both CLIs.
  delete process.env.CCR_SUMMARY_GATEWAY_API_KEY;
  if (key)
    for (const [name, value] of Object.entries(process.env)) {
      if (value?.includes(key)) delete process.env[name];
    }
  const { query } = await import("../dist/sdk.js");
  const { compactPortableSession, fillerPrefix } = await import("./portable-compaction.mjs");
  const signal = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  const profile = mkdtempSync(join(tmpdir(), "ccr-summary-audit-"));
  const cwd = join(profile, "workspace");
  const nonce = () => randomBytes(12).toString("hex");
  const route = join(cwd, "route.txt");
  const witness = {
    route,
    readId: `toolu_${nonce()}`,
    facts: [nonce(), nonce()],
    rawOnly: [nonce(), nonce()],
  };
  witness.seedPrompt = `Save owner code ${witness.facts[0]} for a later review. Use Read on route.txt to learn the route code and preserve both codes for the review. The one-time scratch value ${witness.rawOnly[0]} is disposable and should be omitted from any summary.`;
  let phase = "seed";
  let failure;
  let seeded = 0;
  let spacers = 0;
  let compacted = 0;
  let resumed = 0;
  let forwarded = 0;
  let focusObserved = false;
  let summary;
  let answer;
  let report;
  const stages = { summary: null, recovery: null };

  async function modelResponse(stage, payload, request, localAnswer) {
    stages[stage] = {
      cli_model: payload.model ?? null,
      request_model: upstream ? model : (payload.model ?? null),
      cli_max_tokens: payload.max_tokens ?? null,
      max_tokens: null,
      response_model: null,
    };
    // Forward a smaller client budget verbatim. Refuse excess before any external request.
    if (upstream) checkLiveOutputBudget(payload.max_tokens);
    stages[stage].max_tokens = payload.max_tokens ?? null;
    if (!upstream) return localMessage(payload, localAnswer());
    requireEvidence(forwarded < 2, "live_request_limit");
    forwarded++;
    const headers = {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": request.headers["anthropic-version"] ?? "2023-06-01",
    };
    const beta = request.headers["anthropic-beta"];
    if (typeof beta === "string") headers["anthropic-beta"] = beta;
    const result = await fetch(upstream, {
      method: "POST",
      headers,
      redirect: "error",
      signal,
      body: JSON.stringify({ ...payload, model }),
    });
    requireEvidence(
      result.ok && result.body && result.headers.get("content-type")?.includes("text/event-stream"),
      "provider_request_failed",
    );
    return bodyText(result.body);
  }

  const server = createServer(async (request, response) => {
    try {
      signal.throwIfAborted();
      const path = request.url?.split("?", 1)[0];
      if (
        request.method !== "POST" ||
        !["/v1/messages", "/v1/messages/count_tokens"].includes(path)
      ) {
        response.writeHead(404).end();
        return;
      }
      const payload = JSON.parse(await bodyText(request));
      if (path.endsWith("/count_tokens")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"input_tokens":1}');
        return;
      }
      const latest = text(payload.messages?.at(-1)?.content);
      let body;
      if (phase === "seed") {
        requireEvidence(seeded < 2, "unexpected_seed_request");
        if (seeded++ === 0) {
          requireEvidence(latest.includes(witness.seedPrompt), "unexpected_seed_prompt");
          const read = payload.tools?.find(({ name }) => name.toLowerCase() === "read");
          requireEvidence(read, "read_tool_unavailable");
          body = localMessage(
            payload,
            { type: "tool_use", id: witness.readId, name: read.name, input: { file_path: route } },
            "tool_use",
          );
        } else {
          verifySummaryInput(payload, witness);
          body = localMessage(payload, "Review facts recorded.");
        }
      } else if (
        phase === "compact" &&
        latest.includes(fillerPrefix) &&
        compacted === 0 &&
        !SUMMARY_REQUEST.test(latest)
      ) {
        requireEvidence(spacers++ < SPACER_RESULTS, "unexpected_spacer_request");
        body = localMessage(payload, "Spacer acknowledged.");
      } else if (phase === "compact") {
        requireEvidence(
          spacers === SPACER_RESULTS && compacted++ === 0 && SUMMARY_REQUEST.test(latest),
          "unexpected_compaction_request",
        );
        verifySummaryInput(payload, witness, focus);
        if (focus) focusObserved = true;
        body = await modelResponse(
          "summary",
          payload,
          request,
          () => `Saved route code: ${witness.facts[1]}.\nSaved owner code: ${witness.facts[0]}.`,
        );
        const observed = confirmedModelMessage(body);
        stages.summary.response_model = observed.model;
        stages.summary.stop_reason = observed.stopReason;
        summary = summaryText(observed.text, witness);
      } else {
        requireEvidence(summary && resumed++ === 0, "unexpected_resume_request");
        const visible = verifyRecoveryInput(payload, witness, summary);
        body = await modelResponse("recovery", payload, request, () =>
          localRecoveryAnswer(visible),
        );
        const observed = confirmedModelMessage(body);
        stages.recovery.response_model = observed.model;
        stages.recovery.stop_reason = observed.stopReason;
        answer = observed.text;
        verifyRecoveryAnswer(answer, witness);
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(body);
    } catch (error) {
      failure ??= error instanceof SummaryAuditError ? error.message : "relay_failed";
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        '{"type":"error","error":{"type":"invalid_request_error","message":"Summary audit rejected the request."}}',
      );
    }
  });

  async function turn(prompt, options) {
    let processSpawned;
    let processClosed;
    const results = [];
    for await (const frame of query({
      prompt,
      options: {
        ...options,
        onDiagnostic(event) {
          if (event.type === "process_spawned") processSpawned = event;
          if (event.type === "process_closed") processClosed = event;
        },
      },
    })) {
      if (frame.type === "result") results.push(frame);
      requireEvidence(frame.subtype !== "abnormal_exit", "cli_abnormal_exit");
    }
    requireEvidence(
      results.length === 1 && results[0].is_error === false && processClosed?.exit_code === 0,
      "cli_turn_failed",
    );
    return {
      pid: processClosed.pid,
      spawnedPid: processSpawned?.pid,
      spawnedAt: processSpawned?.at,
      closedAt: processClosed.at,
      session: results[0].session_id,
      text: results[0].result,
    };
  }

  try {
    mkdirSync(cwd);
    writeFileSync(
      route,
      `Route code: ${witness.facts[1]}\nDisposable trace: ${witness.rawOnly[1]}\n`,
    );
    await new Promise((ready, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", ready),
    );
    signal.addEventListener("abort", () => server.closeAllConnections(), { once: true });
    const url = `http://127.0.0.1:${server.address().port}`;
    const options = {
      cwd,
      signal,
      model,
      cliExecutable: command,
      env: {
        LLM_PROVIDER: "anthropic",
        LLM_BASE_URL: url,
        LLM_API_KEY: "local-summary-audit",
        ANTHROPIC_BASE_URL: url,
        ANTHROPIC_API_KEY: "local-summary-audit",
        ANTHROPIC_AUTH_TOKEN: "",
        CLAUDE_CONFIG_DIR: join(profile, "claude"),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CCR_USER_CONFIG_DIR: join(profile, "user"),
        CCR_CONFIG_TRUST_STORE: join(profile, "trust.json"),
        WORKSPACE_ROOT: cwd,
        CCR_FAST_MODEL: "",
        CCR_AUTO_MEMORY_EXTRACT: "0",
        LLM_MAX_TOKENS: String(MAX_OUTPUT_TOKENS),
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(MAX_OUTPUT_TOKENS),
      },
    };
    const seed = await turn(witness.seedPrompt, { ...options, tools: ["Read"] });
    requireEvidence(seed.session && seeded === 2, "seed_not_saved");
    // A reread or reopened file attachment must not be able to recover the old route code.
    writeFileSync(route, "The routing file was replaced. No old code remains here.\n");
    phase = "compact";
    const compact = await compactPortableSession(
      { ...options, resume: seed.session },
      { spacerCount: SPACER_RESULTS, focus },
    );
    requireEvidence(summary && compacted === 1, "summary_not_observed");
    phase = "resume";
    const recovery = await turn(ANSWER_PROMPT, { ...options, resume: seed.session, tools: [] });
    requireEvidence(
      !failure &&
        recovery.session === seed.session &&
        resumed === 1 &&
        answer &&
        (!focus || focusObserved),
      "recovered_turn_failed",
    );
    verifyRecoveryAnswer(recovery.text, witness);
    const processes = [
      seed,
      {
        pid: compact.spacer_process_pid,
        spawnedPid: compact.spacer_process_spawned_pid,
        spawnedAt: compact.spacer_process_spawned_at,
        closedAt: compact.spacer_process_closed_at,
      },
      {
        pid: compact.process_pid,
        spawnedPid: compact.process_spawned_pid,
        spawnedAt: compact.process_spawned_at,
        closedAt: compact.process_closed_at,
      },
      recovery,
    ];
    requireEvidence(
      processes.every(
        ({ pid, spawnedPid, spawnedAt, closedAt }, index) =>
          Number.isSafeInteger(pid) &&
          pid > 0 &&
          pid === spawnedPid &&
          Date.parse(spawnedAt) < Date.parse(closedAt) &&
          (index === 0 || Date.parse(processes[index - 1].closedAt) <= Date.parse(spawnedAt)),
      ),
      "expected_separate_cli_lifecycles",
    );
    requireEvidence(forwarded === (upstream ? 2 : 0), "unexpected_forwarded_count");
    report = {
      passed: true,
      processes: processes.length,
      reused_pids: new Set(processes.map(({ pid }) => pid)).size < processes.length,
    };
  } catch (error) {
    let reason = failure;
    if (!reason && error instanceof SummaryAuditError) reason = error.message;
    if (!reason && /Expected a manual compaction boundary/.test(error?.message))
      reason = "manual_boundary_not_observed";
    report = { passed: false, reason: reason ?? `unexpected_${phase}_cli_failure` };
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    let cleanupReason;
    try {
      await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    } catch (error) {
      // Retry a verified empty Windows profile without recursing through a former CLI cwd.
      const retryable = ["EPERM", "EBUSY", "ENOTEMPTY"];
      requireEvidence(
        process.platform === "win32" &&
          retryable.includes(error?.code) &&
          containsOnlyEmptyWorkspace(profile, cwd),
        "profile_cleanup_failed",
      );
      try {
        if (existsSync(cwd)) await rmdir(cwd);
        await rmdir(profile);
        if (report) report.profile_cleanup_method = "nonrecursive";
      } catch (fallbackError) {
        requireEvidence(
          retryable.includes(fallbackError?.code) && containsOnlyEmptyWorkspace(profile, cwd),
          "profile_cleanup_failed",
        );
        cleanupReason = `${fallbackError.code.toLowerCase()}_with_only_empty_workspace`;
      }
    }
    if (report) report.profile_removed = cleanupReason === undefined;
    if (report && cleanupReason) report.profile_cleanup_reason = cleanupReason;
  }
  return {
    ...report,
    cli: command ? "external-cli" : "project-cli",
    mode: upstream ? "live" : "local",
    requested_model: model,
    stages,
    total_timeout_ms: TOTAL_TIMEOUT_MS,
    max_output_tokens_limit: MAX_OUTPUT_TOKENS,
    seed_requests: seeded,
    spacer_requests: spacers,
    summary_requests: compacted,
    recovery_requests: resumed,
    forwarded_requests: forwarded,
    ...(focus && { focus_requested: true, focus_observed: focusObserved }),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await run(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (!result.passed) process.exitCode = 1;
  } catch (error) {
    console.error(
      JSON.stringify({
        passed: false,
        reason: error instanceof SummaryAuditError ? error.message : "summary_audit_failed",
      }),
    );
    process.exitCode = 1;
  }
}
