import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";

const runnerPath = pathToFileURL(path.resolve("scripts/evaluation.mjs")).href;
const { externalCommandEnvironment, runEvaluation } = await import(runnerPath);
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
  expect(report.passed).toBe(1);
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
  expect(fs.existsSync(workspace)).toBe(false);
});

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
  { mode: "internal", cliExecutable: undefined },
  { mode: "official", cliExecutable: "claude.exe" },
])("resumes only after the requested tool-result interruption for $mode", async ({
  cliExecutable,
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
          interruptAfterToolResult: { marker: "REVIEW_READY", tool: "read" },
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
              type: "user",
              message: {
                content: [{ type: "tool_result", tool_use_id: "review", content: "REVIEW_READY" }],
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
  expect(report.evaluator_version).toBe(13);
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
  });
  expect(report.cases[0].queries[0].phase_time_budget_ms).toBeGreaterThanOrEqual(50);
  expect(report.cases[0].queries[0].phase_time_budget_ms).toBeLessThanOrEqual(60);
  expect(report.cases[0].queries[0].remaining_case_time_ms).toBeGreaterThanOrEqual(150);
  expect(report.cases[0].queries[0].remaining_case_time_ms).toBeLessThanOrEqual(160);
  expect(report.cases[0].queries[0].elapsed_ms).toBeLessThan(200);
});

it.each([
  "silent",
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
    });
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
