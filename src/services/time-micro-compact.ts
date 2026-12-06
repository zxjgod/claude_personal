// ============================================================
// Time-Based Micro-Compact (F5 wiring)
// ============================================================
// Clears old tool-result content when the conversation has been idle beyond
// a configured threshold (default 60 minutes). Orthogonal to the context
// pipeline's COUNT-based microcompact (context-pipeline.ts Layer 3): this one
// fires on WALL-CLOCK idleness, at session load — a resumed stale session
// starts cheaper without any in-loop cost.
//
// Trigger input priority:
//   1. explicit lastActivityMs (the caller passes the session's updatedAt —
//      production messages carry no reliable timestamp field)
//   2. a `timestamp` field stamped on the last assistant message (kept for
//      compatibility with older callers/tests)
//
// Config: getMicroCompactConfig() (env: CCR_MICROCOMPACT_ENABLED,
// CCR_MICROCOMPACT_GAP_MINUTES, CCR_MICROCOMPACT_KEEP_RECENT).
// ============================================================

import {
  collectToolResultArchives,
  evictionStub,
  hasFullToolResult,
  MAX_TOOL_RESULT_ARCHIVES,
  repeatedToolResultIds,
  TOOL_RESULT_ARCHIVE_MARKER,
} from "../context-pipeline.js";
import { spillToolResultPreview } from "../tools/truncation.js";
import { canonicalToolKey } from "../tools/utils/official-names.js";
import { isPendingToolResult, type Message, type ToolResultArchive } from "../types.js";
import { getMicroCompactConfig, type MicroCompactConfig } from "./micro-compact-config.js";

/** Marker replacing cleared tool result content. */
export const CLEARED_MESSAGE = "[Old tool result content cleared]";

export interface MicroCompactResult {
  messages: Message[];
  /** How many tool results were cleared this pass. */
  cleared: number;
  /** Estimated tokens saved (rough: content.length / 4). */
  tokensSaved: number;
}

interface ArchiveOptions {
  workspaceRoot: string;
  sessionId: string;
}

/**
 * Sessions may stamp messages with a capture time; the field lives outside the
 * core Message wire type, so reads go through this structural extension.
 */
type TimestampedMessage = Message & { timestamp?: number | string };

/**
 * Check if the time-based trigger should fire. An explicit `lastActivityMs`
 * (epoch) overrides per-message timestamps — the wiring at session load
 * passes the session's updatedAt, which is always present.
 */
function shouldTrigger(
  messages: Message[],
  lastActivityMs: number | undefined,
  config: MicroCompactConfig,
): boolean {
  if (!config.enabled) return false;

  let lastTime: number | undefined;
  if (typeof lastActivityMs === "number" && Number.isFinite(lastActivityMs)) {
    lastTime = lastActivityMs;
  } else {
    // Fall back to the most recent assistant message carrying a timestamp.
    let lastAssistant: Message | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === "assistant" && (m as TimestampedMessage).timestamp !== undefined) {
        lastAssistant = m;
        break;
      }
    }
    if (!lastAssistant) return false;
    try {
      lastTime = new Date(
        (lastAssistant as TimestampedMessage).timestamp as number | string,
      ).getTime();
    } catch {
      return false;
    }
  }
  if (!lastTime || !Number.isFinite(lastTime)) return false;

  const gapMinutes = (Date.now() - lastTime) / 60_000;
  return gapMinutes >= config.gapThresholdMinutes;
}

/** Collect compactable calls in encounter order, excluding ambiguous legacy IDs. */
function collectCompactableToolCalls(messages: Message[], compactableTools: Set<string>) {
  const calls = new Map<string, string>();
  const seen = new Set<string>();
  const repeated = repeatedToolResultIds(messages);
  for (const msg of messages) {
    if (msg.role === "assistant" && msg.tool_calls) {
      for (const call of msg.tool_calls) {
        if (seen.has(call.id)) repeated.add(call.id);
        seen.add(call.id);
        const name = canonicalToolKey(call.function.name);
        if (compactableTools.has(name)) calls.set(call.id, name);
      }
    }
  }
  for (const id of repeated) calls.delete(id);
  return calls;
}

/**
 * Rough token estimation for saved content (4 chars ≈ 1 token).
 */
function estimateTokens(content: string): number {
  return Math.ceil(content.length / 4);
}

/**
 * Time-based micro-compact: clear old tool-result content when the
 * conversation has been idle beyond the configured threshold. With archive
 * storage, remove only exact results that are safely recoverable from disk.
 *
 * Returns the original messages array (same reference) when no clearing
 * happens, so callers can cheaply detect "no change".
 */
export function microCompactByTime(
  messages: Message[],
  lastActivityMs?: number,
  archiveOptions?: ArchiveOptions,
): MicroCompactResult {
  const config = getMicroCompactConfig();

  if (!shouldTrigger(messages, lastActivityMs, config)) {
    return { messages, cleared: 0, tokensSaved: 0 };
  }

  const calls = collectCompactableToolCalls(messages, config.compactableTools);
  // Keep the most recent N results (floor at 1 to never clear everything)
  const keepRecent = Math.max(1, config.keepRecent);
  if (calls.size <= keepRecent) {
    return { messages, cleared: 0, tokensSaved: 0 };
  }
  for (const id of [...calls.keys()].slice(-keepRecent)) calls.delete(id);

  const archives: ToolResultArchive[] = [];
  const availableArchiveSlots = archiveOptions
    ? MAX_TOOL_RESULT_ARCHIVES - collectToolResultArchives(messages).length
    : 0;
  let cleared = 0;
  let tokensSaved = 0;
  const result: Message[] = messages.map((msg) => {
    if (msg.role !== "tool" || isPendingToolResult(msg)) return msg;
    const toolName = calls.get(msg.tool_call_id);
    if (!toolName || msg.content === CLEARED_MESSAGE) return msg;

    let content = CLEARED_MESSAGE;
    if (archiveOptions) {
      if (archives.length >= availableArchiveSlots || !hasFullToolResult(msg.content)) return msg;
      const archive = spillToolResultPreview(msg.content, {
        ...archiveOptions,
        toolName,
        maxChars: 512,
      });
      if (!archive) return msg;
      archives.push({ toolCallId: msg.tool_call_id, toolName, path: archive.path });
      content = evictionStub(toolName, msg.content.length, msg.tool_call_id);
    }

    cleared++;
    tokensSaved += estimateTokens(msg.content) - estimateTokens(content);
    return { ...msg, content };
  });
  if (archives.length) {
    result.push({
      role: "system",
      content: TOOL_RESULT_ARCHIVE_MARKER,
      toolResultArchives: archives,
    });
  }
  return { messages: cleared ? result : messages, cleared, tokensSaved: Math.max(0, tokensSaved) };
}
