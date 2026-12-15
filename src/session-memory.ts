// ============================================================
// SessionMemory — session messages + metadata (M19.1)
// ============================================================
// Owns the session message snapshot: full conversation history stored as a
// single JSON file under <workspace>/.claude/sessions/<sessionId>.json.
//
// This is the relocated home of what used to live in persistence.ts. The old
// `PersistenceManager` is now a thin subclass (see persistence.ts) so every
// existing call site and the persistence test suite keep working unchanged.
//
// Behavior here is byte-for-byte the same as the previous PersistenceManager:
//   - serialized save chain (no read-modify-write clobber)
//   - atomic temp-file + rename write
//   - corrupt / missing file degrades to null instead of throwing
//
// Version History:
//   v1: Initial format with version, sessionId, createdAt, updatedAt, messages
//   v2: Added workspaceRoot, messageCount, completed fields
//   v3: Added taskState and lastTerminalReason. These describe runtime facts,
//       never whether an arbitrary user task is business-complete.
// ============================================================

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import lockfile from "proper-lockfile";
import {
  acknowledgeCheckpointRewind,
  type RestoreResult,
  readCheckpointRewind,
  recoverCheckpointWrite,
  resetCheckpoints,
  restoreToTurn,
  turnOfMessage,
} from "./checkpoint.js";
import { COMPACT_BOUNDARY_MARKER } from "./context-pipeline.js";
import { releaseSessionGoal } from "./goal-runtime.js";
import { deleteSessionRuntime, saveSessionRuntime } from "./session-runtime.js";
import { deleteRunsInDir } from "./subagent-store.js";
import { SCHEDULE_INPUT_RETENTION_MS } from "./tools/extended/schedule-scope.js";
import { firstUserPreview } from "./tui/history-replay.js";
import {
  isCompleteTextFinishReason,
  isUnknownToolOutcome,
  type Message,
  type SystemMessage,
  type ToolResultMessage,
} from "./types.js";
import { renameWithRetry } from "./utils/atomic-rename.js";
import { ccrPath } from "./workspace-config.js";

// --- Format Version ---

/** Current session format version. Increment when the schema changes. */
export const SESSION_FORMAT_VERSION = 3;

/**
 * Session ids are file-name components (sessions/<id>.json, transcript
 * sidecars, checkpoint buckets). Externally supplied ids (--session-id,
 * --resume, --from-pr metadata) must be restricted to a charset that cannot
 * traverse directories: no separators, no dots (kills ".."), bounded length.
 * Generated ids (UUID, "<id>-skill-<ts>") fit this by construction. The
 * optional ".corrupt-<digits>" suffix covers this module's own quarantine
 * backups, which load() re-reads under that name — still no separators, no
 * leading dot, no "..", so it cannot traverse either.
 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}(\.corrupt-\d+)?$/;
export function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID_PATTERN.test(sessionId);
}

/** Bound on the lastSaved write-through cache (LRU by insertion order).
 *  Without it a long-running process pinned full message arrays for every
 *  session it ever saved (Top10 follow-up C3). */
const LAST_SAVED_CACHE_MAX = 4;

interface SavedSessionSnapshot {
  data: SessionData;
  localMessages: Message[];
  fileStamp: string | undefined;
}

async function sessionFileStamp(filePath: string): Promise<string | undefined> {
  try {
    const stat = await fsPromises.stat(filePath);
    return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
  } catch {
    return undefined;
  }
}

function sameMessage(a: Message | undefined, b: Message | undefined): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function commonMessagePrefix(a: Message[], b: Message[]): number {
  let length = 0;
  while (length < a.length && length < b.length && sameMessage(a[length], b[length])) length++;
  return length;
}

function messagePositions(disk: Message[], local: Message[]): number[] | undefined {
  const positions: number[] = [];
  for (let index = 0; index < disk.length && positions.length < local.length; index++) {
    if (sameMessage(disk[index], local[positions.length])) positions.push(index);
  }
  return positions.length === local.length ? positions : undefined;
}

function isCompactionSummary(message: Message | undefined): message is SystemMessage {
  return message?.role === "system" && message.content.startsWith(COMPACT_BOUNDARY_MARKER);
}

const CONCURRENT_SUMMARY_PREFIX = "Summary from another session process:\n";

function summaryEnd(messages: Message[]): number {
  let index = 1;
  while (index < messages.length) {
    const message = messages[index];
    if (message.role !== "system" || !message.content.startsWith(CONCURRENT_SUMMARY_PREFIX)) break;
    index++;
  }
  return index;
}

function messageBlocks(messages: Message[]): Message[][] {
  const blocks: Message[][] = [];
  for (let start = 0; start < messages.length; ) {
    const first = messages[start];
    let end = start + 1;
    if (first.role === "assistant" && first.tool_calls?.length) {
      while (messages[end]?.role === "tool") end++;
    }
    blocks.push(messages.slice(start, end));
    start = end;
  }
  return blocks;
}

function messageBlockKey(block: Message[]): string {
  const first = block[0];
  if (first.role !== "assistant" || !first.tool_calls?.length) return JSON.stringify(block);
  // The declared calls identify the batch while results arrive or are compacted.
  return JSON.stringify(first);
}

function toolBatchResults(block: Message[]): Map<string, ToolResultMessage> {
  const results = new Map<string, ToolResultMessage>();
  for (const message of block)
    if (message.role === "tool") results.set(message.tool_call_id, message);
  return results;
}

function toolResultProgress(message: ToolResultMessage | undefined): number {
  if (!message) return 0;
  if (isUnknownToolOutcome(message)) return 1;
  return message.outputPending ? 2 : 3;
}

function mergeToolBlock(preferred: Message[], other: Message[]): Message[] {
  const first = preferred[0];
  if (first.role !== "assistant" || !first.tool_calls?.length) return preferred;
  const existing = toolBatchResults(preferred);
  const incoming = toolBatchResults(other);
  const results: ToolResultMessage[] = [];
  for (const { id } of first.tool_calls) {
    const saved = existing.get(id);
    const alternative = incoming.get(id);
    const result =
      toolResultProgress(alternative) > toolResultProgress(saved) ? alternative : saved;
    if (result) results.push(result);
  }
  return [first, ...results];
}

function uniqueToolBlocks(blocks: Message[][]): Map<string, Message[] | undefined> {
  const index = new Map<string, Message[] | undefined>();
  for (const block of blocks) {
    const first = block[0];
    if (first.role !== "assistant" || !first.tool_calls?.length) continue;
    const key = messageBlockKey(block);
    index.set(key, index.has(key) ? undefined : block);
  }
  return index;
}

function reconcileToolProgress(disk: Message[], local: Message[], previous: Message[]) {
  const baseline = messageBlocks(previous);
  const diskBlocks = messageBlocks(disk);
  const localBlocks = messageBlocks(local);
  const onDisk = uniqueToolBlocks(diskBlocks);
  const inLocal = uniqueToolBlocks(localBlocks);
  const replacements = new Map<Message[], Message[]>();
  const completed = new Set<Message>();
  const omittedOnDisk: Message[][] = [];
  const omittedInLocal: Message[][] = [];
  for (const [key, before] of uniqueToolBlocks(baseline)) {
    const diskBatch = onDisk.get(key);
    const localBatch = inLocal.get(key);
    if (!before || (!diskBatch && !localBatch)) continue;
    if (!diskBatch && (onDisk.has(key) || !isCompactionSummary(disk[0]))) continue;
    if (!localBatch && (inLocal.has(key) || !isCompactionSummary(local[0]))) continue;
    const oldResults = toolBatchResults(before);
    const merged =
      diskBatch && localBatch ? mergeToolBlock(diskBatch, localBatch) : (diskBatch ?? localBatch);
    if (!merged) continue;
    const advanced = merged.some(
      (message) =>
        message.role === "tool" &&
        !isUnknownToolOutcome(message) &&
        toolResultProgress(message) > toolResultProgress(oldResults.get(message.tool_call_id)),
    );
    if (!advanced) continue;
    // Bring back a shared batch that one summary omitted before the other
    // writer recorded the outcome. Never mutate the original snapshots.
    if (diskBatch) replacements.set(diskBatch, merged);
    else omittedOnDisk.push(merged);
    if (localBatch) replacements.set(localBatch, merged);
    else omittedInLocal.push(merged);
    replacements.set(before, merged);
    completed.add(merged[merged.length - 1]);
  }
  if (completed.size === 0) return undefined;
  const apply = (blocks: Message[][], omitted: Message[][] = []) => {
    const messages = blocks.flatMap((block) => replacements.get(block) ?? block);
    if (omitted.length === 0) return messages;
    const index = summaryEnd(messages);
    return [...messages.slice(0, index), ...omitted.flat(), ...messages.slice(index)];
  };
  return {
    disk: apply(diskBlocks, omittedOnDisk),
    local: apply(localBlocks, omittedInLocal),
    previous: apply(baseline),
    completed,
  };
}

function mergeAfterLocalCompaction(
  disk: Message[],
  local: Message[],
  positions: number[],
  completed?: Set<Message>,
): Message[] {
  const observed = new Set(positions);
  const continuations = new Map<Message, Message[]>();
  if (completed) {
    for (const [index, message] of disk.entries()) {
      if (!completed.has(message)) continue;
      const replies: Message[] = [];
      for (let cursor = index + 1; cursor < disk.length && !observed.has(cursor); cursor++) {
        const next = disk[cursor];
        if (next.role === "user" && !next.synthetic) break;
        replies.push(next);
        observed.add(cursor);
      }
      if (replies.length) continuations.set(message, replies);
    }
  }
  // Keep newly completed replies with their batch. Independent turns remain visible after the summary.
  return [
    ...local.flatMap((message) => [message, ...(continuations.get(message) ?? [])]),
    ...disk.filter((_, index) => !observed.has(index)),
  ];
}

function retainedBlockPositions(blocks: Message[][], baseline: string[]): number[] {
  const positions: number[] = [];
  let next = 0;
  for (const block of blocks) {
    const found = baseline.indexOf(messageBlockKey(block), next);
    if (found === -1) break;
    positions.push(found);
    next = found + 1;
  }
  return positions;
}

function mergeConcurrentCompactions(
  disk: Message[],
  local: Message[],
  previous: Message[],
): Message[] {
  const diskSummary = disk[0];
  const localSummary = local[0];
  if (!isCompactionSummary(diskSummary) || !isCompactionSummary(localSummary)) return disk;

  const summaryCount = summaryEnd(disk);
  const summaries = disk.slice(0, summaryCount);
  const incomingSummary: SystemMessage = {
    ...localSummary,
    content:
      CONCURRENT_SUMMARY_PREFIX +
      localSummary.content.slice(COMPACT_BOUNDARY_MARKER.length).trimStart(),
  };
  if (
    !sameMessage(diskSummary, localSummary) &&
    !summaries.some((summary) => sameMessage(summary, incomingSummary))
  )
    summaries.push(incomingSummary);

  const diskBody = disk.slice(summaryCount);
  const diskBlocks = messageBlocks(diskBody);
  const localBlocks = messageBlocks(local.slice(1));
  // Match only the retained prefix from the shared baseline, in source order.
  // Equal replies in the two new branches are separate messages.
  const baseline = messageBlocks(previous).map(messageBlockKey);
  const diskPositions = retainedBlockPositions(diskBlocks, baseline);
  const localPositions = retainedBlockPositions(localBlocks, baseline);
  const retained = new Map<number, Message[]>();
  for (const [index, position] of localPositions.entries())
    retained.set(position, localBlocks[index]);
  for (const [index, position] of diskPositions.entries()) {
    const other = retained.get(position);
    retained.set(position, other ? mergeToolBlock(diskBlocks[index], other) : diskBlocks[index]);
  }
  const ordered = [...retained.entries()].sort(([a], [b]) => a - b);
  const anchor = ordered.findIndex(([position]) => position === localPositions.at(-1));
  const extra = localBlocks.slice(localPositions.length);
  // One writer may have loaded the other writer's pending turn before starting
  // its own. Keep the completion with that pending turn and append later turns.
  const nextTurn = extra.findIndex(([message]) => message.role === "user" && !message.synthetic);
  const split = anchor < 0 ? 0 : nextTurn < 0 ? extra.length : nextTurn;
  return [
    ...summaries,
    ...ordered.slice(0, anchor + 1).flatMap(([, block]) => block),
    ...extra.slice(0, split).flat(),
    ...ordered.slice(anchor + 1).flatMap(([, block]) => block),
    ...diskBlocks.slice(diskPositions.length).flat(),
    ...extra.slice(split).flat(),
  ];
}

function mergeSessionMessages(disk: Message[], local: Message[], previous?: Message[]): Message[] {
  let common = commonMessagePrefix(disk, local);
  if (common === disk.length) return local;
  if (previous) {
    const reconciled = reconcileToolProgress(disk, local, previous);
    if (reconciled) {
      ({ disk, local, previous } = reconciled);
      common = commonMessagePrefix(disk, local);
      if (common === disk.length) return local;
    }
    const positions = messagePositions(disk, previous);
    // Another process may have saved metadata without changing the history.
    if (positions?.length === disk.length) return local;
    if (commonMessagePrefix(previous, local) === previous.length) {
      const added = local.slice(previous.length);
      if (added.length === 0) return disk;
      // A concurrent compaction can replace the common beginning. If it
      // retained this writer's last message, the continuation still has an anchor.
      const last = previous.at(-1);
      let anchor = positions?.at(-1) ?? -1;
      if (anchor < 0 && last && isCompactionSummary(disk[0])) {
        for (let index = disk.length - 1; index >= 0; index--) {
          if (!sameMessage(disk[index], last)) continue;
          anchor = index;
          break;
        }
      }
      const newTurn = added[0].role === "user" && !added[0].synthetic;
      if (anchor !== -1 || previous.length === 0 || (newTurn && isCompactionSummary(disk[0]))) {
        // New turns go at the end. Replies and tool results stay next to their
        // existing turn even if another writer has already started a later one.
        const offset = newTurn || anchor < 0 ? disk.length : anchor + 1;
        return [...disk.slice(0, offset), ...added, ...disk.slice(offset)];
      }
    }
    if (positions && isCompactionSummary(local[0]))
      return mergeAfterLocalCompaction(disk, local, positions, reconciled?.completed);
    if (isCompactionSummary(disk[0]) && isCompactionSummary(local[0]))
      return mergeConcurrentCompactions(disk, local, previous);
  }
  return [...disk, ...local.slice(common)];
}

/** Concurrent writers can finish in a different order than their turns began. */
function orderCheckpointTurns(messages: Message[], sessionId: string): Message[] {
  const ordered: Message[] = [];
  const run: Array<{ turn: number; messages: Message[] }> = [];
  let active: Message[] | undefined;
  const flush = () => {
    for (const entry of run.sort((a, b) => a.turn - b.turn)) {
      for (const message of entry.messages) ordered.push(message);
    }
    run.length = 0;
    active = undefined;
  };
  for (const message of messages) {
    if (message.role === "user" && !message.synthetic) {
      const turn = turnOfMessage(message, sessionId);
      if (turn !== null) {
        active = [message];
        run.push({ turn, messages: active });
        continue;
      }
      flush();
    } else if (isCompactionSummary(message)) {
      flush();
    }
    (active ?? ordered).push(message);
  }
  flush();
  return ordered.every((message, index) => message === messages[index]) ? messages : ordered;
}

/** Durable lifecycle facts for a resumable main task. */
export type TaskState =
  | "waiting_for_model"
  | "waiting_for_tool"
  | "recovering"
  | "paused"
  | "failed"
  | "stopped_by_user";

/**
 * Normalize finish_reason from different providers to standard values.
 * Different LLM providers return different strings for the same concept.
 */
export function normalizeFinishReason(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  // Natural completion
  if (isCompleteTextFinishReason(raw)) return "stop";
  // Token limit reached
  if (["length", "max_tokens", "token_limit"].includes(lower)) return "length";
  // Tool use
  if (["tool_calls", "tool_use", "function_call"].includes(lower)) return "tool_calls";
  // Content filter
  if (["content_filter", "safety"].includes(lower)) return "content_filter";
  // Return as-is if unknown
  return raw;
}

/** Version migration map: old version → migration function */
type MigrationFn = (data: unknown) => SessionData;

/** Raw on-disk session shape probed by migrations; fields validated at runtime. */
interface RawSessionData {
  sessionId?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  workspaceRoot?: unknown;
  messages?: unknown;
  messageCount?: unknown;
  completed?: unknown;
}

const migrations: Record<number, MigrationFn> = {
  // v1 → v2: Add workspaceRoot, messageCount, completed fields
  1: (data: unknown) => {
    const d = data as RawSessionData;
    if (!d || typeof d !== "object") {
      throw new Error("Invalid v1 session: data is not an object");
    }
    if (typeof d.sessionId !== "string" || !d.sessionId) {
      throw new Error("Invalid v1 session: missing or invalid sessionId");
    }
    if (!Array.isArray(d.messages)) {
      throw new Error("Invalid v1 session: missing or invalid messages array");
    }
    if (typeof d.createdAt !== "string" || typeof d.updatedAt !== "string") {
      throw new Error("Invalid v1 session: missing or invalid timestamps");
    }
    return {
      version: SESSION_FORMAT_VERSION,
      sessionId: d.sessionId,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      workspaceRoot: (d.workspaceRoot || "") as string,
      messages: d.messages,
      messageCount: d.messages.length,
      completed: Boolean(d.completed),
      taskState: "paused" as TaskState,
    };
  },
  // v2 → v3: Existing "completed" only meant that the process exited cleanly.
  // Preserve it for compatibility, but represent the resumable lifecycle as
  // paused rather than inferring that the user's work is complete.
  2: (data: unknown) => {
    const d = data as RawSessionData;
    if (!d || typeof d !== "object") {
      throw new Error("Invalid v2 session: data is not an object");
    }
    if (typeof d.sessionId !== "string" || !d.sessionId) {
      throw new Error("Invalid v2 session: missing or invalid sessionId");
    }
    if (!Array.isArray(d.messages)) {
      throw new Error("Invalid v2 session: missing or invalid messages array");
    }
    if (typeof d.messageCount !== "number" || d.messageCount < 0) {
      throw new Error("Invalid v2 session: missing or invalid messageCount");
    }
    return {
      version: SESSION_FORMAT_VERSION,
      sessionId: d.sessionId,
      createdAt: d.createdAt as string,
      updatedAt: d.updatedAt as string,
      workspaceRoot: (d.workspaceRoot || "") as string,
      messages: d.messages,
      messageCount: d.messageCount,
      completed: Boolean(d.completed),
      taskState: "paused" as TaskState,
      lastTerminalReason: undefined,
    };
  },
};

// --- Types ---

export interface SessionData {
  version: number;
  sessionId: string;
  createdAt: string; // ISO 8601
  updatedAt: string; // ISO 8601
  workspaceRoot: string;
  messages: Message[];
  messageCount: number;
  completed: boolean;
  /** Runtime state only; it intentionally carries no business-completion claim. */
  taskState: TaskState;
  /** Identity of the last explicit transcript rewrite in this session. */
  historyRevision?: string;
  /** Scheduled turns acknowledged by the same atomic write as their user message. */
  acceptedScheduledInputs?: Array<[string, number]>;
  /** Last terminal reason emitted by the agent loop, when one exists. */
  lastTerminalReason?: string;
  /** Display name from the official `-n, --name <name>` flag. */
  name?: string;
  /**
   * Pull request linked to this session by the official
   * `--from-pr [value]` flag. Official persists the same three fields
   * and matches on `prNumber`; `prRepository` is what keeps PR #7 of
   * one repo from resuming a session linked to PR #7 of another.
   */
  prNumber?: number;
  prUrl?: string;
  prRepository?: string;
}

interface SessionSaveOptions {
  completed?: boolean;
  taskState?: TaskState;
  lastTerminalReason?: string;
  name?: string;
  /** A final save waits for the session lock and reports acquisition failure. */
  waitForLock?: boolean;
  /** Use the normal retry budget and report failure to acquire the session lock. */
  requireLock?: boolean;
  /** Cancel the save up to the atomic publication of the new snapshot. */
  signal?: AbortSignal;
  scheduledInputKey?: string;
}

interface SessionSaveRequest extends SessionSaveOptions {
  exclusiveCreate?: true;
  rewrite?: { observed: Message[]; files?: RewindTarget };
  /** The caller will replace its live history with the committed messages. */
  adoptSavedMessages?: boolean;
}

interface SessionSaveResult {
  messages: Message[];
  restored?: RestoreResult;
}

interface RewindTarget {
  turn: number;
  visibleThrough: number;
}

interface StagedSessionRewind {
  previousStamp: string | undefined;
  snapshot: SessionData;
}

function requireRestoredFiles(result: RestoreResult): RestoreResult {
  if (result.failures?.length)
    throw new Error(result.failures.map(({ path, error }) => `${path}: ${error}`).join("; "));
  return result;
}

export class SessionHistoryChangedError extends Error {
  constructor() {
    super("The conversation changed in another process. Resume the session before continuing.");
    this.name = "SessionHistoryChangedError";
  }
}

export interface SessionMeta {
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  completed: boolean;
  taskState: TaskState;
  lastTerminalReason?: string;
  /** Display name from the official `-n, --name <name>` flag. */
  name?: string;
  /** Linked pull request, from the official `--from-pr [value]` flag. */
  prNumber?: number;
  prUrl?: string;
  prRepository?: string;
}

export interface SessionCatalogEntry extends SessionMeta {
  pinned: boolean;
  preview: string;
}

// --- Session memory store ---

export class SessionMemory {
  /** Stable workspace owning session files, unaffected by the tools' current cwd. */
  get workspaceRoot(): string {
    return path.resolve(this.sessionsDir, "..", "..");
  }
  private sessionsDir: string;
  /**
   * Save serialization queue. `save()` does a read-modify-write (load existing
   * to preserve `createdAt`, then write), so concurrent saves from the TUI's
   * onSave + the loop's auto-save + an interrupting cleanup would race: the
   * second load reads stale data and the first write is clobbered, losing the
   * latest messages. Chaining every save onto a single Promise chain makes the
   * read-modify-write critical section effectively atomic.
   */
  private saveChain: Promise<void> = Promise.resolve();
  // Keep revision identities even when the larger message cache evicts a session.
  private historyRevisions = new Map<string, string | undefined>();
  /**
   * P2 step 1: last-written SessionData per session, with file metadata
   * observed right after the write. saveSerialized previously re-loaded and
   * JSON.parsed the ENTIRE session file on every save just to preserve
   * createdAt — O(messages) disk+parse work per turn. The cache is consulted
   * INSIDE the cross-process lock and only trusted when the on-disk mtime
   * still matches (Top10 #9): another process resuming the same session
   * replaces the snapshot, and the divergence is then surfaced instead of being
   * blindly clobbered. Messages are kept by reference — the caller's own
   * array, so no extra copies.
   */
  private lastSaved = new Map<string, SavedSessionSnapshot>();

  private rememberSnapshot(sessionId: string, snapshot: SavedSessionSnapshot): void {
    this.lastSaved.delete(sessionId);
    this.lastSaved.set(sessionId, snapshot);
    while (this.lastSaved.size > LAST_SAVED_CACHE_MAX) {
      const oldest = this.lastSaved.keys().next().value;
      if (oldest === undefined) break;
      this.lastSaved.delete(oldest);
    }
  }
  /** Sessions for which the cross-process divergence warning already fired
   *  (once per session per process — every save would warn otherwise). */
  private warnedDivergence = new Set<string>();
  /** Sessions for which the "lock unavailable, save skipped" warning already
   *  fired (same once-per-session throttle). */
  private warnedLockSkip = new Set<string>();
  /** Last preview string actually written to the catalog for a session. */
  private lastPreviewWritten = new Map<string, string>();
  /**
   * Display names pending their first write, from the official
   * `-n, --name <name>` flag. Recorded rather than written immediately: the
   * session file may not exist yet, and every save call site (TUI onSave,
   * headless save, agent-loop autosave) would otherwise have to thread the
   * name through just to keep a label.
   */
  private pendingNames = new Map<string, string>();
  /**
   * Linked pull request per session, from the official
   * `--from-pr [value]` flag. Same deferred-write rationale as
   * pendingNames: the session file may not exist yet, and the linkage has
   * to survive the first auto-save without every call site knowing about it.
   */
  private pendingPullRequests = new Map<
    string,
    { prNumber: number; prUrl?: string; prRepository?: string }
  >();

  constructor(workspaceRoot: string) {
    this.sessionsDir = ccrPath(workspaceRoot, "sessions");
  }

  /** Set once the orphaned-tmp sweep has run for this instance. */
  private tmpSwept = false;

  /**
   * Ensure the sessions directory exists. On first use, also sweep orphaned
   * `*.tmp` files left by crashed/killed saves (Top10 follow-up C4) — but
   * only ones older than a minute, so a concurrent live process's in-flight
   * tmp→rename window is never touched. `.lock` dirs and `.corrupt-` backups
   * are deliberately not swept.
   */
  private ensureDir(): void {
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    if (this.tmpSwept) return;
    this.tmpSwept = true;
    try {
      const cutoff = Date.now() - 60_000;
      for (const entry of fs.readdirSync(this.sessionsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
        const full = path.join(this.sessionsDir, entry.name);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
        } catch {
          // Raced with its owner's rename — fine.
        }
      }
    } catch {
      // Sweep is best-effort; never blocks the save.
    }
  }

  /**
   * Get the file path for a session
   */
  private sessionPath(sessionId: string): string {
    // Defense in depth (review: "--session-id/--resume 无格式校验目录穿越"):
    // a sessionId containing separators or ".." would escape sessionsDir.
    // Entry points validate too, but every path constructor is a floor.
    if (!isValidSessionId(sessionId)) {
      throw new Error(`Invalid session id: ${JSON.stringify(sessionId.slice(0, 64))}`);
    }
    return path.join(this.sessionsDir, `${sessionId}.json`);
  }

  private lockSession(sessionId: string, waitForLock: boolean): Promise<() => Promise<void>> {
    return lockfile.lock(this.sessionPath(sessionId), {
      retries: waitForLock
        ? { retries: 100, minTimeout: 50, maxTimeout: 500 }
        : { retries: 5, minTimeout: 50, maxTimeout: 200 },
      stale: 10000,
      onCompromised: (err: Error) => {
        console.warn(
          `session-memory: cross-process lock for ${sessionId} was compromised: ${err.message}`,
        );
      },
    });
  }

  private async publishSnapshot(
    filePath: string,
    json: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    try {
      await fsPromises.writeFile(tmpPath, json, { encoding: "utf-8", signal });
      await renameWithRetry(tmpPath, filePath, undefined, () => signal?.throwIfAborted());
    } catch (error) {
      if (signal) {
        await fsPromises.rm(tmpPath, { force: true }).catch(() => {});
        signal.throwIfAborted();
      }
      throw error;
    }
  }

  private async finishPendingRewind(sessionId: string, filePath: string): Promise<void> {
    const stagedPath = `${filePath}.rewind`;
    let raw: string;
    try {
      raw = await fsPromises.readFile(stagedPath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }

    const pending = readCheckpointRewind(sessionId, this.workspaceRoot);
    if (pending) {
      const staged = JSON.parse(raw) as StagedSessionRewind;
      const snapshot = staged?.snapshot;
      if (
        snapshot?.sessionId !== sessionId ||
        snapshot.historyRevision !== pending.revision ||
        !Array.isArray(snapshot.messages)
      )
        throw new Error("The staged conversation does not match the pending file rewind.");

      if ((await this.readSession(sessionId))?.historyRevision !== pending.revision) {
        if ((await sessionFileStamp(filePath)) !== staged.previousStamp)
          throw new SessionHistoryChangedError();
        requireRestoredFiles(restoreToTurn(sessionId, pending.turn, undefined, pending.revision));
        await this.publishSnapshot(filePath, JSON.stringify(snapshot));
      }
      acknowledgeCheckpointRewind(sessionId, pending.revision);
    }
    // A missing receipt means the process stopped before touching files or
    // after it acknowledged a fully published rewind.
    await fsPromises.rm(stagedPath, { force: true });
  }

  private catalogPath(): string {
    return path.join(this.sessionsDir, "catalog.json");
  }

  private async readCatalog(): Promise<Record<string, { pinned?: boolean; preview?: string }>> {
    try {
      const raw = await fsPromises.readFile(this.catalogPath(), "utf-8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return {};
      const out: Record<string, { pinned?: boolean; preview?: string }> = {};
      for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== "object") continue;
        const pinned = (value as { pinned?: unknown }).pinned;
        const preview = (value as { preview?: unknown }).preview;
        out[sessionId] = {
          pinned: Boolean(pinned),
          preview: typeof preview === "string" ? preview : undefined,
        };
      }
      return out;
    } catch {
      // A missing or unreadable catalog degrades to an empty one.
      return {};
    }
  }

  private async writeCatalogRaw(
    catalog: Record<string, { pinned?: boolean; preview?: string }>,
  ): Promise<void> {
    this.ensureDir();
    const filePath = this.catalogPath();
    // pid-suffixed like saveSerialized (fourth-round review): the lockless
    // optimistic fallback in updateCatalog also writes, and a SHARED fixed
    // tmp name could interleave with a locked writer's rename — tearing
    // catalog.json into invalid JSON. The startup tmp sweep still matches
    // (endsWith ".tmp").
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    await fsPromises.writeFile(tmpPath, JSON.stringify(catalog, null, 2), "utf-8");
    await renameWithRetry(tmpPath, filePath);
  }

  /**
   * Atomic catalog read-modify-write (review follow-up M3). The old
   * readCatalog() → mutate → writeCatalog() sequence held the lock only for
   * the WRITE: two processes pinning/previewing concurrently both read the
   * old state and the later writer silently dropped the earlier one's entry.
   * The lock must span the whole cycle.
   *
   * Degradation: if the lock cannot be acquired (another process holds it
   * past the retry budget), warn and fall back to the optimistic
   * read-modify-write — the catalog is low-risk metadata, and losing a pin
   * under rare contention beats throwing into callers that don't expect it.
   */
  private async updateCatalog(
    mutate: (
      catalog: Record<string, { pinned?: boolean; preview?: string }>,
    ) => Promise<boolean> | boolean,
  ): Promise<void> {
    this.ensureDir();
    const filePath = this.catalogPath();
    try {
      await fsPromises.writeFile(filePath, "{}", { encoding: "utf-8", flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let release: (() => Promise<void>) | undefined;
    let locked = false;
    try {
      release = await lockfile.lock(filePath, {
        retries: { retries: 5, minTimeout: 50, maxTimeout: 200 },
        stale: 10000,
        onCompromised: (err: Error) => {
          console.warn(`session-memory: catalog lock was compromised: ${err.message}`);
        },
      });
      locked = true;
    } catch (lockError) {
      console.warn(
        `session-memory: catalog lock unavailable, updating optimistically: ${
          lockError instanceof Error ? lockError.message : String(lockError)
        }`,
      );
    }
    try {
      const catalog = await this.readCatalog();
      const changed = await mutate(catalog);
      if (changed !== false) await this.writeCatalogRaw(catalog);
    } finally {
      if (locked && release) {
        await release().catch(() => {
          // Ignore unlock errors (file may have been deleted)
        });
      }
    }
  }

  async setPinned(sessionId: string, pinned: boolean): Promise<void> {
    await this.updateCatalog((catalog) => {
      if (pinned) {
        catalog[sessionId] = { ...(catalog[sessionId] ?? {}), pinned: true };
      } else {
        // Unpin but keep preview if it exists
        const existing = catalog[sessionId];
        if (existing?.preview) {
          catalog[sessionId] = { preview: existing.preview };
        } else {
          delete catalog[sessionId];
        }
      }
      return true;
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    // Review follow-up M4: route the delete through the SAME serialization
    // the saves use. A save queued before the delete must flush FIRST (then
    // the unlink removes its file); without chaining, the unlink could land
    // between the queued save's read and its rename, and the save would
    // resurrect a session whose catalog entry was already cleaned — an orphan.
    const task = this.saveChain.then(() => this.deleteSerialized(sessionId));
    this.saveChain = task.catch(() => undefined);
    return task;
  }

  private async deleteSerialized(sessionId: string): Promise<void> {
    const filePath = this.sessionPath(sessionId);
    // Take the cross-process lock around the unlink so a concurrent save in
    // ANOTHER process doesn't interleave (best-effort: if the lock is
    // unavailable, still delete — same availability-over-strictness tradeoff
    // as the save path, and the other process's in-memory state is beyond
    // our reach regardless).
    let release: (() => Promise<void>) | undefined;
    try {
      if (fs.existsSync(filePath)) {
        try {
          release = await lockfile.lock(filePath, {
            retries: { retries: 5, minTimeout: 50, maxTimeout: 200 },
            stale: 10000,
            onCompromised: () => {},
          });
        } catch (lockError) {
          console.warn(
            `session-memory: could not lock ${sessionId} for deletion, removing anyway: ${
              lockError instanceof Error ? lockError.message : String(lockError)
            }`,
          );
        }
      }
      try {
        fs.unlinkSync(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await fsPromises.rm(`${filePath}.rewind`, { force: true });
      // Top10 follow-up C5: the session's transcript sidecar must go too —
      // it used to survive as an orphan that listSessions never showed but
      // resume-adjacent tooling could still stumble over.
      try {
        fs.unlinkSync(path.join(this.sessionsDir, `${sessionId}.transcript.jsonl`));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      // Fourth-round review: the session's checkpoint BUCKET must go too —
      // .claude/checkpoints/<bucket>/ held every shadowed-file blob and used
      // to survive session deletion forever (the 64MB cap only bounds RAM,
      // and gcBlobs only fires on rewind), so the tree grew unboundedly.
      // resetCheckpoints clears memory + disk best-effort; it targets the
      // deleted sessionId only, never the running session's bucket.
      try {
        resetCheckpoints(sessionId);
      } catch {
        // best-effort — bucket cleanup must not fail the session delete
      }
      // 拍板 #19: the session's sub-agent run records are FULL transcripts in
      // sessions/subagents-<id>/. deleteRuns used to have no caller at all, so
      // they outlived the session forever (and every /agents history re-read
      // them). They go with the session.
      try {
        deleteRunsInDir(this.sessionsDir, sessionId);
      } catch {
        // best-effort — record cleanup must not fail the session delete
      }
    } finally {
      if (release) {
        await release().catch(() => {
          // Ignore unlock errors (file is gone — that's the point)
        });
      }
    }
    // A deleted session's cached last-written object must go too, or a later
    // save would resurrect its createdAt/version from the stale cache.
    this.lastSaved.delete(sessionId);
    this.historyRevisions.delete(sessionId);
    releaseSessionGoal(sessionId);
    try {
      deleteSessionRuntime(this.workspaceRoot, sessionId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        console.warn(`Could not delete session runtime: ${String(error)}`);
    }
    this.lastPreviewWritten.delete(sessionId);
    this.warnedDivergence.delete(sessionId);
    this.warnedLockSkip.delete(sessionId);
    await this.updateCatalog((catalog) => {
      if (!catalog[sessionId]) return false; // nothing to clean, skip the write
      delete catalog[sessionId];
      return true;
    });
  }

  async isPinned(sessionId: string): Promise<boolean> {
    const catalog = await this.readCatalog();
    return Boolean(catalog[sessionId]?.pinned);
  }

  async getCatalogEntry(
    sessionId: string,
    messagePreview?: string,
  ): Promise<SessionCatalogEntry | null> {
    const data = await this.load(sessionId);
    if (!data) return null;
    const catalog = await this.readCatalog();
    return {
      sessionId: data.sessionId,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
      messageCount: data.messageCount,
      completed: data.completed,
      taskState: data.taskState,
      lastTerminalReason: data.lastTerminalReason,
      name: data.name,
      prNumber: data.prNumber,
      prUrl: data.prUrl,
      prRepository: data.prRepository,
      pinned: Boolean(catalog[sessionId]?.pinned),
      preview: messagePreview ?? firstUserPreview(data.messages),
    };
  }

  async searchSessions(query: string): Promise<SessionCatalogEntry[]> {
    const q = query.trim().toLowerCase();
    const sessions = await this.listSessions();
    const catalog = await this.readCatalog();
    const enriched: SessionCatalogEntry[] = [];
    for (const session of sessions) {
      // Use cached preview from catalog, only load full session if not cached
      let preview = catalog[session.sessionId]?.preview;
      if (!preview) {
        const data = await this.load(session.sessionId);
        preview = data ? firstUserPreview(data.messages) : "";
      }
      const entry: SessionCatalogEntry = {
        ...session,
        pinned: Boolean(catalog[session.sessionId]?.pinned),
        preview,
      };
      if (!q) {
        enriched.push(entry);
        continue;
      }
      const haystack = [
        entry.sessionId,
        entry.createdAt,
        entry.updatedAt,
        entry.preview,
        entry.taskState,
        entry.name ?? "",
        // Official's picker shows the PR a session is linked to, so the
        // number is searchable text there; matching it here makes
        // `/resume 42` and `--session 42` find the PR session too.
        entry.prNumber === undefined ? "" : `PR #${entry.prNumber}`,
        entry.pinned ? "pinned" : "",
      ]
        .join(" ")
        .toLowerCase();
      if (haystack.includes(q)) enriched.push(entry);
    }
    return enriched.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
  }

  /**
   * Generate a new session ID
   */
  generateId(): string {
    return crypto.randomUUID();
  }

  /**
   * Save a session to disk.
   *
   * Writes are serialized via `saveChain` so concurrent callers (TUI onSave,
   * loop auto-save, cleanup-on-exit) don't interleave their read-modify-write
   * and clobber each other. The actual file write is atomic: we write to a
   * sibling temp file then rename, so a crash mid-write never leaves a
   * truncated/partial session file (which would make the session unresumable).
   * Returns a Promise that resolves once THIS save has flushed.
   */
  /**
   * Attach a display name to a session. Takes effect on the next save, which
   * always happens (a session with no messages yet still saves on its first
   * turn) and never rewrites a name an explicit `save({ name })` set later.
   */
  setSessionName(sessionId: string, name: string): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    this.pendingNames.set(sessionId, trimmed);
  }

  /**
   * Link a session to a pull request so a later `--from-pr <same>` resumes it.
   * Only ever called for a session the user named a PR for, never inferred
   * from the current branch — see from-pr.ts for why the automatic
   * branch→PR linkage official gets from its GitHub integration is not
   * reproduced here.
   */
  setSessionPullRequest(
    sessionId: string,
    ref: { number: number; url?: string; repository?: string },
  ): void {
    this.pendingPullRequests.set(sessionId, {
      prNumber: ref.number,
      prUrl: ref.url,
      prRepository: ref.repository,
    });
  }

  async assertCurrentHistory(sessionId: string): Promise<void> {
    const revision = this.historyRevisions.get(sessionId);
    const cached = this.lastSaved.get(sessionId);
    const filePath = this.sessionPath(sessionId);
    const stamp = await sessionFileStamp(filePath);
    if (
      stamp !== undefined &&
      cached?.fileStamp === stamp &&
      cached.data.historyRevision === revision &&
      !fs.existsSync(`${filePath}.rewind`)
    )
      return;
    const current = await this.load(sessionId);
    if (current?.historyRevision !== revision) throw new SessionHistoryChangedError();
  }

  async save(sessionId: string, messages: Message[], options?: SessionSaveOptions): Promise<void> {
    await this.enqueueSave(sessionId, messages, options);
  }

  /** Explicit new IDs must never merge into another terminal's transcript. */
  async createSession(sessionId: string, messages: Message[], persist: boolean): Promise<void> {
    if (persist) {
      await this.enqueueSave(sessionId, messages, { exclusiveCreate: true, requireLock: true });
    } else if (fs.existsSync(this.sessionPath(sessionId))) {
      throw new Error(`Session ${sessionId} already exists. Use --resume ${sessionId} to load it.`);
    }
  }

  /** Commit a manual compaction and return the exact transcript published under the session lock. */
  async saveCompaction(
    sessionId: string,
    messages: Message[],
    signal?: AbortSignal,
  ): Promise<Message[]> {
    const saved = await this.enqueueSave(sessionId, messages, {
      taskState: "paused",
      requireLock: true,
      signal,
      adoptSavedMessages: true,
    });
    if (!saved) throw new Error("Compacted session was not saved");
    return saved.messages;
  }

  /** Validate what the caller saw before replacing history and fencing older writers. */
  async rewriteHistory(
    sessionId: string,
    observed: Message[],
    messages: Message[],
    files?: RewindTarget,
  ): Promise<RestoreResult | undefined> {
    const saved = await this.enqueueSave(sessionId, messages, {
      taskState: "paused",
      waitForLock: true,
      rewrite: { observed: [...observed], files },
    });
    return saved?.restored;
  }

  private enqueueSave(
    sessionId: string,
    messages: Message[],
    options?: SessionSaveRequest,
  ): Promise<SessionSaveResult | undefined> {
    // A queued save keeps the messages and revision it was requested with.
    const snapshot = [...messages];
    const revision = this.historyRevisions.get(sessionId);
    const next = this.saveChain.then(() =>
      this.saveSerialized(sessionId, snapshot, revision, options),
    );
    this.saveChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async saveSerialized(
    sessionId: string,
    messages: Message[],
    revision: string | undefined,
    options: SessionSaveRequest | undefined,
  ): Promise<SessionSaveResult | undefined> {
    options?.signal?.throwIfAborted();
    this.ensureDir();

    const filePath = this.sessionPath(sessionId);
    const now = new Date().toISOString();

    let data: SessionData;
    let writtenStamp: string | undefined;
    let restoreResult: RestoreResult | undefined;
    let release: (() => Promise<void>) | undefined;
    try {
      // Cross-process lock (Top10 #9): saveChain only serializes saves WITHIN
      // this process — two terminals resuming the same session used to
      // full-rewrite the same file with the later writer silently clobbering
      // the earlier one's messages. Same lockfile pattern/parameters as the
      // catalog lock (battle-tested). Lock order is always session → catalog:
      // the catalog update below runs AFTER this lock is released and
      // updateCatalog takes its own lock, and no path takes them reversed.
      try {
        // lockfile needs the file to exist. "wx" (exclusive create) so the
        // placeholder can NEVER truncate a complete session another process
        // renamed into place between an exists-check and the write (review
        // follow-up M2). "{}" loads as null and load() never quarantines it.
        await fsPromises.writeFile(filePath, "{}", { encoding: "utf-8", flag: "wx" });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        if (options?.exclusiveCreate)
          throw new Error(
            `Session ${sessionId} already exists. Use --resume ${sessionId} to load it.`,
          );
      }
      try {
        release = await this.lockSession(sessionId, options?.waitForLock === true);
      } catch (lockError) {
        if (options?.waitForLock || options?.requireLock) throw lockError;
        // Lock budget exhausted (another process holds it — the exact
        // dual-terminal case the lock exists for) or lockfile I/O failure.
        // SKIP this save instead of rejecting (review follow-up H1): callers
        // treat auto-saves as best-effort fire-and-forget, and a rejection
        // there surfaces as an unhandledRejection that tears down the whole
        // REPL. The next turn re-saves the same (in-memory) messages, so
        // skipping costs at most one save point. Warn once per session.
        if (!this.warnedLockSkip.has(sessionId)) {
          this.warnedLockSkip.add(sessionId);
          console.warn(
            `session-memory: could not acquire the cross-process lock for session ${sessionId}; skipping this save (will retry on the next one): ${
              lockError instanceof Error ? lockError.message : String(lockError)
            }`,
          );
        }
        return;
      }
      options?.signal?.throwIfAborted();
      if (fs.existsSync(`${filePath}.rewind`)) await this.finishPendingRewind(sessionId, filePath);

      // P2: prefer the in-memory last-written object over re-loading (and
      // re-parsing) the whole session file — but only when the on-disk metadata
      // still matches what we wrote (checked INSIDE the lock). A mismatch
      // means another process saved this session since; re-read the disk
      // state as the base (preserving the original createdAt) and surface the
      // divergence once instead of blindly clobbering it.
      const cached = this.lastSaved.get(sessionId);
      let existing: SessionData | null;
      // True when the on-disk state is NOT what this instance last wrote —
      // i.e. a foreign writer (another terminal) may have added messages.
      // Only then is a MERGE allowed; a same-writer save (including an
      // intentional truncation like /rewind) must overwrite.
      let foreignWrite = false;
      if (cached) {
        const stamp = await sessionFileStamp(filePath);
        if (stamp !== undefined && stamp === cached.fileStamp) {
          existing = cached.data;
        } else {
          existing = await this.readSession(sessionId);
          foreignWrite = true;
          if (!this.warnedDivergence.has(sessionId)) {
            this.warnedDivergence.add(sessionId);
            console.warn(
              `session-memory: session ${sessionId} was modified by another process since this instance last saved it; merging both writers' messages. Avoid resuming the same session in two terminals.`,
            );
          }
        }
      } else {
        existing = await this.readSession(sessionId);
        // No cached write of ours: anything on disk came from somewhere else
        // (a resume's origin or another terminal) — treat as foreign so a
        // forked history is merged, while a plain resume (ours a superset)
        // degrades to the no-op overwrite.
        foreignWrite = existing !== null;
      }
      if (existing?.historyRevision !== revision) throw new SessionHistoryChangedError();
      if (options?.rewrite) {
        const observed = options.rewrite.observed;
        const ownBaseline =
          !foreignWrite && cached && cached.data.messages === cached.localMessages;
        if (existing && !ownBaseline && !messagePositions(observed, existing.messages))
          throw new SessionHistoryChangedError();
      }
      // The local caller never received the other writer's messages. Its next
      // save still needs a merge even when nobody has written since our merge.
      const messagesOut =
        !options?.rewrite &&
        existing &&
        (foreignWrite || (cached && cached.localMessages !== cached.data.messages))
          ? orderCheckpointTurns(
              mergeSessionMessages(existing.messages, messages, cached?.localMessages),
              sessionId,
            )
          : messages;

      const name = options?.name ?? this.pendingNames.get(sessionId) ?? undefined;
      const pullRequest = this.pendingPullRequests.get(sessionId);
      if (existing) {
        data = {
          ...existing,
          updatedAt: now,
          messages: messagesOut,
          messageCount: messagesOut.length,
          completed: options?.completed ?? existing.completed,
          taskState: options?.taskState ?? existing.taskState,
          lastTerminalReason: options?.lastTerminalReason ?? existing.lastTerminalReason,
          name: name ?? existing.name,
          prNumber: pullRequest?.prNumber ?? existing.prNumber,
          prUrl: pullRequest?.prUrl ?? existing.prUrl,
          prRepository: pullRequest?.prRepository ?? existing.prRepository,
        };
      } else {
        data = {
          version: SESSION_FORMAT_VERSION,
          sessionId,
          createdAt: now,
          updatedAt: now,
          workspaceRoot: path.dirname(this.sessionsDir),
          messages: messagesOut,
          messageCount: messagesOut.length,
          completed: options?.completed ?? false,
          taskState: options?.taskState ?? "paused",
          lastTerminalReason: options?.lastTerminalReason,
          name,
          prNumber: pullRequest?.prNumber,
          prUrl: pullRequest?.prUrl,
          prRepository: pullRequest?.prRepository,
        };
      }

      if (options?.rewrite) {
        data.historyRevision = crypto.randomUUID();
        data.completed = false;
        delete data.lastTerminalReason;
      }

      if (options?.scheduledInputKey) {
        if (
          !messagesOut.some(
            (message) =>
              message.role === "user" && message.scheduledInputKey === options.scheduledInputKey,
          )
        )
          throw new Error("Scheduled input is missing from the session messages");
        const acceptedAt = Date.now();
        const cutoff = acceptedAt - SCHEDULE_INPUT_RETENTION_MS;
        const receipts = new Map(
          Array.isArray(data.acceptedScheduledInputs)
            ? data.acceptedScheduledInputs.filter(
                (entry) =>
                  Array.isArray(entry) && typeof entry[0] === "string" && entry[1] >= cutoff,
              )
            : [],
        );
        receipts.set(options.scheduledInputKey, acceptedAt);
        data.acceptedScheduledInputs = [...receipts];
      }

      // No pretty-print: halves the serialized size of a message-heavy session.
      const json = JSON.stringify(data);

      // Atomic write: temp file + rename. A direct writeFile can leave a
      // truncated file if the process is killed (Ctrl+C / OOM) mid-write;
      // rename is atomic on the same filesystem, so readers always see either
      // the old or the new complete file, never a partial one.
      const rewindTarget = options?.rewrite?.files;
      if (rewindTarget && data.historyRevision) {
        if (readCheckpointRewind(sessionId, this.workspaceRoot))
          throw new Error("A file rewind is pending without its staged conversation.");
        const staged: StagedSessionRewind = {
          previousStamp: await sessionFileStamp(filePath),
          snapshot: data,
        };
        await this.publishSnapshot(`${filePath}.rewind`, JSON.stringify(staged));
        restoreResult = requireRestoredFiles(
          restoreToTurn(
            sessionId,
            rewindTarget.turn,
            rewindTarget.visibleThrough,
            data.historyRevision,
          ),
        );
      }
      await this.publishSnapshot(filePath, json, options?.signal);
      if (rewindTarget && data.historyRevision) {
        try {
          acknowledgeCheckpointRewind(sessionId, data.historyRevision);
          await fsPromises.rm(`${filePath}.rewind`, { force: true });
        } catch (error) {
          console.warn(`Session rewind cleanup failed: ${String(error)}`);
        }
      }
      try {
        saveSessionRuntime(
          path.dirname(path.dirname(this.sessionsDir)),
          sessionId,
          options?.scheduledInputKey,
        );
      } catch (error) {
        console.warn(`Session runtime save failed: ${String(error)}`);
      }
      this.historyRevisions.set(sessionId, data.historyRevision);
      writtenStamp = await sessionFileStamp(filePath);
      this.rememberSnapshot(sessionId, {
        data,
        localMessages: options?.adoptSavedMessages ? data.messages : messages,
        fileStamp: writtenStamp,
      });
    } finally {
      if (release) {
        await release().catch(() => {
          // Ignore unlock errors (file may have been deleted)
        });
      }
    }

    // Update catalog with preview for faster searchSessions — throttled to
    // saves whose preview CHANGED (the preview is the first user message; it
    // is stable for almost the whole session, so most saves skipped this I/O).
    // Runs OUTSIDE the session lock (updateCatalog has its own) to keep the
    // session critical section short, and the lock spans the catalog's whole
    // read-modify-write (review follow-up M3).
    try {
      const preview = firstUserPreview(data.messages);
      if ((preview || options?.rewrite) && this.lastPreviewWritten.get(sessionId) !== preview) {
        let published = false;
        await this.updateCatalog(async (catalog) => {
          if ((await sessionFileStamp(filePath)) !== writtenStamp) return false;
          catalog[sessionId] = { ...(catalog[sessionId] ?? {}), preview };
          published = true;
          return true;
        });
        if (published) this.lastPreviewWritten.set(sessionId, preview);
      }
    } catch (error) {
      // Catalog update is best-effort; don't fail the save if it errors
      console.warn("session-memory: failed to update catalog preview:", error);
    }
    return { messages: data.messages, restored: restoreResult };
  }

  /**
   * Migrate session data from older versions to current.
   * Applies migrations sequentially until the data is at the current version.
   */
  private migrate(data: unknown): SessionData {
    const raw = data as { version?: number };
    if (!raw.version || raw.version >= SESSION_FORMAT_VERSION) {
      return data as SessionData;
    }

    // Apply migrations sequentially
    let current = data;
    for (let v = raw.version; v < SESSION_FORMAT_VERSION; v++) {
      const migration = migrations[v];
      if (migration) {
        current = migration(current);
      } else {
        // No migration for this version — data is lost, start fresh
        throw new Error(`No migration found for session format v${v}`);
      }
    }
    return current as SessionData;
  }

  /**
   * Rename a corrupt session file aside instead of letting the next save
   * silently overwrite it (Top10 #9): the bytes are preserved for manual
   * recovery and the user is told BOTH file names. No-ops for the "{}"
   * lock placeholder and for files that are already .corrupt backups —
   * the anti-proliferation double-guard (listSessions skips backups too,
   * so nothing should ever load one, but a manual `load("<id>.corrupt-…")`
   * must not spawn a second backup either).
   */
  private async quarantineCorrupt(
    sessionId: string,
    filePath: string,
    why: string,
    raw?: string,
  ): Promise<void> {
    if (sessionId.includes(".corrupt-")) return;
    if (raw !== undefined && raw.trim() === "{}") return;
    // The sidecar catalog lives in the same directory and is NOT a session —
    // quarantining it would destroy pins/previews (listSessions also skips it
    // up front; this is the belt to that suspenders).
    if (path.basename(filePath) === "catalog.json") return;
    const backup = `${filePath.slice(0, -".json".length)}.corrupt-${Date.now()}.json`;
    try {
      await renameWithRetry(filePath, backup);
      console.warn(
        `session-memory: session file for ${sessionId} was corrupt (${why}); preserved as ${path.basename(backup)} and starting fresh.`,
      );
    } catch {
      console.warn(
        `session-memory: session file for ${sessionId} is corrupt (${why}) and could not be preserved; the next save will overwrite it.`,
      );
    }
  }

  /**
   * Load a session from disk (async).
   * Applies version migrations automatically if needed.
   */
  async load(sessionId: string): Promise<SessionData | null> {
    return this.loadSnapshot(sessionId, false);
  }

  private async loadSnapshot(sessionId: string, resuming: boolean): Promise<SessionData | null> {
    const filePath = this.sessionPath(sessionId);
    // A killed writer can leave its lock past the short checkpoint retry
    // budget. Wait once on resume for release or stale-lock recovery before
    // taking the baseline. Ordinary reads can still use the published file.
    const writer = resuming && fs.existsSync(`${filePath}.lock`);
    if (!writer && !fs.existsSync(`${filePath}.rewind`)) return this.readSession(sessionId);
    const release = await this.lockSession(sessionId, true);
    try {
      await this.finishPendingRewind(sessionId, filePath);
      return await this.readSession(sessionId);
    } finally {
      await release().catch(() => undefined);
    }
  }

  private async readSession(sessionId: string): Promise<SessionData | null> {
    const filePath = this.sessionPath(sessionId);
    try {
      const raw = await fsPromises.readFile(filePath, "utf-8");
      const data = JSON.parse(raw);

      // Basic validation
      if (!data.version || !data.sessionId || !Array.isArray(data.messages)) {
        // Corrupt or non-session content (Top10 #9): quarantine instead of
        // silently returning null and letting the next save overwrite the
        // bytes. The "{}" lock placeholder is exempt inside quarantineCorrupt.
        await this.quarantineCorrupt(sessionId, filePath, "not a session object", raw);
        return null;
      }

      // Apply version migration if needed
      if (data.version < SESSION_FORMAT_VERSION) {
        try {
          return this.migrate(data);
        } catch (error) {
          // Migration failed — data is corrupt or missing migration
          console.warn(
            `session-memory: failed to migrate session ${sessionId} from v${data.version}:`,
            error,
          );
          await this.quarantineCorrupt(sessionId, filePath, "migration failed", raw);
          return null;
        }
      }

      return data as SessionData;
    } catch (error) {
      // Missing file is expected (first save / new session) — not an error.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      // A corrupt or partially-written session file should not crash the
      // caller (e.g. a save that re-reads to preserve createdAt). Treat it as
      // "no existing session" so a fresh one is written — but FIRST preserve
      // the corrupt bytes under a .corrupt-<ts> sibling (Top10 #9: they used
      // to vanish without a trace when the next save renamed over them).
      if (error instanceof SyntaxError) {
        await this.quarantineCorrupt(sessionId, filePath, "JSON parse error");
        return null;
      }
      throw error;
    }
  }

  /**
   * Load a session that this manager is about to resume and record the exact
   * disk baseline. Later saves are same-writer unless the file changes after
   * this point; without the baseline an intentional rewind/clear looks like a
   * foreign append and the old history is merged back in.
   */
  async loadForResume(sessionId: string): Promise<SessionData | null> {
    const filePath = this.sessionPath(sessionId);
    const before = await sessionFileStamp(filePath);
    const data = await this.loadSnapshot(sessionId, true);
    if (!data) return null;
    recoverCheckpointWrite(sessionId, this.workspaceRoot);
    const after = await sessionFileStamp(filePath);
    this.historyRevisions.set(sessionId, data.historyRevision);
    // Keep what the caller read even if a concurrent write made the file stamp
    // uncertain. In that case the next save re-reads the disk under its lock.
    const localMessages = data.messages.slice();
    this.rememberSnapshot(sessionId, {
      data: { ...data, messages: localMessages },
      localMessages,
      fileStamp: before === after ? after : undefined,
    });
    return data;
  }

  /**
   * List all available sessions with metadata
   */
  async listSessions(): Promise<SessionMeta[]> {
    this.ensureDir();

    try {
      const entries = fs.readdirSync(this.sessionsDir, { withFileTypes: true });
      const sessions: SessionMeta[] = [];

      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        // The sidecar catalog shares the directory but is not a session —
        // loading it as one would fail validation and (with the Top10 #9
        // quarantine) rename it away, destroying pins/previews.
        if (entry.name === "catalog.json") continue;
        // Quarantined corrupt backups are NOT sessions (Top10 #9
        // anti-proliferation guard: loading one would parse-fail and spawn
        // yet another backup, and the warn would fire on every listing).
        if (entry.name.includes(".corrupt-")) continue;

        const sessionId = entry.name.replace(/\.json$/, "");
        const data = await this.load(sessionId);
        if (!data) continue;

        sessions.push({
          sessionId: data.sessionId,
          createdAt: data.createdAt,
          updatedAt: data.updatedAt,
          messageCount: data.messageCount,
          completed: data.completed,
          taskState: data.taskState,
          lastTerminalReason: data.lastTerminalReason,
          name: data.name,
          prNumber: data.prNumber,
          prUrl: data.prUrl,
          prRepository: data.prRepository,
        });
      }

      // Sort by most recently updated first
      sessions.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

      return sessions;
    } catch (error) {
      // Directory missing or unreadable: surface as a warning so it isn't
      // silently lost, but still return [] so callers (e.g. --resume listing)
      // degrade gracefully instead of crashing.
      console.warn("session-memory: failed to list sessions:", error);
      return [];
    }
  }

  /**
   * Get the sessions directory path
   */
  get directory(): string {
    return this.sessionsDir;
  }
}
