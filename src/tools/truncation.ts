// ============================================================
// Tool Result Spill — bound model-facing result size (M30)
// ============================================================
// Provider requests preview large results. The original stays in the session
// and can be paged with RestoreContext. Context recovery can also archive it
// in the workspace before replacing a message with a shorter preview.
//
// Design notes:
//   - The spill file lives under `.ccr/tool-results/` INSIDE the workspace so
//     the model's read tool (workspace-confined) can open it. `.ccr/` is
//     dot-prefixed, so Glob (dot:false) and ripgrep (hidden-skip) ignore it,
//     and it is gitignored.
//   - Read opts out of routine truncation. After a context overflow, the
//     loop may archive a large Read result and ask the model to page it.
//   - Archive writes return a reference only after the exact bytes are stored.
//     Callers can keep the original in memory if the write fails.
// ============================================================

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  isPendingToolResult,
  isToolResultError,
  type Tool,
  type ToolResultArchive,
  type ToolResultMessage,
} from "../types.js";
import { renameSyncWithRetry } from "../utils/atomic-rename.js";
import { resolveTool } from "./utils/official-names.js";
import { resolveAllowedWorkspaceFile } from "./utils/path.js";

/**
 * Default cap on model-facing result chars. Matches the old Bash hard-truncate
 * threshold so behavior is familiar; tools opt out (Read) or tighten as needed.
 */
export const DEFAULT_MAX_RESULT_CHARS = 30_000;

/** Max chars kept from the start of an oversized result in the preview. */
const HEAD_CHARS = 12_000;
/** Max chars kept from the end of an oversized result in the preview. */
const TAIL_CHARS = 4_000;

/** Workspace-relative directory where spilled results are written. */
export const SPILL_DIR = path.join(".ccr", "tool-results");

export interface SpillOptions {
  /** Recorded outcome, used to select diagnostic text from failed shell runs. */
  isError?: boolean;
  /** Per-tool cap; results longer than this spill. Defaults to DEFAULT_MAX_RESULT_CHARS. */
  maxChars?: number;
  /** Tool name — used in the spill filename and the model-facing notice. */
  toolName: string;
  /** Absolute workspace root; the spill file is written under it. */
  workspaceRoot: string;
  /** Session id — namespaces spill files so concurrent sessions don't collide. */
  sessionId: string;
}

/**
 * Divide the excerpt allowance between the head and tail. A failed shell
 * command can use part of the head allowance for diagnostic lines in the middle.
 * The marker is additional to the character allowance.
 */
function preview(content: string, budget: number, note: string, failedShell = false): string {
  const headLen = Math.min(HEAD_CHARS, Math.max(1, Math.floor(budget * 0.6)));
  const tailLen = Math.min(TAIL_CHARS, Math.max(1, Math.floor(budget * 0.2)));
  const tail = content.slice(content.length - tailLen);
  const marker = `\n\n[... result truncated — ${note} ...]\n\n`;
  if (failedShell && headLen >= 1024) {
    // Spend part of the existing head allowance on the first omitted diagnostic.
    // Copy original output verbatim, including diff signs, stack locations and values.
    const window = Math.min(4000, Math.floor(headLen / 3));
    const headEnd = headLen - window;
    const omittedEnd = content.length - tailLen;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: test reporters colorize failure labels with ANSI SGR sequences.
    const failure =
      /^[ \t]*(?:\x1b\[[\d;]*m)*(?:(not ok\b[^\r\n]*)|AssertionError\b|E[ \t]+(?:assert\b|AssertionError\b)|FAIL[ \t]+\S|[✖×][ \t]+\S)/gm;
    failure.lastIndex = headEnd;
    for (
      let match = failure.exec(content);
      match && match.index < omittedEnd;
      match = failure.exec(content)
    ) {
      if (match[1] && /\s#\s*(?:TODO|SKIP)\b/i.test(match[1])) continue;
      const excerpt = content.slice(match.index, Math.min(match.index + window, omittedEnd));
      return `${content.slice(0, headEnd)}${marker}[Output at character ${match.index}]\n${excerpt}\n\n[...]\n\n${tail}`;
    }
  }
  return `${content.slice(0, headLen)}${marker}${tail}`;
}

/**
 * P0-1 Fix: Truncate a tool result text for the API call, returning a
 * preview if it exceeds maxChars. This is called at API-call time (in the
 * adapters), NOT when storing results in message history.
 *
 * Unlike spillIfLarge, this never writes to disk — it is a pure in-memory
 * truncation. The full `formatted` text is returned when under budget.
 *
 * Used by: llm-adapter.ts, anthropic-adapter.ts (truncate tool result content
 * in the messages array before sending to the LLM API).
 */
export function truncateToolResult(
  content: string,
  maxChars: number,
  options?: { failedShell: boolean; canRestore?: boolean },
): { truncated: false } | { truncated: true; preview: string; originalLength: number } {
  if (content.length <= maxChars) {
    return { truncated: false };
  }
  return {
    truncated: true,
    preview: preview(
      content,
      maxChars,
      `result too long (${content.length} chars), ${options?.failedShell ? "showing selected output" : "shown head + tail only"}` +
        (options?.canRestore
          ? "; page the original with RestoreContext using this tool call ID"
          : ""),
      options?.failedShell,
    ),
    originalLength: content.length,
  };
}

/** Both provider protocols see the same excerpt. The session retains the original. */
export function modelToolResultText(message: ToolResultMessage, tools: Tool[]): string {
  const tool = resolveTool(message.name ?? "", tools);
  const maxChars = tool?.maxResultSizeChars || DEFAULT_MAX_RESULT_CHARS;
  if (message.content.length <= maxChars) return message.content;
  const failedShell = isShell(tool?.name ?? message.name) && isToolResultError(message);
  const truncated = truncateToolResult(message.content, maxChars, {
    failedShell,
    canRestore: !isPendingToolResult(message) && !!resolveTool("RestoreContext", tools),
  });
  return truncated.truncated ? truncated.preview : message.content;
}

function isShell(name: string | undefined): boolean {
  return /^(?:bash|powershell)$/i.test(name ?? "");
}

/**
 * Return the model-facing text for a tool result, spilling to disk when it
 * exceeds `maxChars`. Pure passthrough when under budget or when maxChars is
 * Infinity. Never throws: on a write error it degrades to an in-memory
 * head+tail truncation.
 *
 * NOTE: This function is kept for backward compatibility with any external
 * callers that still want a spill-to-disk path. The agent loop uses the
 * strict archive helper below to keep the original available on recovery.
 */
export function spillIfLarge(formatted: string, opts: SpillOptions): string {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_RESULT_CHARS;
  if (formatted.length <= maxChars) return formatted;
  const archive = spillToolResultPreview(formatted, opts);
  if (archive) return archive.preview;
  const fallback = truncateToolResult(formatted, maxChars, {
    failedShell: opts.isError === true && isShell(opts.toolName),
  });
  return fallback.truncated ? fallback.preview : formatted;
}

/** Return a short model preview only after the exact original has been written. */
export function spillToolResultPreview(
  formatted: string,
  opts: SpillOptions,
): { preview: string; path: string } | undefined {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_RESULT_CHARS;
  if (formatted.length <= maxChars) return undefined;

  const totalChars = formatted.length;
  try {
    const safeName = opts.toolName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
    const safeSession = opts.sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
    const bytes = Buffer.from(formatted, "utf8");
    const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 32);
    const relative = path.join(SPILL_DIR, `${safeSession}-${safeName}-${digest}.txt`);
    const root = fs.realpathSync.native(opts.workspaceRoot);
    const target = resolveAllowedWorkspaceFile(relative, opts.workspaceRoot);
    if (!target.ok || path.relative(root, target.path) !== relative) return undefined;
    const shortened = preview(
      formatted,
      maxChars,
      `full ${totalChars}-char result written to ${target.path}; use the read tool on that path with offset and limit to view it in sections`,
      opts.isError && isShell(opts.toolName),
    );
    if (shortened.length >= totalChars) return undefined;
    const archived = { preview: shortened, path: target.path };
    fs.mkdirSync(path.dirname(target.path), { recursive: true, mode: 0o700 });
    const verified = resolveAllowedWorkspaceFile(relative, opts.workspaceRoot);
    if (!verified.ok || verified.path !== target.path) return undefined;
    try {
      const stored = fs.lstatSync(target.path);
      return stored.isFile() &&
        stored.size === bytes.length &&
        fs.readFileSync(target.path).equals(bytes)
        ? archived
        : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
    }
    const temp = `${target.path}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
      renameSyncWithRetry(temp, target.path);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return archived;
  } catch {
    return undefined;
  }
}

function resolveToolResultArchive(archivePath: string, root: string): string | undefined {
  if (!path.isAbsolute(archivePath)) return undefined;
  const relative = path.relative(root, archivePath);
  const digest = /^[\w-]+-([a-f0-9]{32})\.txt$/.exec(path.basename(relative))?.[1];
  if (!digest || path.dirname(relative) !== SPILL_DIR) return undefined;
  const target = resolveAllowedWorkspaceFile(relative, root);
  if (!target.ok || target.path !== archivePath) return undefined;
  return fs.lstatSync(archivePath).isFile() ? digest : undefined;
}

/** Read a UTF-16 range and verify the archive without buffering the entire file. */
export async function readToolResultArchive(
  archivePath: string,
  workspaceRoot: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<{ content: string; total: number } | undefined> {
  try {
    const root = fs.realpathSync.native(workspaceRoot);
    const expected = resolveToolResultArchive(archivePath, root);
    if (!expected) return undefined;

    const file = await fs.promises.open(
      archivePath,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size === 0) return undefined;
      const decoder = new StringDecoder("utf8");
      const hash = createHash("sha256");
      let total = 0;
      let content = "";
      const append = (text: string) => {
        if (total < end && total + text.length > start)
          content += text.slice(Math.max(0, start - total), end - total);
        total += text.length;
      };
      for await (const bytes of file.createReadStream({
        autoClose: false,
        end: stat.size - 1,
        signal,
      })) {
        hash.update(bytes);
        append(decoder.write(bytes));
      }
      append(decoder.end());
      return hash.digest("hex").slice(0, 32) === expected ? { content, total } : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

/** Render only references to existing archives in the active workspace. */
export function formatToolResultArchives(
  entries: ToolResultArchive[],
  workspaceRoot: string,
): string {
  let root: string;
  try {
    root = fs.realpathSync.native(workspaceRoot);
  } catch {
    return "";
  }
  const lines: string[] = [];
  for (const entry of entries) {
    try {
      if (!resolveToolResultArchive(entry.path, root)) continue;
      lines.push(
        JSON.stringify({
          toolCallId: entry.toolCallId.slice(0, 200),
          toolName: entry.toolName.slice(0, 64),
          path: entry.path,
        }),
      );
    } catch {
      // An archive may have been removed since the session was saved.
    }
  }
  return lines.join("\n");
}
