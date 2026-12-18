// ============================================================
// Tests: SessionMemory (M19.1)
// ============================================================
// Mirrors the persistence behavior on the relocated class to ensure the
// message+metadata store keeps its byte-for-byte contract.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __clearCheckpointMemoryForTests,
  beginUserTurn,
  shadowBeforeWrite,
} from "../checkpoint.js";
import { COMPACT_BOUNDARY_MARKER, getMessagesAfterCompactBoundary } from "../context-pipeline.js";
import { PersistenceManager } from "../persistence.js";
import { SessionMemory } from "../session-memory.js";
import { createRun, saveRun } from "../subagent-store.js";
import { type Message, UNKNOWN_TOOL_OUTCOME } from "../types.js";
import { required } from "./fixtures/required.js";

function userMsg(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}
function assistantMsg(text: string): Message {
  return { role: "assistant", content: text };
}
function sessionsDirOf(root: string): string {
  return path.join(root, ".claude", "sessions");
}

let tmpDir: string;
let sm: SessionMemory;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sessmem-"));
  sm = new SessionMemory(tmpDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("SessionMemory", () => {
  it("saves and loads messages round-trip", async () => {
    const id = sm.generateId();
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: "Hi" },
    ];
    await sm.save(id, messages);
    const loaded = required(await sm.load(id));
    expect(loaded.messages).toHaveLength(2);
    expect(loaded.messageCount).toBe(2);
  });

  it("preserves createdAt across re-saves", async () => {
    const id = sm.generateId();
    await sm.save(id, [{ role: "user", content: [{ type: "text", text: "a" }] }]);
    const first = required(await sm.load(id));
    await new Promise((r) => setTimeout(r, 5));
    await sm.save(id, [
      { role: "user", content: [{ type: "text", text: "a" }] },
      { role: "assistant", content: "b" },
    ]);
    const second = required(await sm.load(id));
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.messageCount).toBe(2);
  });

  it("lists and deletes sessions", async () => {
    const id = sm.generateId();
    await sm.save(id, [{ role: "user", content: [{ type: "text", text: "x" }] }]);
    expect((await sm.listSessions()).length).toBe(1);
    await sm.deleteSession(id);
    expect(await sm.load(id)).toBeNull();
  });

  // 拍板 #19: sub-agent run records are full transcripts under
  // sessions/subagents-<id>/. deleteRuns() had no caller at all, so they
  // outlived every deleted session and grew without bound.
  it("deleting a session also removes its sub-agent run records", async () => {
    const id = sm.generateId();
    await sm.save(id, [{ role: "user", content: [{ type: "text", text: "x" }] }]);
    const run = createRun(tmpDir, id, "general", "d", "p");
    saveRun(tmpDir, run);
    const runsDir = path.join(sessionsDirOf(tmpDir), `subagents-${id}`);
    expect(fs.existsSync(runsDir)).toBe(true);
    await sm.deleteSession(id);
    expect(fs.existsSync(runsDir)).toBe(false);
  });

  // Top10 #9: a corrupt file used to load as null WITHOUT a trace, and the
  // next save silently renamed a fresh session over the bytes. Now the corrupt
  // file is quarantined to <id>.corrupt-<ts>.json with a warning, and the
  // backup never re-enters the session lifecycle.
  it("quarantines a corrupt file instead of silently overwriting it", async () => {
    const id = sm.generateId();
    await sm.save(id, [userMsg("ok")]);
    const dir = sessionsDirOf(tmpDir);
    const filePath = path.join(dir, `${id}.json`);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      fs.writeFileSync(filePath, "{ not json", "utf-8");
      expect(await sm.load(id)).toBeNull();
      // Bytes preserved under a .corrupt-<ts> sibling; original name freed.
      const backups = fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"));
      expect(backups).toHaveLength(1);
      expect(backups[0]).toMatch(new RegExp(`^${id}\\.corrupt-\\d+\\.json$`));
      expect(fs.readFileSync(path.join(dir, backups[0]), "utf-8")).toBe("{ not json");
      expect(fs.existsSync(filePath)).toBe(false);
      expect(warnSpy).toHaveBeenCalled();

      // The backup is not a session: listSessions skips it, and a second
      // load neither proliferates backups nor warns again about it.
      const listed = await sm.listSessions();
      expect(listed.some((s) => s.sessionId.includes(".corrupt-"))).toBe(false);
      expect(await sm.load(id)).toBeNull();
      expect(fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"))).toHaveLength(1);

      // The next save starts fresh; the backup is left alone.
      await sm.save(id, [userMsg("fresh")]);
      const loaded = required(await sm.load(id));
      expect(loaded.messageCount).toBe(1);
      expect(fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"))).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("the {} lock placeholder loads as null and is never quarantined", async () => {
    const id = sm.generateId();
    const dir = sessionsDirOf(tmpDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), "{}", "utf-8");
    expect(await sm.load(id)).toBeNull();
    expect(fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"))).toEqual([]);
    // The placeholder file itself stays put for the lockfile machinery.
    expect(fs.existsSync(path.join(dir, `${id}.json`))).toBe(true);
  });

  it("loading an existing .corrupt backup never spawns a second backup", async () => {
    const id = sm.generateId();
    const dir = sessionsDirOf(tmpDir);
    fs.mkdirSync(dir, { recursive: true });
    const backupId = `${id}.corrupt-123`;
    fs.writeFileSync(path.join(dir, `${backupId}.json`), "{ broken", "utf-8");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await sm.load(backupId)).toBeNull();
      expect(fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"))).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("two instances saving the same session concurrently leave an intact file", async () => {
    const id = sm.generateId();
    const a = new SessionMemory(tmpDir);
    const b = new SessionMemory(tmpDir);
    // Interleaved saves from two "processes" (two instances, one file):
    // the cross-process lock must serialize them — no torn JSON, no lost
    // final state, no lock/tmp residue.
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0
          ? a.save(id, [userMsg(`a${i}`)])
          : b.save(id, [userMsg(`b${i}`)], { taskState: "paused" }),
      ),
    );
    const loaded = required(await new SessionMemory(tmpDir).load(id));
    expect(loaded).not.toBeNull();
    expect(loaded.sessionId).toBe(id);
    // Review fix ("双终端互相覆盖丢消息"): the two writers' single-message
    // snapshots share no prefix, so every successful save MERGES its message
    // in instead of replacing the other writer's. The count may be short of
    // 20 only when a save was legitimately skipped on lock exhaustion (H1)
    // — never a torn or mixed file.
    expect(loaded.messageCount).toBeGreaterThanOrEqual(1);
    expect(loaded.messageCount).toBeLessThanOrEqual(20);
    for (const message of loaded.messages) {
      const text = (message as { content: Array<{ text?: string }> }).content[0]?.text ?? "";
      expect(text).toMatch(/^[ab](\d|1\d)$/);
    }
    expect(
      new Set(
        loaded.messages.map((m) => (m as { content: Array<{ text?: string }> }).content[0]?.text),
      ).size,
    ).toBe(loaded.messageCount); // merged history holds each writer's line once
    const dir = sessionsDirOf(tmpDir);
    expect(fs.existsSync(path.join(dir, `${id}.json.lock`))).toBe(false);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  }, 30_000);

  it("detects cross-process divergence instead of trusting its stale cache", async () => {
    const id = sm.generateId();
    const other = new SessionMemory(tmpDir); // stands in for a second process
    await sm.save(id, [userMsg("a")]);
    const createdAt = required(await sm.load(id)).createdAt;
    // The other instance writes behind our back → our lastSaved cache is stale.
    await other.save(id, [userMsg("a"), assistantMsg("b")]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await sm.save(id, [userMsg("a"), assistantMsg("b"), userMsg("c")]);
      // Divergence surfaced once...
      const warned = warnSpy.mock.calls.some((c) => String(c[0]).includes("another process"));
      expect(warned).toBe(true);
      // ...and this save's messages won, with the ORIGINAL createdAt
      // preserved (base re-read from disk, not from the stale cache).
      const loaded = required(await sm.load(id));
      expect(loaded.messageCount).toBe(3);
      expect(loaded.createdAt).toBe(createdAt);
      // A subsequent in-line save does not re-warn (once per session).
      warnSpy.mockClear();
      await sm.save(id, [userMsg("a"), assistantMsg("b"), userMsg("c"), assistantMsg("d")]);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("another process"))).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("checks for newly saved turns before starting a rewind and rejects queued pre-rewind saves", async () => {
    const id = sm.generateId();
    const original = [userMsg("first"), assistantMsg("reply")];
    await sm.save(id, original);
    const observer = new SessionMemory(tmpDir);
    const old = required(await observer.loadForResume(id)).messages;
    const later = [...original, userMsg("newly saved"), assistantMsg("new reply")];
    await sm.save(id, later, { completed: true, lastTerminalReason: "end_turn" });

    await expect(
      observer.rewriteHistory(id, old, [], { turn: 1, visibleThrough: 1 }),
    ).rejects.toThrow("Resume");
    expect(fs.existsSync(path.join(tmpDir, ".claude", "sessions", `${id}.json.rewind`))).toBe(
      false,
    );
    expect((await sm.load(id))?.messages).toEqual(later);

    const rewinding = sm.rewriteHistory(id, later, original);
    const staleSave = expect(sm.save(id, later)).rejects.toThrow("Resume");
    await rewinding;
    await staleSave;
    const rewound = await sm.load(id);
    expect(rewound).toMatchObject({ messages: original, taskState: "paused", completed: false });
    expect(rewound?.lastTerminalReason).toBeUndefined();
  });

  it("continues both writers without losing a saved branch or separating tool results", async () => {
    const id = sm.generateId();
    const other = new SessionMemory(tmpDir);
    const base = [userMsg("base"), assistantMsg("ready")];
    const first: Message[] = [
      ...base,
      userMsg("first"),
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "first-call", type: "function", function: { name: "read", arguments: "{}" } },
        ],
      },
    ];
    const firstResult: Message = { role: "tool", tool_call_id: "first-call", content: "file data" };
    const second = [...base, userMsg("second")];
    await sm.save(id, base);
    await other.loadForResume(id);
    await sm.save(id, first);
    await other.save(id, second);
    expect((await other.load(id))?.messages).toEqual([...first, second.at(-1)]);
    await other.save(id, [...second, assistantMsg("second reply")]);
    await sm.save(id, [...first, firstResult, assistantMsg("first reply")]);
    expect((await sm.load(id))?.messages).toEqual([
      ...first,
      firstResult,
      assistantMsg("first reply"),
      userMsg("second"),
      assistantMsg("second reply"),
    ]);
  });

  it("keeps the other writer's completed turn visible after compaction and subsequent saves", async () => {
    const id = sm.generateId();
    const compactor = new SessionMemory(tmpDir);
    const staleReader = new SessionMemory(tmpDir);
    const base = [userMsg("old request"), assistantMsg("old reply")];
    const foreign = [userMsg("new requirement from the first CLI"), assistantMsg("acknowledged")];
    const local = [userMsg("request from the second CLI"), assistantMsg("local reply")];
    const summary: Message = {
      role: "system",
      content: `${COMPACT_BOUNDARY_MARKER}\nOld turn summarized.`,
    };
    await sm.save(id, base);
    await compactor.loadForResume(id);
    await staleReader.loadForResume(id);
    await sm.save(id, [...base, ...foreign]);
    await compactor.save(id, [summary, ...local]);
    await compactor.save(id, [summary, ...local, userMsg("follow-up")]);
    await sm.save(id, [...base, ...foreign, userMsg("the first CLI continues")]);
    await staleReader.save(id, [...base, userMsg("new request from before compaction")]);
    const saved = (await sm.load(id))?.messages ?? [];
    expect(saved).toEqual([
      summary,
      ...local,
      ...foreign,
      userMsg("follow-up"),
      userMsg("the first CLI continues"),
      userMsg("new request from before compaction"),
    ]);
    expect(getMessagesAfterCompactBoundary(saved)).toEqual(saved);
  });

  it.each([
    "export list",
    "trimmed result",
  ])("keeps both summaries and merges the shared tool batch with %s", async (resultText) => {
    const id = sm.generateId();
    const other = new SessionMemory(tmpDir);
    const shared: Message[] = [
      userMsg("keep the public exports"),
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "shared-read", type: "function", function: { name: "read", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "shared-read", content: "export list" },
    ];
    const base = [userMsg("implementation plan"), assistantMsg("done"), ...shared];
    const first: Message[] = [
      { role: "system", content: `${COMPACT_BOUNDARY_MARKER}\nReviewed compatibility.` },
      ...shared,
      userMsg("first new task"),
      assistantMsg("done"),
    ];
    // The second compaction retained a different tail, including the same tool batch.
    const second: Message[] = [
      { role: "system", content: `${COMPACT_BOUNDARY_MARKER}\nReviewed validation.` },
      shared[1],
      { role: "tool", tool_call_id: "shared-read", content: resultText },
      userMsg("second new task"),
      assistantMsg("done"),
    ];
    await sm.save(id, base);
    await other.loadForResume(id);
    await sm.save(id, first);
    await other.save(id, second);
    await other.save(id, [...second, userMsg("follow-up after both compactions")]);

    const saved = (await sm.load(id))?.messages ?? [];
    const active = getMessagesAfterCompactBoundary(saved);
    expect(active).toEqual(saved);
    const summaries = active.filter((message) => message.role === "system");
    expect(
      summaries.filter((message) => message.content.startsWith(COMPACT_BOUNDARY_MARKER)),
    ).toHaveLength(1);
    expect(summaries.map((message) => message.content).join("\n")).toContain(
      "Reviewed compatibility.",
    );
    expect(summaries.map((message) => message.content).join("\n")).toContain(
      "Reviewed validation.",
    );
    expect(active.filter((message) => message.role !== "system")).toEqual([
      ...shared,
      ...first.slice(-2),
      ...second.slice(-2),
      userMsg("follow-up after both compactions"),
    ]);
  });

  it.each([
    "missing result",
    "legacy placeholder",
    "pending output",
  ])("keeps known results after both writers compact a batch with a %s", async (format) => {
    const id = sm.generateId();
    const other = new SessionMemory(tmpDir);
    const request = userMsg("prepare both files");
    const batch: Message = {
      role: "assistant",
      content: null,
      tool_calls: ["first", "second"].map((id) => ({
        id,
        type: "function",
        function: { name: "write", arguments: "{}" },
      })),
    };
    const first: Message = { role: "tool", tool_call_id: "first", content: "first file saved" };
    const second: Message = { role: "tool", tool_call_id: "second", content: "second file saved" };
    const partial: Message[] = [batch, first];
    if (format === "legacy placeholder") {
      partial.push({
        ...second,
        content: `<tool_use_error>${UNKNOWN_TOOL_OUTCOME}</tool_use_error>`,
      });
    }
    if (format === "pending output") {
      partial.push({
        ...second,
        outputPending: true,
        content: "second write finished; output pending",
      });
    }
    const complete = [batch, first, second];
    const diskSummary: Message = {
      role: "system",
      content: `${COMPACT_BOUNDARY_MARKER}\nFirst summary.`,
    };
    const localSummary: Message = {
      role: "system",
      content: `${COMPACT_BOUNDARY_MARKER}\nSecond summary.`,
    };
    await sm.save(id, [assistantMsg("history"), request, ...partial]);
    await other.loadForResume(id);
    const disk = [diskSummary, request, ...partial, userMsg("first request")];
    await sm.save(id, disk);
    await other.save(id, [localSummary, request, ...complete, userMsg("second request")]);
    await sm.save(id, [...disk, userMsg("stale writer continues")]);

    const saved = getMessagesAfterCompactBoundary((await sm.load(id))?.messages ?? []);
    expect(saved.filter((message) => message.role === "system")).toHaveLength(2);
    expect(saved.filter((message) => message.role !== "system")).toEqual([
      request,
      ...complete,
      userMsg("first request"),
      userMsg("second request"),
      userMsg("stale writer continues"),
    ]);
  });

  it.each([
    true,
    false,
  ])("restores a completed batch omitted by compaction (compactor saved first = %s)", async (compactorFirst) => {
    const id = sm.generateId();
    const compactor = new SessionMemory(tmpDir);
    const batch: Message = {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "write-once", type: "function", function: { name: "write", arguments: "{}" } },
      ],
    };
    const result: Message = {
      role: "tool",
      tool_call_id: "write-once",
      content: "confirmed write",
    };
    const history = [userMsg("prepare the file"), batch];
    const summary: Message = {
      role: "system",
      content: `${COMPACT_BOUNDARY_MARKER}\nOld turns summarized.`,
    };
    const later = userMsg("later independent request");
    const reply = assistantMsg("confirmed write finished");
    await sm.save(id, [
      ...history,
      { ...result, content: `<tool_use_error>${UNKNOWN_TOOL_OUTCOME}</tool_use_error>` },
    ]);
    await compactor.loadForResume(id);
    const saveCompact = () => compactor.save(id, [summary, later]);
    const saveResult = () => sm.save(id, [...history, result, reply]);
    if (compactorFirst) {
      await saveCompact();
      await saveResult();
    } else {
      await saveResult();
      await saveCompact();
    }
    const saved = (await sm.load(id))?.messages ?? [];
    expect(saved).toEqual([summary, batch, result, reply, later]);
    expect(getMessagesAfterCompactBoundary(saved)).toEqual(saved);
  });

  it("tracks pinned sessions in a sidecar catalog", async () => {
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    await sm.save(first, [{ role: "user", content: [{ type: "text", text: "old task" }] }]);
    await new Promise((r) => setTimeout(r, 8));
    await sm.save(second, [{ role: "user", content: [{ type: "text", text: "new needle task" }] }]);

    await sm.setPinned(first, true);
    const all = await sm.searchSessions("");
    expect(all[0].sessionId).toBe(first);
    expect(all[0].pinned).toBe(true);
    expect(all[0].preview).toBe("old task");

    const found = await sm.searchSessions("needle");
    expect(found.map((s) => s.sessionId)).toEqual([second]);

    await sm.deleteSession(first);
    expect(await sm.isPinned(first)).toBe(false);
  });
  it("PersistenceManager is a SessionMemory (backward-compatible)", async () => {
    const pm = new PersistenceManager(tmpDir);
    expect(pm).toBeInstanceOf(SessionMemory);
    const id = pm.generateId();
    await pm.save(id, [{ role: "user", content: [{ type: "text", text: "compat" }] }]);
    const loaded = required(await pm.load(id));
    expect(loaded.messageCount).toBe(1);
  });

  it("can checkpoint immediately after resuming a session whose writer died mid-save", async () => {
    const id = sm.generateId();
    const saved = [userMsg("last durable turn")];
    await sm.save(id, saved);
    // SIGKILL leaves proper-lockfile's directory behind. Give it two seconds
    // to live, longer than a normal checkpoint's retry budget.
    const lock = path.join(sessionsDirOf(tmpDir), `${id}.json.lock`);
    fs.mkdirSync(lock);
    const timestamp = new Date(Date.now() - 8_000);
    fs.utimesSync(lock, timestamp, timestamp);

    const next = new SessionMemory(tmpDir);
    const resumed = await next.loadForResume(id);
    expect(resumed?.messages).toEqual(saved);
    const updated = [...saved, userMsg("new requirement")];
    await next.save(id, updated, { requireLock: true });
    expect((await sm.load(id))?.messages).toEqual(updated);
  });

  // Review follow-up H1: a save that cannot get the cross-process lock must
  // SKIP with a warning, never reject — the REPL's fire-and-forget save sites
  // would turn a rejection into an unhandledRejection → process.exit(1),
  // i.e. losing lock contention would KILL the second terminal.
  it("skips the save with a warning instead of rejecting when the lock is held elsewhere", async () => {
    const id = sm.generateId();
    await sm.save(id, [userMsg("v1")]);
    const filePath = path.join(sessionsDirOf(tmpDir), `${id}.json`);
    // Simulate another process holding the lock longer than the retry budget.
    const release = await lockfile.lock(filePath, { stale: 10_000 });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(sm.save(id, [userMsg("v1"), assistantMsg("v2")])).resolves.toBeUndefined();
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("cross-process lock"))).toBe(
        true,
      );
      // The file still holds the PREVIOUS content — the save was skipped,
      // not half-applied.
      const loaded = required(await new SessionMemory(tmpDir).load(id));
      expect(loaded.messageCount).toBe(1);
    } finally {
      warnSpy.mockRestore();
      await release();
    }
    // Once the external lock is gone, saving works again.
    await sm.save(id, [userMsg("v1"), assistantMsg("v2")]);
    const after = required(await new SessionMemory(tmpDir).load(id));
    expect(after.messageCount).toBe(2);
  }, 30_000);

  it("quarantines a session whose version migration fails", async () => {
    const id = sm.generateId();
    const dir = sessionsDirOf(tmpDir);
    fs.mkdirSync(dir, { recursive: true });
    // Parseable JSON, a v2 session shape, but messageCount is invalid → the
    // v2→v3 migration throws. The bytes must be preserved, not overwritten.
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(dir, `${id}.json`),
      JSON.stringify({
        version: 2,
        sessionId: id,
        createdAt: nowIso,
        updatedAt: nowIso,
        messages: [],
        messageCount: "not-a-number",
      }),
      "utf-8",
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await sm.load(id)).toBeNull();
      const backups = fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"));
      expect(backups).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  // Review follow-up M3: the catalog read-modify-write used to hold the lock
  // only around the WRITE — two concurrent pin operations both read the old
  // state and the later writer silently dropped the earlier one's pin.
  it("concurrent pins from two instances both survive (catalog RMW under lock)", async () => {
    const idA = sm.generateId();
    const idB = sm.generateId();
    await sm.save(idA, [userMsg("a")]);
    await sm.save(idB, [userMsg("b")]);
    const other = new SessionMemory(tmpDir);
    await Promise.all([sm.setPinned(idA, true), other.setPinned(idB, true)]);
    expect(await sm.isPinned(idA)).toBe(true);
    expect(await sm.isPinned(idB)).toBe(true);
  }, 30_000);

  // Review follow-up M4: deleteSession used to unlink immediately, outside
  // the save chain — a save already queued behind it would rename the file
  // back into existence AFTER the delete, resurrecting an orphan session
  // (catalog entry already cleaned).
  it("a save queued before deleteSession cannot resurrect the session", async () => {
    const id = sm.generateId();
    await sm.save(id, [userMsg("a")]);
    const pending = sm.save(id, [userMsg("a"), assistantMsg("b")]); // queued on the chain
    const del = sm.deleteSession(id); // chained AFTER the pending save
    await Promise.all([pending, del]);
    expect(fs.existsSync(path.join(sessionsDirOf(tmpDir), `${id}.json`))).toBe(false);
    expect(await new SessionMemory(tmpDir).load(id)).toBeNull();
  }, 30_000);

  // Fourth-round review: the session's checkpoint bucket (.claude/checkpoints/
  // <bucket>/ with every shadowed-file blob) used to survive deletion forever —
  // the 64MB cap only bounds RAM and gcBlobs only fires on rewind.
  it("deleteSession removes the session's checkpoint bucket too", async () => {
    vi.stubEnv("WORKSPACE_ROOT", tmpDir); // checkpoint root resolves like production
    try {
      const file = path.join(tmpDir, "c.txt");
      fs.writeFileSync(file, "x");
      beginUserTurn("ckpt-del");
      shadowBeforeWrite("ckpt-del", file); // creates the bucket + a blob
      const bucket = path.join(tmpDir, ".claude", "checkpoints", "ckpt-del");
      expect(fs.existsSync(bucket)).toBe(true);
      await sm.save("ckpt-del", [userMsg("hi")]);
      await sm.deleteSession("ckpt-del");
      expect(fs.existsSync(bucket)).toBe(false);
    } finally {
      __clearCheckpointMemoryForTests();
      vi.unstubAllEnvs();
    }
  }, 30_000);
});
