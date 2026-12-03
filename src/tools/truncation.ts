// ============================================================
// Tool Result Spill — bound model-facing result size (M30)
// ============================================================
// Replaces per-tool hard truncation (e.g. Bash's old 30k char cut) with a
// uniform "spill to disk" pass. When a tool's model-facing text exceeds its
// `maxResultSizeChars`, the FULL text is written to a workspace file and the
// model receives a preview (head + tail) plus the path — which it can `Read`
// to recover the rest. The UI still renders the full `formatted` result; only
// the model's history copy is bounded, keeping the context window small while
// losing nothing.
//
// Design notes:
//   - The spill file lives under `.ccr/tool-results/` INSIDE the workspace so
//     the model's read tool (workspace-confined) can open it. `.ccr/` is
//     dot-prefixed, so Glob (dot:false) and ripgrep (hidden-skip) ignore it,
//     and it is gitignored.
//   - Read opts out of routine truncation. After a context overflow, the
//     loop may archive a large Read result and ask the model to page it.
//   - Write failures NEVER throw or lose the turn: we fall back to an in-memory
//     head+tail truncation so the model still gets a bounded, usable result.
//   - CRITICAL FIX (P0-1): truncation now happens at API call time, NOT in
//     STEP 6. The message history and session snapshot always store the FULL
//     result. This ensures resume after a spill correctly restores the full
//     tool output for the next model call.
// ============================================================

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolResultArchive } from "../types.js";
import { renameSyncWithRetry } from "../utils/atomic-rename.js";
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
 * Build a head+tail preview joined by an elision marker noting the spill target.
 * Head/tail lengths are capped by both the fixed limits and the budget (~60% /
 * ~20% of it) so the preview is always meaningfully shorter than both the
 * budget and the original — never longer, even for a result only slightly over
 * a small cap.
 */
function preview(content: string, budget: number, note: string): string {
  const headLen = Math.min(HEAD_CHARS, Math.max(1, Math.floor(budget * 0.6)));
  const tailLen = Math.min(TAIL_CHARS, Math.max(1, Math.floor(budget * 0.2)));
  const head = content.slice(0, headLen);
  const tail = content.slice(content.length - tailLen);
  return `${head}\n\n[... result truncated — ${note} ...]\n\n${tail}`;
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
): { truncated: false } | { truncated: true; preview: string; originalLength: number } {
  if (content.length <= maxChars) {
    return { truncated: false };
  }
  return {
    truncated: true,
    preview: preview(
      content,
      maxChars,
      `result too long (${content.length} chars), shown head + tail only`,
    ),
    originalLength: content.length,
  };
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
  return (
    spillToolResultPreview(formatted, opts)?.preview ??
    preview(
      formatted,
      maxChars,
      `result too long (${formatted.length} chars), shown head + tail only`,
    )
  );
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
    if (!path.isAbsolute(entry.path)) continue;
    const relative = path.relative(root, entry.path);
    if (
      path.dirname(relative) !== SPILL_DIR ||
      !/^[\w-]+-[a-f0-9]{32}\.txt$/.test(path.basename(relative))
    )
      continue;
    const target = resolveAllowedWorkspaceFile(relative, root);
    if (!target.ok || target.path !== entry.path) continue;
    try {
      if (!fs.lstatSync(entry.path).isFile()) continue;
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
