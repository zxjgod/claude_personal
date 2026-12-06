// ============================================================
// Tests: read tracker (read-before-edit)
// ============================================================

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkReadBeforeEdit,
  markRead,
  markWrittenFile,
  resetReadTracker,
} from "../read-tracker.js";
import { promoteSpeculativeRead } from "../tool-executor.js";
import { EditTool } from "../tools/core/edit.js";
import { ReadTool } from "../tools/core/read.js";
import { WriteTool } from "../tools/core/write.js";
import type { ToolContext } from "../types.js";

beforeEach(() => resetReadTracker());

describe("checkReadBeforeEdit", () => {
  it("rejects editing a file that was never read", () => {
    const r = checkReadBeforeEdit("s1", "/a.txt", 100);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("has not been read");
  });

  it("allows editing after a matching read", () => {
    markRead("s1", "/a.txt", 100);
    expect(checkReadBeforeEdit("s1", "/a.txt", 100).ok).toBe(true);
  });

  it("rejects when the file changed on disk since read", () => {
    markRead("s1", "/a.txt", 100);
    const r = checkReadBeforeEdit("s1", "/a.txt", 200);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("changed on disk");
  });

  it("allows a brand-new file (no current mtime)", () => {
    expect(checkReadBeforeEdit("s1", "/new.txt", undefined).ok).toBe(true);
  });

  it("isolates state per session", () => {
    markRead("s1", "/a.txt", 100);
    expect(checkReadBeforeEdit("s2", "/a.txt", 100).ok).toBe(false);
  });
});

// ============================================================
// Top10 #6: speculative reads must NOT satisfy read-before-edit
// ============================================================
// A prefetched Read runs before the model ever asked for the file. If it
// marked the tracker, the model could Edit a file it never read in the
// conversation. The speculative read carries the file version in metadata
// so tool-executor can promote it only when the content goes to the model.
// ============================================================

describe("speculative reads vs read-before-edit (Top10 #6)", () => {
  let dir: string;
  let file: string;
  let ctx: ToolContext;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-readtrack-"));
    file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "line one\nline two\n");
    ctx = { workspaceRoot: dir, sessionId: "spec-session", permissionMode: "default" };
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("a speculative ReadTool call does NOT open the gate, and reports promotion metadata", async () => {
    const res = await ReadTool.call({ filePath: file }, { ...ctx, speculative: true });
    expect(res.error).toBeUndefined();
    expect(res.metadata?.readPath).toBe(fs.realpathSync.native(file));
    expect(typeof res.metadata?.readMtimeMs).toBe("number");
    const { mtimeMs } = fs.statSync(file);
    expect(checkReadBeforeEdit(ctx.sessionId, file, mtimeMs).ok).toBe(false);
  });

  it("a normal ReadTool call opens the gate and adds no speculative metadata", async () => {
    const res = await ReadTool.call({ filePath: file }, ctx);
    expect(res.error).toBeUndefined();
    expect(res.metadata?.readPath).toBeUndefined();
    const { mtimeMs } = fs.statSync(file);
    expect(checkReadBeforeEdit(ctx.sessionId, file, mtimeMs).ok).toBe(true);
  });

  it("promotion with the prefetched mtime opens the gate; a later mutation re-closes it", async () => {
    const res = await ReadTool.call({ filePath: file }, { ...ctx, speculative: true });
    const mtime = fs.statSync(file).mtimeMs;
    promoteSpeculativeRead({ toolName: "read", result: res }, ctx.sessionId);
    expect(checkReadBeforeEdit(ctx.sessionId, file, mtime).ok).toBe(true);

    // File mutated after the prefetch: the tracker's staleness check rejects
    // (the promoted mtime is the version the model saw, not the new one).
    await new Promise((r) => setTimeout(r, 15)); // ensure a distinct mtime
    fs.writeFileSync(file, "mutated while cached\n");
    const now = fs.statSync(file).mtimeMs;
    expect(now).not.toBe(mtime);
    const check = checkReadBeforeEdit(ctx.sessionId, file, now);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("changed on disk");
  });

  it("rejects a write after promotion when the cached file changed at the same size and mtime", async () => {
    const timestamp = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(file, timestamp, timestamp);
    const cached = await ReadTool.call({ filePath: file }, { ...ctx, speculative: true });
    expect(cached.content).toContain("line two");

    fs.writeFileSync(file, "line one\nline six\n");
    fs.utimesSync(file, timestamp, timestamp);
    expect(fs.statSync(file).mtimeMs).toBe(cached.metadata?.readMtimeMs);
    promoteSpeculativeRead({ toolName: "read", result: cached }, ctx.sessionId);

    const result = await WriteTool.call({ filePath: file, content: "replacement\n" }, ctx);
    expect(result.error).toContain("changed on disk");
    expect(fs.readFileSync(file, "utf-8")).toBe("line one\nline six\n");
  });

  it.each([
    "read",
    "promoted read",
    "committed write",
  ])("preserves a same-size external tail edit after a %s", async (source) => {
    const prefix = `${"x".repeat(1024 * 1024)}\ntask=old\nowner=`;
    const original = Buffer.from(`${prefix}left\n`);
    fs.writeFileSync(file, original);
    const date = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(file, date, date);
    const observed = fs.statSync(file);
    if (source === "committed write") {
      markWrittenFile(ctx.sessionId, file, original);
    } else {
      const speculative = source === "promoted read";
      const cached = await ReadTool.call(
        { filePath: file, offset: 2, limit: 2 },
        { ...ctx, speculative },
      );
      expect(cached.content).toContain("owner=left");
      if (speculative) promoteSpeculativeRead({ toolName: "read", result: cached }, ctx.sessionId);
    }

    execFileSync(
      process.execPath,
      [
        "-e",
        `
        const fs = require('node:fs');
        const [file, offset, timestamp] = process.argv.slice(1);
        const fd = fs.openSync(file, 'r+');
        try { fs.writeSync(fd, 'user', Number(offset), 'ascii'); }
        finally { fs.closeSync(fd); }
        fs.utimesSync(file, Number(timestamp), Number(timestamp));
      `,
        file,
        String(prefix.length),
        String(date.getTime() / 1000),
      ],
      { windowsHide: true, timeout: 10000 },
    );
    expect(fs.statSync(file)).toMatchObject({
      ino: observed.ino,
      mtimeMs: observed.mtimeMs,
      size: observed.size,
    });

    const stale = await WriteTool.call(
      { filePath: file, content: `${prefix.replace("task=old", "task=new")}left\n` },
      ctx,
    );
    expect(stale).toMatchObject({ error: expect.stringContaining("changed on disk") });
    expect(fs.readFileSync(file, "utf8")).toBe(`${prefix}user\n`);

    const latest = await ReadTool.call({ filePath: file, offset: 2, limit: 2 }, ctx);
    expect(latest.content).toContain("owner=user");
    const edited = await EditTool.call(
      { filePath: file, old_string: "task=old", new_string: "task=new" },
      ctx,
    );
    expect(edited.error).toBeUndefined();
    expect(fs.readFileSync(file, "utf8")).toBe(`${prefix.replace("task=old", "task=new")}user\n`);
  });
});
