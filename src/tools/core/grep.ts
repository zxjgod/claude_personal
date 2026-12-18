// ============================================================
// Grep Tool
// ============================================================

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { Script } from "node:vm";
import fg from "fast-glob";
import { z } from "zod";
import { isBlockedPath } from "../../permissions.js";
import { readFileVersion } from "../../read-tracker.js";
import type { Tool, ToolResult } from "../../types.js";
import { cachedFileListing } from "../../utils/fs-cache.js";
import { buildTool } from "../registry.js";
import { isBinary } from "../utils/file.js";
import {
  formatRipgrepPositions,
  grepPosition,
  parseRipgrepPositions,
  type RipgrepMatch,
} from "../utils/grep-positions.js";
import { resolveInWorkspace } from "../utils/path.js";

const execFileAsync = promisify(execFile);

const DEFAULT_HEAD_LIMIT = 250;
const MAX_GREP_OUTPUT_BYTES = 10 * 1024 * 1024;
class RipgrepUnavailableError extends Error {}

// Packaged ripgrep binary (M37). `@vscode/ripgrep` is a thin shim that resolves
// the correct per-platform binary from an optional dependency and exports its
// absolute path as `rgPath`. It THROWS when that platform package is absent,
// which callers treat as "no rg available" → the Node.js fallback runs instead.
// Memoized so the (lazy) dynamic import happens once per process, not per call.
let rgPathPromise: Promise<string> | undefined;

async function resolveRgPath(): Promise<string> {
  rgPathPromise ??= import("@vscode/ripgrep").then((m) => m.rgPath);
  return rgPathPromise;
}

const GrepSchema = z.strictObject({
  pattern: z.string().describe("The regular expression pattern to search for in file contents"),
  path: z.string().optional().describe("File or directory to search in (default: workspace root)"),
  type: z.string().optional().describe("File type to search (e.g. 'js', 'ts', 'py', 'rust')"),
  "-i": z.boolean().optional().describe("Case-insensitive search (default: false)"),
  "-A": z
    .number()
    .int()
    .min(0)
    .max(1000)
    .optional()
    .describe("Number of lines to show after each match (rg -A)"),
  "-B": z
    .number()
    .int()
    .min(0)
    .max(1000)
    .optional()
    .describe("Number of lines to show before each match (rg -B)"),
  "-C": z
    .number()
    .int()
    .min(0)
    .max(1000)
    .optional()
    .describe("Number of lines to show before and after each match (rg -C)"),
  output_mode: z
    .enum(["content", "files_with_matches", "count", "positions"])
    .optional()
    .describe(
      "Output mode: content (default), files_with_matches (file paths), count (per-file counts), or positions (one JSON record per single-line match)",
    ),
  head_limit: z
    .number()
    .int()
    .min(0)
    .max(10000)
    .optional()
    .describe(`Limit output to first N lines (default: ${DEFAULT_HEAD_LIMIT})`),
  offset: z
    .number()
    .int()
    .min(0)
    .max(10000)
    .optional()
    .describe("Skip the first N results, for paging past a previous call's head_limit window"),
  "-n": z.boolean().optional().describe("Show line numbers (default: true)"),
  "-o": z.boolean().optional().describe("Only output the matching part of each line"),
  "-e": z.boolean().optional().describe("Extended regex (PCRE2 features like lookahead)"),
  multiline: z.boolean().optional().describe("Multiline mode (^ and $ match line boundaries)"),
  glob: z.string().optional().describe("Glob pattern to filter files (e.g. '*.ts')"),
  /** Deprecated alias for `glob`, retained for back-compat. */
  include: z.string().optional().describe("Deprecated alias for glob"),
});
type GrepInput = z.infer<typeof GrepSchema>;

// rg has no "--no-..." spelling for `-e`/`-o`; these are pure add-ons.
// `type` maps to `--type <t>`, which relies on rg's built-in type table.
const TYPE_GLOB: Record<string, string> = {
  js: "**/*.{js,jsx,mjs,cjs}",
  ts: "**/*.{ts,tsx,mts,cts}",
  py: "**/*.py",
  rust: "**/*.rs",
  go: "**/*.go",
  json: "**/*.json",
  md: "**/*.md",
  sh: "**/*.sh",
  css: "**/*.css",
  html: "**/*.html",
};

function summarize(mode: GrepInput["output_mode"], count: number): string {
  if (mode === "files_with_matches" || mode === "count") {
    return count === 1 ? "1 file" : `${count} files`;
  }
  return count === 1 ? "1 match" : `${count} matches`;
}

export const GrepTool: Tool = buildTool({
  name: "grep",
  description: "Search file contents with regex",
  promptDescription:
    "Search file contents with a regex pattern. Uses ripgrep (fast, respects .gitignore). " +
    "Parameters: pattern (required, regex), path (optional, file or dir, default workspace root), " +
    "type (optional, file type like 'js'/'py'), -i (case-insensitive), -A/-B/-C (context lines), " +
    "output_mode (content | files_with_matches | count | positions), head_limit (default 250), " +
    "offset (skip the first N results, for paging past a head_limit window), " +
    "-n (line numbers, default true), -o (only matching part), -e (extended regex), " +
    "multiline (^/$ match lines), glob (file filter like '*.ts'). " +
    "Returns matching lines as 'path:line:content'. In positions mode, returns one JSON record per match with file_path, line, column (1-based UTF-16), and match; omits context lines and requires a single-line pattern.",
  schema: GrepSchema,
  isReadOnly: true,
  isConcurrencySafe: true,

  async call(input, context): Promise<ToolResult> {
    if (input.output_mode === "positions" && input.multiline)
      return { content: "", error: "positions mode requires a single-line search." };
    // Resolve `path` through the workspace containment check so an absolute
    // path cannot override the workspace root and search/read files outside it.
    let searchDir: string;
    if (input.path) {
      const resolution = resolveInWorkspace(
        input.path,
        context.workspaceRoot,
        context.allowedDirectories,
      );
      if (!resolution.ok) {
        return { content: "", error: resolution.error };
      }
      searchDir = resolution.path;
    } else {
      searchDir = context.workspaceRoot;
    }
    if (isBlockedPath(searchDir, context.workspaceRoot)) {
      return { content: "", error: "Access denied: search target is a blocked path" };
    }
    if (!fs.existsSync(searchDir)) {
      // Check up front: a statSync ENOENT deeper down would masquerade as "rg
      // binary missing" (same error code) and reroute into the Node fallback,
      // surfacing as a confusing generic failure instead of a clear message.
      return { content: "", error: `Path not found: ${searchDir}` };
    }

    // Prefer ripgrep (fast, gitignore-aware); fall back to a Node.js scan.
    try {
      return await runRipgrep(
        input,
        searchDir,
        context.workspaceRoot,
        context.abortSignal,
        context.allowedDirectories,
      );
    } catch (error) {
      const execError = error as Record<string, unknown>;
      // Interrupt: ripgrep subprocess was killed. Do not fall back.
      if (context.abortSignal?.aborted || execError.name === "AbortError") {
        return { content: "Search aborted.", metadata: { aborted: true } };
      }
      // rg exit code 1 with empty stdout means "no matches" (not an error).
      if (execError.code === 1 && execError.stdout === "") {
        return { content: "No matches found.", metadata: { linesRead: 0, summary: "No matches" } };
      }
      if (!(error instanceof RipgrepUnavailableError) && execError.code !== "ENOENT") {
        return {
          content: "",
          error: String(execError.stderr || execError.message || "Search failed"),
        };
      }
      return runNodeFallback(input, searchDir, context);
    }
  },

  async checkPermissions(_input, _context) {
    return { allowed: true }; // Read-only
  },
});

function makeAbortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Await `promise`, but reject with the CALLER'S OWN AbortError as soon as its
 * signal fires. The shared promise itself is left running — other callers
 * racing the same promise still receive its result (or its genuine error).
 */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function runRipgrep(
  input: GrepInput,
  searchDir: string,
  workspaceRoot: string,
  abortSignal?: AbortSignal,
  allowedDirectories: string[] = [],
): Promise<ToolResult> {
  // Resolve the PACKAGED ripgrep binary instead of a host `rg` on PATH. This
  // removes the hidden host dependency, fixes the old path's cmd.exe quoting
  // breakage on Windows, and keeps the whole search as a direct argv → execFile
  // call (no shell layer, no injection surface). If the platform binary is
  // unavailable (optionalDependencies missing), this throws and the caller
  // falls back to runNodeFallback.
  let rgPath: string;
  try {
    rgPath = await resolveRgPath();
  } catch {
    throw new RipgrepUnavailableError("packaged ripgrep binary unavailable for this platform");
  }

  // Build the rg invocation as an argv array passed to execFile rather than a
  // shell-quoted string. The old code used Unix single-quotes (`--glob '*.ts'`,
  // `'${pattern}'`) which are not valid quoting under cmd.exe — the project's
  // primary shell on Windows — so the main rg path was effectively broken there
  // and silently fell back. execFile passes args verbatim with no shell, so the
  // same argv works on every platform and there is no injection surface.
  const argv = [
    rgPath,
    "--no-config",
    "--line-number",
    "--no-heading",
    "--color",
    "never",
    "--glob",
    "!node_modules",
    "--glob",
    "!.git",
  ];

  const positions = input.output_mode === "positions";
  if (input["-i"]) argv.push("-i");
  if (positions) {
    // Work in raw file bytes (including a UTF-8 BOM) and emit only the matches,
    // so even a multi-megabyte line can yield a short coordinate record.
    argv.push(
      "--null",
      "--column",
      "--byte-offset",
      "--only-matching",
      "--encoding",
      "none",
      "--crlf",
      "--sort",
      "path",
    );
  } else {
    if (input["-A"] != null) argv.push("-A", String(input["-A"]));
    if (input["-B"] != null) argv.push("-B", String(input["-B"]));
    if (input["-C"] != null) argv.push("-C", String(input["-C"]));
    if (input["-n"] === false) argv.push("--no-line-number");
    if (input["-o"]) argv.push("--only-matching");
  }
  if (input["-e"]) argv.push("--pcre2");
  if (input.multiline) argv.push("--multiline");
  if (input.type) argv.push("--type", input.type);

  switch (input.output_mode) {
    case "files_with_matches":
      argv.push("--files-with-matches");
      break;
    case "count":
      argv.push("--count");
      break;
    default:
      break;
  }

  // `glob` is the canonical filter; `include` is a deprecated alias.
  const fileFilter = input.glob ?? input.include;
  if (fileFilter) argv.push("--glob", fileFilter);

  // `--` terminates option parsing, so a pattern beginning with `-` (e.g.
  // "-foo", "-\d+") is treated as the regex, not a ripgrep flag.
  // Enumerate names first, then apply the same policy as Read BEFORE rg opens
  // any content. Ignore globs alone are not a security boundary: explicit
  // paths and user-supplied globs override them.
  let candidates: string[];
  if (fs.statSync(searchDir).isFile()) {
    candidates = [searchDir];
  } else {
    // M3: the candidate listing is TTL-cached (shared with Glob, invalidated
    // by tool-mediated writes). The search over the files is NOT cached.
    // The producer must NOT capture this caller's abortSignal: the promise is
    // SHARED with concurrent callers, and one caller's abort would reject the
    // shared listing for everyone else (who then misreport "Search aborted"
    // without ever being aborted). The listing runs under its own 30s
    // timeout; each caller races its OWN abort against the shared promise.
    const listing = cachedFileListing(
      searchDir,
      `rgfiles|${input.type ?? ""}|${fileFilter ?? ""}`,
      async () => {
        const listArgs = [
          "--no-config",
          "--files",
          "--null",
          "--glob",
          "!node_modules",
          "--glob",
          "!.git",
        ];
        if (input.type) listArgs.push("--type", input.type);
        if (fileFilter) listArgs.push("--glob", fileFilter);
        listArgs.push("--", searchDir);
        const listed = await execFileAsync(rgPath, listArgs, {
          timeout: 30_000,
          maxBuffer: 10 * 1024 * 1024,
        });
        return listed.stdout.split("\0").filter(Boolean);
      },
    );
    candidates = await raceAbort(listing, abortSignal);
  }
  const files = [
    ...new Set(
      candidates.flatMap((file) => {
        const resolved = resolveInWorkspace(file, workspaceRoot, allowedDirectories);
        return resolved.ok &&
          !isBlockedPath(file, workspaceRoot) &&
          !isBlockedPath(resolved.path, workspaceRoot)
          ? [resolved.path]
          : [];
      }),
    ),
  ];
  if (positions) files.sort();
  let stdout = "";
  let sizeCapped = false;
  const positioned: RipgrepMatch[] = [];
  const headLimit = input.head_limit ?? DEFAULT_HEAD_LIMIT;
  const offset = Math.max(0, input.offset ?? 0);
  let seenPositions = 0;
  let positionBytes = 0;
  // Bound argv length on Windows and the accumulated result across batches.
  for (let i = 0; i < files.length; i += 32) {
    const batch = files.slice(i, i + 32);
    const args = [...argv.slice(1), "--with-filename", "--", input.pattern, ...batch];
    const versions = positions
      ? new Map(
          await Promise.all(
            batch.map(
              async (file) => [file, readFileVersion(await fs.promises.stat(file))] as const,
            ),
          ),
        )
      : undefined;
    try {
      const result = await execFileAsync(rgPath, args, {
        timeout: 30_000,
        maxBuffer: MAX_GREP_OUTPUT_BYTES,
        signal: abortSignal,
      });
      if (versions) {
        for (const match of parseRipgrepPositions(result.stdout, versions)) {
          if (seenPositions++ < offset) continue;
          const byteColumn = match.byteOffset - match.lineStart + 1;
          const bytes =
            Buffer.byteLength(grepPosition(match.filePath, match.line, byteColumn, match.match)) +
            1;
          if (positioned.length === headLimit || positionBytes + bytes > MAX_GREP_OUTPUT_BYTES) {
            sizeCapped = true;
            break;
          }
          positioned.push(match);
          positionBytes += bytes;
        }
      } else {
        stdout += result.stdout;
      }
    } catch (error) {
      if ((error as { code?: number }).code !== 1) throw error;
    }
    if (sizeCapped) break;
    if (stdout.length >= MAX_GREP_OUTPUT_BYTES) {
      sizeCapped = true;
      break;
    }
  }

  if (positions) {
    const rows = await formatRipgrepPositions(
      positioned,
      workspaceRoot,
      allowedDirectories,
      abortSignal,
    );
    return {
      content: rows.length ? rows.join("\n") : "No matches found.",
      truncated: sizeCapped,
      metadata: {
        linesRead: rows.length,
        summary: rows.length ? summarize("positions", rows.length) : "No matches",
      },
    };
  }

  const rawLines = stdout.trim().split("\n").filter(Boolean);
  // Official `offset` pages past a previous call's window: skip the first N
  // results, then apply head_limit to what remains, so consecutive calls with
  // head_limit=100 / offset=0,100,200 walk the whole result set exactly once.
  const skip = Math.min(offset, rawLines.length);
  const windowed = rawLines.slice(skip);
  // Stopping early on the size cap leaves later batches unsearched — the
  // result is incomplete even when the line count fits under headLimit.
  const truncated = windowed.length > headLimit || sizeCapped;
  const lines = windowed.slice(0, headLimit);

  if (lines.length === 0) {
    return { content: "No matches found.", metadata: { linesRead: 0, summary: "No matches" } };
  }

  return {
    content: lines.join("\n"),
    truncated,
    metadata: {
      linesRead: lines.length,
      summary: summarize(input.output_mode, windowed.length),
    },
  };
}

async function runNodeFallback(
  input: GrepInput,
  searchDir: string,
  context: { workspaceRoot: string; abortSignal?: AbortSignal; allowedDirectories?: string[] },
): Promise<ToolResult> {
  // Fallback: fast-glob + manual regex search, honoring the common options.
  // A `glob`/`include` filter wins over `type` when both are given (the model
  // rarely passes both; rg already handles the combination exactly).
  const patterns: string[] = [];
  const pattern = input.glob || input.include;
  if (pattern) patterns.push(pattern);
  else if (input.type && TYPE_GLOB[input.type]) patterns.push(TYPE_GLOB[input.type]);
  if (patterns.length === 0) patterns.push("**/*");

  const files = fs.statSync(searchDir).isFile()
    ? [searchDir]
    : await fg(patterns, {
        cwd: searchDir,
        ignore: ["**/node_modules/**", "**/.git/**"],
        absolute: true,
        onlyFiles: true,
        followSymbolicLinks: false,
      });

  if (input["-e"]) {
    return {
      content: "",
      error: "Extended PCRE2 search is unavailable without ripgrep.",
    };
  }
  const positions = input.output_mode === "positions";
  if (positions) files.sort();
  const flags = `g${input["-i"] ? "i" : ""}${input.multiline ? "m" : ""}${positions ? "u" : ""}`;
  try {
    new RegExp(input.pattern, flags);
  } catch {
    return { content: "", error: `Invalid regex pattern: ${input.pattern}` };
  }

  const headLimit = input.head_limit ?? DEFAULT_HEAD_LIMIT;
  // The collection loop must produce the skipped prefix too, otherwise `offset`
  // would page a window that is shorter than head_limit. See runRipgrep.
  const skip = Math.max(0, input.offset ?? 0);
  const collectLimit = skip + headLimit + (positions ? 1 : 0);
  const results: string[] = [];
  const fileMatchCount = new Map<string, number>();
  // Both bounds below are WALL-CLOCK. CI runners are heavily oversubscribed
  // (4 fork workers on 2 vCPUs), so a descheduled process can trip them on
  // trivial inputs — scale them under CI only, keeping interactive latency
  // protection unchanged for real sessions.
  const ci = !!process.env.CI;
  const deadline = Date.now() + (ci ? 30_000 : 5000);
  const vmTimeout = ci ? 2000 : 100;
  // Execute all matching for one bounded file under V8's interruptible VM
  // deadline. A JS timer around regex.test cannot interrupt backtracking.
  const matcher = new Script(`
    const regex = new RegExp(pattern, flags);
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      regex.lastIndex = 0;
      const first = regex.exec(lines[i]);
      if (!first) continue;
      const matches = [];
      if (only) {
        let match = first;
        while (match && matches.length < limit) {
          matches.push([match[0], match.index]);
          if (match.index === regex.lastIndex) {
            regex.lastIndex += regex.unicode && lines[i].codePointAt(regex.lastIndex) > 0xffff ? 2 : 1;
          }
          match = regex.exec(lines[i]);
        }
      }
      hits.push([i, matches]);
    }
    hits;
  `);

  for (const candidate of files) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (context.abortSignal?.aborted)
      return { content: "Search aborted.", metadata: { aborted: true } };
    // Satisfied results beat the deadline: a full page is complete,
    // whereas the timeout branch would discard it.
    if (results.length >= collectLimit) break;
    if (Date.now() >= deadline) return { content: "", error: "Fallback search timed out" };
    try {
      const resolved = resolveInWorkspace(
        candidate,
        context.workspaceRoot,
        context.allowedDirectories,
      );
      if (
        !resolved.ok ||
        isBlockedPath(candidate, context.workspaceRoot) ||
        isBlockedPath(resolved.path, context.workspaceRoot)
      )
        continue;
      const file = resolved.path;
      const stat = fs.statSync(file);
      if (stat.isDirectory() || stat.size > 1024 * 1024) continue;

      const bytes = fs.readFileSync(file);
      if (positions && isBinary(bytes)) continue;
      if (positions && readFileVersion(fs.statSync(file)) !== readFileVersion(stat))
        return { content: "", error: `File changed during the search: ${file}. Search again.` };
      const content = bytes.toString("utf-8");
      const contentLines = content.split("\n");
      if (positions && content.endsWith("\n")) contentLines.pop();
      const relPath = path.relative(context.workspaceRoot, file);

      const contextBefore = input["-B"] ?? input["-C"] ?? 0;
      const contextAfter = input["-A"] ?? input["-C"] ?? 0;
      // Honor -n:false (suppress line numbers) and -o (only matching substrings).
      const showLineNum = input["-n"] !== false;
      let hits: Array<[number, Array<[string, number]>]>;
      try {
        hits = matcher.runInNewContext(
          {
            pattern: input.pattern,
            flags,
            lines: positions ? contentLines.map((line) => line.replace(/\r$/, "")) : contentLines,
            only: positions || !!input["-o"],
            limit: collectLimit,
          },
          { timeout: vmTimeout },
        );
      } catch {
        return { content: "", error: "Fallback regex search timed out; simplify the pattern" };
      }
      for (const [i, matches] of hits) {
        if (input.output_mode === "files_with_matches") {
          fileMatchCount.set(relPath, 1);
          continue;
        }
        if (input.output_mode === "count") {
          fileMatchCount.set(relPath, (fileMatchCount.get(relPath) ?? 0) + 1);
          continue;
        }
        if (positions || input["-o"]) {
          // -o: emit each matching substring (context lines are not emitted with
          // -o; they would duplicate the match on the same line).
          for (const [match, index] of matches) {
            const row = positions
              ? grepPosition(file, i + 1, index + 1, match)
              : showLineNum
                ? `${relPath}:${i + 1}:${match}`
                : match;
            results.push(row);
            if (results.length >= collectLimit) break;
          }
        } else {
          // content mode: emit match lines with optional context
          const start = Math.max(0, i - contextBefore);
          const end = Math.min(contentLines.length - 1, i + contextAfter);
          for (let j = start; j <= end; j++) {
            const sep = j === i ? ":" : "-";
            const prefix = showLineNum ? `${relPath}:${j + 1}${sep}` : "";
            results.push(`${prefix}${contentLines[j].trim()}`);
          }
        }
        if (results.length >= collectLimit) break;
      }
    } catch {
      // Skip unreadable files
    }
  }

  if (input.output_mode === "files_with_matches") {
    const filesOut = [...fileMatchCount.keys()].slice(skip);
    return {
      content: filesOut.length === 0 ? "No matches found." : filesOut.join("\n"),
      truncated: filesOut.length > headLimit,
      metadata: {
        linesRead: filesOut.length,
        summary: summarize("files_with_matches", filesOut.length),
      },
    };
  }
  if (input.output_mode === "count") {
    const counts = [...fileMatchCount.entries()].slice(skip).map(([f, n]) => `${f}:${n}`);
    return {
      content: counts.length === 0 ? "No matches found." : counts.join("\n"),
      truncated: counts.length > headLimit,
      metadata: { linesRead: counts.length, summary: summarize("count", counts.length) },
    };
  }

  const windowed = results.slice(skip);
  const truncated = windowed.length > headLimit;
  const clipped = windowed.slice(0, headLimit);
  if (clipped.length === 0) {
    return { content: "No matches found.", metadata: { linesRead: 0, summary: "No matches" } };
  }
  return {
    content: clipped.join("\n"),
    truncated,
    metadata: { linesRead: clipped.length, summary: summarize("content", windowed.length) },
  };
}
