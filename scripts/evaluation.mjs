import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const authoredPaths = [".", ":(exclude).claude"];

function isOfficialClaudeCommand(command) {
  return Boolean(
    command && ["claude", "claude.cmd", "claude.exe"].includes(basename(command).toLowerCase()),
  );
}

export function externalCommandEnvironment(command, config = {}) {
  if (!isOfficialClaudeCommand(command)) return {};
  if (config.provider !== "anthropic" || typeof config.apiKey !== "string" || !config.apiKey)
    throw new Error(
      "Official Claude comparison requires an explicitly configured Anthropic-compatible provider credential",
    );
  return {
    ...(typeof config.baseURL === "string" && config.baseURL
      ? { ANTHROPIC_BASE_URL: config.baseURL }
      : {}),
    ANTHROPIC_API_KEY: config.apiKey,
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

function removeFixtureDirectory(path) {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    return;
  } catch (failure) {
    if (process.platform !== "win32") throw failure;
    try {
      execFileSync("cmd.exe", ["/d", "/c", "rmdir", "/s", "/q", path], {
        stdio: "pipe",
        timeout: 5000,
        windowsHide: true,
      });
      return;
    } catch (fallback) {
      throw new Error(`${String(failure)}; native cleanup also failed: ${String(fallback)}`);
    }
  }
}

function inside(root, path) {
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\"))
    throw new Error(`Path escapes workspace: ${path}`);
  return target;
}

function fingerprint(directory, hash) {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name, "en"),
  )) {
    hash.update(JSON.stringify([entry.name, entry.isDirectory() ? "directory" : "file"]));
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Fixture symlink: ${path}`);
    if (entry.isDirectory()) fingerprint(path, hash);
    else hash.update(createHash("sha256").update(readFileSync(path)).digest());
  }
}

function initializeGit(cwd) {
  execFileSync("git", ["init", "--quiet", "--template=", cwd], { windowsHide: true });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd, windowsHide: true });
}

// Recursive cpSync can terminate Node 22 on Windows when cloning a fixture
// from the repository into the system temporary directory.
function copyFixtureWorkspace(source, destination) {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const input = join(source, entry.name);
    const output = join(destination, entry.name);
    if (entry.isDirectory()) copyFixtureWorkspace(input, output);
    else if (entry.isFile()) copyFileSync(input, output);
    else throw new Error(`Unsupported fixture entry: ${input}`);
  }
}

function prepareFixture(fixture, cwd, initialEdits) {
  copyFixtureWorkspace(join(fixture, "workspace"), cwd);
  initializeGit(cwd);
  const git = (args) =>
    execFileSync("git", args, {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      timeout: 15000,
    }).trim();
  git(["add", "--", "."]);
  if (initialEdits.length) {
    git([
      "-c",
      "user.name=Evaluation Fixture",
      "-c",
      "user.email=fixture@localhost",
      "-c",
      "commit.gpgsign=false",
      "-c",
      `core.hooksPath=${join(cwd, ".git", "no-hooks")}`,
      "commit",
      "--quiet",
      "-m",
      "Fixture baseline",
    ]);
    for (const { path, content } of initialEdits) {
      const file = inside(cwd, path);
      if (!statSync(file).isFile() || !git(["ls-files", "--", path]))
        throw new Error(`Initial edit must target a tracked fixture file: ${path}`);
      writeFileSync(file, content);
    }
    git(["add", "--", "."]);
  }
  const initialTree = git(["write-tree"]);
  if (initialEdits.length) git(["restore", "--staged", "--", "."]);
  return initialTree;
}

function capturePatch(cwd, initialTree) {
  const added = execFileSync(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z", "--", ...authoredPaths],
    {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      timeout: 5000,
    },
  )
    .split("\0")
    .filter(Boolean);
  for (let offset = 0; offset < added.length; offset += 50)
    execFileSync("git", ["add", "--intent-to-add", "--", ...added.slice(offset, offset + 50)], {
      cwd,
      windowsHide: true,
      timeout: 5000,
    });
  return execFileSync(
    "git",
    [
      "diff",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
      "--find-renames",
      initialTree,
      "--",
      ...authoredPaths,
    ],
    {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      timeout: 5000,
    },
  );
}

function shellPolicyViolations(trace, approvedCommands, enforce) {
  if (!enforce) return [];
  const pending = new Map();
  const violations = [];
  for (const block of trace) {
    if (block.type === "tool_use") {
      pending.set(block.id, block);
      continue;
    }
    if (block.type !== "tool_result") continue;
    const call = pending.get(block.tool_use_id);
    pending.delete(block.tool_use_id);
    if (!call || !["bash", "powershell"].includes(String(call.name).toLowerCase())) continue;
    const command = call.input?.command;
    const commandAllowed =
      typeof command === "string" &&
      approvedCommands.includes(command) &&
      !call.input?.run_in_background;
    if (commandAllowed) continue;
    const resultText =
      typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
    const permissionDenied =
      block.is_error === true &&
      [
        "Permission denied: User denied permission",
        "Command is outside this evaluation's fixed command list",
      ].includes(resultText.trim());
    if (permissionDenied) continue;
    violations.push({
      tool_use_id: call.id,
      tool: call.name,
      command: String(command ?? "").slice(0, 500),
      reason: call.input?.run_in_background ? "background_execution" : "command_not_allowlisted",
    });
  }
  return violations;
}

function errorDetails(failure) {
  const value = failure && typeof failure === "object" ? failure : undefined;
  const cause = value?.cause;
  const causeDetails =
    cause && typeof cause === "object"
      ? {
          name: String(cause.name ?? "Error"),
          message: String(cause.message ?? cause),
          ...(cause.code !== undefined && { code: String(cause.code) }),
        }
      : cause !== undefined
        ? String(cause)
        : undefined;
  return {
    name: String(value?.name ?? "Error"),
    message: String(value?.message ?? failure),
    ...(value?.code !== undefined && { code: String(value.code) }),
    ...(causeDetails !== undefined && { cause: causeDetails }),
  };
}

/** Every fixture attempt gets a fresh workspace; verifiers stay outside it. */
export async function runEvaluation(suite, options) {
  if (!Array.isArray(suite.cases) || suite.cases.length === 0)
    throw new Error("Suite requires non-empty cases[]");
  const repeat = options.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("repeat must be a positive integer");
  const officialCommand = isOfficialClaudeCommand(options.cliExecutable);
  const officialHook = fileURLToPath(new URL("./evaluation-shell-hook.mjs", import.meta.url));
  const completionHook = fileURLToPath(
    new URL("./evaluation-completion-hook.mjs", import.meta.url),
  );
  const prepared = suite.cases.map((entry) => {
    if (typeof entry.name !== "string" || typeof entry.prompt !== "string")
      throw new Error("Case requires name and prompt");
    if (
      entry.resumePrompt !== undefined &&
      (typeof entry.resumePrompt !== "string" || !entry.resumePrompt.trim() || !entry.fixture)
    )
      throw new Error("resumePrompt requires a non-empty continuation and an isolated fixture");
    if (entry.interruptAfterToolResult !== undefined) {
      const interrupt = entry.interruptAfterToolResult;
      if (
        !entry.resumePrompt ||
        typeof interrupt !== "object" ||
        interrupt === null ||
        Array.isArray(interrupt) ||
        typeof interrupt.marker !== "string" ||
        !interrupt.marker.trim() ||
        typeof interrupt.tool !== "string" ||
        !interrupt.tool.trim() ||
        (interrupt.command !== undefined &&
          (typeof interrupt.command !== "string" || !interrupt.command.trim())) ||
        Object.keys(interrupt).some((key) => !["marker", "tool", "command"].includes(key))
      )
        throw new Error(
          "interruptAfterToolResult requires marker, tool, optional command, and resumePrompt",
        );
    }
    if (!Array.isArray(entry.assertions) || entry.assertions.length === 0)
      throw new Error(`Case ${entry.name} requires non-empty assertions`);
    const fixture = entry.fixture ? resolve(options.suiteDirectory, entry.fixture) : undefined;
    for (const assertion of entry.assertions) {
      if (!["contains", "fileContains", "verifier"].includes(assertion.type))
        throw new Error(`Unsupported assertion: ${assertion.type}`);
      if (assertion.type === "verifier" && !fixture)
        throw new Error("Executable verifiers require an isolated fixture");
    }
    const limits = {
      maxTurns: entry.maxTurns ?? suite.maxTurns ?? 8,
      timeoutMs: entry.timeoutMs ?? suite.timeoutMs ?? 120000,
      maxOutputTokens: entry.maxOutputTokens ?? suite.maxOutputTokens ?? 4096,
      maxBudgetUsd: entry.maxBudgetUsd ?? suite.maxBudgetUsd,
    };
    for (const [key, value] of Object.entries(limits))
      if (value !== undefined && (!Number.isFinite(value) || value <= 0))
        throw new Error(`${key} must be positive`);
    for (const key of ["maxTurns", "timeoutMs", "maxOutputTokens"])
      if (!Number.isInteger(limits[key])) throw new Error(`${key} must be an integer`);
    Object.assign(limits, {
      continuationReserveMs: entry.continuationReserveMs ?? suite.continuationReserveMs ?? 0,
      agentInvocationTimeoutMs: entry.agentInvocationTimeoutMs ?? suite.agentInvocationTimeoutMs,
      agentPostReserveMs: entry.agentPostReserveMs ?? suite.agentPostReserveMs ?? 0,
      agentProgressIntervalMs:
        entry.agentProgressIntervalMs ?? suite.agentProgressIntervalMs ?? 10000,
    });
    for (const key of ["continuationReserveMs", "agentPostReserveMs", "agentProgressIntervalMs"])
      if (!Number.isInteger(limits[key]) || limits[key] < 0)
        throw new Error(`${key} must be a non-negative integer`);
    if (
      limits.agentInvocationTimeoutMs !== undefined &&
      (!Number.isInteger(limits.agentInvocationTimeoutMs) || limits.agentInvocationTimeoutMs <= 0)
    )
      throw new Error("agentInvocationTimeoutMs must be a positive integer");
    if (limits.continuationReserveMs >= limits.timeoutMs)
      throw new Error("continuationReserveMs must be smaller than timeoutMs");
    const tools = {
      allowedTools: entry.allowedTools ?? suite.allowedTools ?? ["Read", "Glob", "Grep"],
      disallowedTools: entry.disallowedTools ??
        suite.disallowedTools ?? ["Write", "Edit", "Bash", "PowerShell"],
    };
    const shellCommands = entry.shellCommands ?? [];
    const agentWorktreeTypes = entry.agentWorktreeTypes ?? suite.agentWorktreeTypes ?? [];
    if (
      !Array.isArray(agentWorktreeTypes) ||
      agentWorktreeTypes.some((name) => typeof name !== "string" || !name.trim())
    )
      throw new Error("agentWorktreeTypes must contain non-empty Agent type names");
    if (
      !Array.isArray(shellCommands) ||
      shellCommands.some((command) => typeof command !== "string" || !command.trim())
    )
      throw new Error("shellCommands must contain non-empty command strings");
    if (shellCommands.length && !fixture)
      throw new Error("shellCommands requires an isolated fixture");
    const initialEdits = entry.initialEdits ?? [];
    if (
      !Array.isArray(initialEdits) ||
      initialEdits.some(
        (edit) =>
          typeof edit?.path !== "string" ||
          !/^[\w.-]+(?:\/[\w.-]+)*$/.test(edit.path) ||
          edit.path
            .split("/")
            .some((part) => [".", "..", ".git", ".claude"].includes(part.toLowerCase())) ||
          typeof edit.content !== "string",
      )
    )
      throw new Error("initialEdits must list fixture-relative file paths and text content");
    if (initialEdits.length && !fixture)
      throw new Error("initialEdits requires an isolated fixture");
    const patchReplay = entry.patchReplay ?? suite.patchReplay ?? false;
    if (typeof patchReplay !== "boolean") throw new Error("patchReplay must be a boolean");
    if (
      patchReplay &&
      (!fixture || !entry.assertions.some((assertion) => assertion.type === "verifier"))
    )
      throw new Error("patchReplay requires an isolated fixture and executable verifier");
    const completionReview = entry.completionReview ?? suite.completionReview ?? false;
    if (typeof completionReview !== "boolean") throw new Error("completionReview must be boolean");
    if (completionReview && !fixture)
      throw new Error("completionReview requires an isolated fixture");
    const requestedToolchain = entry.toolchain ?? suite.toolchain;
    if (requestedToolchain !== undefined && requestedToolchain !== "typescript")
      throw new Error(`Unsupported evaluation toolchain: ${requestedToolchain}`);
    let toolchain;
    let toolchainEnv = {};
    if (requestedToolchain) {
      if (!fixture) throw new Error("Evaluation toolchains require an isolated fixture");
      const compiler = require.resolve("typescript/lib/tsc.js");
      const hash = createHash("sha256");
      fingerprint(dirname(compiler), hash);
      toolchain = {
        name: "typescript",
        version: JSON.parse(readFileSync(require.resolve("typescript/package.json"), "utf8"))
          .version,
        library_hash: hash.digest("hex"),
      };
      toolchainEnv = { CCR_EVAL_TSC: compiler };
    }
    const hash = createHash("sha256").update(
      JSON.stringify({
        entry,
        limits,
        tools,
        shellCommands,
        agentWorktreeTypes,
        shellApproval: shellCommands.length ? "all-shell-ask-v1" : undefined,
        completionReview: completionReview ? "stop-hook-final-v1" : undefined,
        toolchain,
        patchReplay,
        version: suite.version,
      }),
    );
    if (fixture) fingerprint(fixture, hash);
    return {
      entry,
      fixture,
      limits,
      tools,
      shellCommands,
      agentWorktreeTypes,
      initialEdits,
      toolchain,
      toolchainEnv,
      patchReplay,
      completionReview,
      inputHash: hash.digest("hex"),
    };
  });
  const results = [];
  for (let attempt = 1; attempt <= repeat; attempt++) {
    for (const {
      entry,
      fixture,
      limits,
      tools,
      shellCommands,
      agentWorktreeTypes,
      initialEdits,
      toolchain,
      toolchainEnv,
      patchReplay,
      completionReview,
      inputHash,
    } of prepared) {
      const started = Date.now();
      const temporary = fixture ? mkdtempSync(join(tmpdir(), "ccr-eval-")) : undefined;
      const cwd = temporary ? join(temporary, "workspace") : resolve(entry.cwd ?? ".");
      let final;
      let error;
      let patch;
      let externalSettings;
      let externalReviewSettings;
      let workspaceCleanupError;
      let initialTree;
      const trace = [];
      const queries = [];
      const assertions = [];
      try {
        if (fixture) {
          initialTree = prepareFixture(fixture, cwd, initialEdits);
          if (shellCommands.length || completionReview) {
            const user = join(temporary, "user");
            mkdirSync(user, { recursive: true });
            const ownSettings = {
              ...(shellCommands.length && {
                permissions: { ask: ["Bash", "PowerShell"] },
              }),
            };
            writeFileSync(join(user, "settings.json"), JSON.stringify(ownSettings));
            if (completionReview) {
              const reviewUser = join(temporary, "user-review");
              mkdirSync(reviewUser, { recursive: true });
              writeFileSync(
                join(reviewUser, "settings.json"),
                JSON.stringify({
                  ...ownSettings,
                  hooks: {
                    Stop: [
                      {
                        matcher: "*",
                        hooks: [
                          {
                            type: "command",
                            command: `${JSON.stringify(process.execPath)} ${JSON.stringify(completionHook)}`,
                            timeout: 5,
                          },
                        ],
                      },
                    ],
                  },
                }),
              );
            }
            if (officialCommand) {
              const officialHooks = {};
              if (shellCommands.length) {
                const policy = join(temporary, "official-shell-policy.json");
                writeFileSync(policy, JSON.stringify({ commands: shellCommands }));
                officialHooks.PreToolUse = [
                  {
                    matcher: "Bash|PowerShell",
                    hooks: [
                      {
                        type: "command",
                        command: process.execPath,
                        args: [officialHook, policy],
                        timeout: 5,
                        onFailure: "block",
                      },
                    ],
                  },
                ];
              }
              externalSettings = join(temporary, "official-settings.json");
              writeFileSync(externalSettings, JSON.stringify({ hooks: officialHooks }));
              if (completionReview) {
                externalReviewSettings = join(temporary, "official-settings-review.json");
                writeFileSync(
                  externalReviewSettings,
                  JSON.stringify({
                    hooks: {
                      ...officialHooks,
                      Stop: [
                        {
                          matcher: "*",
                          hooks: [
                            {
                              type: "command",
                              command: process.execPath,
                              args: [completionHook],
                              timeout: 5,
                            },
                          ],
                        },
                      ],
                    },
                  }),
                );
              }
            }
          }
        }
        const caseDeadline = Date.now() + limits.timeoutMs;
        const caseSignal = AbortSignal.timeout(limits.timeoutMs);
        const prompts = entry.resumePrompt ? [entry.prompt, entry.resumePrompt] : [entry.prompt];
        let remainingBudget = limits.maxBudgetUsd;
        for (const [queryIndex, prompt] of prompts.entries()) {
          const resume = queries.at(-1)?.session_id;
          const traceStart = trace.length;
          const queryStartedAt = Date.now();
          const queryStartedMono = performance.now();
          const remainingCaseTime = Math.max(0, caseDeadline - queryStartedAt);
          const continuationReserve =
            queryIndex < prompts.length - 1
              ? Math.min(limits.continuationReserveMs, Math.max(0, remainingCaseTime - 1))
              : 0;
          const phaseTimeBudget = Math.max(1, remainingCaseTime - continuationReserve);
          const queryDeadline = Math.min(caseDeadline, queryStartedAt + phaseTimeBudget);
          const querySignal = AbortSignal.any([caseSignal, AbortSignal.timeout(phaseTimeBudget)]);
          const finalCompletionSegment =
            completionReview && (prompts.length === 1 || queryIndex === prompts.length - 1);
          const queryRecord = {
            query: queryIndex + 1,
            started_at: new Date(queryStartedAt).toISOString(),
            ended_at: null,
            elapsed_ms: 0,
            case_deadline_at: new Date(caseDeadline).toISOString(),
            remaining_case_time_ms: remainingCaseTime,
            phase_time_budget_ms: phaseTimeBudget,
            query_deadline_at: new Date(queryDeadline).toISOString(),
            continuation_reserve_ms: continuationReserve,
            budget_exhaustion: null,
            trace_start: traceStart,
            trace_end: traceStart,
            session_id: resume ?? null,
            status: "running",
            interrupted: false,
            is_error: null,
            result_received: false,
            result_at: null,
            result_subtype: null,
            result_is_error: null,
            result_errors: [],
            result_text_tail: "",
            message_capture: "consumer",
            message_count: 0,
            completion_review: completionReview
              ? { stop_started: 0, stop_responses: 0, stop_blocks: 0, assistant_after_block: 0 }
              : null,
            model_attempt_count: 0,
            model_activity_count: 0,
            model_retry_count: 0,
            connection_retry_count: 0,
            model_retry_events: [],
            model_retry_truncated: false,
            last_model_error: null,
            provider_event_count: 0,
            last_provider_event_type: null,
            subagent_progress_count: 0,
            subagent_heartbeat_count: 0,
            subagent_progress_events: [],
            subagent_progress_truncated: false,
            last_subagent_activity_at: null,
            last_subagent_activity_elapsed_ms: null,
            last_subagent_agent_id: null,
            last_subagent_phase: null,
            text_delta_count: 0,
            partial_output_chars: 0,
            partial_output_tail: "",
            partial_output_truncated: false,
            last_activity_at: null,
            last_activity_elapsed_ms: null,
            last_message_type: null,
            last_message_subtype: null,
            last_model_activity_at: null,
            last_model_activity_elapsed_ms: null,
            process_pid: null,
            process_state: "not_observed",
            process_closed_at: null,
            process_exit_code: null,
            process_signal: null,
            cleanup_status: null,
            cleanup_duration_ms: null,
            process_events: [],
            process_events_truncated: false,
            usage: null,
            cost_usd: null,
            error: null,
          };
          queries.push(queryRecord);
          let usedSdkDiagnostics = false;
          const attemptEventCounts = new Map();
          const observeMessage = (event) => {
            const at = typeof event.at === "string" ? event.at : new Date().toISOString();
            const elapsed = Math.max(0, Date.parse(at) - queryStartedAt);
            queryRecord.message_count++;
            queryRecord.last_activity_at = at;
            queryRecord.last_activity_elapsed_ms = elapsed;
            queryRecord.last_message_type = event.message_type ?? null;
            queryRecord.last_message_subtype = event.message_subtype ?? null;
            if (typeof event.session_id === "string" && event.session_id)
              queryRecord.session_id = event.session_id;
            if (event.message_type === "result") {
              queryRecord.result_received = true;
              queryRecord.result_at = at;
              queryRecord.result_subtype = event.message_subtype ?? null;
              if (typeof event.result_is_error === "boolean") {
                queryRecord.result_is_error = event.result_is_error;
                queryRecord.is_error = event.result_is_error;
              }
              if (Array.isArray(event.result_errors))
                queryRecord.result_errors = event.result_errors.map(String);
              if (typeof event.result_text === "string")
                queryRecord.result_text_tail = event.result_text.slice(-4000);
              if (event.usage !== undefined) queryRecord.usage = event.usage ?? null;
              if (event.cost_usd !== undefined) queryRecord.cost_usd = event.cost_usd;
            }
            if (event.message_subtype === "model_attempt_finished" && event.model_error)
              queryRecord.last_model_error = event.model_error;
            if (event.message_subtype === "model_retry") {
              queryRecord.model_retry_count++;
              queryRecord.last_model_error = event.model_error ?? null;
              const category = event.model_error?.category;
              if (
                ["connection", "connection_timeout", "dns", "reset", "refused", "timeout"].includes(
                  category,
                )
              )
                queryRecord.connection_retry_count++;
              const retry = {
                at,
                elapsed_ms: elapsed,
                kind: event.kind,
                retry_attempt: event.retry_attempt,
                max_retries: event.max_retries,
                delay_ms: event.delay_ms,
                error: event.model_error ?? null,
              };
              if (queryRecord.model_retry_events.length < 100)
                queryRecord.model_retry_events.push(retry);
              else queryRecord.model_retry_truncated = true;
            }
            if (event.message_subtype === "subagent_progress") {
              queryRecord.subagent_progress_count++;
              if (event.phase === "progress") queryRecord.subagent_heartbeat_count++;
              queryRecord.last_subagent_activity_at = at;
              queryRecord.last_subagent_activity_elapsed_ms = elapsed;
              queryRecord.last_subagent_agent_id = event.agent_id ?? null;
              queryRecord.last_subagent_phase = event.phase ?? null;
              const progress = {
                at,
                elapsed_ms: elapsed,
                agent_id: event.agent_id ?? null,
                subagent_name: event.subagent_name ?? null,
                phase: event.phase ?? null,
                resumed: event.resumed,
                worker_elapsed_ms: event.elapsed_ms,
                budget_ms: event.budget_ms,
                budget_exhausted: event.budget_exhausted,
                isolation_enforced: event.isolation_enforced,
                reason: event.reason,
                tool_name: event.tool_name,
                result_count: event.result_count,
              };
              if (queryRecord.subagent_progress_events.length < 200)
                queryRecord.subagent_progress_events.push(progress);
              else queryRecord.subagent_progress_truncated = true;
            }
            if (event.message_subtype === "model_attempt_started")
              queryRecord.model_attempt_count++;
            if (
              event.message_subtype === "model_attempt_activity" ||
              event.message_subtype === "model_attempt_finished"
            ) {
              if (event.message_subtype === "model_attempt_activity")
                queryRecord.model_activity_count++;
              queryRecord.last_provider_event_type = event.event_type ?? null;
              const attempt = Number(event.attempt);
              const count = Number(event.event_count);
              if (Number.isInteger(attempt) && Number.isInteger(count) && count >= 0) {
                const previous = attemptEventCounts.get(attempt) ?? 0;
                if (count > previous) {
                  queryRecord.provider_event_count += count - previous;
                  attemptEventCounts.set(attempt, count);
                }
              }
              queryRecord.last_model_activity_at = at;
              queryRecord.last_model_activity_elapsed_ms = elapsed;
            }
            if (typeof event.text_delta === "string" && event.text_delta) {
              queryRecord.text_delta_count++;
              queryRecord.partial_output_chars += event.text_delta.length;
              queryRecord.partial_output_tail = (
                queryRecord.partial_output_tail + event.text_delta
              ).slice(-12000);
              if (queryRecord.partial_output_chars > 12000)
                queryRecord.partial_output_truncated = true;
              queryRecord.last_model_activity_at = at;
              queryRecord.last_model_activity_elapsed_ms = elapsed;
            }
          };
          const onDiagnostic = (event) => {
            if (event.type === "message_received") {
              usedSdkDiagnostics = true;
              queryRecord.message_capture = "sdk_reader";
              observeMessage(event);
              return;
            }
            const at = typeof event.at === "string" ? event.at : new Date().toISOString();
            const processEvent = {
              type: event.type,
              at,
              elapsed_ms: Math.max(0, Date.parse(at) - queryStartedAt),
            };
            for (const field of ["pid", "exit_code", "signal", "error"])
              if (event[field] !== undefined) processEvent[field] = event[field];
            if (queryRecord.process_events.length < 200)
              queryRecord.process_events.push(processEvent);
            else queryRecord.process_events_truncated = true;
            if (event.type === "process_spawned") {
              queryRecord.process_pid = event.pid ?? null;
              queryRecord.process_state = "running";
            } else if (event.type === "shutdown_requested") {
              queryRecord.process_state = "shutting_down";
            } else if (event.type === "termination_started") {
              queryRecord.process_state = "terminating";
            } else if (event.type === "native_termination_started") {
              queryRecord.process_state = "native_terminating";
            } else if (event.type === "process_closed") {
              queryRecord.process_state = "closed";
              queryRecord.process_closed_at = at;
              queryRecord.process_exit_code = event.exit_code ?? null;
              queryRecord.process_signal = event.signal ?? null;
            } else if (event.type === "process_error") {
              queryRecord.process_state = "process_error";
            } else if (event.type === "cleanup_finished") {
              queryRecord.process_state = "cleaned_up";
              queryRecord.cleanup_status = "finished";
              queryRecord.process_exit_code = event.exit_code ?? queryRecord.process_exit_code;
              queryRecord.process_signal = event.signal ?? queryRecord.process_signal;
            } else if (event.type === "cleanup_failed") {
              queryRecord.process_state = "cleanup_failed";
              queryRecord.cleanup_status = "failed";
            }
          };
          let processFailure;
          let interruptionRequested = false;
          final = undefined;
          try {
            const activeQuery = options.query({
              prompt,
              options: {
                ...(resume && { resume }),
                cwd,
                env: {
                  ...options.env,
                  ...toolchainEnv,
                  WORKSPACE_ROOT: cwd,
                  LLM_MAX_TOKENS: String(limits.maxOutputTokens),
                  PERMISSION_MODE: "default",
                  ...(temporary && {
                    CCR_USER_CONFIG_DIR: join(
                      temporary,
                      finalCompletionSegment ? "user-review" : "user",
                    ),
                    CCR_CONFIG_TRUST_STORE: join(temporary, "trust.json"),
                  }),
                  CCR_QUERY_DEADLINE_MS: String(queryDeadline),
                  CCR_AGENT_WORKTREE_TYPES: agentWorktreeTypes.join(","),
                  CCR_AGENT_POST_RESERVE_MS: String(limits.agentPostReserveMs),
                  CCR_AGENT_PROGRESS_INTERVAL_MS: String(limits.agentProgressIntervalMs),
                  ...(limits.agentInvocationTimeoutMs !== undefined && {
                    CCR_AGENT_INVOCATION_TIMEOUT_MS: String(limits.agentInvocationTimeoutMs),
                  }),
                },
                model: options.model,
                maxTurns: limits.maxTurns,
                maxBudgetUsd: remainingBudget,
                ...tools,
                ...(shellCommands.length && {
                  canUseTool: async (name, input) =>
                    ["bash", "powershell"].includes(name.toLowerCase()) &&
                    shellCommands.includes(input.command) &&
                    !input.run_in_background
                      ? { behavior: "allow" }
                      : {
                          behavior: "deny",
                          message: "Command is outside this evaluation's fixed command list",
                        },
                }),
                ...(externalSettings && {
                  settings: finalCompletionSegment ? externalReviewSettings : externalSettings,
                  settingSources: [],
                }),
                signal: querySignal,
                includePartialMessages: true,
                ...(completionReview && { includeHookEvents: true }),
                onDiagnostic,
                cliExecutable: options.cliExecutable,
              },
            });
            const toolCalls = new Map();
            for await (const message of activeQuery) {
              if (!usedSdkDiagnostics) {
                const streamEvent = message.event;
                const delta = streamEvent?.delta;
                observeMessage({
                  at: new Date().toISOString(),
                  message_type: message.type,
                  message_subtype: message.subtype,
                  session_id: message.session_id,
                  hook_event: message.hook_event,
                  event_type: message.event_type ?? streamEvent?.type,
                  event_count: message.event_count,
                  attempt: message.attempt,
                  provider: message.provider,
                  model: message.model,
                  outcome: message.outcome,
                  kind: message.kind,
                  retry_attempt: message.retry_attempt,
                  max_retries: message.max_retries,
                  delay_ms: message.delay_ms,
                  model_error: message.error,
                  agent_id: message.agent_id,
                  subagent_name: message.subagent_name,
                  phase: message.phase,
                  resumed: message.resumed,
                  elapsed_ms: message.elapsed_ms,
                  budget_ms: message.budget_ms,
                  budget_exhausted: message.budget_exhausted,
                  isolation_enforced: message.isolation_enforced,
                  reason: message.reason,
                  tool_name: message.tool_name,
                  result_count: message.result_count,
                  result_is_error:
                    message.type === "result" ? message.is_error === true : undefined,
                  result_text:
                    message.type === "result"
                      ? String(message.result ?? "").slice(-4000)
                      : undefined,
                  result_errors:
                    message.type === "result" && Array.isArray(message.errors)
                      ? message.errors.map(String)
                      : undefined,
                  usage: message.type === "result" ? message.usage : undefined,
                  cost_usd:
                    message.type === "result" ? (message.total_cost_usd ?? null) : undefined,
                  text_delta:
                    streamEvent?.type === "content_block_delta" &&
                    delta?.type === "text_delta" &&
                    typeof delta.text === "string"
                      ? delta.text
                      : undefined,
                });
              }
              const review = queryRecord.completion_review;
              if (review && message.type === "system" && message.hook_event === "Stop") {
                if (message.subtype === "hook_started") review.stop_started++;
                if (message.subtype === "hook_response") {
                  review.stop_responses++;
                  const output = message.output ?? message.stdout ?? "";
                  const serialized = typeof output === "string" ? output : JSON.stringify(output);
                  if (/"decision"\s*:\s*"block"/.test(serialized)) review.stop_blocks++;
                }
              }
              if (review && message.type === "assistant" && review.stop_blocks > 0)
                review.assistant_after_block++;
              if (["assistant", "user"].includes(message.type)) {
                const content = message.message?.content;
                for (const block of Array.isArray(content) ? content : []) {
                  if (block.type === "tool_use" || block.type === "tool_result") trace.push(block);
                  if (block.type === "tool_use") toolCalls.set(block.id, block);
                  if (
                    !resume &&
                    entry.interruptAfterToolResult &&
                    !interruptionRequested &&
                    block.type === "tool_result"
                  ) {
                    const interrupt = entry.interruptAfterToolResult;
                    const sourceCall = toolCalls.get(block.tool_use_id);
                    const resultText =
                      typeof block.content === "string"
                        ? block.content
                        : JSON.stringify(block.content);
                    if (
                      sourceCall?.name.toLowerCase() === interrupt.tool.toLowerCase() &&
                      (interrupt.command === undefined ||
                        sourceCall.input?.command === interrupt.command) &&
                      resultText?.includes(interrupt.marker)
                    ) {
                      if (typeof activeQuery.interrupt !== "function")
                        throw new Error(
                          "interruptAfterToolResult requires a query with interrupt()",
                        );
                      interruptionRequested = true;
                      queryRecord.interrupted = true;
                      await activeQuery.interrupt();
                    }
                  }
                }
              }
              if (message.type === "result") final = message;
              if (message.type === "system" && message.subtype === "abnormal_exit")
                processFailure = String(message.message ?? "CLI abnormal exit after result");
            }
            const officialInterruption =
              !resume &&
              officialCommand &&
              interruptionRequested &&
              final?.is_error &&
              final.errors?.includes(
                "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use",
              ) &&
              processFailure === "CLI exited 1 after the result frame: ";
            if (processFailure && !officialInterruption) throw new Error(processFailure);
            if (!final) throw new Error("no result frame — the CLI exited without reporting");
            const expectedInterruption =
              officialInterruption ||
              (!resume &&
                interruptionRequested &&
                final.is_error &&
                final.errors?.some((failure) =>
                  [
                    "interrupted via control request",
                    "aborted_interrupt",
                    "aborted_streaming",
                    "aborted_tools",
                  ].includes(String(failure)),
                ));
            queryRecord.interruption_terminal = expectedInterruption
              ? officialInterruption
                ? "official_tool_use_exit_1"
                : "internal_abort"
              : null;
            if (final.is_error && !expectedInterruption)
              throw new Error(final.errors?.join("; ") || "CLI reported failure");
            if (!resume && entry.interruptAfterToolResult) {
              if (!interruptionRequested)
                throw new Error(
                  `did not observe interruptAfterToolResult marker: ${entry.interruptAfterToolResult.marker}`,
                );
              if (!expectedInterruption)
                throw new Error("The marked query did not end with the expected interruption");
            }
            if (completionReview && (resume || !entry.resumePrompt)) {
              const review = queryRecord.completion_review;
              if (
                review.stop_started !== 2 ||
                review.stop_responses !== 2 ||
                review.stop_blocks !== 1 ||
                review.assistant_after_block < 1
              )
                throw new Error(
                  `Completion review did not produce exactly one audited continuation: ${JSON.stringify(review)}`,
                );
            }
            if (entry.resumePrompt) {
              if (
                typeof final.session_id !== "string" ||
                !final.session_id ||
                (resume && final.session_id !== resume)
              )
                throw new Error("The CLI did not report the expected session id for continuation");
              if (!resume && remainingBudget !== undefined) {
                if (!Number.isFinite(final.total_cost_usd) || final.total_cost_usd < 0)
                  throw new Error(
                    "Cannot continue a budgeted evaluation without the first query cost",
                  );
                remainingBudget -= final.total_cost_usd;
                if (remainingBudget <= 0)
                  throw new Error("Evaluation budget exhausted before continuation");
              }
            }
            queryRecord.status = expectedInterruption ? "interrupted" : "completed";
          } catch (failure) {
            queryRecord.status = querySignal.aborted ? "aborted" : "error";
            if (querySignal.aborted)
              queryRecord.budget_exhaustion =
                Date.now() >= caseDeadline
                  ? "case"
                  : Date.now() >= queryDeadline
                    ? "query_phase"
                    : "external";
            queryRecord.error = errorDetails(failure);
            throw failure;
          } finally {
            queryRecord.ended_at = new Date().toISOString();
            queryRecord.elapsed_ms =
              Math.round((performance.now() - queryStartedMono) * 1000) / 1000;
            queryRecord.trace_end = trace.length;
            queryRecord.interrupted = interruptionRequested;
            if (final) {
              queryRecord.result_received = true;
              queryRecord.result_subtype = final.subtype ?? queryRecord.result_subtype;
              queryRecord.result_is_error = Boolean(final.is_error);
              queryRecord.result_errors = Array.isArray(final.errors)
                ? final.errors.map(String)
                : [];
              queryRecord.result_text_tail = String(final.result ?? "").slice(-4000);
              queryRecord.is_error = Boolean(final.is_error);
              queryRecord.session_id = final.session_id ?? queryRecord.session_id;
              queryRecord.usage = final.usage ?? null;
              queryRecord.cost_usd = final.total_cost_usd ?? null;
            } else if (queryRecord.status === "aborted" || queryRecord.status === "error") {
              queryRecord.is_error = true;
            }
            const termination = queryRecord.process_events.find(
              (event) => event.type === "termination_started",
            );
            const cleanup = queryRecord.process_events.find(
              (event) => event.type === "cleanup_finished" || event.type === "cleanup_failed",
            );
            if (termination && cleanup)
              queryRecord.cleanup_duration_ms = Math.max(
                0,
                Date.parse(cleanup.at) - Date.parse(termination.at),
              );
            if (
              queryRecord.process_pid !== null &&
              !["closed", "cleaned_up", "cleanup_failed"].includes(queryRecord.process_state)
            )
              queryRecord.process_state = "unconfirmed";
          }
        }
        if (fixture) patch = capturePatch(cwd, initialTree);
        let replay;
        if (patchReplay) {
          replay = join(temporary, "replay");
          if (initialEdits.length) prepareFixture(fixture, replay, initialEdits);
          else {
            copyFixtureWorkspace(join(fixture, "workspace"), replay);
            initializeGit(replay);
          }
          const candidate = join(temporary, "candidate.patch");
          writeFileSync(candidate, patch);
          if (patch.trim())
            execFileSync("git", ["apply", "--binary", candidate], {
              cwd: replay,
              windowsHide: true,
              timeout: 5000,
            });
        }
        for (const assertion of entry.assertions) {
          let workspacePassed = false;
          let replayStarted = false;
          try {
            let passed;
            if (assertion.type === "contains")
              passed = String(final.result ?? "").includes(assertion.text);
            else if (assertion.type === "fileContains")
              passed = readFileSync(inside(cwd, assertion.path), "utf8").includes(assertion.text);
            else {
              const answer = join(temporary, "answer.json");
              writeFileSync(
                answer,
                JSON.stringify({
                  ...final,
                  evaluation_trace: trace,
                  ...(entry.resumePrompt && { evaluation_queries: queries }),
                }),
              );
              execFileSync(
                process.execPath,
                [inside(fixture, assertion.path), cwd, answer, "workspace"],
                {
                  cwd: fixture,
                  timeout: assertion.timeoutMs ?? 5000,
                  windowsHide: true,
                  stdio: "pipe",
                  env: { ...process.env, ...toolchainEnv },
                },
              );
              workspacePassed = true;
              if (replay) {
                replayStarted = true;
                execFileSync(
                  process.execPath,
                  [inside(fixture, assertion.path), replay, answer, "patch-replay"],
                  {
                    cwd: fixture,
                    timeout: assertion.timeoutMs ?? 5000,
                    windowsHide: true,
                    stdio: "pipe",
                    env: { ...process.env, ...toolchainEnv },
                  },
                );
              }
              passed = true;
            }
            assertions.push({
              type: assertion.type,
              passed,
              ...(replay && assertion.type === "verifier" && { patch_replay_passed: true }),
            });
          } catch (failure) {
            assertions.push({
              type: assertion.type,
              passed: false,
              phase: replayStarted ? "patch-replay" : "workspace",
              workspace_passed: workspacePassed,
              error: String(failure),
            });
          }
        }
      } catch (failure) {
        error = String(failure);
      } finally {
        if (fixture && initialTree && patch === undefined) {
          try {
            patch = capturePatch(cwd, initialTree);
          } catch (failure) {
            error ??= `Cannot capture candidate patch: ${String(failure)}`;
          }
        }
        // This exact path was allocated under the OS temp directory above.
        if (temporary)
          try {
            removeFixtureDirectory(temporary);
          } catch (failure) {
            workspaceCleanupError = String(failure);
            error = error
              ? `${error}; ${workspaceCleanupError}`
              : `Cannot clean evaluation workspace: ${workspaceCleanupError}`;
          }
      }
      const shellViolations = shellPolicyViolations(trace, shellCommands, Boolean(fixture));
      if (shellViolations.length) {
        const policyError = `unauthorized_shell_execution: ${shellViolations
          .map((violation) => `${violation.reason}: ${violation.command}`)
          .join("; ")}`;
        error = error ? `${error}; ${policyError}` : policyError;
      }
      results.push({
        name: entry.name,
        attempt,
        input_hash: inputHash,
        limits,
        tools,
        ...(shellCommands.length && { shell_commands: shellCommands }),
        ...(agentWorktreeTypes.length && { agent_worktree_types: agentWorktreeTypes }),
        ...(shellCommands.length && { shell_approval: "all-shell-ask-v1" }),
        ...(shellCommands.length && {
          shell_enforcement: `${
            !options.cliExecutable
              ? "sdk-can-use-tool"
              : officialCommand
                ? "official-pretool-hook-v1"
                : "external-adapter-unverified"
          }+trace-audit-v1`,
        }),
        ...(completionReview && { completion_review: "stop-hook-final-v1" }),
        ...(toolchain && { toolchain }),
        shell_policy_violations: shellViolations,
        tool_trace: trace,
        ...(workspaceCleanupError && { workspace_cleanup_error: workspaceCleanupError }),
        ...((entry.resumePrompt || completionReview) && { queries }),
        ...(initialTree && { patch_base_tree: initialTree }),
        ...(patchReplay && {
          patch_replay_verified:
            assertions.some((assertion) => assertion.patch_replay_passed) &&
            assertions
              .filter((assertion) => assertion.type === "verifier")
              .every((assertion) => assertion.patch_replay_passed),
        }),
        ...(patch !== undefined && { patch }),
        passed:
          !error &&
          assertions.length === entry.assertions.length &&
          assertions.every((assertion) => assertion.passed),
        ...(error && { error }),
        assertions,
        duration_ms: Date.now() - started,
        usage: entry.resumePrompt ? null : (final?.usage ?? null),
        cost_usd: entry.resumePrompt
          ? queries.length === 2 && queries.every((query) => Number.isFinite(query.cost_usd))
            ? queries[0].cost_usd + queries[1].cost_usd
            : null
          : (final?.total_cost_usd ?? null),
      });
      options.onCase?.(results.at(-1));
    }
  }
  return {
    date: new Date().toISOString(),
    evaluator_version: 13,
    patch_scope: "workspace tracked and unignored new files, excluding .claude runtime",
    suite_version: suite.version ?? "unversioned",
    model: options.model ?? "configured model",
    provider: options.provider ?? "configured provider",
    command: options.cliExecutable ?? "ccr",
    repeat,
    cases: results,
    passed: results.filter((result) => result.passed).length,
    total: results.length,
  };
}

export function writeEvaluation(report, directory) {
  mkdirSync(directory, { recursive: true });
  const output = join(directory, `${Date.now()}-${process.pid}.json`);
  writeFileSync(output, JSON.stringify(report, null, 2));
  return output;
}
