// ============================================================
// Subagent run store — Resume subsystem (拍板 #19, official 2.1.202 parity)
// ============================================================
// Official gives every sub-agent an agentId, persists its transcript to disk,
// and can RESUME it (orphan agents from crashed sessions are listed by
// /resume; SendMessage(agentId) continues a completed agent's conversation).
// Our equivalent, layered on the #22 sidechain work:
//
//   .claude/sessions/subagents-<sessionId>/<agentId>.json   (atomic tmp+rename)
//
// One record per typed sub-agent RUN (forks excluded — a fork's history is a
// copy of the parent's and must not be persisted twice). The record holds the
// FULL message list (not the capped audit previews) so a resume seeds the
// loop with the exact prior conversation; the identity-based seed filter in
// task.ts then yields only the NEW turns as the report. (Tool results inside
// that list are still clipped in place by the context-pipeline budget, so a
// very long prior run resumes with trimmed tool output — by design.)
//
// Each live run has a process claim beside its record. A running snapshot
// without a live owner is interrupted and can be resumed.
// ============================================================

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isUnknownToolOutcome, type Message, type ToolResultMessage } from "./types.js";
import { atomicWriteFile, withFileLock } from "./utils/file-lock.js";
import { processIsAlive } from "./utils/owned-process.js";
import { ccrPath } from "./workspace-config.js";
import type { WorktreeInfo } from "./worktrees.js";

export type SubagentRunStatus = "running" | "completed" | "error" | "interrupted";

export interface SubagentRunRecord {
  agentId: string;
  sessionId: string;
  /** Registered type name at spawn time (validated again on resume). */
  typeName: string;
  description: string;
  /** The ORIGINAL task prompt (a resume carries its own new prompt). */
  prompt: string;
  status: SubagentRunStatus;
  createdAt: string;
  updatedAt: string;
  /** Final report (when finished) or the abort/error note. */
  report?: string;
  /** Full conversation — the resume seed. */
  messages: Message[];
  /** Original isolation identity, kept even after an empty worktree is removed. */
  worktree?: WorktreeInfo;
  /** True when delegation policy, rather than model input, required isolation. */
  isolationEnforced?: boolean;
  /** Parent progress snapshots can identify this run even before it reports. */
  toolInvocationIds?: string[];
}

const activeRuns = new Map<string, string>();

function readOwner(file: string): { pid: number; token: string } | undefined {
  try {
    const owner = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && typeof owner.token === "string")
      return owner;
    throw new Error("Invalid sub-agent run owner");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Claim a fresh run or the exact snapshot checked by the resume caller. */
export function claimRun(
  root: string,
  sessionId: string,
  agentId: string,
  expected?: SubagentRunRecord,
): "claimed" | "busy" | "changed" {
  const file = `${recordPath(root, sessionId, agentId)}.owner`;
  if (activeRuns.has(file)) return "busy";
  return withFileLock(file, () => {
    const owner = readOwner(file);
    if (owner && processIsAlive(owner.pid)) return "busy";
    if (JSON.stringify(loadRun(root, sessionId, agentId)) !== JSON.stringify(expected))
      return "changed";
    const token = randomUUID();
    atomicWriteFile(file, JSON.stringify({ pid: process.pid, token }));
    activeRuns.set(file, token);
    return "claimed";
  });
}

export function releaseRun(root: string, sessionId: string, agentId: string): void {
  const file = `${recordPath(root, sessionId, agentId)}.owner`;
  const token = activeRuns.get(file);
  if (!token) return;
  try {
    withFileLock(file, () => {
      if (readOwner(file)?.token === token) fs.rmSync(file, { force: true });
    });
  } catch {
    // Leave the claim visible until the process exits if the release could not be recorded.
  } finally {
    activeRuns.delete(file);
  }
}

export function isRunActive(root: string, sessionId: string, agentId: string): boolean {
  const file = `${recordPath(root, sessionId, agentId)}.owner`;
  if (activeRuns.has(file)) return true;
  try {
    const owner = readOwner(file);
    return !!owner && processIsAlive(owner.pid);
  } catch {
    // An unreadable claim cannot be safely replaced.
    return true;
  }
}

/** Human-readable unique id per session: <type>-<base36 time>-<random suffix>.
 *  The type name is sanitized because it becomes a FILE name: plugin-namespaced
 *  agents are registered as "ns:agent" (loadAgentsDir namespace option) and a
 *  colon is an illegal NTFS character — the write then failed with EINVAL,
 *  saveRun swallowed it, and the agentId handed back for `resume` pointed at a
 *  record that was never written. */
export function newAgentId(typeName: string): string {
  const safe = typeName.replace(/[^\w.-]/g, "_") || "agent";
  return `${safe}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

function runsDirFor(sessionsDir: string, sessionId: string): string {
  // sessionId is a file-name component (sessions/<id>.json convention) —
  // sanitize anyway so a hostile id can't escape the directory.
  const safe = sessionId.replace(/[^\w.-]/g, "_");
  return path.join(sessionsDir, `subagents-${safe}`);
}

function runsDir(workspaceRoot: string, sessionId: string): string {
  return runsDirFor(ccrPath(workspaceRoot, "sessions"), sessionId);
}

function recordPath(workspaceRoot: string, sessionId: string, agentId: string): string {
  // Same allow-list newAgentId() sanitizes the type name against — keeping ':'
  // out means a lookup can never map to a file saveRun could not have written.
  const safe = agentId.replace(/[^\w.-]/g, "_");
  return path.resolve(runsDir(workspaceRoot, sessionId), `${safe}.json`);
}

/** Create a new run record in "running" state. Never throws. */
export function createRun(
  // Unused today: kept so createRun's signature matches saveRun/claimRun, which
  // both need the workspace root to locate the record file.
  // biome-ignore lint/correctness/noUnusedFunctionParameters: signature parity with saveRun/claimRun
  workspaceRoot: string,
  sessionId: string,
  typeName: string,
  description: string,
  prompt: string,
): SubagentRunRecord {
  const now = new Date().toISOString();
  return {
    agentId: newAgentId(typeName),
    sessionId,
    typeName,
    description,
    prompt,
    status: "running",
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

/** Persist (create-or-replace) a run record atomically. Never throws. */
export function saveRun(workspaceRoot: string, run: SubagentRunRecord): void {
  try {
    const file = recordPath(workspaceRoot, run.sessionId, run.agentId);
    const ownerFile = `${file}.owner`;
    const token = activeRuns.get(ownerFile);
    withFileLock(ownerFile, () => {
      const owner = readOwner(ownerFile);
      if (token ? owner?.token !== token : !!owner && processIsAlive(owner.pid)) return;
      atomicWriteFile(file, JSON.stringify({ ...run, updatedAt: new Date().toISOString() }));
    });
  } catch {
    // Resume data is best-effort — never break the sub-agent over persistence.
  }
}

/** Load one record, or undefined when absent/corrupt. */
export function loadRun(
  workspaceRoot: string,
  sessionId: string,
  agentId: string,
): SubagentRunRecord | undefined {
  try {
    const raw = fs.readFileSync(recordPath(workspaceRoot, sessionId, agentId), "utf-8");
    const parsed = JSON.parse(raw) as SubagentRunRecord;
    if (!parsed || typeof parsed.agentId !== "string" || !Array.isArray(parsed.messages)) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

/** Every stored run, oldest first. A saved running status without a live owner is interrupted. */
export function listRuns(workspaceRoot: string, sessionId: string): SubagentRunRecord[] {
  try {
    const dir = runsDir(workspaceRoot, sessionId);
    const out: SubagentRunRecord[] = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(dir, name), "utf-8"),
        ) as SubagentRunRecord;
        if (!parsed || typeof parsed.agentId !== "string") continue;
        const active = isRunActive(workspaceRoot, sessionId, parsed.agentId);
        out.push({
          ...parsed,
          status: active ? "running" : parsed.status === "running" ? "interrupted" : parsed.status,
        });
      } catch {
        // Corrupt file — skip.
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  } catch {
    return [];
  }
}

/** Add saved run identities to the model's view of unresolved tool calls. */
export function annotateSubagentRecovery(
  workspaceRoot: string,
  sessionId: string,
  messages: Message[],
): Message[] {
  const unresolved = new Map<string, ToolResultMessage>();
  for (const message of messages) {
    if (message.role === "tool" && message.toolInvocationId && isUnknownToolOutcome(message))
      unresolved.set(message.toolInvocationId, message);
  }
  if (unresolved.size === 0) return messages;

  const enriched = new Map<Message, Message>();
  for (const run of listRuns(workspaceRoot, sessionId)) {
    if (
      run.sessionId !== sessionId ||
      !/^[\w.-]+$/.test(run.agentId) ||
      !["running", "interrupted", "completed", "error"].includes(run.status) ||
      !Array.isArray(run.toolInvocationIds)
    )
      continue;
    for (const invocationId of run.toolInvocationIds) {
      const message = unresolved.get(invocationId);
      if (!message) continue;
      const tool = message.name?.trim().toLowerCase() === "task" ? "Task" : "Agent";
      const detail =
        run.status === "running"
          ? `This ${tool} run is still active (agent id: ${run.agentId}). Wait for it before trying to continue it.`
          : `Saved ${tool} run ${run.agentId} (${run.status}). To continue this run, call ${tool} with resume: "${run.agentId}" and a continuation prompt.`;
      enriched.set(message, { ...message, content: `${message.content}\n${detail}` });
    }
  }
  return enriched.size ? messages.map((message) => enriched.get(message) ?? message) : messages;
}

/** Delete all run records of a session from its resolved sessions directory. */
export function deleteRunsInDir(sessionsDir: string, sessionId: string): void {
  try {
    fs.rmSync(runsDirFor(sessionsDir, sessionId), { recursive: true, force: true });
  } catch {
    // Best-effort.
  }
}
