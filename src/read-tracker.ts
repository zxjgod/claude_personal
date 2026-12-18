// ============================================================
// Read Tracker — enforce "read before edit"
// ============================================================
// Edits to a file are only allowed after the model has read it, and only
// if the file hasn't changed on disk since that read. This mirrors Claude
// Code's safeguard against blind edits that clobber unseen content.
//
// Keyed by sessionId + resolved path so concurrent sessions don't leak
// state into each other.
//
// Track the filesystem version and a bounded content digest alongside mtime.
// This catches a replacement or a change past the hashed prefix when the
// filesystem reports a new file identity or change time.
// ============================================================

import { createHash } from "node:crypto";
import * as fs from "node:fs";

/** Digest at most this many leading bytes — full-file hashing on every edit
 *  gate would put large-file reads on the tool hot path for marginal gain. */
export const READ_DIGEST_BYTES = 1024 * 1024;

export function digestReadBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes.subarray(0, READ_DIGEST_BYTES)).digest("hex");
}

export function readFileVersion(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

interface ReadState {
  mtimeMs: number;
  size?: number;
  digest?: string;
  version?: string;
}

const readState = new Map<string, ReadState>();

function key(sessionId: string, resolvedPath: string): string {
  const canonical = fs.existsSync(resolvedPath)
    ? fs.realpathSync.native(resolvedPath)
    : resolvedPath;
  const identity = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  return `${sessionId}\x00${identity}`;
}

/** Check the same file version before and after reading its bounded prefix. */
function currentIdentity(
  resolvedPath: string,
  expectedVersion?: string,
): { size: number; digest: string } | undefined {
  try {
    const before = fs.statSync(resolvedPath);
    const version = readFileVersion(before);
    if (!before.isFile() || (expectedVersion !== undefined && version !== expectedVersion))
      return undefined;
    const handle = fs.openSync(
      resolvedPath,
      fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = fs.fstatSync(handle);
      if (!stat.isFile() || readFileVersion(stat) !== version) return undefined;
      const buffer = Buffer.alloc(Math.min(READ_DIGEST_BYTES, stat.size));
      const bytes = fs.readSync(handle, buffer, 0, buffer.length, 0);
      if (bytes !== buffer.length || readFileVersion(fs.statSync(resolvedPath)) !== version)
        return undefined;
      return {
        size: stat.size,
        digest: digestReadBytes(buffer),
      };
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return undefined;
  }
}

/** Reuse a prefetched read only while its file version and bounded digest agree. */
export function isCurrentReadSnapshot(file: string, version: string, digest: string): boolean {
  return currentIdentity(file, version)?.digest === digest;
}

/** Record the mtime and any identity information from the observed snapshot. */
export function markRead(
  sessionId: string,
  resolvedPath: string,
  mtimeMs: number,
  extra?: Omit<ReadState, "mtimeMs">,
): void {
  readState.set(key(sessionId, resolvedPath), { mtimeMs, ...extra });
}

export type ReadCheck = { ok: true; reason?: never } | { ok: false; reason: string };

/**
 * Verify a file may be edited: it must have been read this session, its
 * on-disk mtime and any recorded file identity must match. An undefined mtime means
 * the file doesn't exist yet (new file) — that's allowed.
 */
export function checkReadBeforeEdit(
  sessionId: string,
  resolvedPath: string,
  currentMtimeMs: number | undefined,
): ReadCheck {
  // New file (no current mtime) — nothing to clobber, allow.
  if (currentMtimeMs === undefined) return { ok: true };

  const seen = readState.get(key(sessionId, resolvedPath));
  if (seen === undefined) {
    return {
      ok: false,
      reason:
        "File has not been read in this session. Read it first so edits are based on current content.",
    };
  }
  if (seen.mtimeMs !== currentMtimeMs) {
    return {
      ok: false,
      reason: "File has changed on disk since it was last read. Re-read it before editing.",
    };
  }
  if (seen.version !== undefined || seen.size !== undefined || seen.digest !== undefined) {
    const current = currentIdentity(resolvedPath, seen.version);
    if (
      !current ||
      (seen.size !== undefined && seen.size !== current.size) ||
      (seen.digest !== undefined && seen.digest !== current.digest)
    ) {
      return {
        ok: false,
        reason: "File has changed on disk since it was last read. Re-read it before editing.",
      };
    }
  }
  return { ok: true };
}

/** Keep chained edits working by tracking the bytes that were committed. */
export function markWrittenFile(sessionId: string, resolvedPath: string, bytes: Buffer): void {
  try {
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile() || stat.size !== bytes.length) return;
    markRead(sessionId, resolvedPath, stat.mtimeMs, {
      size: bytes.length,
      digest: digestReadBytes(bytes),
      version: readFileVersion(stat),
    });
  } catch {
    // A completed write remains successful if stat fails after it (e.g. removal).
  }
}

/** Drop every tracked read for one session — /clear must not carry the old
 *  conversation's read grants into the new one (review fix). */
export function clearSessionReads(sessionId: string): void {
  const prefix = `${sessionId}\x00`;
  for (const k of [...readState.keys()]) if (k.startsWith(prefix)) readState.delete(k);
}

/** Test/util: clear all tracked state. */
export function resetReadTracker(): void {
  readState.clear();
}
