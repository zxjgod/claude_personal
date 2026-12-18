// ============================================================
// Checkpoint — turn-boundary file snapshots for rewind (P0-3)
// ============================================================
// Shadows the ORIGINAL content of every file the session's Write/Edit/
// MultiEdit/Notebook tools touch, plus a boundary snapshot of the changed
// set at each user-turn start. restoreToTurn() then rewinds on-disk state
// to the moment just before a given user turn ran:
//
//   • file FIRST modified in turn T:
//       - rewinding to turn ≤ T → restore original content (delete if the
//         file did not exist before the session);
//       - rewinding to turn > T → restore the boundary snapshot taken at
//         that turn's start (the file was mid-flight by then).
//
// Turn ↔ message binding: beginUserTurn() optionally tags the user MESSAGE
// object with its turn number and session id; user messages persist this
// association so turnOfMessage() can read it after a restart.
// The rewind UIs key off the message tag directly — no ordinal arithmetic
// that synthetic agent-loop injections, /clear, auto-compaction or /resume
// could desynchronize.
//
// Same-checkout sub-agents opt in to the parent's rewind scope while keeping
// their own tool session for read tracking. Bucket keys also recognize the
// legacy timestamp suffix when reading existing checkpoints.
//
// Only tool-mediated writes are tracked. Files mutated by Bash (shell
// commands) are outside this net — same caveat as the session /diff view.
//
// Persistence (Top10 follow-up C8): shadows and turn boundaries are mirrored
// to `.claude/checkpoints/<bucket>/` — content-addressed blobs plus a
// state.json index — so /rewind survives a process restart or /resume (it
// used to be pure memory: kill the CLI and every checkpoint was gone). The
// mirror is best-effort while the session lock is held. Editing tools take
// that lock before checking or changing file contents. In-memory retention is bounded
// (MAX_CHECKPOINT_MEMORY_BYTES): older turn snapshots live on disk only and
// are re-read lazily by restoreToTurn.
// ============================================================

import { createHash } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import { forgetChanges } from "./change-tracker.js";
import { memoryProjectId } from "./project-memory.js";
import { markWrittenFile } from "./read-tracker.js";
import type { ToolContext } from "./types.js";
import { renameSyncWithRetry } from "./utils/atomic-rename.js";
import { atomicWriteFile, withFileLock } from "./utils/file-lock.js";
import { discardWorkspaceStage, withWorkspaceStage } from "./utils/workspace-staging.js";

/** Snapshots share captured bytes across turns. Treat the buffers as immutable. */
type SnapshotContent = Buffer | null;
type BoundarySnapshot = Map<string, SnapshotContent | undefined>;

interface SessionCheckpoints {
  /** Turn owned by this process (0 = none started). */
  currentTurn: number;
  allocatedThrough: number;
  /** path → content before the FIRST session write (null = file didn't exist). */
  originals: Map<string, SnapshotContent>;
  /** path → the 1-based turn in which the path was first modified. */
  firstWriteTurn: Map<string, number>;
  /** turn → { path → on-disk content at that turn's START boundary }. A path
   *  mapped to `undefined` had a FAILED read at boundary time — rewind treats
   *  it as "content unknown", not "file absent". */
  turnSnapshots: Map<number, BoundarySnapshot>;
  /** turn → epoch ms when the boundary was taken (menu display). */
  turnTimestamps: Map<number, number>;
  /** path → file metadata and content read at the last boundary. */
  contentCache: Map<string, { signature: string; content: SnapshotContent }>;
}

const sessions = new Map<string, SessionCheckpoints>();
// Message object → its 1-based checkpoint turn (see header). Weak so tagged
// messages can be GC'd with the conversation they belong to.
const turnTags = new WeakMap<object, number>();
const storageRoots = new Map<string, string>();

let workspaceRootResolver: (() => string) | undefined;

/** Default storage resolver for newly encountered sessions; existing buckets stay pinned. */
export function setCheckpointWorkspaceRootResolver(resolver: (() => string) | undefined): void {
  workspaceRootResolver = resolver;
}

// ============================================================
// Disk persistence (Top10 follow-up C8)
// ============================================================

/** On-disk shape of one bucket's index. Blob ids are sha256 hex; `null`
 *  content ("file did not exist") needs no blob. */
interface PersistedBucket {
  version: 1;
  currentTurn: number;
  /** Highest assigned id, including discarded turns. Older indexes omit it. */
  allocatedThrough?: number;
  transcriptRewind?: StagedCheckpointRewind;
  originals: Record<string, { blob: string | null; firstWriteTurn: number; fileIdentity?: string }>;
  turns: Record<string, { ts: number; files: Record<string, string | null> }>;
}

interface StagedCheckpointRewind {
  revision: string;
  turn: number;
  phase: "prepared" | "applied";
}

const pendingRewindMessage =
  "A session rewind is pending. Resume the session to finish the rewind.";

/** Soft cap on checkpoint CONTENT bytes held in memory per process. Beyond
 *  it, older turn snapshots are dropped from memory (disk copy remains and
 *  restoreToTurn re-reads them lazily). */
const MAX_CHECKPOINT_MEMORY_BYTES = 64 * 1024 * 1024;

/** Fallback root for unbound sessions. The CLI binds each session explicitly. */
function checkpointRoot(): string {
  const ws = workspaceRootResolver?.() || process.env.WORKSPACE_ROOT || process.cwd();
  return nodePath.join(ws, ".claude", "checkpoints");
}

function storageRoot(key: string): string {
  let root = storageRoots.get(key);
  if (!root) {
    root = nodePath.dirname(checkpointRoot());
    storageRoots.set(key, root);
  }
  return root;
}
function bucketDir(key: string): string {
  return nodePath.join(storageRoot(key), "checkpoints", key.replace(/[^a-zA-Z0-9_.-]/g, "_"));
}

/** Session storage follows the session file, independently of /cd and worktrees. */
export function bindCheckpointSession(sessionId: string, workspaceRoot: string): void {
  const key = bucketKey(sessionId);
  const root = nodePath.join(nodePath.resolve(workspaceRoot), ".claude");
  const previous = storageRoots.get(key);
  if (previous && previous !== root) {
    sessions.delete(key);
    diskMirrors.delete(key);
  }
  storageRoots.set(key, root);
}

function writeBlob(key: string, content: SnapshotContent): string | null {
  if (content === null) return null;
  try {
    const hash = createHash("sha256").update(content).digest("hex");
    const dir = nodePath.join(bucketDir(key), "blobs");
    const file = nodePath.join(dir, hash);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, content);
      renameSyncWithRetry(tmp, file);
    }
    return hash;
  } catch {
    return null; // best-effort: memory copy still works
  }
}

/**
 * Read a content blob. THREE states (review follow-up #7③):
 *  - `Buffer` — the blob's exact bytes;
 *  - `null` — the shadow legitimately recorded "file did not exist" (hash is
 *    null); a restore DELETES the file for this;
 *  - `undefined` — the blob is missing/unreadable on disk. Must NEVER be
 *    conflated with null: a lost blob would otherwise tell restoreToTurn the
 *    file never existed and get it DELETED. Callers skip undefined paths.
 */
function readBlob(key: string, hash: string | null): SnapshotContent | undefined {
  if (hash === null) return null;
  try {
    return fs.readFileSync(nodePath.join(bucketDir(key), "blobs", hash));
  } catch {
    return undefined;
  }
}

/**
 * Blob GC (review follow-up #7①): content-addressed blobs are shared, and
 * rewinds/prunes only drop their state.json references — the files themselves
 * used to leak forever. Delete every blob the FRESH on-disk index no longer
 * references. Best-effort; runs after a rewind (the only pruning event).
 */
function gcBlobs(key: string): void {
  try {
    // Under the same lock as index publishing (review fix "GC 与索引发布无事务"):
    // a concurrent persist publishing a NEW blob right after our index read
    // used to have that blob unlinked — the rewind depth silently degraded.
    withFileLock(nodePath.join(bucketDir(key), "state.json"), () => {
      const mirror = loadPersisted(key); // fresh from disk, not the in-memory copy
      // Fourth-round review: an unreadable/missing/corrupt index must ABORT
      // the GC — treating it as an empty reachable set deleted EVERY blob on
      // disk, so a single failed state.json write (AV/backup placeholder
      // blocking the rewrite of the same filename) later escalated into
      // destroying all remaining rewind depth the in-memory mirror still
      // references. Conservative rule: no readable index → no GC.
      if (!mirror) return;
      const dir = nodePath.join(bucketDir(key), "blobs");
      const reachable = new Set<string>();
      for (const o of Object.values(mirror.originals)) {
        if (o.blob) reachable.add(o.blob);
      }
      for (const t of Object.values(mirror.turns)) {
        for (const b of Object.values(t.files)) if (b) reachable.add(b);
      }
      for (const name of fs.readdirSync(dir)) {
        if (!reachable.has(name)) {
          try {
            fs.unlinkSync(nodePath.join(dir, name));
          } catch {
            /* another process may hold it — skip */
          }
        }
      }
    });
  } catch {
    /* no blobs dir — nothing to GC */
  }
}

/** The latest durable index seen by each local bucket, with lazy blob reads. */
const diskMirrors = new Map<string, PersistedBucket>();

function checkpointFile(key: string): string {
  return nodePath.join(bucketDir(key), "state.json");
}

function checkpointWriteJournal(key: string): string {
  return nodePath.join(bucketDir(key), "workspace-write.json");
}

function fileIdentity(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function recoverCheckpointWrite(sessionId: string, workspaceRoot: string): void {
  bindCheckpointSession(sessionId, workspaceRoot);
  const key = bucketKey(sessionId);
  const journal = checkpointWriteJournal(key);
  if (!fs.existsSync(journal)) return;
  try {
    withFileLock(checkpointFile(key), () => discardWorkspaceStage(journal));
  } catch {
    // A failed cleanup is retried by the next staged write in this session.
  }
}

function readPersisted(key: string): PersistedBucket | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(checkpointFile(key), "utf8")) as PersistedBucket;
    if (
      parsed?.version !== 1 ||
      !Number.isSafeInteger(parsed.currentTurn) ||
      parsed.currentTurn < 0 ||
      (parsed.allocatedThrough !== undefined &&
        (!Number.isSafeInteger(parsed.allocatedThrough) || parsed.allocatedThrough < 0)) ||
      (parsed.transcriptRewind !== undefined &&
        (!parsed.transcriptRewind ||
          typeof parsed.transcriptRewind.revision !== "string" ||
          !Number.isSafeInteger(parsed.transcriptRewind.turn) ||
          parsed.transcriptRewind.turn < 1 ||
          (parsed.transcriptRewind.phase !== "prepared" &&
            parsed.transcriptRewind.phase !== "applied"))) ||
      !parsed.originals ||
      !parsed.turns
    )
      throw new Error("Invalid checkpoint index");
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function loadPersisted(key: string): PersistedBucket | undefined {
  try {
    return readPersisted(key);
  } catch {
    return undefined;
  }
}

function emptyCheckpointState(): PersistedBucket {
  return { version: 1, currentTurn: 0, originals: {}, turns: {} };
}

function publishCheckpointState(key: string, state: PersistedBucket): void {
  atomicWriteFile(checkpointFile(key), JSON.stringify(state));
  diskMirrors.set(key, state);
}

/** Refresh foreign changes without advancing the local writer's active turn. */
function refreshCheckpointView(key: string, s: SessionCheckpoints, state: PersistedBucket): void {
  const previous = diskMirrors.get(key);
  for (const file of Object.keys(previous?.originals ?? {})) {
    if (Object.hasOwn(state.originals, file)) continue;
    s.originals.delete(file);
    s.firstWriteTurn.delete(file);
    invalidateCache(s, file);
  }
  for (const [file, entry] of Object.entries(state.originals)) {
    const old = previous?.originals[file];
    s.firstWriteTurn.set(file, entry.firstWriteTurn);
    if (old?.blob === entry.blob && s.originals.has(file)) continue;
    const content = readBlob(key, entry.blob);
    if (content === undefined) s.originals.delete(file);
    else s.originals.set(file, content);
    invalidateCache(s, file);
  }

  for (const turn of Object.keys(previous?.turns ?? {})) {
    if (Object.hasOwn(state.turns, turn)) continue;
    s.turnSnapshots.delete(Number(turn));
    s.turnTimestamps.delete(Number(turn));
  }
  // Repair indexes from earlier writers that saved a smaller currentTurn.
  s.allocatedThrough = Math.max(s.allocatedThrough, state.allocatedThrough ?? 0, state.currentTurn);
  for (const [turn, entry] of Object.entries(state.turns)) {
    const number = Number(turn);
    s.turnTimestamps.set(number, entry.ts);
    s.allocatedThrough = Math.max(s.allocatedThrough, number);
  }
  diskMirrors.set(key, state);
}

/** Approximate content bytes currently held in memory for a bucket. */
function memoryBytes(s: SessionCheckpoints): number {
  let bytes = 0;
  for (const c of s.originals.values()) bytes += c?.length ?? 0;
  for (const snap of s.turnSnapshots.values()) {
    for (const c of snap.values()) bytes += c?.length ?? 0;
  }
  return bytes;
}

/** Evict the OLDEST turn snapshots from memory until under the byte cap.
 *  Disk copies remain; restoreToTurn re-reads them lazily. */
function evictToMemoryCap(s: SessionCheckpoints): void {
  while (memoryBytes(s) > MAX_CHECKPOINT_MEMORY_BYTES && s.turnSnapshots.size > 1) {
    let oldest = Number.POSITIVE_INFINITY;
    for (const t of s.turnSnapshots.keys()) if (t < oldest) oldest = t;
    if (oldest === Number.POSITIVE_INFINITY) break;
    s.turnSnapshots.delete(oldest);
  }
}

/** Boundary lookup with disk fallback (memory-evicted or hydrated buckets). */
function boundaryFor(
  key: string,
  s: SessionCheckpoints,
  turn: number,
): BoundarySnapshot | undefined {
  const inMemory = s.turnSnapshots.get(turn);
  const entry = (diskMirrors.get(key) ?? loadPersisted(key))?.turns[String(turn)];
  if (!entry) return inMemory;
  // Another process can first shadow a file after this boundary was taken.
  // Its pre-write content is appended to the durable boundary.
  const out = new Map(inMemory);
  for (const [file, blob] of Object.entries(entry.files)) {
    if (out.has(file)) continue;
    const content = readBlob(key, blob);
    if (content !== undefined) out.set(file, content);
  }
  return out;
}

/**
 * Normalize a bucket key: sub-agent forks (`<parent>-agent-<ts>`) share the
 * PARENT's bucket so their file writes rewind with the parent conversation.
 */
function bucketKey(sessionId: string): string {
  return sessionId.replace(/-agent-\d+$/, "");
}

function bucket(sessionId: string): SessionCheckpoints {
  const key = bucketKey(sessionId);
  let s = sessions.get(key);
  if (!s) {
    s = {
      currentTurn: 0,
      allocatedThrough: 0,
      originals: new Map(),
      firstWriteTurn: new Map(),
      turnSnapshots: new Map(),
      turnTimestamps: new Map(),
      contentCache: new Map(),
    };
    // Hydrate from the disk mirror (Top10 follow-up C8): a restarted/resumed
    // process regains the shadows and turn index, so /rewind can still
    // restore files. Turn SNAPSHOT contents stay lazy (boundaryFor reads
    // blobs on demand) to keep hydration cheap.
    const persisted = loadPersisted(key);
    if (persisted) {
      s.currentTurn = persisted.currentTurn;
      refreshCheckpointView(key, s, persisted);
    }
    sessions.set(key, s);
  }
  return s;
}

/**
 * Read a tracked file for a snapshot.
 *
 * THREE states (review fix "读错误被当成文件不存在"): `null` means the file
 * verifiably does not exist (ENOENT) — a rewind may DELETE a session-created
 * file for that. `undefined` means the read FAILED for another reason
 * (EACCES/EBUSY/…) — the content is UNKNOWN, and a rewind must report a
 * failure for the path, never treat it as "did not exist".
 */
function readSnapshotContent(path: string): SnapshotContent | undefined {
  try {
    return fs.readFileSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

/**
 * Read a tracked file's current content through a stat cache: beginUserTurn
 * runs on EVERY submit, and re-reading every tracked file each time puts fs
 * reads on the input hot path. statSync is the only syscall an untouched file
 * pays.
 *
 * TRUST DOMAIN: the cache is only valid between writes we KNOW about. Every
 * tool-mediated write is preceded by shadowBeforeWrite and every restore
 * writes through restoreToTurn — both DELETE the path's cache entry, so the
 * next boundary read can't hit a same-mtime stale entry (back-to-back writes
 * within one mtime tick are exactly what CI tmpdirs produce). Writes from
 * outside this process can also change the inode, size, or ctime.
 */
function snapshotAt(s: SessionCheckpoints, filePath: string): SnapshotContent | undefined {
  let signature: string;
  try {
    const stat = fs.statSync(filePath);
    signature = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    s.contentCache.delete(filePath);
    return readSnapshotContent(filePath);
  }
  const cached = s.contentCache.get(filePath);
  if (cached?.signature === signature) return cached.content;
  const content = readSnapshotContent(filePath);
  if (content !== undefined) s.contentCache.set(filePath, { signature, content });
  return content;
}

/** Drop a path's cached content — called after any write we performed or
 *  are about to perform (shadowBeforeWrite precedes a tool's write). */
function invalidateCache(s: SessionCheckpoints, filePath: string): void {
  s.contentCache.delete(filePath);
}

/**
 * Upper bound on boundary snapshots held IN MEMORY (memory guard). Review
 * follow-up #7②: the old comment claimed older turns "become conversation-
 * only" — since C8 that is false. A memory-pruned turn's snapshot still lives
 * on disk (state.json + blobs) and boundaryFor() serves it lazily, so rewinds
 * past this window still restore files. Timestamps are deliberately KEPT here
 * so /rewind's turn list stays complete and matches what a restart would
 * re-hydrate (previously a turn vanished from the list at the 100-cap and
 * reappeared after a restart).
 */
const MAX_TURN_SNAPSHOTS = 100;

function pruneOldestSnapshots(s: SessionCheckpoints): void {
  while (s.turnSnapshots.size > MAX_TURN_SNAPSHOTS) {
    // Turn ids are monotonic, so the smallest still-live id is the oldest.
    let oldest = Number.POSITIVE_INFINITY;
    for (const t of s.turnSnapshots.keys()) if (t < oldest) oldest = t;
    if (oldest === Number.POSITIVE_INFINITY) break;
    s.turnSnapshots.delete(oldest); // disk copy survives; boundaryFor re-reads
  }
}

/**
 * Record a user-turn boundary, i.e. "the world as it was when this message
 * was sent" — exactly the state restoreToTurn rewinds to. When `msg` (the
 * user message about to run) is given, it is tagged with the turn number so
 * the rewind UI can map message → boundary without ordinal arithmetic.
 * Returns the checkpoint identifier.
 */
export function beginUserTurn(sessionId: string, msg?: object, workspaceRoot?: string): number {
  const key = bucketKey(sessionId);
  const s = bucket(sessionId);
  let recorded = false;
  let pendingRewind = false;
  const captureBoundary = () => {
    s.currentTurn = ++s.allocatedThrough;
    const snapshot: BoundarySnapshot = new Map();
    for (const file of s.originals.keys()) snapshot.set(file, snapshotAt(s, file));
    s.turnSnapshots.set(s.currentTurn, snapshot);
    const ts = Date.now();
    s.turnTimestamps.set(s.currentTurn, ts);
    pruneOldestSnapshots(s);
    evictToMemoryCap(s);
    recorded = true;
    return { snapshot, ts };
  };
  try {
    withFileLock(checkpointFile(key), () => {
      const state = readPersisted(key) ?? emptyCheckpointState();
      if (state.transcriptRewind) {
        pendingRewind = true;
        return;
      }
      refreshCheckpointView(key, s, state);
      const { snapshot, ts } = captureBoundary();
      const files: Record<string, string | null> = {};
      for (const [file, content] of snapshot) {
        if (content === undefined) continue;
        const blob = writeBlob(key, content);
        if (content === null || blob !== null) files[file] = blob;
      }
      publishCheckpointState(key, {
        ...state,
        currentTurn: s.currentTurn,
        allocatedThrough: s.allocatedThrough,
        turns: {
          ...state.turns,
          [s.currentTurn]: { ts, files },
        },
      });
    });
  } catch {
    // Keep the in-memory boundary when the checkpoint store is unavailable.
    if (!recorded) captureBoundary();
  }
  if (pendingRewind) throw new Error(pendingRewindMessage);
  if (msg !== undefined) {
    turnTags.set(msg, s.currentTurn);
    if ("role" in msg && msg.role === "user") {
      Object.assign(msg, { checkpoint: { sessionId: key, turn: s.currentTurn } });
      if (workspaceRoot) Object.assign(msg, { memoryProjectId: memoryProjectId(workspaceRoot) });
    }
  }
  return s.currentTurn;
}

/** Resolve a live or persisted tag; untagged legacy and synthetic messages return null. */
export function turnOfMessage(msg: object, sessionId?: string): number | null {
  if ("checkpoint" in msg) {
    const tag = msg.checkpoint as { sessionId?: unknown; turn?: unknown } | undefined;
    if (
      tag &&
      typeof tag.sessionId === "string" &&
      Number.isSafeInteger(tag.turn) &&
      Number(tag.turn) > 0
    ) {
      if (sessionId !== undefined && tag.sessionId !== bucketKey(sessionId)) return null;
      return Number(tag.turn);
    }
  }
  return turnTags.get(msg) ?? null;
}

export function latestCheckpointTurn(messages: readonly object[], sessionId: string): number {
  return messages.reduce(
    (latest, message) => Math.max(latest, turnOfMessage(message, sessionId) ?? 0),
    0,
  );
}

function withFileCheckpoint<T>(
  sessionId: string,
  filePath: string,
  operation: (saveOriginal: (initial?: fs.BigIntStats) => void) => T,
): T {
  const key = bucketKey(sessionId);
  const s = bucket(sessionId);
  return withFileLock(checkpointFile(key), () => {
    let state: PersistedBucket | undefined;
    try {
      state = readPersisted(key) ?? emptyCheckpointState();
      refreshCheckpointView(key, s, state);
    } catch {
      // An unreadable index cannot be rewound. Keep the local shadow and
      // still serialize the file operation against other checkpoint writers.
      state = undefined;
    }
    if (state?.transcriptRewind) throw new Error(pendingRewindMessage);
    if (
      state &&
      s.currentTurn > 0 &&
      s.currentTurn <= (state.allocatedThrough ?? state.currentTurn) &&
      !Object.hasOwn(state.turns, String(s.currentTurn))
    ) {
      throw new Error(
        "This checkpoint turn was rewound in another process. Resume the session before editing files.",
      );
    }

    return operation((initial) => {
      invalidateCache(s, filePath);
      if (state && Object.hasOwn(state.originals, filePath)) return;
      let shadowTurn = s.firstWriteTurn.get(filePath);
      if (shadowTurn === undefined) {
        const content = readSnapshotContent(filePath);
        if (content !== undefined) s.originals.set(filePath, content);
        shadowTurn = Math.max(1, s.currentTurn);
        s.firstWriteTurn.set(filePath, shadowTurn);
      }
      const content = s.originals.get(filePath);
      if (!state || content === undefined) return;
      const blob = writeBlob(key, content);
      if (content !== null && blob === null) return;
      const original = {
        blob,
        firstWriteTurn: shadowTurn,
        ...(initial?.isFile() && { fileIdentity: fileIdentity(initial) }),
      };

      // Later turns can start while this process is still working. This path
      // was never tracked before its first write, so these boundaries need
      // the original value as well.
      const turns = { ...state.turns };
      for (const [turn, entry] of Object.entries(turns)) {
        if (Number(turn) > shadowTurn && !Object.hasOwn(entry.files, filePath))
          turns[turn] = { ...entry, files: { ...entry.files, [filePath]: blob } };
      }
      try {
        publishCheckpointState(key, {
          ...state,
          originals: { ...state.originals, [filePath]: original },
          turns,
        });
      } catch {
        // The in-process checkpoint is still available.
      }
    });
  });
}

/** Capture the original for callers that manage their own file writes. */
export function shadowBeforeWrite(sessionId: string, filePath: string): void {
  withFileCheckpoint(sessionId, filePath, (saveOriginal) => saveOriginal());
}

/** Keep a file tool's checks, shadow, and synchronous write within one lock. */
export function withCheckpointedFileEdit<T>(
  {
    sessionId,
    checkpointSessionId = sessionId,
  }: Pick<ToolContext, "sessionId" | "checkpointSessionId">,
  filePath: string,
  edit: (write: (content: string) => void) => T,
): T {
  return withFileCheckpoint(checkpointSessionId, filePath, (saveOriginal) => {
    const initial = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    return edit((content) => {
      if (initial?.isFile()) fs.accessSync(filePath, fs.constants.W_OK);
      const bytes = Buffer.from(content, "utf8");
      writeWorkspaceFile(bucketKey(checkpointSessionId), filePath, bytes, initial, {
        saveOriginal,
      });
      markWrittenFile(sessionId, filePath, bytes);
    });
  });
}

/** Stage ordinary files next to their destination, then publish with one rename. */
function writeWorkspaceFile(
  key: string,
  filePath: string,
  bytes: Buffer,
  initial: fs.BigIntStats | undefined,
  callbacks: { saveOriginal?: (initial?: fs.BigIntStats) => void; beforeInPlaceWrite?: () => void },
): void {
  if (initial && !initial.isFile()) throw new Error("Cannot write to a non-regular file.");
  const assertUnchanged = () => {
    const current = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (
      current?.dev !== initial?.dev ||
      current?.ino !== initial?.ino ||
      current?.nlink !== initial?.nlink ||
      current?.size !== initial?.size ||
      current?.mtimeNs !== initial?.mtimeNs ||
      current?.ctimeNs !== initial?.ctimeNs
    ) {
      throw new Error("File has changed on disk during this edit. Re-read it before editing.");
    }
  };
  if (initial) {
    // Renaming over these targets would break hard links or change ownership.
    const otherOwner = process.geteuid && initial.uid !== BigInt(process.geteuid());
    const otherGroup = process.getegid && initial.gid !== BigInt(process.getegid());
    if (initial.nlink > 1n || otherOwner || otherGroup) {
      assertUnchanged();
      callbacks.saveOriginal?.(initial);
      assertUnchanged();
      callbacks.beforeInPlaceWrite?.();
      fs.writeFileSync(filePath, bytes);
      return;
    }
  }

  withWorkspaceStage(checkpointWriteJournal(key), filePath, (temp) => {
    fs.writeFileSync(temp, bytes, { flag: "wx", mode: initial ? 0o600 : 0o666 });
    if (initial) fs.chmodSync(temp, Number(initial.mode & 0o777n));
    assertUnchanged();
    callbacks.saveOriginal?.(initial);
    renameSyncWithRetry(temp, filePath, undefined, assertUnchanged);
  });
}

export interface RestoreResult {
  /** Files whose content was rewritten to an earlier state. */
  restored: string[];
  /** Session-created files deleted by the rewind. */
  deleted: string[];
  failures?: Array<{ path: string; error: string }>;
}

export function readCheckpointRewind(
  sessionId: string,
  workspaceRoot: string,
): StagedCheckpointRewind | undefined {
  bindCheckpointSession(sessionId, workspaceRoot);
  return readPersisted(bucketKey(sessionId))?.transcriptRewind;
}

export function acknowledgeCheckpointRewind(sessionId: string, revision: string): void {
  const key = bucketKey(sessionId);
  withFileLock(checkpointFile(key), () => {
    const state = readPersisted(key);
    if (!state?.transcriptRewind) return;
    if (state.transcriptRewind.revision !== revision || state.transcriptRewind.phase !== "applied")
      throw new Error(pendingRewindMessage);
    const { transcriptRewind: _acknowledged, ...completed } = state;
    publishCheckpointState(key, completed);
  });
}

/** Restore files and prune the suffix using the latest durable checkpoint index. */
export function restoreToTurn(
  sessionId: string,
  turn: number,
  visibleThrough?: number,
  revision?: string,
): RestoreResult {
  const key = bucketKey(sessionId);
  const s = bucket(sessionId);
  const target = Math.max(1, turn);
  let result: RestoreResult = { restored: [], deleted: [] };
  try {
    withFileLock(checkpointFile(key), () => {
      let state = readPersisted(key);
      const pending = state?.transcriptRewind;
      if (pending) {
        if (pending.revision !== revision || pending.turn !== target)
          throw new Error(pendingRewindMessage);
        if (pending.phase === "applied") return;
      }
      if (state) {
        refreshCheckpointView(key, s, state);
        if (
          visibleThrough !== undefined &&
          Object.keys(state.turns).some((id) => Number(id) > visibleThrough)
        )
          throw new Error(
            "Another process recorded a newer turn. Resume the session before rewinding.",
          );
      }
      if (revision !== undefined && !pending) {
        if (!state || !Object.hasOwn(state.turns, String(target)))
          throw new Error("No durable file checkpoint is available for this rewind.");
        state = { ...state, transcriptRewind: { revision, turn: target, phase: "prepared" } };
        publishCheckpointState(key, state);
      }
      let inPlaceWriteAttempted = false;
      result = restoreBoundary(key, s, target, () => {
        inPlaceWriteAttempted = true;
      });
      if (result.failures?.length) {
        // A validation failure with no file changes can be retried normally.
        // Partial changes always keep the prepared record for recovery.
        if (
          state?.transcriptRewind &&
          !pending &&
          !inPlaceWriteAttempted &&
          !result.restored.length &&
          !result.deleted.length
        ) {
          const { transcriptRewind: _cancelled, ...cancelled } = state;
          publishCheckpointState(key, cancelled);
        }
        return;
      }

      if (state) {
        const turns = Object.fromEntries(
          Object.entries(state.turns).filter(([id]) => Number(id) < target),
        );
        const originals = Object.fromEntries(
          Object.entries(state.originals).filter(([, entry]) => entry.firstWriteTurn < target),
        );
        const currentTurn = Object.keys(turns).reduce(
          (latest, id) => Math.max(latest, Number(id)),
          0,
        );
        publishCheckpointState(key, {
          ...state,
          ...(revision !== undefined && {
            transcriptRewind: { revision, turn: target, phase: "applied" },
          }),
          currentTurn,
          allocatedThrough: s.allocatedThrough,
          turns,
          originals,
        });
      }
      for (const id of s.turnTimestamps.keys()) {
        if (id < target) continue;
        s.turnSnapshots.delete(id);
        s.turnTimestamps.delete(id);
      }
      for (const [file, firstTurn] of s.firstWriteTurn) {
        if (firstTurn < target) continue;
        s.firstWriteTurn.delete(file);
        s.originals.delete(file);
      }
      s.currentTurn = [...s.turnTimestamps.keys()].reduce((latest, id) => Math.max(latest, id), 0);
    });
  } catch (error) {
    return {
      ...result,
      failures: [
        {
          path: checkpointFile(key),
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
  if (!result.failures?.length) gcBlobs(key);
  return result;
}

interface RestoreFile {
  path: string;
  content: Buffer;
  initial: fs.BigIntStats | undefined;
  firstTurn: number;
  capturedIdentity?: string;
  captureOrder: number;
}

/** A live shared inode can only hold one version. Use the boundary of an alias
 *  already tracked then, or the first captured preimage for that inode. */
function sharedRestoreBytes(files: RestoreFile[], target: number): Buffer | undefined {
  const first = files[0];
  if (files.every(({ content }) => content.equals(first.content))) return first.content;
  const identity = first.initial && fileIdentity(first.initial);
  if (!identity || files.some(({ capturedIdentity }) => capturedIdentity !== identity))
    return undefined;

  const tracked = files.filter(({ firstTurn }) => firstTurn < target);
  if (tracked.length) {
    const boundary = tracked[0].content;
    return tracked.every(({ content }) => content.equals(boundary)) ? boundary : undefined;
  }
  return files.reduce((earliest, file) =>
    file.captureOrder < earliest.captureOrder ? file : earliest,
  ).content;
}

function planRestore(
  key: string,
  s: SessionCheckpoints,
  target: number,
  boundary: BoundarySnapshot | undefined,
) {
  const failures: Array<{ path: string; error: string }> = [];
  const removalPaths: string[] = [];
  const groups: RestoreFile[][] = [];
  const hardlinks = new Map<string, RestoreFile[]>();
  const originals = diskMirrors.get(key)?.originals ?? {};
  const captureOrder = new Map(Object.keys(originals).map((path, index) => [path, index]));

  for (const path of s.firstWriteTurn.keys()) {
    if (!s.originals.has(path)) {
      failures.push({ path, error: "Checkpoint original content is missing or unreadable." });
    }
  }

  for (const [path, original] of s.originals) {
    const firstTurn = s.firstWriteTurn.get(path) ?? target;
    const content = firstTurn >= target ? original : boundary?.get(path);
    if (content === undefined) {
      failures.push({ path, error: "Checkpoint boundary content is missing or unreadable." });
      continue;
    }
    if (content === null) {
      removalPaths.push(path);
      continue;
    }
    try {
      const initial = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (initial && !initial.isFile()) throw new Error("Cannot restore a non-regular file.");
      const file = {
        path,
        content,
        initial,
        firstTurn,
        capturedIdentity: originals[path]?.fileIdentity,
        captureOrder: captureOrder.get(path) ?? Infinity,
      };
      if (initial?.isFile() && initial.nlink > 1n) {
        const identity = fileIdentity(initial);
        const group = hardlinks.get(identity);
        if (group) group.push(file);
        else {
          const newGroup = [file];
          hardlinks.set(identity, newGroup);
          groups.push(newGroup);
        }
      } else {
        groups.push([file]);
      }
    } catch (error) {
      failures.push({ path, error: error instanceof Error ? error.message : String(error) });
    }
  }

  const writes: Array<{ files: RestoreFile[]; content: Buffer }> = [];
  for (const files of groups) {
    const content = sharedRestoreBytes(files, target);
    if (content) writes.push({ files, content });
    else {
      for (const { path } of files)
        failures.push({
          path,
          error: "File shares a hard link with a different checkpoint version.",
        });
    }
  }
  return { writes, removalPaths, failures };
}

function restoreBoundary(
  key: string,
  s: SessionCheckpoints,
  target: number,
  beforeInPlaceWrite: () => void,
): RestoreResult {
  const boundary = boundaryFor(key, s, target);
  if (!boundary && s.allocatedThrough !== 0) {
    return {
      restored: [],
      deleted: [],
      failures: [
        { path: checkpointFile(key), error: "This checkpoint boundary is no longer available." },
      ],
    };
  }
  const restored: string[] = [];
  const deleted: string[] = [];
  const { writes, removalPaths, failures } = planRestore(key, s, target, boundary);
  for (const { files, content } of writes) {
    const first = files[0];
    try {
      fs.mkdirSync(dirname(first.path), { recursive: true });
      writeWorkspaceFile(key, first.path, content, first.initial, { beforeInPlaceWrite });
    } catch (error) {
      failures.push({
        path: first.path,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    for (const file of files) {
      const { path } = file;
      try {
        if (file !== first) {
          const current = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
          if (
            !current?.isFile() ||
            current.dev !== first.initial?.dev ||
            current.ino !== first.initial?.ino
          )
            throw new Error("Hard link changed on disk during rewind.");
        }
        invalidateCache(s, path);
        restored.push(path);
        markWrittenFile(key, path, content);
      } catch (error) {
        failures.push({ path, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  // Unlink newly created names after restoring their surviving hard links.
  for (const path of removalPaths) {
    try {
      if (!fs.existsSync(path)) continue;
      fs.rmSync(path);
      invalidateCache(s, path);
      deleted.push(path);
    } catch (error) {
      failures.push({ path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  // Retain the boundary and shadows on partial failure, so retry is possible.
  if (failures.length) return { restored, deleted, failures };

  // /diff hygiene: paths FULLY undone by this rewind (first write ≥ target,
  // so they are back to pristine) no longer count as session changes.
  // Mid-flight files (edited in an earlier turn) keep their change entry —
  // those edits genuinely still stand.
  const undone: string[] = [];
  for (const [path, firstTurn] of s.firstWriteTurn) {
    if (firstTurn >= target) undone.push(path);
  }
  if (undone.length > 0) {
    // /diff keys are workspace-relative with "/" separators (change-tracker
    // convention); checkpoint paths are absolute. Normalize before forgetting
    // — the old absolute keys never matched and fully-rewound files stayed
    // listed as session changes (review fix).
    const workspace = nodePath.resolve(
      nodePath.dirname(nodePath.dirname(nodePath.dirname(bucketDir(key)))),
    );
    const relative = undone.map((file) => {
      const rel = nodePath.relative(workspace, file);
      return rel && !rel.startsWith("..") ? rel.split(nodePath.sep).join("/") : file;
    });
    forgetChanges(key, relative);
  }

  return { restored, deleted };
}

/** Compare the restore boundary with disk, including files edited in several turns. */
export function previewRestore(
  sessionId: string,
  turn: number,
): { files: string[]; available: boolean } {
  const key = bucketKey(sessionId);
  const s = bucket(sessionId);
  const boundary = boundaryFor(key, s, turn);
  if (!boundary) return { files: [], available: false };
  const { writes, removalPaths, failures } = planRestore(key, s, turn, boundary);
  if (failures.length) return { files: [], available: false };
  const files: string[] = [];
  for (const { files: group, content } of writes) {
    for (const { path } of group) {
      const current = readSnapshotContent(path);
      if (current === undefined) return { files: [], available: false };
      if (!current?.equals(content)) files.push(path);
    }
  }
  for (const path of removalPaths) {
    const current = readSnapshotContent(path);
    if (current === undefined) return { files: [], available: false };
    if (current !== null) files.push(path);
  }
  return { files, available: true };
}

/** Copy an independent checkpoint history, optionally restoring files before releasing the source. */
export function forkCheckpoints(
  sourceId: string,
  destinationId: string,
  rewind?: { turn: number; visibleThrough: number },
): RestoreResult | undefined {
  const sourceKey = bucketKey(sourceId);
  const destinationKey = bucketKey(destinationId);
  if (sourceKey === destinationKey) throw new Error("Checkpoint fork requires a new session id.");
  const source = bucket(sourceId);
  storageRoots.set(destinationKey, storageRoot(sourceKey));
  return withFileLock(checkpointFile(sourceKey), () => {
    const state = readPersisted(sourceKey);
    if (state?.transcriptRewind) throw new Error(pendingRewindMessage);
    if (state) {
      refreshCheckpointView(sourceKey, source, state);
      const sourceBlobs = nodePath.join(bucketDir(sourceKey), "blobs");
      const destinationBlobs = nodePath.join(bucketDir(destinationKey), "blobs");
      if (fs.existsSync(sourceBlobs)) fs.cpSync(sourceBlobs, destinationBlobs, { recursive: true });
      fs.mkdirSync(bucketDir(destinationKey), { recursive: true });
      publishCheckpointState(destinationKey, state);
    }
    sessions.set(destinationKey, {
      ...source,
      currentTurn: state?.currentTurn ?? source.currentTurn,
      originals: new Map(source.originals),
      firstWriteTurn: new Map(source.firstWriteTurn),
      turnSnapshots: new Map(
        [...source.turnSnapshots].map(([turn, snapshot]) => [turn, new Map(snapshot)]),
      ),
      turnTimestamps: new Map(source.turnTimestamps),
      contentCache: new Map(),
    });
    return rewind ? restoreToTurn(destinationId, rewind.turn, rewind.visibleThrough) : undefined;
  });
}

/** Turn boundaries recorded so far: [{turn, timestamp, filesChanged}].
 *  Hydrates from the disk mirror after a restart (C8). */
export function listTurns(sessionId: string): Array<{
  turn: number;
  timestamp: number;
  filesChanged: number;
}> {
  const s = bucket(sessionId);
  const key = bucketKey(sessionId);
  const state = loadPersisted(key);
  if (state) refreshCheckpointView(key, s, state);
  const out: Array<{ turn: number; timestamp: number; filesChanged: number }> = [];
  for (const [turn, timestamp] of s.turnTimestamps) {
    // The turn's own edits are the ones whose first write is exactly `turn`.
    let filesChanged = 0;
    for (const ft of s.firstWriteTurn.values()) if (ft === turn) filesChanged++;
    out.push({ turn, timestamp, filesChanged });
  }
  return out.sort((a, b) => a.turn - b.turn);
}

/** Clear checkpoints for a session (e.g. on /clear) — memory AND disk (C8). */
export function resetCheckpoints(sessionId: string): void {
  const key = bucketKey(sessionId);
  sessions.delete(key);
  diskMirrors.delete(key);
  try {
    fs.rmSync(bucketDir(key), { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
  storageRoots.delete(key);
}

/** Test/util: clear everything — memory buckets, disk mirrors, and the
 *  persisted checkpoint tree for the current workspace root. */
export function resetAllCheckpoints(): void {
  sessions.clear();
  diskMirrors.clear();
  try {
    fs.rmSync(checkpointRoot(), { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
  storageRoots.clear();
}

/** Test-only: drop in-memory state WITHOUT touching disk — simulates a
 *  process restart so hydration-from-disk paths can be exercised. */
export function __clearCheckpointMemoryForTests(): void {
  sessions.clear();
  diskMirrors.clear();
  storageRoots.clear();
}

function dirname(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx > 0 ? p.slice(0, idx) : ".";
}
