import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginUserTurn, bindCheckpointSession, restoreToTurn } from "../checkpoint.js";
import { cdCommand } from "../commands/cd.js";
import type { CommandContext } from "../commands/types.js";
import { memoryProjectId } from "../project-memory.js";
import { executeSingleTool } from "../tool-executor.js";
import { EnterWorktreeTool, ExitWorktreeTool } from "../tools/breadth/orchestration.js";
import { EditTool } from "../tools/core/edit.js";
import { ReadTool } from "../tools/core/read.js";
import { clearCwd } from "../tools/session-cwd.js";
import { expandPromptRefs } from "../tools/utils/file-refs.js";
import { resolveInWorkspace } from "../tools/utils/path.js";
import { approvalInput } from "../tui/permission-presentation.js";
import { buildPermissionDiff } from "../tui/tool-output.js";
import {
  activeWorkspace,
  createIsolatedWorktree,
  finishIsolatedWorktree,
  isRegisteredWorktree,
  openExistingWorktree,
  removeIsolatedWorktree,
  resetWorktrees,
  worktreeGit,
} from "../worktrees.js";
import { required } from "./fixtures/required.js";

let root: string;
function commitFixture(cwd: string, message: string) {
  return worktreeGit(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      `core.hooksPath=${path.join(root, ".git", "no-hooks")}`,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      message,
    ],
    cwd,
  );
}
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-wt-safe-"));
  await worktreeGit(["init", "--quiet", "--template="], root);
  fs.writeFileSync(path.join(root, "a.txt"), "main");
  await worktreeGit(["add", "a.txt"], root);
  await commitFixture(root, "base");
}, 30000);
afterEach(() => {
  vi.restoreAllMocks();
  clearCwd("safe-wt");
  resetWorktrees("safe-wt");
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it("keeps /cd, attachments, edit preview and rewind on one path and restores the original checkout on exit", async () => {
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const sessionId = "safe-wt";
  const ctx = { workspaceRoot: root, sessionId, permissionMode: "default" as const };
  const enter = await EnterWorktreeTool.call({ name: "docs", baseRef: "head" }, ctx);
  const tree = required(enter.metadata?.worktreePath);
  const docs = path.join(tree, "docs");
  const target = path.join(docs, "README.md");
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(root, "README.md"), "primary checkout");
  fs.writeFileSync(path.join(tree, "README.md"), "worktree root");
  fs.writeFileSync(target, "project docs");
  bindCheckpointSession(sessionId, root);
  const command: CommandContext = {
    workspaceRoot: root,
    sessionId,
    messages: [],
    modelConfig: { provider: "openai", model: "fixture", apiKey: "unused" },
    callModel: vi.fn(),
    setWorkspaceRoot: (next) => {
      command.workspaceRoot = next;
      return true;
    },
  };
  await cdCommand.run("docs", command);
  expect(command.workspaceRoot).toBe(docs);
  expect(activeWorkspace(sessionId, root)).toBe(docs);
  expect(memoryProjectId(docs)).toBe(memoryProjectId(root));
  const refs = await expandPromptRefs("@README.md", command.workspaceRoot, command.modelConfig);
  expect(JSON.stringify(refs.blocks)).toContain("project docs");
  const read = {
    id: "read",
    type: "function" as const,
    function: { name: "Read", arguments: JSON.stringify({ file_path: "README.md" }) },
  };
  expect((await executeSingleTool(read, [ReadTool], ctx, async () => false)).formatted).toContain(
    "project docs",
  );
  const turn = beginUserTurn(sessionId);
  const edit = {
    ...read,
    id: "edit",
    function: {
      name: "Edit",
      arguments: JSON.stringify({
        file_path: "README.md",
        old_string: "project docs",
        new_string: "new docs",
      }),
    },
  };
  let preview: unknown;
  let diff: string[] | undefined;
  const result = await executeSingleTool(
    edit,
    [EditTool],
    ctx,
    async (tool, input, _risk, request) => {
      const display = approvalInput(input, request?.toolContext);
      preview = display.filePath;
      diff = buildPermissionDiff(tool.name, display);
      return true;
    },
  );
  expect(result.isError, result.formatted).toBe(false);
  expect(preview).toBe(target);
  expect(String(diff)).toContain("new docs");
  expect(fs.readFileSync(target, "utf8")).toBe("new docs");
  expect(fs.readFileSync(path.join(tree, "README.md"), "utf8")).toBe("worktree root");
  expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toBe("primary checkout");
  expect(fs.existsSync(path.join(root, ".claude", "checkpoints", sessionId))).toBe(true);
  restoreToTurn(sessionId, turn);
  expect(fs.readFileSync(target, "utf8")).toBe("project docs");
  await cdCommand.run(root, command);
  expect(command.workspaceRoot).toBe(docs);
  expect(output.mock.calls.at(-1)?.[0]).toContain("ExitWorktree");
  fs.symlinkSync(
    root,
    path.join(docs, "outside"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await cdCommand.run("outside", command);
  expect(command.workspaceRoot).toBe(docs);
  expect(output.mock.calls.at(-1)?.[0]).toContain("ExitWorktree");
  await ExitWorktreeTool.call({ action: "keep" }, ctx);
  expect(activeWorkspace(sessionId, docs)).toBe(fs.realpathSync.native(root));
  expect(
    (await executeSingleTool(read, [ReadTool], { ...ctx, workspaceRoot: docs }, async () => false))
      .formatted,
  ).toContain("primary checkout");
});

it("preserves Git's process status when adding a worktree fails", async () => {
  await worktreeGit(["branch", "codex/occupied"], root);

  const failed = createIsolatedWorktree(root, "occupied");
  await expect(failed).rejects.toMatchObject({
    code: expect.any(Number),
    signal: null,
    killed: false,
  });
  const error = await failed.catch((rejection: unknown) => rejection);
  if (!(error instanceof Error) || !("code" in error)) throw new Error("Expected a Git failure");
  expect(String(error)).toContain("worktree add");
  expect(String(error)).toContain(`code=${error.code}, signal=null, killed=false`);
});

it.skipIf(process.platform !== "win32")(
  "reopens and safely cleans worktrees created through a Windows short path",
  async ({ skip }) => {
    const shortRoot = execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:CCR_WORKTREE_TEST_ROOT).ShortPath",
      ],
      {
        env: { ...process.env, CCR_WORKTREE_TEST_ROOT: root },
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      },
    ).trim();
    if (shortRoot.toLowerCase() === fs.realpathSync.native(root).toLowerCase()) skip();
    const fullRoot = fs.realpathSync.native(root);
    expect(resolveInWorkspace(path.join(shortRoot, "a.txt"), fullRoot)).toEqual({
      ok: true,
      path: path.join(fullRoot, "a.txt"),
    });
    expect(resolveInWorkspace(path.join(shortRoot, "new-file.txt"), fullRoot)).toEqual({
      ok: true,
      path: path.join(fullRoot, "new-file.txt"),
    });
    expect(resolveInWorkspace(path.join(fullRoot, "a.txt"), shortRoot).ok).toBe(true);
    const tree = await createIsolatedWorktree(shortRoot, "short-path");
    const fullPath = fs.realpathSync.native(tree.path);
    expect(await openExistingWorktree(shortRoot, tree.path)).toEqual(tree);
    expect(isRegisteredWorktree(fullPath)).toBe(true);
    await expect(openExistingWorktree(shortRoot, fs.realpathSync.native(root))).rejects.toThrow(
      "primary checkout",
    );
    expect(await finishIsolatedWorktree(tree)).toBe(true);
    expect(fs.existsSync(fullPath)).toBe(false);
    expect(isRegisteredWorktree(fullPath)).toBe(false);
  },
);
it("keeps edits and independent commits while cleaning truly empty workers", async () => {
  const modified = await createIsolatedWorktree(root, "dirty");
  fs.writeFileSync(path.join(modified.path, "a.txt"), "worker result");
  expect(await finishIsolatedWorktree(modified)).toBe(false);
  expect(fs.readFileSync(path.join(modified.path, "a.txt"), "utf8")).toBe("worker result");
  await worktreeGit(["add", "a.txt"], modified.path);
  await commitFixture(modified.path, "worker result");
  await expect(removeIsolatedWorktree(modified)).rejects.toThrow("unmerged commits");
  expect(await finishIsolatedWorktree(modified)).toBe(false);
  const empty = await createIsolatedWorktree(root, "empty");
  expect(await finishIsolatedWorktree(empty)).toBe(true);
  expect(fs.existsSync(empty.path)).toBe(false);
});
it("routes file tools into the active tree, supports reopening it, and returns to main", async () => {
  const ctx = { workspaceRoot: root, sessionId: "safe-wt", permissionMode: "default" as const };
  const result = await EnterWorktreeTool.call({ name: "selected", baseRef: "head" }, ctx);
  const directory = required(result.metadata?.worktreePath);
  fs.writeFileSync(path.join(directory, "a.txt"), "selected tree");
  const call = {
    id: "fixture",
    type: "function" as const,
    function: { name: "read", arguments: JSON.stringify({ filePath: "a.txt" }) },
  };
  expect((await executeSingleTool(call, [ReadTool], ctx, async () => false)).formatted).toContain(
    "selected tree",
  );
  fs.writeFileSync(path.join(directory, ".env"), "fixture only");
  const secretCall = {
    ...call,
    function: {
      name: "read",
      arguments: JSON.stringify({ filePath: path.join(directory, ".env") }),
    },
  };
  expect((await executeSingleTool(secretCall, [ReadTool], ctx, async () => false)).isError).toBe(
    true,
  );
  await ExitWorktreeTool.call({ action: "keep" }, ctx);
  expect((await executeSingleTool(call, [ReadTool], ctx, async () => false)).formatted).toContain(
    "main",
  );
  expect((await EnterWorktreeTool.call({ path: directory }, ctx)).error).toBeUndefined();
  expect((await ExitWorktreeTool.call({ action: "remove" }, ctx)).error).toContain(
    "uncommitted changes",
  );
});
