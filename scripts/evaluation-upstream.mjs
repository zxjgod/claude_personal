import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, join, resolve } from "node:path";

const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function evaluationGitEnvironment() {
  const env = {
    GIT_ALLOW_PROTOCOL: "",
    GIT_ATTR_NOSYSTEM: "1",
    // Git for Windows accepts NUL but rejects Node's \\.\nul device path.
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of ["PATH", "Path", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

function gitObjectReader(checkout) {
  const env = evaluationGitEnvironment();
  return (args, input) =>
    execFileSync("git", ["-c", "protocol.allow=never", "-C", checkout, ...args], {
      env,
      input,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: 60000,
      maxBuffer: 256 * 1024 * 1024,
    });
}

function checkoutKey(path) {
  const real = realpathSync.native(path);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function trackedFiles(tree) {
  const paths = new Map();
  const files = new Set();
  return utf8
    .decode(tree)
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf("\t");
      const [mode, type, object] = entry.slice(0, separator).split(" ");
      const path = entry.slice(separator + 1);
      if (!["100644", "100755"].includes(mode) || type !== "blob" || !sha.test(object ?? "")) {
        throw new Error(`Unsupported upstream entry at ${JSON.stringify(path)} (mode ${mode})`);
      }
      if (files.has(path)) throw new Error(`Duplicate upstream file: ${JSON.stringify(path)}`);
      files.add(path);
      const segments = path.split("/");
      for (const [index, name] of segments.entries()) {
        if (
          !name ||
          [".", "..", ".git"].includes(name.toLowerCase()) ||
          name.includes("\\") ||
          [...name].some((character) => character.charCodeAt(0) < 32) ||
          (process.platform === "win32" &&
            (/[<>:"|?*]/.test(name) ||
              /[. ]$/.test(name) ||
              /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.]|$)/i.test(name)))
        ) {
          throw new Error(`Unsupported upstream path: ${JSON.stringify(path)}`);
        }
        const prefix = segments.slice(0, index + 1).join("/");
        const key = process.platform === "win32" ? prefix.toLowerCase() : prefix;
        const previous = paths.get(key);
        if (previous !== undefined && previous !== prefix)
          throw new Error(
            `Upstream paths collide: ${JSON.stringify(previous)} and ${JSON.stringify(prefix)}`,
          );
        paths.set(key, prefix);
      }
      return { path, object, executable: mode === "100755" };
    });
}

function readBlobs(git, files) {
  if (files.length === 0) return new Map();
  const objects = [...new Set(files.map(({ object }) => object))];
  const output = git(["cat-file", "--batch"], `${objects.join("\n")}\n`);
  const blobs = new Map();
  let offset = 0;
  for (const object of objects) {
    const newline = output.indexOf(10, offset);
    const [id, type, sizeText] = output.toString("ascii", offset, newline).split(" ");
    const size = Number(sizeText);
    const start = newline + 1;
    const end = start + size;
    if (
      newline < 0 ||
      id !== object ||
      type !== "blob" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      end >= output.length ||
      output[end] !== 10
    ) {
      throw new Error(`Cannot read pinned upstream Git blob ${object}`);
    }
    blobs.set(object, output.subarray(start, end));
    offset = end + 1;
  }
  if (offset !== output.length) throw new Error("Unexpected upstream Git object output");
  return blobs;
}

/** Read exact Git objects once so every attempt and replay uses the same bytes. */
export function loadPinnedUpstream(declaration, repositories) {
  const repository = declaration?.repository;
  const commit = declaration?.commit;
  let url;
  if (typeof repository === "string") {
    try {
      url = new URL(repository);
    } catch {
      // Validate below without echoing a rejected URL or any embedded credentials.
    }
  }
  if (
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    typeof commit !== "string" ||
    !sha.test(commit)
  ) {
    throw new Error("upstream requires an HTTPS repository URL and a full Git commit SHA");
  }
  const local =
    repositories && Object.hasOwn(repositories, repository) ? repositories[repository] : undefined;
  if (typeof local !== "string" || !local.trim()) {
    throw new Error(`No local upstream repository configured for ${repository}`);
  }
  const checkout = resolve(local);
  const git = gitObjectReader(checkout);
  const pinned = commit.toLowerCase();
  try {
    const bare = git(["rev-parse", "--is-bare-repository"]).toString("utf8").trim() === "true";
    const root = git(["rev-parse", bare ? "--absolute-git-dir" : "--show-toplevel"])
      .toString("utf8")
      .replace(/\r?\n$/, "");
    if (
      checkoutKey(root) !== checkoutKey(checkout) ||
      git(["rev-parse", "--verify", `${pinned}^{commit}`])
        .toString("ascii")
        .trim() !== pinned
    ) {
      throw new Error("Repository root or commit does not match");
    }
  } catch (error) {
    throw new Error(
      `Cannot verify pinned commit ${pinned} in the local repository for ${repository}`,
      { cause: error },
    );
  }
  const files = trackedFiles(git(["ls-tree", "-r", "-z", "--full-tree", pinned]));
  const blobs = readBlobs(git, files);
  return { identity: { repository, commit: pinned }, files, blobs };
}

export function writePinnedUpstream(snapshot, destination) {
  mkdirSync(destination, { recursive: true });
  for (const file of snapshot.files) {
    const output = join(destination, file.path);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, snapshot.blobs.get(file.object), {
      mode: file.executable ? 0o755 : 0o644,
    });
  }
}
