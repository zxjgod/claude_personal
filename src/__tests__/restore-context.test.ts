// ============================================================
// Tests: RestoreContext tool (F2) — recover evicted tool results
// ============================================================

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { CollapseStore, evictionStub, TOOL_RESULT_ARCHIVE_MARKER } from "../context-pipeline.js";
import { RestoreContextTool } from "../tools/extended/restore-context.js";
import { spillToolResultPreview, truncateToolResult } from "../tools/truncation.js";
import type { Message, ToolContext } from "../types.js";

const ctx = (store?: CollapseStore): ToolContext => ({
  workspaceRoot: process.cwd(),
  sessionId: "restore-test",
  permissionMode: "default",
  ...(store ? { collapseStore: store } : {}),
});

describe("evictionStub", () => {
  it("embeds the tool_call_id so the model knows what to recover", () => {
    const stub = evictionStub("read", 8_000, "toolu_abc123");
    expect(stub).toContain("(id: toolu_abc123)");
    expect(stub).toContain("RestoreContext");
  });

  it("omits the id section when no id is given", () => {
    const stub = evictionStub("read", 8_000);
    expect(stub).not.toContain("(id:");
    expect(stub).toContain("[evicted: read result");
  });
});

describe("RestoreContextTool", () => {
  const id = "unarchived";
  const input = { tool_call_id: id };
  const history = (
    content: string,
    fields: Partial<Extract<Message, { role: "tool" }>> = {},
  ): Message[] => [{ role: "tool", name: "bash", tool_call_id: id, content, ...fields }];

  it("pages an unarchived transcript result exactly without splitting a UTF-16 pair", async () => {
    const prefix = "a".repeat(49_999);
    const tail = "💡\r\noriginal ending";
    const original = prefix + tail;
    const messages = history(original);
    const context = { ...ctx(), getParentMessages: () => messages };
    const header = `[Restored original for ${id} — ${original.length} chars]\n`;
    expect((await RestoreContextTool.call(input, context)).content).toBe(
      `${header + prefix}\n[... restored 49999 of ${original.length} chars — call again with offset 49999 for the rest ...]`,
    );
    expect(
      (await RestoreContextTool.call({ ...input, offset: prefix.length }, context)).content,
    ).toBe(header + tail);
    expect((await RestoreContextTool.call({ ...input, offset: 50_000 }, context)).error).toMatch(
      /splits a character/,
    );
    expect(
      (await RestoreContextTool.call({ ...input, offset: original.length }, context)).error,
    ).toMatch(/beyond/);
    expect(messages).toEqual(history(original));
  });

  it("can identify a completed zero-character transcript result", async () => {
    const context = { ...ctx(), getParentMessages: () => history("") };
    expect(await RestoreContextTool.call(input, context)).toMatchObject({
      content: `[Restored original for ${id} — 0 chars]\n`,
    });
    expect((await RestoreContextTool.call({ ...input, offset: 1 }, context)).error).toMatch(
      /beyond/,
    );
  });

  it.each([
    { outputPending: true },
    { outcomeUnknown: true },
  ] as const)("does not restore pending output from a same-ID cache (%j)", async (fields) => {
    const store = new CollapseStore();
    store.collapse(id, "older output");
    const context = { ...ctx(store), getParentMessages: () => history("Still waiting", fields) };
    const result = await RestoreContextTool.call(input, context);
    expect(result.error).toContain(id);
    expect(result.content).toBe("");
  });

  it.each([
    false,
    true,
  ])("does not label a saved provider preview as the original (failed shell=%s)", async (failedShell) => {
    const original = `${"start ".repeat(1_000)}\nnot ok 1 - hidden assertion\n${"tail ".repeat(1_000)}`;
    const shorter = truncateToolResult(
      original,
      2_500,
      failedShell ? { failedShell, canRestore: true } : undefined,
    );
    if (!shorter.truncated) throw new Error("Fixture must produce a partial result");
    const store = new CollapseStore();
    for (const cached of [false, true]) {
      if (cached) store.collapse(id, shorter.preview);
      const res = await RestoreContextTool.call(input, {
        ...ctx(store),
        getParentMessages: () => history(shorter.preview),
      });
      expect(res.error).toContain(id);
      expect(res.content).toBe("");
    }
  });

  it("recovers complete output that merely discusses the preview format", async () => {
    const original =
      "The documentation quoted this marker:\n\n[... result truncated — result too long (3 chars), shown head + tail only ...]\n\nEnd of example.";
    const res = await RestoreContextTool.call(input, {
      ...ctx(),
      getParentMessages: () => history(original),
    });
    expect(res.content).toBe(
      `[Restored original for ${id} — ${original.length} chars]\n${original}`,
    );
  });

  it("rejects a real provider preview even when its head quotes another marker", async () => {
    const quoted =
      "Quoted:\n\n[... result truncated — result too long (3 chars), shown head + tail only ...]\n\nEnd quote.";
    const partial = truncateToolResult(quoted + " output".repeat(1_000), 2_500);
    if (!partial.truncated) throw new Error("Expected a provider preview");
    expect(partial.preview.startsWith(quoted)).toBe(true);
    const res = await RestoreContextTool.call(input, {
      ...ctx(),
      getParentMessages: () => history(partial.preview),
    });
    expect(res.error).toContain(id);
    expect(res.content).toBe("");
  });
  it("restores stashed content for a known id", async () => {
    const store = new CollapseStore();
    store.collapse("toolu_1", "original content\n".repeat(100));
    const result = await RestoreContextTool.call({ tool_call_id: "toolu_1" }, ctx(store));
    expect(result.error).toBeUndefined();
    expect(result.content).toContain("original content");
    expect(result.content).toContain("toolu_1");
    expect(result.content).toContain("— 1700 chars]");
  });

  it("reports a clear error for an unknown id", async () => {
    const store = new CollapseStore();
    store.collapse("toolu_known", "x");
    const result = await RestoreContextTool.call({ tool_call_id: "toolu_missing" }, ctx(store));
    expect(result.error).toContain("toolu_missing");
    expect(result.error).toContain("1 item(s)");
  });

  it("errors when no store is present in the context", async () => {
    const result = await RestoreContextTool.call({ tool_call_id: "toolu_1" }, ctx());
    expect(result.error).toContain("No recoverable content store");
  });

  it("truncates huge restores and resumes via offset", async () => {
    const store = new CollapseStore();
    store.collapse("toolu_big", "x".repeat(120_000));
    const first = await RestoreContextTool.call({ tool_call_id: "toolu_big" }, ctx(store));
    expect(first.content).toContain("restored 50000 of 120000 chars");
    expect(first.content).toContain("offset 50000");
    // Resume: 50000 more, still 20000 to go.
    const second = await RestoreContextTool.call(
      { tool_call_id: "toolu_big", offset: 50_000 },
      ctx(store),
    );
    expect(second.content).toContain("restored 50000 of 120000 chars");
    expect(second.content).toContain("offset 100000");
    // Final chunk: exactly the rest — no continuation note at all.
    const third = await RestoreContextTool.call(
      { tool_call_id: "toolu_big", offset: 100_000 },
      ctx(store),
    );
    expect(third.content).not.toMatch(/restored \d+ of \d+/);
    expect(third.content).toContain("— 120000 chars]");
  });

  it("rejects an offset beyond the content length", async () => {
    const store = new CollapseStore();
    store.collapse("toolu_small", "tiny");
    const result = await RestoreContextTool.call(
      { tool_call_id: "toolu_small", offset: 100 },
      ctx(store),
    );
    expect(result.error).toContain("beyond the restored content length");
  });

  it("rejects an ambiguous legacy id in both live and recovered history", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-restore-ambiguous-"));
    try {
      const toolCallId = "legacy-id";
      const reports = ["first report", "second report"];
      const store = new CollapseStore();
      store.collapse(toolCallId, reports[0]);
      const pending: Message[] = reports.map((content) => ({
        role: "tool",
        name: "read",
        content,
        tool_call_id: toolCallId,
      }));
      const ambiguous = {
        content: "",
        error: expect.stringContaining('Multiple results share tool_call_id "legacy-id"'),
      };
      const input = { tool_call_id: toolCallId };
      expect(
        await RestoreContextTool.call(input, {
          ...ctx(store),
          getParentMessages: () => pending,
        }),
      ).toMatchObject(ambiguous);
      expect(
        await RestoreContextTool.call(input, { ...ctx(), getParentMessages: () => pending }),
      ).toMatchObject(ambiguous);

      const toolResultArchives = reports.map((report) => {
        const archive = spillToolResultPreview(report.repeat(100), {
          workspaceRoot: root,
          sessionId: "restore-test",
          toolName: "read",
          maxChars: 64,
        });
        if (!archive) throw new Error("Expected archived report");
        return { toolCallId, toolName: "read", path: archive.path };
      });
      expect(
        await RestoreContextTool.call(input, {
          ...ctx(),
          workspaceRoot: root,
          getParentMessages: () => [
            { role: "system", content: TOOL_RESULT_ARCHIVE_MARKER, toolResultArchives },
          ],
        }),
      ).toMatchObject(ambiguous);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("only restores an intact archive from the active workspace", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-restore-context-"));
    try {
      const original = `${"x".repeat(65_535)}💡saved parser output`;
      const archive = spillToolResultPreview(original, {
        workspaceRoot: root,
        sessionId: "restore-test",
        toolName: "read",
      });
      if (!archive) throw new Error("Expected a tool result archive");
      const worktree = path.join(root, "worktree");
      fs.mkdirSync(worktree);
      const context: ToolContext = {
        ...ctx(),
        workspaceRoot: root,
        getParentMessages: () => [
          {
            role: "system",
            content: TOOL_RESULT_ARCHIVE_MARKER,
            toolResultArchives: [
              { toolCallId: "toolu_saved", toolName: "read", path: archive.path },
            ],
          },
        ],
      };
      const input = { tool_call_id: "toolu_saved", offset: 65_535 };
      const restored = await RestoreContextTool.call(input, context);
      expect(restored.error).toBeUndefined();
      expect(restored.content).toContain("💡saved parser output");
      const split = await RestoreContextTool.call({ ...input, offset: input.offset + 1 }, context);
      expect(split.error).toContain("splits a character");

      const outside = await RestoreContextTool.call(input, { ...context, workspaceRoot: worktree });
      expect(outside).toMatchObject({
        content: "",
        error: 'Archive unavailable for tool_call_id "toolu_saved".',
      });
      fs.writeFileSync(archive.path, original.replace("saved", "other"));
      const changed = await RestoreContextTool.call(input, context);
      expect(changed).toEqual(outside);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
