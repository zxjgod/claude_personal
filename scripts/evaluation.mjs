import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  captureMultiRepo,
  prepareMultiRepo,
  replayMultiRepo,
  validateMultiRepo,
} from "./evaluation-multi-repo.mjs";
import {
  evaluationGitEnvironment,
  loadPinnedUpstream,
  writePinnedUpstream,
} from "./evaluation-upstream.mjs";
import { createRepositoryToolGuard } from "./repository-tool-scope.mjs";

export const EVALUATOR_VERSION = 25;

const require = createRequire(import.meta.url);
const authoredPaths = [".", ":(exclude).claude", ":(exclude,top).ccr/tool-results"];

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
  // Only remove this run's direct mkdtemp child, never a caller-supplied workspace.
  if (dirname(resolve(path)) !== resolve(tmpdir()) || !/^ccr-eval-[\w-]+$/.test(basename(path)))
    throw new Error("Invalid temporary evaluation directory");
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}

function inside(root, path) {
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\"))
    throw new Error(`Path escapes workspace: ${path}`);
  return target;
}

function fingerprint(directory, hash, rejectGitMetadata = false) {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name, "en"),
  )) {
    hash.update(JSON.stringify([entry.name, entry.isDirectory() ? "directory" : "file"]));
    const path = join(directory, entry.name);
    if (rejectGitMetadata && entry.name.toLowerCase() === ".git")
      throw new Error(`Fixture must not contain Git metadata: ${path}`);
    if (entry.isSymbolicLink()) throw new Error(`Fixture symlink: ${path}`);
    if (entry.isDirectory()) fingerprint(path, hash, rejectGitMetadata);
    else hash.update(createHash("sha256").update(readFileSync(path)).digest());
  }
}

function initializeGit(cwd, env) {
  execFileSync("git", ["init", "--quiet", "--template=", cwd], { env, windowsHide: true });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd, env, windowsHide: true });
}

// Recursive cpSync can terminate Node 22 on Windows when cloning a fixture
// from the repository into the system temporary directory.
function copyFixtureWorkspace(source, destination, pinnedOverlay = false) {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const input = join(source, entry.name);
    const output = join(destination, entry.name);
    if (pinnedOverlay && entry.name.toLowerCase() === ".git")
      throw new Error(`Fixture must not contain Git metadata: ${input}`);
    if (
      pinnedOverlay &&
      existsSync(output) &&
      !(entry.isDirectory() && statSync(output).isDirectory())
    )
      throw new Error(`Fixture overlay conflicts with an upstream path: ${entry.name}`);
    if (entry.isDirectory()) copyFixtureWorkspace(input, output, pinnedOverlay);
    else if (entry.isFile()) copyFileSync(input, output);
    else throw new Error(`Unsupported fixture entry: ${input}`);
  }
}

function prepareFixture(fixture, cwd, initialEdits, upstream, env) {
  if (upstream) writePinnedUpstream(upstream, cwd);
  copyFixtureWorkspace(join(fixture, "workspace"), cwd, Boolean(upstream));
  initializeGit(cwd, env);
  const git = (args) =>
    execFileSync("git", args, {
      cwd,
      env,
      windowsHide: true,
      encoding: "utf8",
      timeout: 15000,
    }).trim();
  const executablePaths =
    upstream?.files.filter(({ executable }) => executable).map(({ path }) => path) ?? [];
  if (process.platform !== "win32") {
    for (const path of executablePaths) chmodSync(inside(cwd, path), 0o755);
  }
  // All files present here came from tracked source blobs or the fixture overlay.
  // A pinned tree may track files its .gitignore also matches.
  git(upstream ? ["add", "--force", "--", "."] : ["add", "--", "."]);
  if (process.platform === "win32") {
    for (let offset = 0; offset < executablePaths.length; offset += 50)
      git(["update-index", "--chmod=+x", "--", ...executablePaths.slice(offset, offset + 50)]);
  }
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

function capturePatch(cwd, initialTree, env) {
  const added = execFileSync(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z", "--", ...authoredPaths],
    {
      cwd,
      env,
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
      env,
      windowsHide: true,
      timeout: 5000,
    });
  return execFileSync(
    "git",
    [
      "diff",
      "--binary",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--no-ext-diff",
      "--no-textconv",
      "--find-renames",
      initialTree,
      "--",
      ...authoredPaths,
    ],
    {
      cwd,
      env,
      windowsHide: true,
      encoding: "utf8",
      timeout: 5000,
    },
  );
}

function toolCallKey(parentToolUseId, id) {
  return JSON.stringify([parentToolUseId ?? null, id]);
}

function rememberToolCall(pending, scope, call) {
  if (typeof call.id !== "string" || !call.id || typeof call.name !== "string") return;
  const key = toolCallKey(scope, call.id);
  // Two pending uses with the same scope and ID have no unique result owner.
  pending.set(key, pending.has(key) ? null : call);
}

function takeToolCall(pending, scope, id) {
  if (typeof id !== "string" || !id) return;
  const key = toolCallKey(scope, id);
  const call = pending.get(key);
  pending.delete(key);
  return call;
}

function delegationResult(call, result) {
  if (
    !["agent", "task", "sendmessage"].includes(call?.name.toLowerCase()) ||
    !result ||
    typeof result !== "object" ||
    Array.isArray(result)
  )
    return;
  const metadata = {};
  for (const field of ["agentId", "resumedAgentId", "status", "worktreePath", "resolvedModel"]) {
    if (typeof result[field] === "string" && result[field]) metadata[field] = result[field];
  }
  if (typeof result.success === "boolean") metadata.success = result.success;
  if (Object.keys(metadata).length) return metadata;
}

function observeOfficialTask(queryRecord, message) {
  if (
    message.type !== "system" ||
    !["task_started", "task_notification"].includes(message.subtype) ||
    ![message.task_id, message.tool_use_id].every(
      (id) => typeof id === "string" && id.length > 0 && id.length <= 256,
    )
  )
    return;
  queryRecord.official_task_events ??= [];
  const events = queryRecord.official_task_events;
  if (events.length >= 200) {
    queryRecord.official_task_events_truncated = true;
    return;
  }
  events.push({
    subtype: message.subtype,
    task_id: message.task_id,
    tool_use_id: message.tool_use_id,
    ...(typeof message.status === "string" &&
      message.status.length <= 64 && { status: message.status }),
  });
}

function shellPolicyViolations(trace, approvedCommands, enforce) {
  if (!enforce) return [];
  const pending = new Map();
  const violations = [];
  for (const block of trace) {
    if (block.type === "tool_use") {
      rememberToolCall(pending, block.parent_tool_use_id, block);
      continue;
    }
    if (block.type !== "tool_result") continue;
    const call = takeToolCall(pending, block.parent_tool_use_id, block.tool_use_id);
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

function reviewPathKey(path) {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function prepareReviewEvidence(entry, completionReview, shellCommands) {
  const evidence = entry.reviewEvidence;
  if (evidence === undefined) return;
  if (
    !completionReview ||
    entry.resumePrompt ||
    !evidence ||
    typeof evidence !== "object" ||
    Array.isArray(evidence) ||
    Object.keys(evidence).some((key) => !["readPaths", "selfTestCommand"].includes(key)) ||
    !Array.isArray(evidence.readPaths) ||
    evidence.readPaths.length === 0 ||
    evidence.readPaths.some(
      (path) =>
        typeof path !== "string" ||
        path !== path.trim() ||
        /[\\:\x00-\x1f]/u.test(path) ||
        path.split("/").some((part) => !part || part === "." || part === ".."),
    ) ||
    new Set(evidence.readPaths.map(reviewPathKey)).size !== evidence.readPaths.length ||
    typeof evidence.selfTestCommand !== "string" ||
    !shellCommands.includes(evidence.selfTestCommand)
  )
    throw new Error(
      "reviewEvidence requires a single query with completionReview, unique workspace-relative readPaths and a selfTestCommand in shellCommands",
    );
  return evidence;
}

function completionHookDecision(message) {
  if (
    (message.exit_code !== undefined && message.exit_code !== 0) ||
    (message.outcome !== undefined && !["success", "blocking"].includes(message.outcome))
  )
    return;
  for (const value of [message.stdout, message.output]) {
    let payload = value;
    if (typeof value === "string") {
      try {
        payload = JSON.parse(value);
      } catch {
        continue;
      }
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    if (payload.decision === "block") return "block";
    if (!("decision" in payload) && message.outcome !== "blocking") return "allow";
  }
}

function reviewWorkspaceTarget(cwd, input) {
  if (typeof input !== "string" || !input || input.includes("\0")) return;
  const path = input.split(sep).join("/");
  if (/^[a-z]:/i.test(path) && !isAbsolute(path)) return;
  return isAbsolute(path) ? path : `${cwd}${sep}${path}`;
}

function currentWorkspaceRead(cwd, requiredPaths, input) {
  const target = reviewWorkspaceTarget(cwd, input);
  if (!target) return;
  const local = relative(cwd, target).split(sep).join("/");
  const expected = requiredPaths.get(reviewPathKey(local));
  if (!expected) return;
  try {
    const realTarget = realpathSync.native(target);
    const realLocal = relative(realpathSync.native(cwd), realTarget).split(sep).join("/");
    if (reviewPathKey(realLocal) === reviewPathKey(expected) && statSync(realTarget).isFile())
      return expected;
  } catch {
    return;
  }
}

function reviewMutationPaths(cwd, requiredPaths, input) {
  const inputs = [input?.filePath, input?.file_path, input?.notebook_path].filter(
    (path) => path !== undefined,
  );
  const targets = inputs.map((path) => reviewWorkspaceTarget(cwd, path));
  if (!targets.length || targets.some((target) => !target)) return [...requiredPaths.values()];
  const paths = new Set();
  for (const target of targets) {
    const local = relative(cwd, target).split(sep).join("/");
    const expected = requiredPaths.get(reviewPathKey(local));
    if (expected) paths.add(expected);
    try {
      const realTarget = realpathSync.native(target);
      const realLocal = relative(realpathSync.native(cwd), realTarget).split(sep).join("/");
      const aliased = requiredPaths.get(reviewPathKey(realLocal));
      if (aliased) paths.add(aliased);
    } catch {
      // A write can create a file. Its declared path was checked above.
    }
  }
  return [...paths];
}

function hasNumberedReadContent(content) {
  const numberedRow = /^[ \t]*[1-9]\d*(?:\t|:(?:[1-9]\d*:)? )/;
  const showsSource = (text) =>
    typeof text === "string" &&
    numberedRow.test(text) &&
    /(?:^|\n)[ \t]*[1-9]\d*(?:\t|:(?:[1-9]\d*:)? )[ \t]*\S/.test(text);
  return (
    showsSource(content) ||
    (Array.isArray(content) &&
      content.some((block) => block?.type === "text" && showsSource(block.text)))
  );
}

const reviewMutationTools = new Set(["edit", "multiedit", "write", "notebookedit", "applypatch"]);

function createCompletionReviewAudit(review, cwd, spec) {
  const requiredPaths = new Map(spec.readPaths.map((path) => [reviewPathKey(path), path]));
  const reads = new Map();
  const lastMutationByPath = new Map();
  const trackedCalls = new WeakMap();
  const pendingMutations = new Map();
  const startedHooks = new Set();
  let stopBlock = null;
  let finalStop = null;
  let finalStopId;
  let finalStopAllowed = false;
  let selfTest = null;
  let latestMutation = null;
  let terminal = false;
  const inReview = () => stopBlock !== null && finalStop === null && !terminal;
  return {
    observeMessage(message, traceIndex) {
      if (terminal) return;
      if (message.type === "result") terminal = true;
      if (message.parent_tool_use_id != null) return;
      if (stopBlock !== null && message.type === "assistant") review.assistant_after_block++;
      if (message.type !== "system" || message.hook_event !== "Stop") return;
      const id = message.hook_id;
      if (message.subtype === "hook_started") {
        review.stop_started++;
        if (typeof id === "string" && id) startedHooks.add(id);
        if (inReview()) {
          finalStop = traceIndex;
          finalStopId = id;
        }
      }
      if (message.subtype !== "hook_response") return;
      review.stop_responses++;
      if (!startedHooks.delete(id)) return;
      const decision = completionHookDecision(message);
      if (decision === "block") {
        review.stop_blocks++;
        stopBlock ??= traceIndex;
      }
      if (decision === "allow" && finalStop !== null && finalStopId === id) finalStopAllowed = true;
    },
    observeToolUse(call, traceIndex) {
      if (terminal || call.parent_tool_use_id != null || typeof call.name !== "string") return;
      const tool = call.name.toLowerCase();
      const mutationTool = tool.replace(/[_-]/g, "");
      const shell = ["bash", "powershell"].includes(tool);
      const isSelfTest = shell && call.input?.command === spec.selfTestCommand;
      const receipt = { tool, tool_use_id: call.id, call_trace_index: traceIndex };
      if (reviewMutationTools.has(mutationTool) || (shell && !isSelfTest)) {
        latestMutation = { ...receipt, trace_index: traceIndex };
        const broadMutation = shell || mutationTool === "applypatch";
        const affectedPaths = broadMutation
          ? [...requiredPaths.values()]
          : reviewMutationPaths(cwd, requiredPaths, call.input);
        const mutation = { receipt: latestMutation, affectedPaths, broadMutation };
        pendingMutations.set(call, mutation);
        trackedCalls.set(call, { mutation, receipt });
      }
      if (!inReview()) {
        // A later specified command cannot be credited as the in-review self-test.
        if (isSelfTest && stopBlock !== null)
          selfTest = {
            ...receipt,
            command: spec.selfTestCommand,
            result_trace_index: null,
            reads_completed_before_test: false,
            success: false,
          };
        return;
      }
      if (tool === "read") trackedCalls.set(call, { receipt });
      if (!isSelfTest) return;
      selfTest = {
        ...receipt,
        command: spec.selfTestCommand,
        result_trace_index: null,
        reads_completed_before_test: reads.size === requiredPaths.size,
        success: false,
      };
      trackedCalls.set(call, { selfTest, receipt });
    },
    observeToolResult(call, block, metadata, traceIndex) {
      if (terminal) return;
      const tracked = trackedCalls.get(call);
      if (!tracked) return;
      const interrupted = block.outcome_unknown === true || metadata?.interrupted === true;
      if (tracked.mutation) {
        pendingMutations.delete(call);
        latestMutation = { ...tracked.receipt, trace_index: traceIndex };
        if (block.is_error !== true || interrupted || tracked.mutation.broadMutation) {
          for (const path of tracked.mutation.affectedPaths) {
            lastMutationByPath.set(path, traceIndex);
            reads.delete(path);
          }
        }
      }
      if (!inReview()) return;
      if (tracked.selfTest) {
        const exitCode = metadata?.exitCode !== undefined ? metadata.exitCode : metadata?.exit_code;
        tracked.selfTest.result_trace_index = traceIndex;
        tracked.selfTest.success =
          !interrupted &&
          block.is_error === false &&
          (exitCode === undefined || exitCode === 0) &&
          [undefined, false].includes(call.input.run_in_background);
      }
      if (
        tracked.receipt.tool !== "read" ||
        interrupted ||
        ![undefined, false].includes(block.is_error) ||
        !hasNumberedReadContent(block.content)
      )
        return;
      const { filePath, file_path: officialPath } = call.input ?? {};
      const path = currentWorkspaceRead(cwd, requiredPaths, filePath ?? officialPath);
      if (
        filePath !== undefined &&
        officialPath !== undefined &&
        currentWorkspaceRead(cwd, requiredPaths, officialPath) !== path
      )
        return;
      if (!path || reads.has(path)) return;
      // A Read dispatched during a write can return the previous contents.
      if (tracked.receipt.call_trace_index <= (lastMutationByPath.get(path) ?? -1)) return;
      for (const mutation of pendingMutations.values())
        if (mutation.affectedPaths.includes(path)) return;
      reads.set(path, { ...tracked.receipt, path, result_trace_index: traceIndex });
    },
    capture() {
      const postTestMutation = selfTest
        ? ((latestMutation?.trace_index > selfTest.call_trace_index ? latestMutation : null) ??
          pendingMutations.values().next().value?.receipt ??
          null)
        : null;
      review.evidence = {
        stop_block_trace_index: stopBlock,
        final_stop_trace_index: finalStop,
        reads: spec.readPaths.flatMap((path) => (reads.has(path) ? [reads.get(path)] : [])),
        missing_reads: spec.readPaths.filter((path) => !reads.has(path)),
        self_test: selfTest,
        post_test_mutation: postTestMutation,
      };
      return (
        finalStopAllowed &&
        reads.size === requiredPaths.size &&
        selfTest?.success &&
        selfTest.reads_completed_before_test &&
        !postTestMutation
      );
    },
  };
}

// Keep machine-readable verifier causes separate from stderr and Git setup errors.
function verifierFailure(failure) {
  if (failure?.code === "ETIMEDOUT") return { verifier_timed_out: true };
  if (Number.isInteger(failure?.status)) return { verifier_exit_code: failure.status };
  return {};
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

function prepareEvaluationCases(suite, options) {
  if (!Array.isArray(suite.cases) || suite.cases.length === 0)
    throw new Error("Suite requires non-empty cases[]");
  let upstreamRepositories = options.upstreamRepositories;
  return suite.cases.map((entry) => {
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
        (interrupt.outcome !== undefined && !["success", "error"].includes(interrupt.outcome)) ||
        Object.keys(interrupt).some(
          (key) => !["marker", "tool", "command", "outcome"].includes(key),
        )
      )
        throw new Error(
          "interruptAfterToolResult requires marker, tool, and resumePrompt, with optional command and outcome (success or error)",
        );
    }
    if (!Array.isArray(entry.assertions) || entry.assertions.length === 0)
      throw new Error(`Case ${entry.name} requires non-empty assertions`);
    const fixture = entry.fixture ? resolve(options.suiteDirectory, entry.fixture) : undefined;
    const repositories =
      entry.repositories === undefined ? undefined : validateMultiRepo(entry.repositories);
    if (repositories && (!fixture || entry.upstream || entry.cwd || entry.initialEdits?.length))
      throw new Error(
        "repositories requires a verifier fixture and each repository's own files and initialEdits",
      );
    if (entry.upstream !== undefined && !fixture)
      throw new Error("upstream requires an isolated fixture");
    let upstream;
    if (entry.upstream !== undefined) {
      if (upstreamRepositories === undefined) {
        const configured =
          options.env?.CCR_EVAL_UPSTREAM_REPOSITORIES ?? process.env.CCR_EVAL_UPSTREAM_REPOSITORIES;
        try {
          upstreamRepositories = configured ? JSON.parse(configured) : {};
        } catch {
          throw new Error("CCR_EVAL_UPSTREAM_REPOSITORIES must map repository URLs to local paths");
        }
      }
      upstream = loadPinnedUpstream(entry.upstream, upstreamRepositories);
    }
    const verifierRoots = new Map();
    for (const assertion of entry.assertions) {
      if (!["contains", "fileContains", "verifier"].includes(assertion.type))
        throw new Error(`Unsupported assertion: ${assertion.type}`);
      if (assertion.type === "verifier" && !fixture)
        throw new Error("Executable verifiers require an isolated fixture");
      if (assertion.fixture !== undefined) {
        if (
          assertion.type !== "verifier" ||
          typeof assertion.fixture !== "string" ||
          !assertion.fixture.trim() ||
          isAbsolute(assertion.fixture)
        )
          throw new Error("A supplemental verifier fixture must be a relative directory");
        const suiteRoot = realpathSync.native(options.suiteDirectory);
        const root = realpathSync.native(inside(suiteRoot, assertion.fixture));
        if (inside(suiteRoot, root) === suiteRoot || !statSync(root).isDirectory())
          throw new Error("A supplemental verifier must use its own fixture directory");
        verifierRoots.set(assertion, root);
      }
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
    const availableTools = entry.availableTools ?? suite.availableTools;
    if (
      availableTools !== undefined &&
      (!Array.isArray(availableTools) ||
        availableTools.some(
          (name) =>
            typeof name !== "string" || !/^[\w.-]+$/.test(name) || name.toLowerCase() === "default",
        ))
    )
      throw new Error("availableTools must be an array of explicit tool names");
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
    const reviewEvidence = prepareReviewEvidence(entry, completionReview, shellCommands);
    const completionReviewMode = reviewEvidence
      ? "stop-hook-tool-evidence-v1"
      : completionReview
        ? "stop-hook-final-v1"
        : undefined;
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
        availableTools,
        shellCommands,
        agentWorktreeTypes,
        shellApproval: shellCommands.length ? "all-shell-ask-v1" : undefined,
        completionReview: completionReviewMode,
        toolchain,
        patchReplay,
        version: suite.version,
      }),
    );
    if (fixture) fingerprint(fixture, hash, Boolean(upstream || repositories));
    for (const root of new Set(verifierRoots.values())) fingerprint(root, hash, true);
    if (entry.reviewEvidence)
      hash.update(readFileSync(new URL("./evaluation-completion-hook.mjs", import.meta.url)));
    return {
      entry,
      fixture,
      verifierRoots,
      upstream,
      repositories,
      limits,
      tools,
      availableTools,
      shellCommands,
      agentWorktreeTypes,
      initialEdits,
      toolchain,
      toolchainEnv,
      patchReplay,
      completionReview,
      completionReviewMode,
      reviewEvidence,
      inputHash: hash.digest("hex"),
    };
  });
}

function applyCandidatePatch(cwd, patch, env) {
  if (!patch.trim()) return;
  execFileSync("git", ["apply", "--binary", "-"], {
    cwd,
    env,
    input: patch,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    timeout: 5000,
  });
}

function visitRecordedPatchWorkspaces(suite, report, options, visit) {
  if (report.suite_version !== (suite.version ?? "unversioned"))
    throw new Error("Report suite version differs");
  const prepared = prepareEvaluationCases(suite, options);
  const outcomes = [];
  for (const {
    entry,
    fixture,
    verifierRoots,
    inputHash,
    initialEdits,
    upstream,
    repositories,
    toolchainEnv,
    patchReplay,
  } of prepared) {
    if (!patchReplay || !fixture)
      throw new Error("Patch audit requires a replay-enabled isolated fixture");
    const candidates = report.cases.filter((item) => item.name === entry.name);
    if (!candidates.length) throw new Error(`Report is missing ${entry.name}`);
    for (const candidate of candidates) {
      const hasPatch = repositories
        ? Array.isArray(candidate.repository_patches)
        : typeof candidate.patch === "string";
      if (candidate.input_hash !== inputHash || !hasPatch)
        throw new Error(`Missing patch or task fingerprint mismatch for ${entry.name}`);
      const temporary = mkdtempSync(join(tmpdir(), "ccr-patch-audit-"));
      const workspace = join(temporary, "workspace");
      const cwd = repositories ? join(workspace, repositories[0].path) : workspace;
      const env = evaluationGitEnvironment();
      try {
        let identity;
        if (repositories) {
          identity = {
            repository_patches: candidate.repository_patches.map((record) => ({
              path: record?.path,
              patch_sha256: record?.patch_sha256,
            })),
          };
        } else {
          const tree = prepareFixture(fixture, cwd, initialEdits, upstream, env);
          if (tree !== candidate.patch_base_tree)
            throw new Error(`Patch baseline differs for ${entry.name}`);
          // An ordinary live replay starts with an unborn repository and no index.
          if (!upstream && !initialEdits.length) rmSync(inside(cwd, ".git/index"), { force: true });
          identity = {
            patch_base_tree: tree,
            patch_sha256: createHash("sha256").update(candidate.patch).digest("hex"),
          };
        }
        outcomes.push({
          name: entry.name,
          attempt: candidate.attempt,
          input_hash: inputHash,
          ...identity,
          ...visit({
            cwd,
            answer: join(temporary, "answer.json"),
            entry,
            fixture,
            verifierRoots,
            candidate,
            env: { ...env, ...toolchainEnv },
            apply: () =>
              repositories
                ? replayMultiRepo(workspace, repositories, candidate.repository_patches, env)
                : applyCandidatePatch(cwd, candidate.patch, env),
          }),
        });
      } finally {
        rmSync(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    }
  }
  return outcomes;
}

/** Run a synchronous diagnostic in a fresh, fingerprint-checked candidate workspace. */
export function inspectUpstreamPatches(suite, report, options, inspect) {
  return visitRecordedPatchWorkspaces(
    suite,
    report,
    options,
    ({ apply, cwd, entry, env, candidate }) => {
      apply();
      return { inspection: inspect({ cwd, entry, env, candidate }) };
    },
  );
}

/** Rerun the independent code checks, including when the original CLI exhausted its budget. */
export function replayEvaluationPatches(suite, report, options) {
  if (!Number.isSafeInteger(report.repeat) || report.repeat < 1)
    throw new Error("Replay report requires a positive integer repeat count");
  if (!Array.isArray(report.cases)) throw new Error("Replay report requires cases[]");
  const attempts = new Map();
  for (const { name } of suite.cases) {
    if (attempts.has(name)) throw new Error(`Duplicate selected case name: ${name}`);
    attempts.set(name, new Set());
  }
  for (const row of report.cases) {
    const seen = attempts.get(row?.name);
    if (!seen) continue; // --case may select a single task from a larger report.
    if (!Number.isSafeInteger(row.attempt) || row.attempt < 1 || row.attempt > report.repeat)
      throw new Error(
        `Invalid recorded attempt for ${row.name}: expected an integer from 1 to ${report.repeat}`,
      );
    if (seen.has(row.attempt))
      throw new Error(`Duplicate recorded attempt ${row.attempt} for ${row.name}`);
    seen.add(row.attempt);
  }
  for (const [name, seen] of attempts) {
    if (seen.size !== report.repeat)
      throw new Error(
        `Incomplete recorded attempts for ${name}: found ${seen.size} of ${report.repeat}`,
      );
  }
  return visitRecordedPatchWorkspaces(
    suite,
    report,
    options,
    ({ apply, cwd, answer, entry, fixture, verifierRoots, env, candidate }) => {
      writeFileSync(
        answer,
        JSON.stringify({
          evaluation_trace: candidate.tool_trace,
          evaluation_queries: candidate.queries,
        }),
      );
      let phase = "apply";
      try {
        apply();
        phase = "patch-replay";
        for (const check of entry.assertions.filter((item) => item.type === "verifier")) {
          const verifierRoot = verifierRoots.get(check) ?? fixture;
          execFileSync(process.execPath, [inside(verifierRoot, check.path), cwd, answer, phase], {
            cwd: verifierRoot,
            env,
            timeout: check.timeoutMs ?? 5000,
            windowsHide: true,
            stdio: "pipe",
          });
        }
        return { original_passed: candidate.passed, patch_passed: true };
      } catch (failure) {
        return {
          original_passed: candidate.passed,
          patch_passed: false,
          phase,
          error: String(failure),
        };
      }
    },
  );
}

export { replayEvaluationPatches as replayUpstreamPatches };

/** Every fixture attempt gets a fresh workspace; verifiers stay outside it. */
export async function runEvaluation(suite, options) {
  const repeat = options.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("repeat must be a positive integer");
  const prepared = prepareEvaluationCases(suite, options);
  const officialCommand = isOfficialClaudeCommand(options.cliExecutable);
  const officialHook = fileURLToPath(new URL("./evaluation-shell-hook.mjs", import.meta.url));
  const completionHook = fileURLToPath(
    new URL("./evaluation-completion-hook.mjs", import.meta.url),
  );
  const results = [];
  for (let attempt = 1; attempt <= repeat; attempt++) {
    for (const {
      entry,
      fixture,
      verifierRoots,
      upstream,
      repositories,
      limits,
      tools,
      availableTools,
      shellCommands,
      agentWorktreeTypes,
      initialEdits,
      toolchain,
      toolchainEnv,
      patchReplay,
      completionReview,
      completionReviewMode,
      reviewEvidence,
      inputHash,
    } of prepared) {
      const started = Date.now();
      const temporary = fixture ? mkdtempSync(join(tmpdir(), "ccr-eval-")) : undefined;
      let cwd = temporary ? join(temporary, "workspace") : resolve(entry.cwd ?? ".");
      // An ambient Git index, ignore file or diff format can change the patch
      // for an otherwise identical isolated fixture. Use the same environment
      // for capture and replay as for an offline audit of a recorded patch.
      const gitEnv = fixture ? evaluationGitEnvironment() : undefined;
      let multiRepo;
      let repositoryPatches;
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
          if (repositories) {
            multiRepo = prepareMultiRepo(join(temporary, "repositories"), repositories, gitEnv);
            cwd = multiRepo.cwd;
          } else {
            initialTree = prepareFixture(fixture, cwd, initialEdits, upstream, gitEnv);
          }
          if (shellCommands.length || completionReview) {
            const completionArgs = [completionHook];
            if (entry.reviewEvidence) {
              const policy = join(temporary, "completion-review.json");
              writeFileSync(policy, JSON.stringify(entry.reviewEvidence));
              completionArgs.push(policy);
            }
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
                            command: [process.execPath, ...completionArgs]
                              .map((arg) => JSON.stringify(arg))
                              .join(" "),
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
                              args: completionArgs,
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
            result_text: null,
            result_text_tail: "",
            message_capture: "consumer",
            message_count: 0,
            completion_review: completionReview
              ? { stop_started: 0, stop_responses: 0, stop_blocks: 0, assistant_after_block: 0 }
              : null,
            model_attempt_count: 0,
            model_attempts: [],
            model_attempts_truncated: false,
            tool_batches: [],
            tool_batches_truncated: false,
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
          const reviewAudit =
            reviewEvidence &&
            createCompletionReviewAudit(queryRecord.completion_review, cwd, reviewEvidence);
          let usedSdkDiagnostics = false;
          const modelAttempts = new Map();
          const toolBatches = new Map();
          const markModelActivity = (at) => {
            const elapsed = Math.max(0, Date.parse(at) - queryStartedAt);
            if (
              queryRecord.last_model_activity_elapsed_ms === null ||
              elapsed >= queryRecord.last_model_activity_elapsed_ms
            ) {
              queryRecord.last_model_activity_at = at;
              queryRecord.last_model_activity_elapsed_ms = elapsed;
              return true;
            }
            return false;
          };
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
            if (event.message_subtype === "tool_batch_progress") {
              const progress = event.tool_batch;
              if (
                Number.isSafeInteger(progress?.batch) &&
                ["started", "save_started", "save_finished", "finished"].includes(progress.phase)
              ) {
                let batch = toolBatches.get(progress.batch);
                if (!batch && queryRecord.tool_batches.length < 200) {
                  batch = {
                    batch: progress.batch,
                    started_at: null,
                    ended_at: null,
                    outcome: null,
                  };
                  toolBatches.set(progress.batch, batch);
                  queryRecord.tool_batches.push(batch);
                }
                if (!batch) queryRecord.tool_batches_truncated = true;
                else {
                  batch.phase = progress.phase;
                  batch.last_activity_at = at;
                  if (progress.phase === "started") batch.started_at = at;
                  if (progress.phase === "finished") {
                    batch.ended_at = at;
                    batch.outcome = progress.outcome === "aborted" ? "aborted" : "completed";
                  }
                  for (const field of [
                    "tool_count",
                    "elapsed_ms",
                    "checkpoint_count",
                    "checkpoint_ms",
                    "checkpoint_failures",
                  ]) {
                    const value = progress[field];
                    if (Number.isFinite(value) && value >= 0) batch[field] = value;
                  }
                  if (
                    ["waiting_for_tool", "waiting_for_model", "paused"].includes(
                      progress.checkpoint_state,
                    )
                  )
                    batch.checkpoint_state = progress.checkpoint_state;
                }
              }
            }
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
            const attemptStarted = event.message_subtype === "model_attempt_started";
            const attemptActivity = event.message_subtype === "model_attempt_activity";
            const attemptFinished = event.message_subtype === "model_attempt_finished";
            if (attemptStarted) queryRecord.model_attempt_count++;
            if (attemptActivity) queryRecord.model_activity_count++;
            if (
              (attemptStarted || attemptActivity || attemptFinished) &&
              Number.isInteger(event.attempt)
            ) {
              let attempt = modelAttempts.get(event.attempt);
              if (!attempt) {
                attempt = {
                  attempt: event.attempt,
                  started_at: null,
                  ended_at: null,
                  event_count: 0,
                  last_activity_at: null,
                  last_event_type: null,
                  outcome: null,
                };
                modelAttempts.set(event.attempt, attempt);
                if (queryRecord.model_attempts.length < 200)
                  queryRecord.model_attempts.push(attempt);
                else queryRecord.model_attempts_truncated = true;
              }
              if (attemptStarted) {
                attempt.started_at = at;
                attempt.provider = event.provider ?? null;
                attempt.model = event.model ?? null;
              }
              if (Number.isInteger(event.event_count) && event.event_count > attempt.event_count) {
                queryRecord.provider_event_count += event.event_count - attempt.event_count;
                attempt.event_count = event.event_count;
              }
              const activityAt =
                typeof event.last_event_at === "string" &&
                Number.isFinite(Date.parse(event.last_event_at))
                  ? event.last_event_at
                  : attemptActivity && event.event_type !== "error"
                    ? at
                    : null;
              if (
                activityAt &&
                (!attempt.last_activity_at || activityAt >= attempt.last_activity_at)
              ) {
                attempt.last_activity_at = activityAt;
                attempt.last_event_type = event.event_type ?? null;
                if (markModelActivity(activityAt))
                  queryRecord.last_provider_event_type = attempt.last_event_type;
              }
              if (attemptFinished) {
                attempt.ended_at = at;
                attempt.outcome = event.outcome ?? null;
                // Older CLIs omit these counters. Never copy arbitrary payloads
                // from a custom SDK or CLI into the attempt record.
                const metrics = {};
                for (const key of [
                  "output_tokens",
                  "first_text_ms",
                  "text_bytes",
                  "thinking_bytes",
                  "tool_calls",
                  "tool_input_bytes",
                  "edit_old_bytes",
                  "incomplete_tool_input_bytes",
                ]) {
                  const value = event.output_metrics?.[key];
                  if (Number.isSafeInteger(value) && value >= 0) metrics[key] = value;
                }
                if (Object.keys(metrics).length) attempt.output_metrics = metrics;
              }
            }
            if (typeof event.text_delta === "string" && event.text_delta) {
              queryRecord.text_delta_count++;
              queryRecord.partial_output_chars += event.text_delta.length;
              queryRecord.partial_output_tail = (
                queryRecord.partial_output_tail + event.text_delta
              ).slice(-12000);
              if (queryRecord.partial_output_chars > 12000)
                queryRecord.partial_output_truncated = true;
              if (modelAttempts.size === 0) markModelActivity(at);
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
          let toolScopeFailure;
          let interruptionRequested = false;
          final = undefined;
          try {
            const activeQuery = options.query({
              prompt,
              // A catalog relay checks the entire response before forwarding it.
              // Keep the callback local to the query, outside the SDK request.
              ...(suite.version === "repository-tasks-v3" &&
                fixture && {
                  checkToolBatch: createRepositoryToolGuard((detail) => {
                    queryRecord.tool_scope_rejection = detail;
                    const { gate, reason, phase, request, call_index, tool } = detail;
                    toolScopeFailure = new Error(
                      `${gate} [${reason}] ${phase}, request ${request ?? "?"}, call ${call_index} (${tool})`,
                    );
                  }),
                }),
              options: {
                ...(resume && { resume }),
                cwd,
                ...(multiRepo && { additionalDirectories: multiRepo.additionalDirectories }),
                env: {
                  ...options.env,
                  ...toolchainEnv,
                  WORKSPACE_ROOT: cwd,
                  LLM_MAX_TOKENS: String(limits.maxOutputTokens),
                  ...(officialCommand && {
                    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(limits.maxOutputTokens),
                  }),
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
                ...(availableTools !== undefined && { tools: availableTools }),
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
                  output_metrics: message.output_metrics,
                  last_event_at: message.last_event_at,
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
                  tool_batch: message.tool_batch,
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
              if (reviewAudit) reviewAudit.observeMessage(message, trace.length);
              else if (review) {
                if (message.type === "system" && message.hook_event === "Stop") {
                  if (message.subtype === "hook_started") review.stop_started++;
                  if (message.subtype === "hook_response") {
                    review.stop_responses++;
                    const output = message.output ?? message.stdout ?? "";
                    const serialized = typeof output === "string" ? output : JSON.stringify(output);
                    if (/"decision"\s*:\s*"block"/.test(serialized)) review.stop_blocks++;
                  }
                }
                if (message.type === "assistant" && review.stop_blocks > 0)
                  review.assistant_after_block++;
              }
              if (officialCommand) observeOfficialTask(queryRecord, message);
              if (["assistant", "user"].includes(message.type)) {
                const parentToolUseId = message.parent_tool_use_id ?? null;
                const type = message.type === "assistant" ? "tool_use" : "tool_result";
                const content = Array.isArray(message.message?.content)
                  ? message.message.content.filter((block) => block.type === type)
                  : [];
                for (const block of content) {
                  const recorded = { ...block };
                  // Scope and delegation are supplied by the CLI frame, never content blocks.
                  delete recorded.parent_tool_use_id;
                  delete recorded.delegation;
                  if (typeof parentToolUseId === "string")
                    recorded.parent_tool_use_id = parentToolUseId;
                  trace.push(recorded);
                  if (type === "tool_use") {
                    rememberToolCall(toolCalls, parentToolUseId, recorded);
                    if (parentToolUseId === null)
                      reviewAudit?.observeToolUse(recorded, trace.length - 1);
                    continue;
                  }
                  const sourceCall = takeToolCall(toolCalls, parentToolUseId, block.tool_use_id);
                  if (parentToolUseId === null)
                    reviewAudit?.observeToolResult(
                      sourceCall,
                      recorded,
                      content.length === 1 ? message.tool_use_result : undefined,
                      trace.length - 1,
                    );
                  if (parentToolUseId === null && content.length === 1) {
                    const delegation = delegationResult(sourceCall, message.tool_use_result);
                    if (delegation) recorded.delegation = delegation;
                  }
                  if (
                    !resume &&
                    entry.interruptAfterToolResult &&
                    !interruptionRequested &&
                    parentToolUseId === null
                  ) {
                    const interrupt = entry.interruptAfterToolResult;
                    const outcome = block.is_error === true ? "error" : "success";
                    const resultText =
                      typeof block.content === "string"
                        ? block.content
                        : JSON.stringify(block.content);
                    if (
                      sourceCall?.name.toLowerCase() === interrupt.tool.toLowerCase() &&
                      (interrupt.command === undefined ||
                        sourceCall.input?.command === interrupt.command) &&
                      (interrupt.outcome === undefined || outcome === interrupt.outcome) &&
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
            if (final?.is_error && final.subtype === "error_max_turns") {
              queryRecord.budget_exhaustion = "turns";
              throw new Error(
                final.errors?.join("; ") || "Maximum number of model turns reached",
                processFailure ? { cause: new Error(processFailure) } : undefined,
              );
            }
            if (toolScopeFailure) throw toolScopeFailure;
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
              const evidencePassed = reviewAudit?.capture();
              if (
                review.stop_started !== 2 ||
                review.stop_responses !== 2 ||
                review.stop_blocks !== 1 ||
                (!reviewAudit && review.assistant_after_block < 1)
              )
                throw new Error(
                  `Completion review did not produce exactly one audited continuation: ${JSON.stringify(review)}`,
                );
              if (reviewAudit && !evidencePassed)
                throw new Error(
                  `Completion review is missing required tool evidence: ${JSON.stringify(review.evidence)}`,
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
            // A relay may close the transport or throw after refusing the batch.
            // Prefer the allowlisted diagnostic over its raw exception text.
            const queryFailure = toolScopeFailure ?? failure;
            queryRecord.error = errorDetails(queryFailure);
            throw queryFailure;
          } finally {
            reviewAudit?.capture();
            queryRecord.ended_at = new Date().toISOString();
            queryRecord.elapsed_ms =
              Math.round((performance.now() - queryStartedMono) * 1000) / 1000;
            queryRecord.trace_end = trace.length;
            queryRecord.interrupted = interruptionRequested;
            if (final) {
              queryRecord.result_received = true;
              if (Number.isInteger(final.num_turns)) queryRecord.result_num_turns = final.num_turns;
              queryRecord.result_subtype = final.subtype ?? queryRecord.result_subtype;
              queryRecord.result_is_error = Boolean(final.is_error);
              queryRecord.result_errors = Array.isArray(final.errors)
                ? final.errors.map(String)
                : [];
              // Only the public result frame carries the full answer; SDK diagnostics carry a tail.
              queryRecord.result_text = typeof final.result === "string" ? final.result : null;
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
        if (multiRepo) repositoryPatches = captureMultiRepo(multiRepo);
        else if (fixture) patch = capturePatch(cwd, initialTree, gitEnv);
        const replayChecks = [];
        for (const assertion of entry.assertions) {
          try {
            let passed;
            if (assertion.type === "contains")
              passed = String(final.result ?? "").includes(assertion.text);
            else if (assertion.type === "fileContains")
              passed = readFileSync(inside(cwd, assertion.path), "utf8").includes(assertion.text);
            else {
              const answer = join(temporary, "answer.json");
              const verifierRoot = verifierRoots.get(assertion) ?? fixture;
              const verifierPath = inside(verifierRoot, assertion.path);
              // The basic coding verifiers import the model's edits. They need
              // read access to the candidate and fixture, but no provider credentials.
              const verifierEnv = options.restrictVerifier
                ? { ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }) }
                : { ...(gitEnv ?? process.env), ...toolchainEnv };
              const verify = (workspace, phase) => {
                writeFileSync(
                  answer,
                  JSON.stringify({
                    ...final,
                    evaluation_trace: trace,
                    ...(multiRepo && {
                      evaluation_repository_heads: Object.fromEntries(
                        multiRepo.repositories.map(({ path, base_commit }) => [path, base_commit]),
                      ),
                    }),
                    ...(entry.resumePrompt && { evaluation_queries: queries }),
                  }),
                );
                const permissions = options.restrictVerifier
                  ? [
                      "--permission",
                      ...[verifierRoot, workspace, answer].map((p) => `--allow-fs-read=${p}`),
                    ]
                  : [];
                execFileSync(
                  process.execPath,
                  [...permissions, verifierPath, workspace, answer, phase],
                  {
                    cwd: verifierRoot,
                    timeout: assertion.timeoutMs ?? 5000,
                    windowsHide: true,
                    stdio: "pipe",
                    env: verifierEnv,
                  },
                );
              };
              verify(cwd, "workspace");
              if (patchReplay) replayChecks.push({ index: assertions.length, verify });
              passed = true;
            }
            assertions.push({ type: assertion.type, passed });
          } catch (failure) {
            assertions.push({
              type: assertion.type,
              passed: false,
              phase: "workspace",
              workspace_passed: false,
              ...(assertion.type === "verifier" && verifierFailure(failure)),
              error: String(failure),
            });
          }
        }
        if (replayChecks.length) {
          let replay;
          let setupFailure;
          try {
            // Retire the original paths before executing replayed code. A real
            // rebuild cannot import a helper by absolute path from this checkout.
            const parked = mkdtempSync(join(temporary, "candidate-"));
            const candidate = inside(temporary, multiRepo ? "repositories" : "workspace");
            renameSync(candidate, inside(parked, "checkout"));
            const replayRoot = join(temporary, "replay");
            if (multiRepo) {
              replay = replayMultiRepo(replayRoot, repositories, repositoryPatches, gitEnv).cwd;
            } else {
              if (initialEdits.length || upstream)
                prepareFixture(fixture, replayRoot, initialEdits, upstream, gitEnv);
              else {
                copyFixtureWorkspace(join(fixture, "workspace"), replayRoot);
                initializeGit(replayRoot, gitEnv);
              }
              applyCandidatePatch(replayRoot, patch, gitEnv);
              replay = replayRoot;
            }
          } catch (failure) {
            setupFailure = failure;
          }
          for (const { index, verify } of replayChecks) {
            try {
              if (!replay) throw setupFailure;
              verify(replay, "patch-replay");
              assertions[index].patch_replay_passed = true;
            } catch (failure) {
              assertions[index] = {
                type: "verifier",
                passed: false,
                phase: "patch-replay",
                workspace_passed: true,
                ...(replay ? verifierFailure(failure) : { replay_setup_failed: true }),
                error: String(failure),
              };
            }
          }
        }
      } catch (failure) {
        error = String(failure);
      } finally {
        if (multiRepo && repositoryPatches === undefined) {
          try {
            repositoryPatches = captureMultiRepo(multiRepo);
          } catch (failure) {
            error = [error, `Cannot capture repository patches: ${String(failure)}`]
              .filter(Boolean)
              .join("; ");
          }
        }
        if (fixture && initialTree && patch === undefined) {
          try {
            patch = capturePatch(cwd, initialTree, gitEnv);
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
      const shellViolations = queries.flatMap(({ trace_start: start, trace_end: end }) =>
        shellPolicyViolations(trace.slice(start, end), shellCommands, Boolean(fixture)),
      );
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
        ...(upstream && { upstream: upstream.identity }),
        ...(!options.cliExecutable && { output_token_limit_env: "LLM_MAX_TOKENS" }),
        ...(officialCommand && { output_token_limit_env: "CLAUDE_CODE_MAX_OUTPUT_TOKENS" }),
        tools,
        ...(availableTools !== undefined && { available_tools: availableTools }),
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
        ...(completionReviewMode && { completion_review: completionReviewMode }),
        ...(toolchain && { toolchain }),
        shell_policy_violations: shellViolations,
        tool_trace: trace,
        ...(workspaceCleanupError && { workspace_cleanup_error: workspaceCleanupError }),
        queries,
        ...(initialTree && { patch_base_tree: initialTree }),
        ...(repositoryPatches && { repository_patches: repositoryPatches }),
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
    evaluator_version: EVALUATOR_VERSION,
    patch_scope:
      "workspace tracked and unignored new files, excluding .claude runtime and .ccr/tool-results archives",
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
