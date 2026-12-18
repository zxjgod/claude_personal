import { describe, expect, it } from "vitest";
import { foregroundExitCode, recentShellExitCode } from "../query/shell-receipt.js";
import { PowerShellTool } from "../tools/core/powershell.js";
import { isDirectGitMove } from "../tools/utils/command.js";
import type { Message, ToolExecutionResult, ToolResultMessage } from "../types.js";

function batch(...results: ToolResultMessage[]): Message[] {
  return [
    {
      role: "assistant",
      content: "",
      tool_calls: results.map((r) => ({
        id: r.tool_call_id,
        type: "function",
        function: { name: r.name ?? "", arguments: "{}" },
      })),
    },
    ...results,
  ];
}

const shell: ToolResultMessage = {
  role: "tool",
  tool_call_id: "c",
  name: "Bash",
  content: "program output",
  isError: false,
  foregroundExitCode: 0,
};
const read: ToolResultMessage = { role: "tool", tool_call_id: "r", name: "Read", content: "text" };

describe("standalone git move recognition for the next Read", () => {
  it.each([
    "git mv src/old.ts src/new.ts",
    "git mv -f -- src/a.ts src/b.ts",
    'git mv --force "old file.ts" "new file.ts"',
    "git mv 'src/旧 文件.ts' 'src/新 文件.ts'",
    "git mv src\\a.ts src\\b.ts",
    "git mv .old .new",
  ])("recognizes %s", (command) => {
    expect(isDirectGitMove(command)).toBe(true);
  });

  it.each([
    "git mv -n a b",
    "git mv --dry-run a b",
    "git mv a",
    "git mv a b dir",
    "git mv src/ archive",
    "git mv a lib/",
    'git mv a "new dir/"',
    "git mv a lib\\",
    "git mv a .",
    "git mv a src/..",
    "git mv a b && echo ok",
    "git mv a b | cat",
    "git mv a b; true",
    "git mv a b\ngit status",
    "git mv *.ts src",
    "git mv $src $dst",
    "git mv --help",
    "echo git mv a b",
    "git status",
    "git mv a b >output",
    "git mv a b &",
    "git mv -k a b",
  ])("skips ambiguous or unrelated commands (%s)", (command) => {
    expect(isDirectGitMove(command)).toBe(false);
  });
});

describe("foreground shell receipts before Stop review", () => {
  it("tracks a paired status across file inspections while respecting subsequent operations and user turns", () => {
    const history = [...batch(shell), ...batch(read, { ...read, name: "Grep", tool_call_id: "g" })];
    expect(recentShellExitCode(history)).toBe(0);
    expect(recentShellExitCode([...history, ...batch({ ...read, name: "Edit" })])).toBeUndefined();
    expect(
      recentShellExitCode([
        ...history,
        { role: "user", content: [{ type: "text", text: "Check again" }] },
      ]),
    ).toBeUndefined();
    expect(recentShellExitCode(batch({ ...shell, foregroundExitCode: 7, isError: true }))).toBe(7);
    expect(recentShellExitCode(batch(shell, { ...read, name: "Write" }))).toBeUndefined();
  });

  it("ignores missing pairs, placeholders, old text-only successes and malformed saved status", () => {
    expect(recentShellExitCode([shell])).toBeUndefined();
    for (const fields of [
      { outputPending: true },
      { outcomeUnknown: true },
      { isError: true },
      { foregroundExitCode: undefined, content: "exit code 0" },
      { foregroundExitCode: Number.NaN },
    ] as const) {
      expect(recentShellExitCode(batch({ ...shell, ...fields }))).toBeUndefined();
    }
  });

  it("only records a settled exit from a foreground shell", () => {
    const ok: ToolExecutionResult = {
      toolName: "powershell",
      formatted: "output",
      isError: false,
      result: { content: "output", metadata: { exitCode: 0 } },
    };
    expect(foregroundExitCode(ok, [PowerShellTool])).toBe(0);
    expect(foregroundExitCode(ok, [{ ...PowerShellTool }])).toBeUndefined();
    for (const metadata of [
      { exitCode: null },
      { exitCode: 0, aborted: true },
      { exitCode: 0, timedOut: true },
      { exitCode: 0, jobId: "running" },
      { exitCode: 7 },
    ]) {
      expect(
        foregroundExitCode({ ...ok, result: { content: "passed", metadata } }, [PowerShellTool]),
      ).toBeUndefined();
    }
  });
});
