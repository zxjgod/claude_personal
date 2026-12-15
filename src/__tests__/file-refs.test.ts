// ============================================================
// Tests: @file reference expansion
// ============================================================

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readMediaAttachment } from "../media-attachment.js";
import { expandFileRefs, expandPromptRefs } from "../tools/utils/file-refs.js";
import type { ContentBlock } from "../types.js";

vi.mock("../media-attachment.js", () => ({ readMediaAttachment: vi.fn() }));

let workspace: string;

beforeEach(() => {
  vi.mocked(readMediaAttachment).mockReset().mockResolvedValue(undefined);
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "fileref-"));
  fs.writeFileSync(path.join(workspace, "hello.txt"), "hello world");
  fs.mkdirSync(path.join(workspace, "src"));
  fs.writeFileSync(path.join(workspace, "src", "a.ts"), "export const a = 1;");
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("expandFileRefs", () => {
  it("supports Unicode and quoted paths and deduplicates canonical references", () => {
    fs.writeFileSync(path.join(workspace, "中文.md"), "正文");
    fs.writeFileSync(path.join(workspace, "文 件.md"), "空格");
    const input = `读 @中文.md @"文 件.md" @'./文 件.md' @./中文.md`;
    const result = expandFileRefs(input, workspace);
    expect(result.text).toBe(input);
    expect(result.attachments).toHaveLength(2);
    expect(result.attachments[0]).toContain("正文");
    expect(result.attachments[1]).toContain("空格");
  });

  it("rejects binary data including invalid UTF-8 with no NUL bytes", () => {
    fs.writeFileSync(path.join(workspace, "bad.dat"), Buffer.from([0xff, 0xef, 0xff]));
    fs.writeFileSync(path.join(workspace, "blob"), Buffer.from([65, 0, 66]));
    const result = expandFileRefs("@bad.dat @blob", workspace);
    expect(result.attachments).toEqual([]);
    expect(result.notes).toHaveLength(2);
  });

  it("attaches a referenced file's contents", () => {
    const r = expandFileRefs("look at @hello.txt please", workspace);
    expect(r.attachments).toHaveLength(1);
    expect(r.attachments[0]).toContain("hello world");
    expect(r.attachments[0]).toContain('path="hello.txt"');
    expect(r.attachments[0]).toContain("Do not call the read tool for this file again");
  });

  it("resolves nested paths", () => {
    const r = expandFileRefs("@src/a.ts", workspace);
    expect(r.attachments[0]).toContain("export const a = 1;");
  });

  it("handles multiple distinct refs and dedupes repeats", () => {
    const r = expandFileRefs("@hello.txt and @hello.txt and @src/a.ts", workspace);
    expect(r.attachments).toHaveLength(2);
  });

  it("skips files outside the workspace", () => {
    const r = expandFileRefs("@../../etc/passwd", workspace);
    expect(r.attachments).toHaveLength(0);
    expect(r.notes.some((n) => n.includes("outside the workspace"))).toBe(true);
  });

  it("skips a workspace symlink that points outside (review fix)", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "fileref-out-"));
    try {
      fs.writeFileSync(path.join(outside, "secret.txt"), "outer secret");
      const link = path.join(workspace, "link.txt");
      try {
        fs.symlinkSync(path.join(outside, "secret.txt"), link);
      } catch {
        // Windows without symlink privilege — the junction test below covers
        // this platform; here the vector is not creatable.
        return;
      }
      const r = expandFileRefs("@link.txt", workspace);
      expect(r.attachments).toHaveLength(0);
      expect(r.notes.some((n) => n.includes("outside the workspace"))).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("skips a path through a directory junction that leaves the workspace (review fix)", () => {
    // Directory junctions need NO privilege on Windows (file symlinks do), so
    // this is the always-runnable form of the escape test — the first cut of
    // the boundary fix passed vacuously here because its symlink setup threw
    // EPERM while the ANDed boundary condition was still bypassable.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "fileref-junc-out-"));
    try {
      fs.writeFileSync(path.join(outside, "secret.txt"), "junction secret");
      const junction = path.join(workspace, "linkdir");
      fs.symlinkSync(outside, junction, "junction");
      const r = expandFileRefs("@linkdir/secret.txt", workspace);
      expect(r.attachments).toHaveLength(0);
      expect(r.attachments.some((a) => a.includes("junction secret"))).toBe(false);
      expect(r.notes.some((n) => n.includes("outside the workspace"))).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("skips missing files with a note", () => {
    const r = expandFileRefs("@nope.txt", workspace);
    expect(r.attachments).toHaveLength(0);
    expect(r.notes.some((n) => n.includes("not found"))).toBe(true);
  });

  it("leaves text without refs untouched", () => {
    const r = expandFileRefs("just a normal message", workspace);
    expect(r.attachments).toHaveLength(0);
    expect(r.notes).toHaveLength(0);
  });

  it("does not treat an email address as a ref", () => {
    const r = expandFileRefs("ping me at user@example.com", workspace);
    expect(r.attachments).toHaveLength(0);
  });
});

describe("expandPromptRefs", () => {
  it("keeps user text separate and labels media in prompt order", async () => {
    const image: ContentBlock = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "eA==" },
    };
    fs.writeFileSync(path.join(workspace, "示 意.png"), "x");
    vi.mocked(readMediaAttachment).mockImplementation(async (file) =>
      file.endsWith(".png") ? [image] : undefined,
    );
    const signal = new AbortController().signal;
    const input = 'read @hello.txt @"示 意.png" @"./示 意.png" @../outside.dat';
    const result = await expandPromptRefs(input, workspace, undefined, signal);
    expect(result.text).toBe(input);
    expect(result.blocks).toEqual([
      { type: "text", text: expect.stringContaining("hello world") },
      { type: "text", text: expect.stringContaining('@"示 意.png"') },
      image,
    ]);
    expect(readMediaAttachment).toHaveBeenCalledTimes(2);
    expect(readMediaAttachment).toHaveBeenCalledWith(
      fs.realpathSync.native(path.join(workspace, "示 意.png")),
      undefined,
      signal,
    );
    expect(result.notes.some((note) => note.includes("outside the workspace"))).toBe(true);
  });

  it("keeps failed media out of text and propagates cancellation", async () => {
    vi.mocked(readMediaAttachment).mockRejectedValueOnce(new Error("Invalid media"));
    const failed = await expandPromptRefs("@hello.txt", workspace);
    expect(failed.blocks).toEqual([]);
    expect(failed.notes[0]).toContain("Invalid media");
    const scope = new AbortController();
    vi.mocked(readMediaAttachment).mockImplementationOnce(async () => {
      scope.abort(new Error("cancelled"));
      return [];
    });
    await expect(
      expandPromptRefs("@hello.txt", workspace, undefined, scope.signal),
    ).rejects.toThrow("cancelled");
  });

  it("caps the number of files and combined text size", async () => {
    const refs: string[] = [];
    for (let i = 0; i < 17; i++) {
      const name = `part-${i}.txt`;
      fs.writeFileSync(path.join(workspace, name), "x".repeat(90_000));
      refs.push(`@${name}`);
    }
    const result = await expandPromptRefs(refs.join(" "), workspace);
    expect(result.blocks).toHaveLength(4);
    expect(readMediaAttachment).toHaveBeenCalledTimes(16);
    expect(result.notes.join("\n")).toMatch(/combined attachment budget/);
    expect(result.notes.join("\n")).toMatch(/16 referenced files/);
  });

  it("sums decoded media bytes and discards the label of an over-budget attachment", async () => {
    const data = Buffer.alloc(11 * 1024 * 1024).toString("base64");
    vi.mocked(readMediaAttachment).mockResolvedValue([
      { type: "image", source: { type: "base64", media_type: "image/png", data } },
    ]);
    const result = await expandPromptRefs("@hello.txt @src/a.ts", workspace);
    expect(result.blocks).toHaveLength(2);
    expect(result.notes[1]).toMatch(/combined attachment budget/);
  });
});

describe("expandFileRefs — aliased workspace root (CI regression)", () => {
  // GitHub's Windows runner gives the temp dir an 8.3 short name, so
  // realpathSync(root) ≠ the lexical root. Reproduce that deterministically
  // on every platform: enter the workspace through an alias (a junction on
  // Windows — no privilege needed; the type argument is ignored elsewhere,
  // yielding a plain symlink). The first cut of the boundary fix compared a
  // MISSING target's lexical path against the realpath'd root, so every
  // missing file was misreported as "outside the workspace" on CI.
  let aliased: string;

  beforeEach(() => {
    aliased = `${workspace}-alias`;
    fs.symlinkSync(workspace, aliased, "junction");
  });
  afterEach(() => {
    fs.rmSync(aliased, { force: true });
  });

  it("reports a missing file as not found (not outside) under an aliased root", () => {
    const r = expandFileRefs("@nope.txt", aliased);
    expect(r.attachments).toHaveLength(0);
    expect(r.notes.some((n) => n.includes("not found"))).toBe(true);
    expect(r.notes.some((n) => n.includes("outside the workspace"))).toBe(false);
  });

  it("still attaches existing files and still blocks escapes under an aliased root", () => {
    const ok = expandFileRefs("@hello.txt", aliased);
    expect(ok.attachments).toHaveLength(1);
    expect(ok.attachments[0]).toContain("hello world");

    const blocked = expandFileRefs("@../../etc/passwd", aliased);
    expect(blocked.attachments).toHaveLength(0);
    expect(blocked.notes.some((n) => n.includes("outside the workspace"))).toBe(true);
  });
});
