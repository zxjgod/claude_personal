import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

const { checkRepositoryToolBatch } = await import(
  pathToFileURL(path.resolve("scripts/repository-tool-scope.mjs")).href
);
const { runEvaluation } = await import(pathToFileURL(path.resolve("scripts/evaluation.mjs")).href);
const baseline = { name: "Bash", input: { command: "node build.mjs" } };
const nineReads = [
  "src/index.ts",
  "src/legacy.ts",
  "src/commands.ts",
  "build.mjs",
  "test.mjs",
  "tsconfig.json",
  "package.json",
  "README.md",
  ".gitignore",
].map((file_path) => ({ name: "Read", input: { file_path } }));

it("accepts the complete baseline and nine fixture reads, including allowed aliases", () => {
  expect(checkRepositoryToolBatch([baseline, ...nineReads])).toEqual(new Set());
  expect(
    checkRepositoryToolBatch([
      { name: "Read", input: { filePath: "./src/task-model.ts" } },
      { name: "Glob", input: { path: "src/", pattern: "*.ts" } },
      { name: "Grep", input: { pattern: "todo" } },
      { name: "Edit", input: { file_path: "README.md", old_string: "old", new_string: "new" } },
      { name: "Write", input: { file_path: "src/priority.ts", content: "export {}" } },
    ]),
  ).toEqual(new Set());
});

it.each([
  ["Read", { file_path: "/private/a.ts" }, "absolute-path"],
  ["Read", { filePath: "C:\\private\\a.ts" }, "absolute-path"],
  ["Read", { file_path: "\\\\server\\share\\private" }, "absolute-path"],
  ["Read", { file_path: "src/../private" }, "parent-traversal"],
  ["Edit", { file_path: "src\\..\\private" }, "parent-traversal"],
  ["Read", { file_path: "private.md" }, "read-outside-fixture"],
  ["Read", {}, "missing-path"],
  ["Read", { path: "README.md" }, "wrong-path-key"],
  ["Grep", { file_path: "src" }, "wrong-path-key"],
  ["Read", { file_path: 1 }, "invalid-path"],
  ["Read", { file_path: "src/a.ts", filePath: "private" }, "conflicting-paths"],
  ["Write", { file_path: "test.mjs", content: "private" }, "protected-file"],
  ["Write", { file_path: ".claude/private.ts" }, "write-outside-fixture"],
  [
    "Edit",
    { file_path: "src/index.ts", new_string: "import x from 'private'" },
    "restricted-source",
  ],
  ["Write", { file_path: "src/index.ts", content: "fetch('private')" }, "restricted-source"],
  ["Edit", { file_path: "src/index.ts", new_string: "process['env']" }, "restricted-source"],
  ["Glob", { pattern: "../private/*" }, "restricted-glob"],
  ["Grep", { glob: ".git/private" }, "restricted-glob"],
  ["private-tool", {}, "unsupported-tool"],
  ["Read", null, "invalid-input"],
  ["Bash", { command: "node test.mjs", run_in_background: true }, "shell-options"],
  ["PowerShell", { cwd: "private" }, "missing-command"],
] as const)("reports the tool index and safe reason for %s %s", (name, input, reason) => {
  const gate = ["Bash", "PowerShell"].includes(name) ? "unapproved-command" : "tool-scope";
  const check = () =>
    checkRepositoryToolBatch([baseline, ...nineReads.slice(0, 8), { name, input }], { request: 3 });
  expect(check).toThrow(
    expect.objectContaining({
      message: gate,
      detail: {
        gate,
        reason,
        tool: name === "private-tool" ? "unknown" : name.toLowerCase(),
        call_index: 10,
        request: 3,
        phase: "response",
      },
    }),
  );
});

it("treats a truncated JSON fragment differently from a malformed completed call", () => {
  const calls = [
    baseline,
    {
      name: "Write",
      input: { file_path: "src/priority.ts", content: "SDK snapshot" },
      rawArguments: '{"file_path":"src/priority.ts","content":"private"',
    },
  ];
  expect(checkRepositoryToolBatch(calls, { stopReason: "max_tokens" })).toEqual(new Set([1]));
  for (const phase of ["response", "history"])
    expect(() =>
      checkRepositoryToolBatch(calls, {
        phase,
        stopReason: phase === "history" ? "max_tokens" : "tool_use",
      }),
    ).toThrow(
      expect.objectContaining({
        detail: expect.objectContaining({ phase, reason: "malformed-json", call_index: 2 }),
      }),
    );
  expect(() =>
    checkRepositoryToolBatch(
      [...calls, { name: "Read", rawArguments: '{"file_path":"/private"}' }],
      { stopReason: "max_tokens" },
    ),
  ).toThrow(
    expect.objectContaining({
      detail: expect.objectContaining({ reason: "absolute-path", call_index: 3 }),
    }),
  );
});

it.each([
  "success",
  "transport-error",
])("keeps a refusal private even if the relay returns %s", async (outcome) => {
  let forwarded = 0;
  let caught: unknown;
  let guard: typeof checkRepositoryToolBatch;
  const report = await runEvaluation(
    {
      version: "repository-tasks-v3",
      cases: [
        {
          name: "guard",
          prompt: "Check the fixture",
          fixture: "eval-fixtures/repository-tasks",
          assertions: [{ type: "contains", text: "finished" }],
        },
      ],
    },
    {
      suiteDirectory: path.resolve("examples"),
      query: async function* ({
        checkToolBatch,
      }: {
        checkToolBatch: typeof checkRepositoryToolBatch;
      }) {
        try {
          checkToolBatch(
            [
              baseline,
              ...nineReads.slice(0, 8),
              {
                name: "Read",
                id: "private-id",
                rawArguments: '{"file_path":"private-secret.txt"}',
              },
            ],
            { request: 1 },
          );
          forwarded++;
        } catch (error) {
          // Even a relay returning an apparent success must not erase the refusal.
          caught = error;
          guard = checkToolBatch;
        }
        if (outcome === "transport-error") throw new Error("private-response");
        yield { type: "result", subtype: "success", result: "finished", is_error: false };
      },
    },
  );
  const [row] = report.cases;
  expect(caught).toBeInstanceOf(Error);
  expect(() => guard([baseline])).toThrow(caught);
  expect(() => guard([{ name: "private-tool" }])).toThrow(caught);
  expect(forwarded).toBe(0);
  expect(row.passed).toBe(false);
  expect(row.tool_trace).toEqual([]);
  expect(row.queries[0].tool_scope_rejection).toEqual({
    gate: "tool-scope",
    reason: "read-outside-fixture",
    request: 1,
    phase: "response",
    tool: "read",
    call_index: 10,
  });
  expect(row.error).toContain(
    "tool-scope [read-outside-fixture] response, request 1, call 10 (read)",
  );
  expect(JSON.stringify(report)).not.toMatch(/private-(id|secret|tool|response)/);
});
