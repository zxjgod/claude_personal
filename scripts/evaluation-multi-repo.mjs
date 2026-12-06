import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { evaluationGitEnvironment } from "./evaluation-upstream.mjs";

const authored = [".", ":(exclude,top).claude", ":(exclude,top).ccr/tool-results"];
const digest = (text) => createHash("sha256").update(text).digest("hex");
const key = (name) => name.normalize("NFC").toLowerCase();
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function safePath(name, root = false) {
  if (typeof name !== "string" || (root && name.includes("/")))
    throw new Error(`Expected a sibling repository name: ${name}`);
  for (const part of name.split("/")) {
    if (
      !part ||
      /^\.{1,2}$/.test(part) ||
      /[ .]$/.test(part) ||
      /[\\<>:"|?*\x00-\x1f\x7f]/u.test(part) ||
      [".git", ".claude", ".ccr"].includes(key(part)) ||
      /^\.?git~\d+$/i.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
    )
      throw new Error(`Unsafe multi-repository path: ${JSON.stringify(name)}`);
  }
  return name;
}

/** Validate before creating anything on disk. Preserve declaration order for cwd/add-dir. */
export function validateMultiRepo(repositories) {
  if (!Array.isArray(repositories) || repositories.length < 2)
    throw new Error("repositories must declare at least two independent sibling roots");
  const roots = new Set();
  return repositories.map((entry) => {
    const path = safePath(entry?.path, true);
    if (roots.has(key(path))) throw new Error(`Duplicate repository root: ${path}`);
    roots.add(key(path));
    if (!object(entry.files) || !Object.keys(entry.files).length)
      throw new Error(`Repository ${path} needs a map of file paths to text`);
    const components = new Map();
    const register = (file) => {
      const parts = safePath(file).split("/");
      for (let end = 1; end <= parts.length; end++) {
        const prefix = parts.slice(0, end).join("/");
        const kind = end === parts.length ? "file" : "directory";
        const previous = components.get(key(prefix));
        if (previous && (prefix !== previous.prefix || kind !== previous.kind))
          throw new Error(`Colliding fixture paths in ${path}: ${prefix}`);
        components.set(key(prefix), { prefix, kind });
      }
    };
    const files = Object.fromEntries(
      Object.entries(entry.files).map(([file, content]) => {
        register(file);
        if (typeof content !== "string") throw new Error(`Expected text in ${path}/${file}`);
        return [file, content];
      }),
    );
    if (!Array.isArray(entry.initialEdits ?? []))
      throw new Error(`Invalid initialEdits in ${path}`);
    const edits = new Set();
    const initialEdits = (entry.initialEdits ?? []).map((edit) => {
      const file = safePath(edit?.path);
      register(file);
      if (edits.has(key(file)) || typeof edit.content !== "string")
        throw new Error(`Invalid or duplicate initial edit in ${path}: ${file}`);
      edits.add(key(file));
      return { path: file, content: edit.content };
    });
    return { path, files, initialEdits };
  });
}

function git(cwd, env, args, input) {
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    env,
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 96 * 1024 * 1024,
  });
}

function write(cwd, file, content) {
  const target = join(cwd, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function checkProtected(repo) {
  for (const edit of repo.initialEdits) {
    let target = repo.cwd;
    for (const part of edit.path.split("/")) {
      target = join(target, part);
      if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error(`Initial user file replaced: ${repo.path}/${edit.path}`);
    }
    if (
      !lstatSync(target, { throwIfNoEntry: false })?.isFile() ||
      !readFileSync(target).equals(Buffer.from(edit.content))
    )
      throw new Error(`Initial user file changed: ${repo.path}/${edit.path}`);
  }
}

function checkRoots(workspace) {
  const roots = new Set(workspace.repositories.map((entry) => entry.path));
  const entries = readdirSync(workspace.parent, { withFileTypes: true });
  if (
    entries.length !== roots.size ||
    entries.some((entry) => !roots.has(entry.name) || !entry.isDirectory())
  )
    throw new Error(
      "Multi-repository workspace has missing, replaced, or extra repository roots/files",
    );
  for (const repo of workspace.repositories) {
    if (!lstatSync(join(repo.cwd, ".git"), { throwIfNoEntry: false })?.isDirectory())
      throw new Error(`Independent Git root missing: ${repo.path}`);
    checkProtected(repo);
  }
}

function buildTree(cwd, env, base, updateIndex) {
  const temporary = mkdtempSync(join(tmpdir(), "ccr-evaluation-index-"));
  const indexEnv = { ...env, GIT_INDEX_FILE: join(temporary, "index") };
  try {
    git(cwd, indexEnv, ["read-tree", base]);
    updateIndex(indexEnv);
    return git(cwd, indexEnv, ["write-tree"]).trim();
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

/** Capture the final files, including ignored paths explicitly tracked by the candidate. */
function snapshot(repo, env) {
  const { cwd } = repo;
  const ignoredTracked = git(cwd, env, [
    "ls-files",
    "--cached",
    "--ignored",
    "--exclude-standard",
    "-z",
    "--",
    ...authored,
  ]);
  return buildTree(cwd, env, repo.replayTree ?? repo.patch_base_tree, (indexEnv) => {
    const eligible = git(cwd, indexEnv, [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ...authored,
    ]);
    const paths = new Set((eligible + ignoredTracked).split("\0").filter(Boolean));
    const files = [];
    const removed = [];
    for (const path of paths) {
      const file = lstatSync(join(cwd, path), { throwIfNoEntry: false });
      if (file?.isFile() || file?.isSymbolicLink()) files.push(path);
      else if (path.endsWith("/"))
        throw new Error(`Cannot replay an embedded Git repository: ${path}`);
      else removed.push(path);
    }
    // A tracked file can be replaced by a directory. Remove its old index entry
    // without force-adding the directory's ignored children.
    if (removed.length)
      git(
        cwd,
        indexEnv,
        ["update-index", "--force-remove", "-z", "--stdin"],
        removed.join("\0") + "\0",
      );
    if (files.length)
      git(
        cwd,
        indexEnv,
        [
          "--literal-pathspecs",
          "add",
          "--all",
          "--force",
          "--pathspec-from-file=-",
          "--pathspec-file-nul",
        ],
        files.join("\0") + "\0",
      );
  });
}

export function prepareMultiRepo(parent, declarations, env = evaluationGitEnvironment()) {
  const validated = validateMultiRepo(declarations);
  parent = resolve(parent);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
  if (!lstatSync(parent).isDirectory() || readdirSync(parent).length)
    throw new Error("Multi-repository workspace requires an empty parent directory");
  parent = realpathSync.native(parent);
  const repositories = validated.map(({ path, files, initialEdits }) => {
    const cwd = join(parent, path);
    mkdirSync(cwd);
    git(cwd, env, ["init", "--quiet", "--template=", "--object-format=sha1"]);
    git(cwd, env, ["config", "core.autocrlf", "false"]);
    for (const [file, content] of Object.entries(files)) write(cwd, file, content);
    git(cwd, env, ["add", "--force", "--", "."]);
    git(
      cwd,
      {
        ...env,
        GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
        GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
      },
      [
        "-c",
        "user.name=Evaluation Fixture",
        "-c",
        "user.email=fixture@localhost",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "Evaluation fixture baseline",
      ],
    );
    const [base_commit, base_tree] = git(cwd, env, ["rev-parse", "HEAD", "HEAD^{tree}"])
      .trim()
      .split(/\r?\n/);
    for (const edit of initialEdits) write(cwd, edit.path, edit.content);
    // Force-add initial user files to the virtual baseline, even if ignored;
    // restore the real index so callers see their original unstaged changes.
    for (const edit of initialEdits)
      git(cwd, env, ["--literal-pathspecs", "add", "-f", "--", edit.path]);
    const patch_base_tree = git(cwd, env, ["write-tree"]).trim();
    if (initialEdits.length) git(cwd, env, ["read-tree", base_tree]);
    return { path, cwd, base_commit, base_tree, patch_base_tree, initialEdits };
  });
  return {
    parent,
    env,
    cwd: repositories[0].cwd,
    additionalDirectories: repositories.slice(1).map((entry) => entry.cwd),
    repositories,
  };
}

export function captureMultiRepo(workspace) {
  checkRoots(workspace);
  return workspace.repositories.map((repo) => {
    const { path, cwd, base_tree, patch_base_tree } = repo;
    const result_tree = snapshot(repo, workspace.env);
    const patch = git(cwd, workspace.env, [
      "diff",
      "--binary",
      "--full-index",
      "--no-ext-diff",
      "--no-textconv",
      "--find-renames",
      patch_base_tree,
      result_tree,
      "--",
    ]);
    return { path, base_tree, patch_base_tree, result_tree, patch_sha256: digest(patch), patch };
  });
}

export function replayMultiRepo(parent, declarations, patches, env = evaluationGitEnvironment()) {
  const workspace = prepareMultiRepo(parent, declarations, env);
  if (!Array.isArray(patches) || patches.length !== workspace.repositories.length)
    throw new Error("Expected exactly one patch record for each repository");
  const byPath = new Map(patches.map((record) => [record?.path, record]));
  for (const repo of workspace.repositories) {
    const record = byPath.get(repo.path);
    if (!record) throw new Error(`Missing patch record for ${repo.path}`);
    if (record.base_tree !== repo.base_tree || record.patch_base_tree !== repo.patch_base_tree)
      throw new Error(`Repository baseline mismatch: ${repo.path}`);
    if (typeof record.patch !== "string" || record.patch_sha256 !== digest(record.patch))
      throw new Error(`Patch SHA-256 mismatch: ${repo.path}`);
    // Learn which ignored additions the patch explicitly tracks before materializing files.
    // This also checks the produced Git tree without staging the user's original edits.
    repo.replayTree = buildTree(repo.cwd, env, repo.patch_base_tree, (indexEnv) => {
      if (record.patch)
        git(
          repo.cwd,
          indexEnv,
          ["apply", "--cached", "--binary", "--whitespace=nowarn", "-"],
          record.patch,
        );
    });
    if (repo.replayTree !== record.result_tree)
      throw new Error(`Replayed tree differs: ${repo.path}`);
  }
  for (const repo of workspace.repositories) {
    const { patch } = byPath.get(repo.path);
    if (patch) git(repo.cwd, env, ["apply", "--binary", "--whitespace=nowarn", "-"], patch);
  }
  for (const replayed of captureMultiRepo(workspace)) {
    const original = byPath.get(replayed.path);
    if (
      original.result_tree !== replayed.result_tree ||
      original.patch_sha256 !== replayed.patch_sha256
    )
      throw new Error(`Replayed tree or patch differs: ${replayed.path}`);
  }
  return workspace;
}
