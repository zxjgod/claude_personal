import { type ExecFileException, execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { resolveGitExecutable } from "./git-context.js";

const execFileAsync = promisify(execFile);
export interface WorktreeInfo {
  path: string;
  branch: string;
  repository: string;
  baseCommit: string;
}
interface WorktreeFrame {
  entry: WorktreeInfo;
  cwd: string;
}
const active = new Map<string, WorktreeFrame[]>();
// A turn can continue after ExitWorktree with a context captured inside the
// tree. Keep its return directory until the next explicit directory change.
const returnedTo = new Map<string, string>();
const registeredRoots = new Set<string>();
const rootKey = (root: string): string => {
  // Git expands Windows 8.3 aliases (for example RUNNER~1). The JS realpath
  // implementation preserves those aliases, so use the native filesystem path.
  const resolved = fs.existsSync(root) ? fs.realpathSync.native(root) : path.resolve(root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};
function containsDirectory(root: string, directory: string): boolean {
  const relative = path.relative(root, directory);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
export function isRegisteredWorktree(root: string): boolean {
  return registeredRoots.has(rootKey(root));
}
export function registeredWorktreeBoundary(directory: string): string | undefined {
  if (!registeredRoots.size) return;
  let key = rootKey(directory);
  while (!registeredRoots.has(key)) {
    const parent = path.dirname(key);
    if (parent === key) return;
    key = parent;
  }
  return key;
}

export function canChangeWorkspace(sessionId: string, directory: string): boolean {
  const tree = currentWorktree(sessionId);
  if (!tree) return true;
  try {
    return containsDirectory(fs.realpathSync.native(tree.path), fs.realpathSync.native(directory));
  } catch {
    return false;
  }
}

/** Commit /cd only after the CLI has successfully loaded the new workspace. */
export function rememberWorkspace(sessionId: string, directory: string): void {
  const frame = active.get(sessionId)?.at(-1);
  if (frame) frame.cwd = directory;
  else returnedTo.delete(sessionId);
}

export async function worktreeGit(args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(resolveGitExecutable(), args, {
      cwd,
      timeout: 15000,
      windowsHide: true,
    });
    return stdout.trim();
  } catch (error) {
    // Agent and CLI callers may serialize the exception as text.
    if (error instanceof Error) {
      const { code, signal, killed } = error as ExecFileException;
      error.message = `${error.message.trimEnd()}\nGit process: code=${code ?? "null"}, signal=${signal ?? "null"}, killed=${killed ?? "unknown"}`;
    }
    throw error;
  }
}

export function activeWorkspace(sessionId: string, fallback: string): string {
  return active.get(sessionId)?.at(-1)?.cwd ?? returnedTo.get(sessionId) ?? fallback;
}

export function pushWorktree(sessionId: string, entry: WorktreeInfo): void {
  const stack = active.get(sessionId) ?? [];
  stack.push({ entry, cwd: entry.path });
  active.set(sessionId, stack);
}
export function currentWorktree(sessionId: string): WorktreeInfo | undefined {
  return active.get(sessionId)?.at(-1)?.entry;
}
export function popWorktree(sessionId: string): void {
  const stack = active.get(sessionId);
  const frame = stack?.pop();
  if (frame && !stack?.length) {
    active.delete(sessionId);
    returnedTo.set(sessionId, frame.entry.repository);
  }
}
export function resetWorktrees(sessionId: string): void {
  active.delete(sessionId);
  returnedTo.delete(sessionId);
}

/**
 * Generated worktree name (official `-w/--worktree` with no value, and the
 * Agent tool's worktree isolation). Kept here so both callers produce names of
 * the same shape — and so they satisfy createIsolatedWorktree's validator by
 * construction rather than by coincidence.
 */
export function randomWorktreeName(prefix = "worktree"): string {
  return `${prefix}-${process.hrtime.bigint().toString(16).slice(-8)}`;
}

export async function createIsolatedWorktree(
  repository: string,
  name: string,
  baseRef = "HEAD",
): Promise<WorktreeInfo> {
  if (
    (await worktreeGit(["rev-parse", "--is-inside-work-tree"], repository).catch(() => "")) !==
    "true"
  )
    throw new Error("Not a git repository");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name) || name.includes(".."))
    throw new Error("Invalid worktree name");
  const branch = `codex/${name}`;
  const wtPath = path.resolve(repository, ".claude", "worktrees", name);
  const baseCommit = await worktreeGit(
    ["rev-parse", "--verify", `${baseRef}^{commit}`],
    repository,
  );
  await worktreeGit(["worktree", "add", "-b", branch, wtPath, baseCommit], repository);
  registeredRoots.add(rootKey(wtPath));
  return {
    path: fs.realpathSync.native(wtPath),
    branch,
    repository: fs.realpathSync.native(repository),
    baseCommit,
  };
}

export function createAgentWorktree(repository: string): Promise<WorktreeInfo> {
  return createIsolatedWorktree(repository, randomWorktreeName("agent-wt"));
}

export async function openExistingWorktree(
  repository: string,
  target: string,
): Promise<WorktreeInfo> {
  const resolved = fs.realpathSync.native(path.resolve(repository, target));
  const entries = (
    await worktreeGit(
      ["-c", "core.quotePath=false", "worktree", "list", "--porcelain", "-z"],
      repository,
    )
  ).split("\0\0");
  const entry = entries.find((item) =>
    item
      .split("\0")
      .some((line) => line.startsWith("worktree ") && rootKey(line.slice(9)) === rootKey(resolved)),
  );
  if (!entry) throw new Error("Path is not a registered worktree of this repository");
  if (rootKey(resolved) === rootKey(repository))
    throw new Error("The primary checkout is already the workspace");
  const branch =
    entry
      .split("\0")
      .find((line) => line.startsWith("branch "))
      ?.slice(7)
      .replace(/^refs\/heads\//, "") ?? "";
  const baseCommit = await worktreeGit(["rev-parse", "HEAD"], repository);
  registeredRoots.add(rootKey(resolved));
  return { path: resolved, branch, repository: fs.realpathSync.native(repository), baseCommit };
}

export async function inspectWorktree(
  entry: WorktreeInfo,
): Promise<{ dirty: boolean; uniqueCommits: boolean }> {
  const dirty = !!(await worktreeGit(
    ["status", "--porcelain", "--untracked-files=all"],
    entry.path,
  ));
  const unique = await worktreeGit(
    ["rev-list", "--count", `HEAD`, `^${entry.baseCommit}`],
    entry.path,
  );
  return { dirty, uniqueCommits: Number(unique) > 0 };
}

/** Reopen the original agent checkout without substituting a different branch or base. */
export async function reopenAgentWorktree(
  repository: string,
  saved: WorktreeInfo,
): Promise<WorktreeInfo> {
  const name =
    typeof saved?.branch === "string" && saved.branch.match(/^codex\/(agent-wt-[a-f0-9]{8})$/)?.[1];
  if (
    !name ||
    typeof saved.path !== "string" ||
    typeof saved.repository !== "string" ||
    typeof saved.baseCommit !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(saved.baseCommit) ||
    rootKey(saved.repository) !== rootKey(repository) ||
    rootKey(saved.path) !== rootKey(path.join(repository, ".claude", "worktrees", name))
  ) {
    throw new Error("Stored agent worktree identity is invalid for this repository");
  }
  const entry = await openExistingWorktree(repository, saved.path);
  const [commonDir, checkout, headRef] = (
    await worktreeGit(
      [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--show-toplevel",
        "--symbolic-full-name",
        "HEAD",
      ],
      entry.path,
    )
  ).split(/\r?\n/);
  const repositoryCommonDir = await worktreeGit(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    repository,
  );
  if (
    !checkout ||
    rootKey(checkout) !== rootKey(entry.path) ||
    rootKey(commonDir) !== rootKey(repositoryCommonDir)
  )
    throw new Error("Agent worktree checkout no longer belongs to this repository");
  if (entry.branch !== saved.branch || headRef !== `refs/heads/${saved.branch}`)
    throw new Error("Agent worktree branch has changed");
  await worktreeGit(["merge-base", "--is-ancestor", saved.baseCommit, "HEAD"], entry.path).catch(
    () => {
      throw new Error("Agent worktree no longer descends from its original base");
    },
  );
  return { ...entry, baseCommit: saved.baseCommit };
}

/** Never remove data when status cannot be determined. Branch deletion follows successful removal. */
export async function removeIsolatedWorktree(
  entry: WorktreeInfo,
  discard = false,
): Promise<string | undefined> {
  const registered = await openExistingWorktree(entry.repository, entry.path);
  const state = await inspectWorktree(entry);
  if (!discard && (state.dirty || state.uniqueCommits))
    throw new Error(
      "Worktree has uncommitted changes or unmerged commits; keep it or explicitly discard changes",
    );
  await worktreeGit(
    ["worktree", "remove", ...(discard ? ["--force"] : []), registered.path],
    entry.repository,
  );
  registeredRoots.delete(rootKey(registered.path));
  if (registered.branch) {
    try {
      await worktreeGit(["branch", discard ? "-D" : "-d", registered.branch], entry.repository);
    } catch (error) {
      return `Worktree removed, but branch ${registered.branch} was retained: ${String(error)}`;
    }
  }
  return undefined;
}

export async function finishIsolatedWorktree(entry: WorktreeInfo): Promise<boolean> {
  try {
    const state = await inspectWorktree(entry);
    if (state.dirty || state.uniqueCommits) return false;
    const warning = await removeIsolatedWorktree(entry);
    if (warning) console.warn(warning);
    return true;
  } catch {
    return false;
  }
}
