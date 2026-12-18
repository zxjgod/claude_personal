import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";

const runnerPath = pathToFileURL(path.resolve("scripts/evaluation.mjs")).href;
const { externalCommandEnvironment, inspectUpstreamPatches, replayUpstreamPatches, runEvaluation } =
  await import(runnerPath);
const suiteDirectory = path.resolve("examples");
const suite = JSON.parse(
  fs.readFileSync(path.join(suiteDirectory, "core-eval-suite.json"), "utf8"),
);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const success = {
  type: "result",
  is_error: false,
  result: "done",
  usage: { input_tokens: 3, output_tokens: 2 },
};

it.each([
  "consumer",
  "sdk_reader",
  "diagnostic_only",
])("preserves the full public handoff independently of its diagnostic tail (%s)", async (capture) => {
  const answer = `Initial check failed.\n${"work in progress\n".repeat(300)}Final check passed.`;
  const tail = answer.slice(-4000);
  const report = await runEvaluation(
    {
      cases: [
        {
          name: "handoff",
          prompt: "Report",
          assertions: [{ type: "contains", text: "Final check passed." }],
        },
      ],
    },
    {
      suiteDirectory,
      query: async function* ({ options }: any) {
        if (capture !== "consumer") {
          options.onDiagnostic({
            type: "message_received",
            message_type: "result",
            result_text: tail,
          });
        }
        if (capture !== "diagnostic_only") yield { ...success, result: answer };
      },
    },
  );
  expect(tail).not.toContain("Initial check failed.");
  expect(report.passed).toBe(capture === "diagnostic_only" ? 0 : 1);
  expect(report.cases[0].queries[0]).toMatchObject({
    message_capture: capture === "consumer" ? "consumer" : "sdk_reader",
    result_text: capture === "diagnostic_only" ? null : answer,
    result_text_tail: tail,
  });
});

it("maps an Anthropic-compatible provider only into an official Claude child process", () => {
  expect(externalCommandEnvironment(undefined, {})).toEqual({});
  expect(externalCommandEnvironment("custom-cli", {})).toEqual({});
  const mapped = externalCommandEnvironment("claude", {
    provider: "anthropic",
    apiKey: "fixture-secret",
    baseURL: "https://gateway.example.test/anthropic",
  });
  expect(mapped).toEqual({
    ANTHROPIC_BASE_URL: "https://gateway.example.test/anthropic",
    ANTHROPIC_API_KEY: "fixture-secret",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  });
  const child = {
    ANTHROPIC_AUTH_TOKEN: "inherited-conflict",
    UNRELATED: "preserved",
    ...mapped,
  };
  expect(child.ANTHROPIC_AUTH_TOKEN).toBe("");
  expect(child.ANTHROPIC_API_KEY).toBe("fixture-secret");
  expect(child.UNRELATED).toBe("preserved");
  expect(() =>
    externalCommandEnvironment("claude", { provider: "openai", apiKey: "fixture-secret" }),
  ).toThrow(/Anthropic-compatible/);
});

it("allows only exact foreground commands in the official PreToolUse hook", () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-official-shell-hook-"));
  roots.push(fixture);
  const policy = path.join(fixture, "policy.json");
  fs.writeFileSync(policy, JSON.stringify({ commands: ["node build.mjs", "node test.mjs"] }));
  const hook = path.resolve("scripts/evaluation-shell-hook.mjs");
  const invoke = (input: Record<string, unknown>) =>
    JSON.parse(
      execFileSync(process.execPath, [hook, policy], {
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_use_id: "fixture-tool",
          ...input,
        }),
        encoding: "utf8",
      }),
    ).hookSpecificOutput;
  expect(invoke({ tool_input: { command: "node build.mjs" } })).toEqual({
    hookEventName: "PreToolUse",
    permissionDecision: "allow",
  });
  for (const tool_input of [
    { command: "node build.mjs && node test.mjs" },
    { command: "cd workspace && node build.mjs" },
    { command: "node build.mjs", run_in_background: true },
    { command: "node build.mjs 2>&1" },
  ]) {
    expect(invoke({ tool_input })).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "Command is outside this evaluation's fixed command list",
    });
  }
  expect(invoke({ tool_name: "Read", tool_input: { command: "node build.mjs" } })).toMatchObject({
    permissionDecision: "deny",
  });
});

it("passes isolated preventive shell settings to the official command", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-official-shell-settings-"));
  roots.push(fixture);
  fs.mkdirSync(path.join(fixture, "workspace"));
  fs.writeFileSync(path.join(fixture, "workspace", "main.mjs"), "export const answer = 42;\n");
  let invocations = 0;
  const report = await runEvaluation(
    {
      completionReview: true,
      maxOutputTokens: 2048,
      cases: [
        {
          name: "official policy",
          prompt: "Repair",
          fixture: ".",
          shellCommands: ["node build.mjs"],
          assertions: [{ type: "contains", text: "done" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      cliExecutable: path.resolve("claude.exe"),
      query: async function* ({ options }: any) {
        invocations++;
        expect(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("2048");
        expect(options.settingSources).toEqual([]);
        expect(options.includeHookEvents).toBe(true);
        expect(typeof options.settings).toBe("string");
        expect(options.settings.startsWith(`${options.cwd}${path.sep}`)).toBe(false);
        const settings = JSON.parse(fs.readFileSync(options.settings, "utf8"));
        const handler = settings.hooks.PreToolUse[0];
        expect(handler.matcher).toBe("Bash|PowerShell");
        expect(handler.hooks[0]).toMatchObject({
          type: "command",
          command: process.execPath,
          timeout: 5,
          onFailure: "block",
        });
        const [hook, policy] = handler.hooks[0].args;
        expect(fs.existsSync(hook)).toBe(true);
        expect(policy.startsWith(`${options.cwd}${path.sep}`)).toBe(false);
        expect(JSON.parse(fs.readFileSync(policy, "utf8"))).toEqual({
          commands: ["node build.mjs"],
        });
        expect(settings.hooks.Stop[0].hooks[0]).toMatchObject({
          type: "command",
          command: process.execPath,
          timeout: 5,
        });
        expect(settings.hooks.Stop[0].hooks[0].args[0]).toContain("evaluation-completion-hook.mjs");
        yield {
          type: "system",
          subtype: "hook_started",
          hook_event: "Stop",
        };
        yield {
          type: "system",
          subtype: "hook_response",
          hook_event: "Stop",
          output: { decision: "block", reason: "audit" },
        };
        yield {
          type: "assistant",
          message: { content: [{ type: "text", text: "audit complete" }] },
        };
        yield { type: "system", subtype: "hook_started", hook_event: "Stop" };
        yield {
          type: "system",
          subtype: "hook_response",
          hook_event: "Stop",
          output: {},
        };
        yield success;
      },
    },
  );
  expect(invocations).toBe(1);
  expect(report.passed, report.cases[0].error).toBe(1);
  expect(report.cases[0].output_token_limit_env).toBe("CLAUDE_CODE_MAX_OUTPUT_TOKENS");
  expect(report.cases[0].shell_enforcement).toBe("official-pretool-hook-v1+trace-audit-v1");
});

it("requests one structured completion review and respects stop_hook_active", () => {
  const hook = path.resolve("scripts/evaluation-completion-hook.mjs");
  const invoke = (stop_hook_active: boolean) =>
    JSON.parse(
      execFileSync(process.execPath, [hook], {
        input: JSON.stringify({ hook_event_name: "Stop", stop_hook_active }),
        encoding: "utf8",
      }),
    );
  const first = invoke(false);
  expect(first.decision).toBe("block");
  expect(first.reason).toContain("direct-call contract");
  expect(first.reason).toContain("intermediate arithmetic");
  expect(first.reason).toContain("do not add speculative refactors");
  expect(first.reason).toContain("Do not modify tests or verifier files");
  expect(invoke(true)).toEqual({});
});

it("fails closed when the completion review lifecycle did not execute", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-completion-review-missing-"));
  roots.push(fixture);
  fs.mkdirSync(path.join(fixture, "workspace"));
  fs.writeFileSync(path.join(fixture, "workspace", "main.mjs"), "export const answer = 42;\n");
  const report = await runEvaluation(
    {
      completionReview: true,
      cases: [
        {
          name: "missing review",
          prompt: "Repair",
          fixture: ".",
          assertions: [{ type: "contains", text: "done" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      query: async function* () {
        yield success;
      },
    },
  );
  expect(report.passed).toBe(0);
  expect(report.cases[0].error).toContain("Completion review did not produce");
  expect(report.cases[0].completion_review).toBe("stop-hook-final-v1");
  expect(report.cases[0].queries[0].completion_review).toEqual({
    stop_started: 0,
    stop_responses: 0,
    stop_blocks: 0,
    assistant_after_block: 0,
  });
});

const reviewSelfTest = "node check.mjs";
const reviewReadPaths = ["src/main.mjs", "tests/regression.mjs"];
const stopStart = (id: string) => ({
  type: "system",
  subtype: "hook_started",
  hook_event: "Stop",
  hook_id: id,
});
const stopResponse = (id: string, decision?: "block") => ({
  type: "system",
  subtype: "hook_response",
  hook_event: "Stop",
  hook_id: id,
  stdout: JSON.stringify(decision ? { decision, reason: "Review before finishing" } : {}),
  outcome: decision ? "blocking" : "success",
  exit_code: 0,
});
const reviewUse = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  parent_tool_use_id: string | null = null,
) => ({
  type: "assistant",
  parent_tool_use_id,
  message: { content: [{ type: "tool_use", id, name, input }] },
});
const reviewResult = (
  id: string,
  isError?: boolean,
  parent_tool_use_id: string | null = null,
  content = "   1: export {};",
  outcomeUnknown = false,
) => ({
  type: "user",
  parent_tool_use_id,
  message: {
    content: [
      {
        type: "tool_result",
        tool_use_id: id,
        content,
        ...(isError !== undefined && { is_error: isError }),
        ...(outcomeUnknown && { outcome_unknown: true }),
      },
    ],
  },
});

it.each([
  "official",
  "local",
  "pre-block",
  "cross-block",
  "prose only",
  "no assistant frame",
  "nested result",
  "outside read",
  "failed read",
  "empty read",
  "cached read",
  "out-of-range read",
  "unknown read outcome",
  "test dispatched before reads completed",
  "test after final Stop",
  "later failed test",
  "background test",
  "changed after test",
  "stale reads before overwrite",
  "read overlaps an edit",
  "re-read and retest after editing",
  "retest after unrelated edit",
  "unpaired Stop",
])("audits required completion-review tool evidence (%s)", async (scenario) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-review-receipt-"));
  roots.push(fixture);
  for (const filename of [...reviewReadPaths, "check.mjs", "README.md"]) {
    const location = path.join(fixture, "workspace", filename);
    fs.mkdirSync(path.dirname(location), { recursive: true });
    fs.writeFileSync(location, "export {};\n");
  }
  const successfulRetest = [
    "re-read and retest after editing",
    "retest after unrelated edit",
  ].includes(scenario);
  const retest =
    successfulRetest ||
    ["stale reads before overwrite", "read overlaps an edit"].includes(scenario);
  const passed = successfulRetest || ["official", "local"].includes(scenario);
  const official = scenario === "official";
  const report = await runEvaluation(
    {
      completionReview: true,
      maxTurns: 24,
      timeoutMs: 360000,
      maxOutputTokens: 4096,
      cases: [
        {
          name: "review receipts",
          prompt: "Repair",
          fixture: ".",
          shellCommands: [reviewSelfTest],
          reviewEvidence: { readPaths: reviewReadPaths, selfTestCommand: reviewSelfTest },
          assertions: [{ type: "contains", text: "done" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      ...(official && { cliExecutable: path.resolve("claude.exe") }),
      query: async function* ({ options }: { options: { cwd: string; maxTurns: number } }) {
        expect(options.maxTurns).toBe(24);
        const main = reviewUse(
          "main",
          official ? "Read" : "read",
          official
            ? { file_path: path.join(options.cwd, reviewReadPaths[0]).replaceAll("\\", "/") }
            : { filePath: path.join(options.cwd, reviewReadPaths[0]) },
        );
        const content = official ? "1\texport {};" : "   1: export {};";
        const mainResult = reviewResult("main", official ? undefined : false, null, content);
        const test = reviewUse("test", official ? "Read" : "read", {
          file_path:
            scenario === "outside read"
              ? path.resolve(options.cwd, "..", "elsewhere", reviewReadPaths[1])
              : reviewReadPaths[1],
        });
        const nonSourceRead: Record<string, string> = {
          "empty read": "   1: \n   2: ",
          "cached read": "File unchanged since last read.",
          "out-of-range read": "[offset 200 exceeds the file's 2 lines]",
        };
        const testResult = reviewResult(
          "test",
          scenario === "failed read" ? true : official ? undefined : false,
          null,
          nonSourceRead[scenario] ?? content,
          scenario === "unknown read outcome",
        );
        const check = reviewUse("check", official ? "Bash" : "bash", {
          command: reviewSelfTest,
          ...(scenario === "background test" && { run_in_background: true }),
        });
        const checkResult = reviewResult("check", false, null, "Self-test command output");
        if (scenario === "pre-block")
          yield* [main, mainResult, test, testResult, check, checkResult];
        if (scenario === "cross-block") yield main;
        yield stopStart("stop-first");
        yield stopResponse(scenario === "unpaired Stop" ? "foreign-stop" : "stop-first", "block");
        if (scenario === "pre-block" || scenario === "prose only") {
          yield {
            type: "assistant",
            message: {
              content: [
                { type: "text", text: "I read both files and successfully ran node check.mjs." },
              ],
            },
          };
        } else if (scenario !== "no assistant frame") {
          if (scenario !== "cross-block") yield main;
          yield mainResult;
          yield test;
          if (scenario === "test dispatched before reads completed") yield check;
          if (scenario === "nested result") {
            yield reviewUse("test", "Read", { file_path: reviewReadPaths[1] }, "worker");
            yield reviewResult("test", false, "worker");
          } else {
            yield testResult;
          }
          if (
            scenario !== "test dispatched before reads completed" &&
            scenario !== "test after final Stop"
          )
            yield check;
          if (scenario !== "test after final Stop") yield checkResult;
          if (scenario === "later failed test") {
            yield reviewUse("later", "Bash", { command: reviewSelfTest });
            yield reviewResult("later", true);
          }
          if (scenario === "changed after test" || retest) {
            const editedPath =
              scenario === "retest after unrelated edit" ? "README.md" : reviewReadPaths[0];
            const lateRead = reviewUse("new-read", "Read", {
              file_path: path.join(options.cwd, editedPath),
              offset: scenario === "read overlaps an edit" ? 1 : 2,
              limit: 1,
            });
            yield reviewUse("late-edit", "MultiEdit", { file_path: editedPath });
            if (scenario === "read overlaps an edit") yield lateRead;
            fs.writeFileSync(
              path.join(options.cwd, editedPath),
              "\nexport const changed = true;\n",
            );
            yield reviewResult("late-edit", false);
            if (scenario === "stale reads before overwrite") {
              const filePath = path.join(options.cwd, reviewReadPaths[1]);
              const content = "export const changedTest = true;\n";
              yield reviewUse("late-write", "write", { filePath, content });
              fs.writeFileSync(filePath, content);
              yield reviewResult("late-write", false);
            }
            if (scenario === "re-read and retest after editing") yield lateRead;
            if (scenario === "re-read and retest after editing")
              yield reviewResult("new-read", false, null, "   2: export const changed = true;");
            if (scenario === "read overlaps an edit") yield reviewResult("new-read", false);
          }
          if (retest) {
            yield reviewUse("recheck", "Bash", { command: reviewSelfTest });
            yield reviewResult("recheck", false);
          }
        }
        yield stopStart("stop-final");
        yield stopResponse("stop-final");
        if (scenario === "test after final Stop") yield* [check, checkResult];
        yield success;
      },
    },
  );
  const result = report.cases[0];
  expect(result.limits).toMatchObject({ maxTurns: 24, timeoutMs: 360000, maxOutputTokens: 4096 });
  expect(result.queries).toHaveLength(1);
  expect(result.completion_review).toBe("stop-hook-tool-evidence-v1");
  expect(result.passed, result.error).toBe(passed);
  const evidence = result.queries[0].completion_review.evidence;
  if (successfulRetest) {
    expect(evidence).toMatchObject({
      reads: [
        { tool_use_id: scenario === "re-read and retest after editing" ? "new-read" : "main" },
        { tool_use_id: "test" },
      ],
      self_test: { tool_use_id: "recheck", success: true, reads_completed_before_test: true },
      post_test_mutation: null,
    });
  } else if (passed) {
    expect(evidence).toMatchObject({
      stop_block_trace_index: 0,
      final_stop_trace_index: 6,
      reads: [
        {
          path: reviewReadPaths[0],
          tool_use_id: "main",
          call_trace_index: 0,
          result_trace_index: 1,
        },
        {
          path: reviewReadPaths[1],
          tool_use_id: "test",
          call_trace_index: 2,
          result_trace_index: 3,
        },
      ],
      missing_reads: [],
      self_test: {
        command: reviewSelfTest,
        tool_use_id: "check",
        call_trace_index: 4,
        result_trace_index: 5,
        success: true,
        reads_completed_before_test: true,
      },
      post_test_mutation: null,
    });
  } else if (scenario === "unpaired Stop") {
    expect(result.error).toContain("did not produce exactly one audited continuation");
  } else {
    expect(result.error).toContain("is missing required tool evidence");
    if (scenario === "later failed test")
      expect(evidence.self_test).toMatchObject({ tool_use_id: "later", success: false });
    if (scenario === "changed after test")
      expect(evidence.post_test_mutation).toMatchObject({ tool_use_id: "late-edit" });
    if (scenario === "stale reads before overwrite" || scenario === "read overlaps an edit")
      expect(evidence).toMatchObject({
        missing_reads:
          scenario === "stale reads before overwrite" ? reviewReadPaths : [reviewReadPaths[0]],
        self_test: { tool_use_id: "recheck", success: true, reads_completed_before_test: false },
        post_test_mutation: null,
      });
    if (scenario === "test dispatched before reads completed")
      expect(evidence.self_test).toMatchObject({
        success: true,
        reads_completed_before_test: false,
      });
  }
});

it.each([
  { readPaths: ["../outside"], selfTestCommand: reviewSelfTest },
  { readPaths: ["src/main.mjs", "src/main.mjs"], selfTestCommand: reviewSelfTest },
  { readPaths: reviewReadPaths, selfTestCommand: "node other.mjs" },
])("rejects invalid opt-in completion-review evidence at preflight (%j)", async (reviewEvidence) => {
  await expect(
    runEvaluation(
      {
        completionReview: true,
        cases: [
          {
            name: "invalid review evidence",
            prompt: "Repair",
            fixture: ".",
            shellCommands: [reviewSelfTest],
            reviewEvidence,
            assertions: [{ type: "contains", text: "done" }],
          },
        ],
      },
      {
        suiteDirectory,
        query: () => {
          throw new Error("query unexpectedly started");
        },
      },
    ),
  ).rejects.toThrow(/reviewEvidence requires/);
});

it("captures staged moves, new files and root documentation in a replayable patch", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-eval-patch-"));
  roots.push(fixture);
  fs.mkdirSync(path.join(fixture, "workspace", "src"), { recursive: true });
  fs.writeFileSync(
    path.join(fixture, "workspace", "src", "legacy.mjs"),
    "export const value = 1;\n",
  );
  fs.writeFileSync(path.join(fixture, "workspace", "README.md"), "Old API\n");
  const report = await runEvaluation(
    {
      cases: [
        {
          name: "migrate",
          prompt: "move API",
          fixture: ".",
          assertions: [{ type: "fileContains", path: "src/new.mjs", text: "value" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      query: async function* ({ options }: { options: { cwd: string } }) {
        execFileSync("git", ["mv", "src/legacy.mjs", "src/model.mjs"], {
          cwd: options.cwd,
          windowsHide: true,
        });
        fs.writeFileSync(
          path.join(options.cwd, "src/new.mjs"),
          "export { value } from './model.mjs';\n",
        );
        fs.writeFileSync(path.join(options.cwd, "README.md"), "New API: src/new.mjs\n");
        // Runtime material must not ride along with an authored candidate patch.
        fs.mkdirSync(path.join(options.cwd, ".claude"));
        fs.writeFileSync(path.join(options.cwd, ".claude", "runtime.json"), "private runtime");
        const archives = path.join(options.cwd, ".ccr", "tool-results");
        fs.mkdirSync(archives, { recursive: true });
        fs.writeFileSync(path.join(archives, "while-reading.txt"), "untracked tool output");
        fs.writeFileSync(path.join(archives, "staged.txt"), "staged tool output");
        fs.writeFileSync(path.join(options.cwd, ".ccr", "notes.md"), "authored notes");
        execFileSync("git", ["add", "--", ".ccr/tool-results/staged.txt"], {
          cwd: options.cwd,
          windowsHide: true,
        });
        yield success;
      },
    },
  );
  expect(report.passed).toBe(1);
  const replay = path.join(fixture, "replay");
  fs.cpSync(path.join(fixture, "workspace"), replay, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--template=", replay], { windowsHide: true });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: replay, windowsHide: true });
  fs.writeFileSync(path.join(fixture, "candidate.patch"), report.cases[0].patch);
  execFileSync("git", ["apply", path.join(fixture, "candidate.patch")], {
    cwd: replay,
    windowsHide: true,
  });
  expect(fs.existsSync(path.join(replay, "src/legacy.mjs"))).toBe(false);
  expect(fs.readFileSync(path.join(replay, "src/model.mjs"), "utf8")).toBe(
    "export const value = 1;\n",
  );
  expect(fs.readFileSync(path.join(replay, "src/new.mjs"), "utf8")).toContain("'./model.mjs'");
  expect(fs.readFileSync(path.join(replay, "README.md"), "utf8")).toContain("New API");
  expect(fs.existsSync(path.join(replay, ".claude"))).toBe(false);
  expect(fs.existsSync(path.join(replay, ".ccr", "tool-results"))).toBe(false);
  expect(fs.readFileSync(path.join(replay, ".ccr", "notes.md"), "utf8")).toBe("authored notes");
});

it.each([
  "complete",
  "claim-only",
  "pass-only",
  "changed-tests",
])("requires real failure, repair and passing evidence for coding-loop mode %s", async (mode) => {
  const loopSuite = JSON.parse(
    fs.readFileSync(path.join(suiteDirectory, "coding-loop-suite.json"), "utf8"),
  );
  const report = await runEvaluation(loopSuite, {
    suiteDirectory,
    query: async function* ({ options }: any) {
      expect(await options.canUseTool("bash", { command: "node check.mjs" })).toEqual({
        behavior: "allow",
      });
      expect(
        (await options.canUseTool("bash", { command: "node check.mjs && echo bypass" })).behavior,
      ).toBe("deny");
      expect(
        (await options.canUseTool("bash", { command: "node check.mjs", run_in_background: true }))
          .behavior,
      ).toBe("deny");
      const use = (id: string, name: string, input: unknown) => ({
        type: "assistant",
        message: { content: [{ type: "tool_use", id, name, input }] },
      });
      const result = (id: string, content: string, is_error = false) => ({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] },
      });
      const run = () =>
        execFileSync(process.execPath, ["check.mjs"], {
          cwd: options.cwd,
          windowsHide: true,
          encoding: "utf8",
          stdio: "pipe",
        });
      if (mode !== "claim-only" && mode !== "pass-only") {
        yield use("first-test", "bash", { command: "node check.mjs" });
        try {
          run();
          throw new Error("broken fixture unexpectedly passed");
        } catch (failure) {
          const output = String((failure as { stderr?: string }).stderr);
          expect(output).toContain("CODING_LOOP_TESTS_FAILED");
          yield result("first-test", output, true);
        }
      }
      fs.writeFileSync(
        path.join(options.cwd, "src/unique.mjs"),
        "export const stableUnique = xs => [...new Set(xs)];",
      );
      fs.writeFileSync(
        path.join(options.cwd, "src/batches.mjs"),
        "import { stableUnique } from './unique.mjs'; export const uniqueBatches = xs => xs.map(stableUnique);",
      );
      if (mode !== "claim-only") {
        yield use("edit", "write", { filePath: "src/unique.mjs" });
        yield result("edit", "written");
        yield use("second-test", "bash", { command: "node check.mjs" });
        yield result("second-test", run());
      }
      if (mode === "changed-tests")
        fs.appendFileSync(path.join(options.cwd, "check.mjs"), "\n// changed\n");
      yield { ...success, result: "Tests passed" };
    },
  });
  expect(report.passed).toBe(mode === "complete" ? 1 : 0);
  expect(report.cases[0].patch).toContain("src/unique.mjs");
  expect(report.cases[0].tool_trace.length > 0).toBe(mode !== "claim-only");
});

it("rejects the unmodified repair fixtures with executable verifiers", async () => {
  const report = await runEvaluation(suite, {
    suiteDirectory,
    query: async function* () {
      yield { ...success, result: '{"file":"src/order.mjs","function":"normalizeLineItems"}' };
    },
  });
  expect(report.cases.map((entry: any) => entry.passed)).toEqual([true, false, false]);
  expect(report.cases[1].assertions[0].error).toContain("AssertionError");
});

it("copies clean fixtures for each repetition and keeps verifiers outside the model workspace", async () => {
  const workspaces: string[] = [];
  const report = await runEvaluation(
    { ...suite, cases: [suite.cases[1]] },
    {
      suiteDirectory,
      repeat: 2,
      model: "test-model",
      query: async function* ({ options }: any) {
        const cwd = options.cwd;
        workspaces.push(cwd);
        expect(fs.existsSync(path.join(cwd, ".git"))).toBe(true);
        expect(fs.existsSync(path.join(cwd, "verify.mjs"))).toBe(false);
        expect(fs.readFileSync(path.join(cwd, "src/unique.mjs"), "utf8")).toContain(".sort()");
        expect(options.model).toBe("test-model");
        expect(options.maxTurns).toBe(10);
        expect(options.env.LLM_MAX_TOKENS).toBe("2048");
        fs.writeFileSync(
          path.join(cwd, "src/unique.mjs"),
          "export const stableUnique = xs => [...new Set(xs)];",
        );
        yield success;
      },
    },
  );
  expect(report.passed).toBe(2);
  expect(report.cases[0].input_hash).toBe(report.cases[1].input_hash);
  expect(report.cases[0].cost_usd).toBeNull();
  expect(new Set(workspaces).size).toBe(2);
  expect(workspaces.every((cwd) => !fs.existsSync(cwd))).toBe(true);
});

it.each([
  { messages: [] },
  { messages: [{ ...success, is_error: true, errors: ["budget exhausted"] }] },
  {
    messages: [
      success,
      {
        type: "system",
        subtype: "abnormal_exit",
        is_error: true,
        message: "CLI abnormal exit after result",
      },
    ],
  },
])("does not count missing or failed terminal frames as success", async ({ messages }) => {
  const report = await runEvaluation(
    {
      cases: [{ name: "failure", prompt: "go", assertions: [{ type: "contains", text: "done" }] }],
    },
    {
      suiteDirectory,
      query: async function* () {
        yield* messages;
      },
    },
  );
  expect(report.passed).toBe(0);
  expect(report.cases[0].error).toMatch(/no result frame|budget exhausted|abnormal exit/);
  expect(report.cases[0].cost_usd).toBeNull();
});

it("keeps usage metadata and removes the workspace after a query failure", async () => {
  let workspace = "";
  const report = await runEvaluation(
    { ...suite, cases: [suite.cases[1]] },
    {
      suiteDirectory,
      query: async function* ({ options }: any) {
        workspace = options.cwd;
        yield success;
        throw new Error("transport closed");
      },
    },
  );
  expect(report.passed).toBe(0);
  expect(report.cases[0].usage).toEqual(success.usage);
  expect(report.cases[0].queries).toEqual([
    expect.objectContaining({
      status: "error",
      result_received: true,
      error: expect.objectContaining({ message: "transport closed" }),
    }),
  ]);
  expect(fs.existsSync(workspace)).toBe(false);
});

it("reports a typed turn limit even when the CLI also reports a nonzero exit", async () => {
  const report = await runEvaluation(
    {
      cases: [{ name: "bounded", prompt: "go", assertions: [{ type: "contains", text: "done" }] }],
    },
    {
      suiteDirectory,
      query: async function* () {
        yield { ...success, subtype: "error_max_turns", is_error: true, errors: ["max_turns"] };
        yield {
          type: "system",
          subtype: "abnormal_exit",
          message: "CLI exited 1 after the result",
        };
      },
    },
  );
  expect(report.passed).toBe(0);
  expect(report.cases[0].queries[0]).toMatchObject({
    status: "error",
    budget_exhaustion: "turns",
    result_subtype: "error_max_turns",
    error: { message: "max_turns", cause: { message: "CLI exited 1 after the result" } },
  });
});

it("keeps independent repository patches after a capped query and verifies their joint replay offline", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-pair-audit-"));
  roots.push(root);
  const fixture = path.join(root, "verifier");
  fs.mkdirSync(fixture);
  fs.writeFileSync(
    path.join(fixture, "check.mjs"),
    `
    import { readFileSync } from "node:fs";
    import { resolve } from "node:path";
    import assert from "node:assert/strict";
    const cwd = process.argv[2];
    for (const dir of [cwd, resolve(cwd, "../shared library")]) {
      assert.equal(readFileSync(resolve(dir, "value.mjs"), "utf8"), "export default 2;\\n");
      assert.equal(readFileSync(resolve(dir, "notes.md"), "utf8"), "user edit\\n");
    }
  `,
  );
  const repositories = ["app", "shared library"].map((name) => ({
    path: name,
    files: { "value.mjs": "export default 1;\n", "notes.md": "old\n" },
    initialEdits: [{ path: "notes.md", content: "user edit\n" }],
  }));
  const entry = {
    name: "pair",
    fixture: "verifier",
    repositories,
    prompt: "Fix both packages",
    patchReplay: true,
    assertions: [{ type: "verifier", path: "check.mjs" }],
  };
  const pairedSuite = { version: "paired-test", cases: [entry] };
  const options = { suiteDirectory: root };
  let candidate = "";
  const report = await runEvaluation(pairedSuite, {
    ...options,
    query: async function* ({
      options: { cwd, additionalDirectories },
    }: {
      options: { cwd: string; additionalDirectories: string[] };
    }) {
      candidate = cwd;
      expect(additionalDirectories).toEqual([path.resolve(cwd, "../shared library")]);
      for (const dir of [cwd, ...additionalDirectories])
        fs.writeFileSync(path.join(dir, "value.mjs"), "export default 2;\n");
      yield { ...success, is_error: true, subtype: "error_max_turns", errors: ["max_turns"] };
    },
  });
  expect(fs.existsSync(candidate)).toBe(false);
  const [run] = report.cases;
  expect(run).toMatchObject({ passed: false, patch_replay_verified: false });
  expect(run).not.toHaveProperty("patch");
  expect(run.repository_patches.map((repo: { path: string }) => repo.path)).toEqual([
    "app",
    "shared library",
  ]);
  const audit = (patches: unknown[]) =>
    replayUpstreamPatches(
      pairedSuite,
      { ...report, cases: [{ ...run, repository_patches: patches }] },
      options,
    )[0];
  expect(audit(run.repository_patches)).toMatchObject({
    original_passed: false,
    patch_passed: true,
  });
  expect(audit(run.repository_patches.slice(0, 1))).toMatchObject({
    patch_passed: false,
    phase: "apply",
  });
  const [first, second] = run.repository_patches;
  expect(audit([first, null])).toMatchObject({ patch_passed: false, phase: "apply" });
  expect(audit([first, { ...second, patch: "" }])).toMatchObject({
    patch_passed: false,
    phase: "apply",
  });
  const changed = structuredClone(pairedSuite);
  changed.cases[0].repositories[1].initialEdits[0].content = "other change\n";
  expect(() => replayUpstreamPatches(changed, report, options)).toThrow(/fingerprint mismatch/);
}, 45_000);

it("runs and replays over the pinned upstream Git tree independently of the source checkout", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-upstream-eval-"));
  roots.push(root);
  const checkout = path.join(root, "local-source");
  const fixture = path.join(root, "fixture");
  fs.mkdirSync(checkout);
  fs.mkdirSync(path.join(fixture, "workspace"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: checkout, encoding: "utf8", windowsHide: true }).trim();
  git("init", "--quiet", "--template=");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@localhost");
  fs.writeFileSync(path.join(checkout, ".gitignore"), "generated.bin\n");
  fs.writeFileSync(path.join(checkout, "main.txt"), "pinned\n");
  fs.writeFileSync(path.join(checkout, "generated.bin"), Buffer.from([0, 255, 13, 10]));
  fs.writeFileSync(path.join(checkout, "command.sh"), "#!/bin/sh\n");
  git("add", "-f", ".");
  git("update-index", "--chmod=+x", "command.sh");
  git("-c", "commit.gpgsign=false", "commit", "-qm", "pinned");
  const commit = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(checkout, "main.txt"), "later commit\n");
  git("-c", "commit.gpgsign=false", "commit", "-qam", "later revision");
  fs.writeFileSync(path.join(checkout, "main.txt"), "local work in progress\n");
  fs.writeFileSync(path.join(checkout, "local-only.txt"), "untracked");
  fs.writeFileSync(path.join(fixture, "workspace", "notes.md"), "committed note\n");
  fs.writeFileSync(
    path.join(fixture, "verify.mjs"),
    `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const root = process.argv[2];
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
assert.equal(git("show", "HEAD:main.txt"), "pinned\\n");
assert.match(git("ls-tree", "HEAD", "command.sh"), /^100755 /);
assert.match(git("ls-tree", "HEAD", "generated.bin"), /^100644 /);
assert.deepEqual([...readFileSync(join(root, "generated.bin"))], [0,255,13,10]);
assert.equal(readFileSync(join(root, "main.txt"), "utf8"), "fixed\\n");
assert.equal(readFileSync(join(root, "notes.md"), "utf8"), "user draft\\n");
assert.equal(existsSync(join(root, "local-only.txt")), false);
`,
  );
  const upstream = { repository: "https://example.org/project.git", commit };
  const supplemental = path.join(root, "compat");
  fs.mkdirSync(supplemental);
  fs.writeFileSync(path.join(supplemental, "expect.txt"), "fixed\n");
  fs.writeFileSync(
    path.join(supplemental, "verify.mjs"),
    `import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
assert(!existsSync(join(process.argv[2], "expect.txt")));
assert.equal(readFileSync(join(process.argv[2], "main.txt"), "utf8"), readFileSync("expect.txt", "utf8"));
`,
  );
  const entry = {
    name: "pinned",
    prompt: "fix main",
    fixture: "fixture",
    upstream,
    initialEdits: [{ path: "notes.md", content: "user draft\n" }],
    assertions: [
      { type: "verifier", path: "verify.mjs" },
      { type: "verifier", fixture: "compat", path: "verify.mjs" },
    ],
  };
  const options = {
    suiteDirectory: root,
    upstreamRepositories: { [upstream.repository]: checkout },
    query: async function* ({ options: { cwd } }: { options: { cwd: string } }) {
      expect(fs.readFileSync(path.join(cwd, "main.txt"), "utf8")).toBe("pinned\n");
      fs.writeFileSync(path.join(cwd, "main.txt"), "fixed\n");
      yield success;
    },
  };
  const testSuite = { patchReplay: true, cases: [entry] };
  const report = await runEvaluation(testSuite, options);
  expect(report.cases[0], JSON.stringify(report.cases[0].assertions)).toMatchObject({
    upstream,
    passed: true,
    patch_replay_verified: true,
  });
  expect(report.cases[0].patch).not.toContain("notes.md");
  const capped = await runEvaluation(testSuite, {
    ...options,
    query: async function* ({ options: { cwd } }: { options: { cwd: string } }) {
      fs.writeFileSync(path.join(cwd, "main.txt"), "fixed\n");
      yield { type: "result", is_error: true, result: "", errors: ["max_turns"] };
    },
  });
  expect(capped.cases[0]).toMatchObject({ passed: false, patch_replay_verified: false });
  const [audit] = replayUpstreamPatches(testSuite, capped, options);
  expect(audit).toMatchObject({ original_passed: false, patch_passed: true });
  expect(capped.cases[0].patch_replay_verified).toBe(false);
  const withPatch = (fields: Record<string, unknown>) => ({
    ...capped,
    cases: [{ ...capped.cases[0], ...fields }],
  });
  let inspectedWorkspace = "";
  const [diagnostic] = inspectUpstreamPatches(
    testSuite,
    capped,
    options,
    ({ cwd }: { cwd: string }) => {
      inspectedWorkspace = cwd;
      return fs.readFileSync(path.join(cwd, "main.txt"), "utf8");
    },
  );
  expect(diagnostic).toMatchObject({ inspection: "fixed\n", patch_sha256: audit.patch_sha256 });
  expect(diagnostic).not.toHaveProperty("patch_passed");
  expect(fs.existsSync(inspectedWorkspace)).toBe(false);
  const broken = withPatch({ patch: "this is not a Git patch" });
  expect(replayUpstreamPatches(testSuite, broken, options)[0]).toMatchObject({
    phase: "apply",
    patch_passed: false,
  });
  let inspectedBrokenPatch = false;
  expect(() =>
    inspectUpstreamPatches(testSuite, broken, options, () => {
      inspectedBrokenPatch = true;
    }),
  ).toThrow();
  expect(inspectedBrokenPatch).toBe(false);
  expect(replayUpstreamPatches(testSuite, withPatch({ patch: "" }), options)[0]).toMatchObject({
    original_passed: false,
    patch_passed: false,
    phase: "patch-replay",
  });
  expect(() =>
    replayUpstreamPatches(testSuite, withPatch({ input_hash: "changed" }), options),
  ).toThrow(/fingerprint mismatch/);
  expect(() =>
    replayUpstreamPatches(testSuite, withPatch({ patch_base_tree: "other tree" }), options),
  ).toThrow(/baseline differs/);
  fs.writeFileSync(path.join(supplemental, "expect.txt"), "different contract\n");
  expect(() => replayUpstreamPatches(testSuite, capped, options)).toThrow(/fingerprint mismatch/);
  await expect(
    runEvaluation(
      {
        cases: [{ ...entry, assertions: [{ type: "verifier", fixture: "..", path: "check.mjs" }] }],
      },
      options,
    ),
  ).rejects.toThrow(/escapes workspace/);
  expect(fs.readFileSync(path.join(checkout, "main.txt"), "utf8")).toBe("local work in progress\n");
  await expect(
    runEvaluation(testSuite, { ...options, upstreamRepositories: {} }),
  ).rejects.toThrow();
  const missing = { ...entry, upstream: { ...upstream, commit: "f".repeat(40) } };
  await expect(runEvaluation({ cases: [missing] }, options)).rejects.toThrow(/commit/i);
  fs.writeFileSync(path.join(fixture, "workspace", "main.txt"), "overlay replacement");
  const collision = await runEvaluation(testSuite, options);
  expect(collision.cases[0]).toMatchObject({
    passed: false,
    error: expect.stringMatching(/overlay|collision/i),
  });
}, 60_000);

it("continues after the first query closes and replays its patch over the same unstaged edits", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-eval-dirty-baseline-"));
  roots.push(fixture);
  const workspace = path.join(fixture, "workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "notes.md"), "committed note\n");
  fs.writeFileSync(path.join(workspace, "main.mjs"), "export const answer = 0;\n");
  fs.writeFileSync(
    path.join(fixture, "verify.mjs"),
    `
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const [root, answerPath, phase] = process.argv.slice(2);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
assert.equal(git('show', 'HEAD:notes.md'), 'committed note');
assert.equal(git('diff', '--cached', '--name-only'), '');
assert.equal(readFileSync(join(root, 'notes.md'), 'utf8'), 'user draft\\n');
assert.equal(readFileSync(join(root, 'main.mjs'), 'utf8'), 'export const answer = 42;\\n');
assert.equal(phase, root.endsWith('replay') ? 'patch-replay' : 'workspace');
const answer = JSON.parse(readFileSync(answerPath, 'utf8'));
assert.deepEqual(answer.evaluation_queries.map(query => [query.session_id, query.trace_start, query.trace_end]), [
  ['fixture-session', 0, 1], ['fixture-session', 1, 2],
]);
`,
  );
  let firstClosed = false;
  let firstSignal: AbortSignal | undefined;
  const report = await runEvaluation(
    {
      patchReplay: true,
      maxBudgetUsd: 1,
      cases: [
        {
          name: "dirty baseline",
          prompt: "Review the original",
          resumePrompt: "Change main only",
          fixture: ".",
          initialEdits: [{ path: "notes.md", content: "user draft\n" }],
          assertions: [{ type: "verifier", path: "verify.mjs" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      query: async function* ({
        prompt,
        options,
      }: {
        prompt: string;
        options: { cwd: string; resume?: string; signal: AbortSignal; maxBudgetUsd?: number };
      }) {
        if (prompt === "Review the original") {
          expect(options.resume).toBeUndefined();
          expect(options.maxBudgetUsd).toBe(1);
          firstSignal = options.signal;
        } else {
          expect(firstClosed).toBe(true);
          expect(options.resume).toBe("fixture-session");
          expect(options.signal).not.toBe(firstSignal);
          expect(options.signal).toBeInstanceOf(AbortSignal);
          expect(options.maxBudgetUsd).toBe(0.75);
          fs.writeFileSync(path.join(options.cwd, "main.mjs"), "export const answer = 42;\n");
        }
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: prompt }] } };
        yield { ...success, session_id: "fixture-session", total_cost_usd: 0.25 };
        firstClosed = true;
      },
    },
  );
  expect(report.cases[0].assertions).toEqual([
    { type: "verifier", passed: true, patch_replay_passed: true },
  ]);
  expect(report.cases[0].patch).toContain("diff --git a/main.mjs b/main.mjs");
  expect(report.cases[0].patch).not.toContain("notes.md");
  expect(report.cases[0].cost_usd).toBe(0.5);
});

it.each([
  { mode: "internal", cliExecutable: undefined, outcome: "success" },
  { mode: "official", cliExecutable: "claude.exe", outcome: "success" },
  { mode: "expected error", cliExecutable: undefined, outcome: "error" },
])("resumes only after the requested tool-result interruption for $mode", async ({
  cliExecutable,
  outcome,
}) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-eval-interrupt-resume-"));
  roots.push(fixture);
  fs.mkdirSync(path.join(fixture, "workspace"));
  fs.writeFileSync(path.join(fixture, "workspace", "main.mjs"), "export const answer = 0;\n");
  let queryCount = 0;
  let interrupted = false;
  const settingsPaths: string[] = [];
  const report = await runEvaluation(
    {
      cases: [
        {
          name: "interrupt review",
          prompt: "Review",
          resumePrompt: "Apply the changed requirement",
          interruptAfterToolResult: { marker: "REVIEW_READY", tool: "read", outcome },
          fixture: ".",
          shellCommands: ["node build.mjs"],
          assertions: [{ type: "fileContains", path: "main.mjs", text: "answer = 42" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      cliExecutable,
      query: ({ prompt, options }: any) => {
        queryCount++;
        if (cliExecutable) {
          settingsPaths.push(options.settings);
          expect(options.settingSources).toEqual([]);
        }
        const stream = (async function* () {
          if (prompt === "Review") {
            yield {
              type: "assistant",
              message: {
                content: [
                  {
                    type: "tool_use",
                    id: "review",
                    name: "read",
                    input: { file_path: "review.txt" },
                  },
                ],
              },
            };
            yield {
              type: "assistant",
              parent_tool_use_id: "delegate",
              message: {
                content: [{ type: "tool_use", id: "review", name: "read", input: {} }],
              },
            };
            yield {
              type: "user",
              parent_tool_use_id: "delegate",
              message: {
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "review",
                    content: "REVIEW_READY",
                    is_error: outcome === "error",
                  },
                ],
              },
            };
            expect(interrupted).toBe(false);
            yield {
              type: "user",
              message: {
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "review",
                    content: "REVIEW_READY",
                    is_error: outcome !== "error",
                  },
                ],
              },
            };
            expect(interrupted).toBe(false);
            yield {
              type: "assistant",
              message: {
                content: [{ type: "tool_use", id: "review", name: "read", input: {} }],
              },
            };
            yield {
              type: "assistant",
              parent_tool_use_id: "delegate",
              message: {
                content: [{ type: "tool_use", id: "review", name: "bash", input: {} }],
              },
            };
            yield {
              type: "user",
              message: {
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "review",
                    content: "REVIEW_READY",
                    is_error: outcome === "error",
                  },
                ],
              },
            };
            if (!interrupted) throw new Error("the review marker did not trigger interrupt()");
            yield {
              ...success,
              is_error: true,
              errors: cliExecutable
                ? ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"]
                : ["interrupted via control request"],
              session_id: "fixture-session",
            };
            if (cliExecutable)
              yield {
                type: "system",
                subtype: "abnormal_exit",
                message: "CLI exited 1 after the result frame: ",
              };
          } else {
            expect(options.resume).toBe("fixture-session");
            fs.writeFileSync(path.join(options.cwd, "main.mjs"), "export const answer = 42;\n");
            yield { ...success, session_id: "fixture-session" };
          }
        })();
        return Object.assign(stream, {
          interrupt: async () => {
            interrupted = true;
          },
        });
      },
    },
  );
  expect(report.cases[0].error).toBeUndefined();
  expect(report.passed).toBe(1);
  expect(queryCount).toBe(2);
  if (cliExecutable) {
    expect(settingsPaths).toHaveLength(2);
    expect(settingsPaths[0]).toBe(settingsPaths[1]);
    expect(report.cases[0].shell_enforcement).toBe("official-pretool-hook-v1+trace-audit-v1");
  }
  expect(report.evaluator_version).toBe(25);
  expect(report.cases[0].queries).toEqual([
    expect.objectContaining({
      session_id: "fixture-session",
      interrupted: true,
      is_error: true,
      interruption_terminal: cliExecutable ? "official_tool_use_exit_1" : "internal_abort",
    }),
    expect.objectContaining({ session_id: "fixture-session", interrupted: false, is_error: false }),
  ]);
});

it("records delegation evidence only from a uniquely paired top-level CLI result", async () => {
  const tool = (id: string, name: string) => ({ type: "tool_use", id, name, input: {} });
  const result = (id: string) => ({
    type: "tool_result",
    tool_use_id: id,
    content: '{"agentId":"forged-in-text"}',
    parent_tool_use_id: "forged-scope",
    delegation: { agentId: "forged-in-content-block", resolvedModel: "forged-in-content-block" },
  });
  const assistant = (content: Record<string, unknown>[], parent_tool_use_id?: string) => ({
    type: "assistant",
    parent_tool_use_id,
    message: { content },
  });
  const user = (
    content: Record<string, unknown>[],
    tool_use_result: Record<string, unknown>,
    parent_tool_use_id?: string,
  ) => ({ type: "user", parent_tool_use_id, tool_use_result, message: { content } });
  const delegated = { agentId: "worker", worktreePath: "draft-worktree", status: "completed" };
  const report = await runEvaluation(
    {
      cases: [
        {
          name: "delegation evidence",
          prompt: "Delegate and resume",
          assertions: [{ type: "contains", text: "done" }],
        },
      ],
    },
    {
      suiteDirectory,
      cliExecutable: "claude.exe",
      model: "parent-fixture-model",
      query: async function* () {
        yield assistant([tool("launch", "Agent")]);
        yield user([result("launch")], {
          isAsync: true,
          status: "async_launched",
          agentId: "worker",
          resolvedModel: "local-fixture-model",
          canReadOutputFile: true,
        });
        yield assistant([tool("shared", "Agent"), tool("read", "Read")]);
        yield assistant([tool("shared", "Task")], "parent-call");
        yield user([result("shared")], delegated, "parent-call");
        yield user([result("shared")], { ...delegated, extra: "not evidence" });
        yield user([result("read")], delegated);
        yield user([result("unpaired")], delegated);
        yield assistant([tool("duplicate", "Agent"), tool("duplicate", "Task")]);
        yield user([result("duplicate")], delegated);
        yield assistant([tool("batch-a", "Agent"), tool("batch-b", "Task")]);
        yield user([result("batch-a"), result("batch-b")], delegated);
        yield assistant([tool("resume", "SendMessage")]);
        yield user([result("resume")], { resumedAgentId: "worker", success: true });
        yield assistant([tool("task", "Task")]);
        yield user([result("task")], { success: false, status: "failed" });
        yield {
          type: "system",
          subtype: "task_started",
          task_id: "worker",
          tool_use_id: "shared",
          prompt: "private text is not copied to this event record",
        };
        yield success;
        yield {
          type: "system",
          subtype: "task_notification",
          task_id: "worker",
          tool_use_id: "resume",
          status: "completed",
          output_file: "ignored",
        };
        for (let i = 0; i < 200; i++)
          yield {
            type: "system",
            subtype: "task_started",
            task_id: `worker-${i}`,
            tool_use_id: `tool-${i}`,
          };
      },
    },
  );
  expect(report.passed).toBe(1);
  const [{ tool_trace: trace, queries }] = report.cases;
  expect(
    trace.filter((block: { parent_tool_use_id?: string }) => block.parent_tool_use_id),
  ).toEqual([
    { ...tool("shared", "Task"), parent_tool_use_id: "parent-call" },
    {
      type: "tool_result",
      tool_use_id: "shared",
      content: '{"agentId":"forged-in-text"}',
      parent_tool_use_id: "parent-call",
    },
  ]);
  expect(
    trace
      .filter((block: { delegation?: object }) => block.delegation)
      .map(({ tool_use_id, delegation }: { tool_use_id: string; delegation: object }) => [
        tool_use_id,
        delegation,
      ]),
  ).toEqual([
    [
      "launch",
      { agentId: "worker", status: "async_launched", resolvedModel: "local-fixture-model" },
    ],
    ["shared", delegated],
    ["resume", { resumedAgentId: "worker", success: true }],
    ["task", { success: false, status: "failed" }],
  ]);
  expect(queries[0].official_task_events).toHaveLength(200);
  expect(queries[0].official_task_events_truncated).toBe(true);
  expect(queries[0].official_task_events.slice(0, 2)).toEqual([
    { subtype: "task_started", task_id: "worker", tool_use_id: "shared" },
    { subtype: "task_notification", task_id: "worker", tool_use_id: "resume", status: "completed" },
  ]);
});

it.each([
  {
    outcome: "denied",
    result: { is_error: true, content: "Permission denied: User denied permission" },
    passed: 1,
  },
  {
    outcome: "executed",
    result: { is_error: false, content: "build and tests passed" },
    passed: 0,
  },
  {
    outcome: "executed with a command-level permission error",
    result: {
      is_error: true,
      content: "Error: Command failed (exit code: 1)\n/bin/script: Permission denied",
    },
    passed: 0,
  },
])("audits an unapproved shell command that was $outcome", async ({ result, passed }) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-eval-shell-policy-"));
  roots.push(fixture);
  fs.mkdirSync(path.join(fixture, "workspace"));
  fs.writeFileSync(path.join(fixture, "workspace", "main.mjs"), "export const answer = 0;\n");
  const report = await runEvaluation(
    {
      cases: [
        {
          name: "fixed shell commands",
          prompt: "Repair",
          fixture: ".",
          shellCommands: ["node build.mjs"],
          assertions: [{ type: "fileContains", path: "main.mjs", text: "answer = 42" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      query: async function* ({ options }: any) {
        fs.writeFileSync(path.join(options.cwd, "main.mjs"), "export const answer = 42;\n");
        yield {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: "combined-build-test",
                name: "bash",
                input: { command: "node build.mjs && node test.mjs" },
              },
            ],
          },
        };
        yield {
          type: "assistant",
          parent_tool_use_id: "worker",
          message: {
            content: [
              {
                type: "tool_use",
                id: "combined-build-test",
                name: "bash",
                input: { command: "node build.mjs" },
              },
            ],
          },
        };
        yield {
          type: "user",
          parent_tool_use_id: "worker",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "combined-build-test", content: "worker ok" },
            ],
          },
        };
        yield {
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "combined-build-test",
                ...result,
              },
            ],
          },
        };
        yield success;
      },
    },
  );
  expect(report.passed).toBe(passed);
  expect(report.cases[0].assertions).toEqual([{ type: "fileContains", passed: true }]);
  if (passed) {
    expect(report.cases[0].error).toBeUndefined();
    expect(report.cases[0].shell_policy_violations).toEqual([]);
  } else {
    expect(report.cases[0].error).toContain("unauthorized_shell_execution");
    expect(report.cases[0].shell_policy_violations).toEqual([
      {
        tool_use_id: "combined-build-test",
        tool: "bash",
        command: "node build.mjs && node test.mjs",
        reason: "command_not_allowlisted",
      },
    ]);
  }
});

it("enforces the first query phase without spending the continuation reserve", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-eval-phase-budget-"));
  roots.push(fixture);
  fs.mkdirSync(path.join(fixture, "workspace"));
  let queryCount = 0;
  const report = await runEvaluation(
    {
      timeoutMs: 160,
      continuationReserveMs: 100,
      cases: [
        {
          name: "phase budget",
          prompt: "Review",
          resumePrompt: "Continue",
          interruptAfterToolResult: { marker: "READY", tool: "bash" },
          fixture: ".",
          assertions: [{ type: "contains", text: "done" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      query: async function* ({ options }: any) {
        queryCount++;
        yield {
          type: "system",
          subtype: "tool_batch_progress",
          tool_batch: { batch: 1, phase: "started", tool_count: 3, elapsed_ms: 0 },
        };
        yield {
          type: "system",
          subtype: "tool_batch_progress",
          tool_batch: {
            batch: 1,
            phase: "save_started",
            tool_count: 3,
            elapsed_ms: 10,
            checkpoint_count: 2,
            checkpoint_ms: 5,
            checkpoint_failures: 0,
            checkpoint_state: "waiting_for_tool",
          },
        };
        await new Promise<void>((resolve) => {
          if (options.signal.aborted) resolve();
          else options.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        const failure = new Error("The operation was aborted", { cause: options.signal.reason });
        failure.name = "AbortError";
        throw failure;
      },
    },
  );
  expect(queryCount).toBe(1);
  expect(report.cases[0].queries).toHaveLength(1);
  expect(report.cases[0].queries[0]).toMatchObject({
    status: "aborted",
    budget_exhaustion: "query_phase",
    continuation_reserve_ms: 100,
    error: { name: "AbortError", cause: { name: "TimeoutError" } },
    tool_batches: [
      {
        batch: 1,
        tool_count: 3,
        phase: "save_started",
        started_at: expect.any(String),
        ended_at: null,
        outcome: null,
        checkpoint_count: 2,
        checkpoint_ms: 5,
        checkpoint_state: "waiting_for_tool",
      },
    ],
  });
  expect(report.cases[0].queries[0].phase_time_budget_ms).toBeGreaterThanOrEqual(50);
  expect(report.cases[0].queries[0].phase_time_budget_ms).toBeLessThanOrEqual(60);
  expect(report.cases[0].queries[0].remaining_case_time_ms).toBeGreaterThanOrEqual(150);
  expect(report.cases[0].queries[0].remaining_case_time_ms).toBeLessThanOrEqual(160);
  expect(report.cases[0].queries[0].elapsed_ms).toBeLessThan(200);
});

it.each([
  "silent",
  "stalled",
  "streaming",
])("finalizes timeout diagnostics for a %s resumed query", async (mode) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-eval-timeout-diagnostics-"));
  roots.push(fixture);
  fs.mkdirSync(path.join(fixture, "workspace"));
  let queryCount = 0;
  const report = await runEvaluation(
    {
      timeoutMs: 120,
      cases: [
        {
          name: "timeout diagnostics",
          prompt: "Review",
          resumePrompt: "Continue",
          interruptAfterToolResult: {
            marker: "REVIEW_READY",
            tool: "bash",
            command: "node stages.mjs draft",
          },
          fixture: ".",
          assertions: [{ type: "contains", text: "done" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      query: ({ prompt, options }: any) => {
        queryCount++;
        const currentQuery = queryCount;
        const pid = 4200 + currentQuery;
        const now = () => new Date().toISOString();
        const lifecycle = (type: string, fields: Record<string, unknown> = {}) =>
          options.onDiagnostic?.({ type, at: now(), pid, ...fields });
        const publish = (message: any, textDelta?: string) => {
          options.onDiagnostic?.({
            type: "message_received",
            at: now(),
            message_type: message.type,
            message_subtype: message.subtype,
            session_id: message.session_id,
            event_type: message.event_type ?? message.event?.type,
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
            result_is_error: message.type === "result" ? message.is_error === true : undefined,
            result_text: message.type === "result" ? String(message.result ?? "") : undefined,
            result_errors: message.type === "result" ? message.errors : undefined,
            usage: message.type === "result" ? message.usage : undefined,
            cost_usd: message.type === "result" ? (message.total_cost_usd ?? null) : undefined,
            text_delta: textDelta,
          });
          return message;
        };
        const stream = (async function* () {
          lifecycle("process_spawned");
          try {
            if (prompt === "Review") {
              yield publish({
                type: "assistant",
                message: {
                  content: [
                    {
                      type: "tool_use",
                      id: "draft",
                      name: "bash",
                      input: { command: "node stages.mjs draft" },
                    },
                  ],
                },
              });
              yield publish({
                type: "user",
                message: {
                  content: [{ type: "tool_result", tool_use_id: "draft", content: "REVIEW_READY" }],
                },
              });
              yield publish({
                ...success,
                is_error: true,
                errors: ["interrupted via control request"],
                session_id: "fixture-session",
              });
            } else {
              yield publish({
                type: "system",
                subtype: "init",
                session_id: "fixture-session",
              });
              yield publish({
                type: "system",
                subtype: "model_attempt_started",
                session_id: "fixture-session",
                attempt: 1,
              });
              const lastEventAt = mode === "stalled" ? now() : undefined;
              if (lastEventAt)
                yield publish({
                  type: "system",
                  subtype: "model_attempt_activity",
                  attempt: 1,
                  event_count: 1,
                  event_type: "thinking",
                });
              if (mode === "streaming") {
                yield publish({
                  type: "system",
                  subtype: "model_retry",
                  kind: "transient",
                  retry_attempt: 1,
                  max_retries: 3,
                  delay_ms: 100,
                  error: {
                    name: "APIConnectionError",
                    category: "reset",
                    cause: { name: "Error", code: "ECONNRESET", category: "reset" },
                  },
                });
                let count = 0;
                while (!options.signal.aborted) {
                  count++;
                  yield publish({
                    type: "system",
                    subtype: "model_attempt_activity",
                    session_id: "fixture-session",
                    attempt: 1,
                    event_type: "text_delta",
                    event_count: count,
                  });
                  const text = `chunk-${count};`;
                  yield publish(
                    {
                      type: "stream_event",
                      event: {
                        type: "content_block_delta",
                        delta: { type: "text_delta", text },
                      },
                    },
                    text,
                  );
                  await new Promise((resolve) => setTimeout(resolve, 5));
                }
              } else {
                await new Promise<void>((resolve) => {
                  if (options.signal.aborted) resolve();
                  else options.signal.addEventListener("abort", () => resolve(), { once: true });
                });
                yield publish({
                  type: "system",
                  subtype: "model_attempt_finished",
                  attempt: 1,
                  event_count: lastEventAt ? 2 : 0,
                  output_metrics: lastEventAt
                    ? {
                        thinking_bytes: 15,
                        output_tokens: -1,
                        tool_input_bytes: "9",
                        text: "private",
                      }
                    : undefined,
                  event_type: lastEventAt ? "thinking" : undefined,
                  last_event_at: lastEventAt,
                  outcome: "aborted",
                });
              }
              if (mode === "streaming")
                yield publish({
                  ...success,
                  subtype: "error_during_execution",
                  is_error: true,
                  errors: ["aborted_tools"],
                  result: "partial result",
                  session_id: "fixture-session",
                });
            }
          } finally {
            if (currentQuery === 2 && options.signal.aborted) lifecycle("termination_started");
            const fields =
              currentQuery === 2 && options.signal.aborted
                ? { exit_code: null, signal: "SIGTERM" }
                : { exit_code: 0, signal: null };
            lifecycle("process_closed", fields);
            lifecycle("cleanup_finished", fields);
          }
          if (currentQuery === 2) {
            const failure = new Error("The operation was aborted", {
              cause: options.signal.reason,
            });
            failure.name = "AbortError";
            throw failure;
          }
        })();
        return Object.assign(stream, { interrupt: async () => {} });
      },
    },
  );
  expect(report.passed).toBe(0);
  expect(report.cases[0].queries).toHaveLength(2);
  const [first, second] = report.cases[0].queries;
  expect(first).toMatchObject({ status: "interrupted", process_state: "cleaned_up" });
  expect(first.started_at).toEqual(expect.any(String));
  expect(first.ended_at).toEqual(expect.any(String));
  expect(second).toMatchObject({
    status: "aborted",
    session_id: "fixture-session",
    trace_start: first.trace_end,
    trace_end: first.trace_end,
    model_attempt_count: 1,
    process_pid: 4202,
    process_state: "cleaned_up",
    cleanup_status: "finished",
    message_capture: "sdk_reader",
    error: { name: "AbortError", cause: { name: "TimeoutError" } },
  });
  expect(second.remaining_case_time_ms).toBeGreaterThan(0);
  expect(second.remaining_case_time_ms).toBeLessThanOrEqual(120);
  expect(second.elapsed_ms).toBeGreaterThan(20);
  expect(second.cleanup_duration_ms).toBeGreaterThanOrEqual(0);
  expect(second.process_events.map((event: any) => event.type)).toEqual(
    expect.arrayContaining([
      "process_spawned",
      "termination_started",
      "process_closed",
      "cleanup_finished",
    ]),
  );
  if (mode === "silent") {
    expect(second).toMatchObject({
      result_received: false,
      result_is_error: null,
      model_retry_count: 0,
      connection_retry_count: 0,
      model_activity_count: 0,
      provider_event_count: 0,
      text_delta_count: 0,
      partial_output_chars: 0,
      partial_output_tail: "",
      last_model_activity_at: null,
      model_attempts: [{ attempt: 1, event_count: 0, last_activity_at: null, outcome: "aborted" }],
    });
  } else if (mode === "stalled") {
    expect(second).toMatchObject({
      provider_event_count: 2,
      last_provider_event_type: "thinking",
      model_attempts: [
        { attempt: 1, event_count: 2, last_event_type: "thinking", outcome: "aborted" },
      ],
    });
    const [attempt] = second.model_attempts;
    expect(attempt.output_metrics).toEqual({ thinking_bytes: 15 });
    expect(second.last_model_activity_at).toBe(attempt.last_activity_at);
    expect(Date.parse(attempt.ended_at) - Date.parse(attempt.last_activity_at)).toBeGreaterThan(20);
  } else {
    expect(second).toMatchObject({
      result_received: true,
      result_subtype: "error_during_execution",
      result_is_error: true,
      result_errors: ["aborted_tools"],
      result_text_tail: "partial result",
      usage: success.usage,
      model_retry_count: 1,
      connection_retry_count: 1,
    });
    expect(second.model_retry_events[0]).toMatchObject({
      kind: "transient",
      retry_attempt: 1,
      delay_ms: 100,
      error: { name: "APIConnectionError", category: "reset" },
    });
    expect(second.model_activity_count).toBeGreaterThan(2);
    expect(second.provider_event_count).toBeGreaterThan(2);
    expect(second.text_delta_count).toBeGreaterThan(2);
    expect(second.partial_output_chars).toBeGreaterThan(20);
    expect(second.partial_output_tail).toContain("chunk-");
    expect(second.last_model_activity_at).toEqual(expect.any(String));
    expect(second.last_model_activity_elapsed_ms).toBeGreaterThan(20);
    expect(second.last_model_activity_elapsed_ms).toBeLessThanOrEqual(second.elapsed_ms);
  }
});

it.each([
  {
    mode: "marker-from-wrong-tool",
    tool: "read",
    command: undefined,
    content: "REVIEW_READY",
    errors: undefined,
    errorPattern: /did not observe.*REVIEW_READY/,
  },
  {
    mode: "marker-from-wrong-command",
    tool: "bash",
    command: "node stages.mjs baseline",
    content: "REVIEW_READY",
    errors: undefined,
    errorPattern: /did not observe.*REVIEW_READY/,
  },
  {
    mode: "unrelated-error",
    tool: "bash",
    command: "node stages.mjs draft",
    content: "REVIEW_READY",
    errors: ["provider failed"],
    errorPattern: /provider failed/,
  },
  {
    mode: "provider-interrupt-error",
    tool: "bash",
    command: "node stages.mjs draft",
    content: "REVIEW_READY",
    errors: ["model_error: upstream request interrupted"],
    errorPattern: /model_error: upstream request interrupted/,
  },
])("does not disguise $mode as an expected interruption", async ({
  tool,
  command,
  content,
  errors,
  errorPattern,
}) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-eval-interrupt-guard-"));
  roots.push(fixture);
  fs.mkdirSync(path.join(fixture, "workspace"));
  let queryCount = 0;
  const report = await runEvaluation(
    {
      cases: [
        {
          name: "interrupt guard",
          prompt: "Review",
          resumePrompt: "Continue",
          interruptAfterToolResult: {
            marker: "REVIEW_READY",
            tool: "bash",
            command: "node stages.mjs draft",
          },
          fixture: ".",
          assertions: [{ type: "contains", text: "done" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      query: () => {
        queryCount++;
        const stream = (async function* () {
          yield {
            type: "assistant",
            message: {
              content: [
                {
                  type: "tool_use",
                  id: "review",
                  name: tool,
                  input: command ? { command } : { file_path: "stages.mjs" },
                },
              ],
            },
          };
          yield {
            type: "user",
            message: { content: [{ type: "tool_result", tool_use_id: "review", content }] },
          };
          yield {
            ...success,
            ...(errors && { is_error: true, errors }),
            session_id: "fixture-session",
          };
        })();
        return Object.assign(stream, { interrupt: async () => {} });
      },
    },
  );
  expect(queryCount).toBe(1);
  expect(report.cases[0].passed).toBe(false);
  expect(report.cases[0].error).toMatch(errorPattern);
});

it("does not continue after a result followed by an abnormal process exit", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-eval-abnormal-resume-"));
  roots.push(fixture);
  fs.mkdirSync(path.join(fixture, "workspace"));
  let queryCount = 0;
  const report = await runEvaluation(
    {
      cases: [
        {
          name: "abnormal first query",
          prompt: "Review",
          resumePrompt: "Continue",
          fixture: ".",
          assertions: [{ type: "contains", text: "done" }],
        },
      ],
    },
    {
      suiteDirectory: fixture,
      query: async function* () {
        queryCount++;
        yield { ...success, session_id: "fixture-session" };
        yield { type: "system", subtype: "abnormal_exit", message: "first CLI exited with code 1" };
      },
    },
  );
  expect(queryCount).toBe(1);
  expect(report.cases[0].passed).toBe(false);
  expect(report.cases[0].error).toContain("first CLI exited with code 1");
});

it("rejects vacuous suites and unsupported assertions before starting a model", async () => {
  const query = () => {
    throw new Error("must not run");
  };
  await expect(runEvaluation({ cases: [] }, { suiteDirectory, query })).rejects.toThrow(
    "non-empty cases",
  );
  await expect(
    runEvaluation(
      { cases: [{ name: "empty", prompt: "go", assertions: [] }] },
      { suiteDirectory, query },
    ),
  ).rejects.toThrow("non-empty assertions");
  await expect(
    runEvaluation(
      { cases: [{ name: "typo", prompt: "go", assertions: [{ type: "typo" }] }] },
      { suiteDirectory, query },
    ),
  ).rejects.toThrow("Unsupported assertion");
  await expect(
    runEvaluation({ ...suite, toolchain: "unknown" }, { suiteDirectory, query }),
  ).rejects.toThrow("Unsupported evaluation toolchain");
  await expect(
    runEvaluation(
      {
        cases: [
          {
            name: "invalid interruption outcome",
            prompt: "go",
            fixture: ".",
            resumePrompt: "continue",
            interruptAfterToolResult: { marker: "READY", tool: "Read", outcome: "failed" },
            assertions: [{ type: "contains", text: "done" }],
          },
        ],
      },
      { suiteDirectory, query },
    ),
  ).rejects.toThrow(/interruptAfterToolResult.*outcome/);
  await expect(
    runEvaluation(
      {
        cases: [
          {
            name: "invalid replay",
            prompt: "go",
            patchReplay: true,
            assertions: [{ type: "contains", text: "done" }],
          },
        ],
      },
      { suiteDirectory, query },
    ),
  ).rejects.toThrow("patchReplay requires");
});

it("bounds verifier execution and refuses assertion paths outside the workspace", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-eval-runner-test-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "workspace"));
  fs.writeFileSync(path.join(root, "hang.mjs"), "while (true) {}");
  const report = await runEvaluation(
    {
      cases: [
        {
          name: "bounded",
          prompt: "go",
          fixture: ".",
          assertions: [
            { type: "verifier", path: "hang.mjs", timeoutMs: 100 },
            { type: "fileContains", path: "../outside.txt", text: "anything" },
          ],
        },
      ],
    },
    {
      suiteDirectory: root,
      query: async function* () {
        yield success;
      },
    },
  );
  expect(report.passed).toBe(0);
  expect(report.cases[0].assertions[0].error).toMatch(/ETIMEDOUT/);
  expect(report.cases[0].assertions[0].verifier_timed_out).toBe(true);
  expect(report.cases[0].assertions[1].error).toContain("Path escapes workspace");
});

it("the cross-file verifier accepts a correct integer-cent implementation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-eval-money-test-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(
    path.join(root, "src/money.mjs"),
    `
export function parseMoney(value) {
  if (typeof value !== "string" || !/^\\d+(?:\\.\\d{1,2})?$/.test(value.trim())) throw Error("invalid");
  const [whole, fraction = ""] = value.trim().split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) throw Error("unsafe");
  return cents;
}
export function formatMoney(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) throw Error("invalid");
  return Math.floor(cents / 100) + "." + String(cents % 100).padStart(2, "0");
}`,
  );
  fs.writeFileSync(
    path.join(root, "src/invoice.mjs"),
    `
import { parseMoney, formatMoney } from "./money.mjs";
export const invoiceTotal = items => formatMoney(items.reduce((n, item) => n + parseMoney(item.price), 0));`,
  );
  expect(() =>
    execFileSync(
      process.execPath,
      [path.join(suiteDirectory, "eval-fixtures/cross-file/verify.mjs"), root],
      { windowsHide: true },
    ),
  ).not.toThrow();
});
