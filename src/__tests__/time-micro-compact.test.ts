// ============================================================
// Tests: Time-Based Micro-Compact
// ============================================================

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectToolResultArchives } from "../context-pipeline.js";
import { CLEARED_MESSAGE, microCompactByTime } from "../services/time-micro-compact.js";
import { type Message, type ToolResultMessage, UNKNOWN_TOOL_OUTCOME } from "../types.js";

describe("microCompactByTime", () => {
  // Save and restore env vars
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    originalEnv = {
      CCR_MICROCOMPACT_ENABLED: process.env.CCR_MICROCOMPACT_ENABLED,
      CCR_MICROCOMPACT_GAP_MINUTES: process.env.CCR_MICROCOMPACT_GAP_MINUTES,
      CCR_MICROCOMPACT_KEEP_RECENT: process.env.CCR_MICROCOMPACT_KEEP_RECENT,
    };
    // Reset to defaults
    delete process.env.CCR_MICROCOMPACT_ENABLED;
    delete process.env.CCR_MICROCOMPACT_GAP_MINUTES;
    delete process.env.CCR_MICROCOMPACT_KEEP_RECENT;
  });

  afterEach(() => {
    process.env.CCR_MICROCOMPACT_ENABLED = originalEnv.CCR_MICROCOMPACT_ENABLED;
    process.env.CCR_MICROCOMPACT_GAP_MINUTES = originalEnv.CCR_MICROCOMPACT_GAP_MINUTES;
    process.env.CCR_MICROCOMPACT_KEEP_RECENT = originalEnv.CCR_MICROCOMPACT_KEEP_RECENT;
  });

  const createAssistant = (
    minutesAgo: number,
    toolCalls: { id: string; name: string }[] = [],
  ): Message =>
    ({
      role: "assistant",
      content: "test assistant message",
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: "{}" },
      })),
      timestamp: new Date(Date.now() - minutesAgo * 60 * 1000).toISOString(),
    }) as Message;

  const createTool = (id: string, content: string): ToolResultMessage => ({
    role: "tool",
    tool_call_id: id,
    name: "read",
    content,
  });

  it("should not trigger when gap < threshold (default 60min)", () => {
    const messages: Message[] = [
      createAssistant(30), // 30 min ago, under default 60min threshold
    ];
    const result = microCompactByTime(messages);
    expect(result.cleared).toBe(0);
    expect(result.messages).toBe(messages); // Same reference = no change
  });

  it("should not trigger when no assistant message has timestamp", () => {
    const messages: Message[] = [{ role: "assistant", content: "no timestamp" } as Message];
    const result = microCompactByTime(messages);
    expect(result.cleared).toBe(0);
  });

  it("should clear old tool results when gap exceeds threshold", () => {
    process.env.CCR_MICROCOMPACT_GAP_MINUTES = "60";
    process.env.CCR_MICROCOMPACT_KEEP_RECENT = "2";

    const messages: Message[] = [
      createAssistant(90, [
        { id: "call_1", name: "read" },
        { id: "call_2", name: "bash" },
        { id: "call_3", name: "grep" },
      ]),
      createTool("call_1", "x".repeat(10000)), // old, should be cleared
      createTool("call_2", "y".repeat(8000)), // recent, kept (keepRecent=2)
      createTool("call_3", "z".repeat(5000)), // recent, kept
    ];

    const result = microCompactByTime(messages);

    expect(result.cleared).toBe(1); // call_1 cleared
    expect(result.tokensSaved).toBeGreaterThan(2000); // ~10000/4 = 2500 tokens
    expect(result.messages[1].content).toBe(CLEARED_MESSAGE);
    expect(result.messages[2].content).toBe("y".repeat(8000)); // Kept
    expect(result.messages[3].content).toBe("z".repeat(5000)); // Kept
  });

  it("should be idempotent (not re-clear already cleared)", () => {
    process.env.CCR_MICROCOMPACT_GAP_MINUTES = "60";

    const messages: Message[] = [
      createAssistant(90, [{ id: "call_1", name: "read" }]),
      createTool("call_1", CLEARED_MESSAGE), // Already cleared
    ];

    const result = microCompactByTime(messages);
    expect(result.cleared).toBe(0); // No additional clearing
    expect(result.tokensSaved).toBe(0);
  });

  it("should respect CCR_MICROCOMPACT_ENABLED=0", () => {
    process.env.CCR_MICROCOMPACT_ENABLED = "0";
    process.env.CCR_MICROCOMPACT_GAP_MINUTES = "60";

    const messages: Message[] = [
      createAssistant(90, [{ id: "call_1", name: "read" }]),
      createTool("call_1", "content to clear"),
    ];

    const result = microCompactByTime(messages);
    expect(result.cleared).toBe(0); // Disabled
  });

  it("should only clear compactable tools (read/bash/grep/etc)", () => {
    process.env.CCR_MICROCOMPACT_GAP_MINUTES = "60";
    process.env.CCR_MICROCOMPACT_KEEP_RECENT = "1"; // Keep 1 recent (keepRecent floored at 1)

    const messages: Message[] = [
      createAssistant(90, [
        { id: "call_1", name: "read" }, // compactable, will be cleared
        { id: "call_2", name: "task" }, // NOT compactable, always kept
        { id: "call_3", name: "bash" }, // compactable, kept (most recent)
      ]),
      createTool("call_1", "should clear"),
      createTool("call_2", "should keep"),
      createTool("call_3", "should keep as recent"),
    ];

    const result = microCompactByTime(messages);
    expect(result.cleared).toBe(1); // Only call_1 cleared (call_3 is kept as recent)
    expect(result.messages[1].content).toBe(CLEARED_MESSAGE);
    expect(result.messages[2].content).toBe("should keep"); // task not compactable
    expect(result.messages[3].content).toBe("should keep as recent"); // kept as recent
  });

  it("should always keep at least 1 result (floor keepRecent at 1)", () => {
    process.env.CCR_MICROCOMPACT_GAP_MINUTES = "60";
    process.env.CCR_MICROCOMPACT_KEEP_RECENT = "0"; // Try to clear all, but floored at 1

    const messages: Message[] = [
      createAssistant(90, [
        { id: "call_1", name: "read" },
        { id: "call_2", name: "bash" },
      ]),
      createTool("call_1", "old"),
      createTool("call_2", "recent"),
    ];

    const result = microCompactByTime(messages);
    expect(result.cleared).toBe(1); // Only call_1 cleared, call_2 kept (floor at 1)
    expect(result.messages[1].content).toBe(CLEARED_MESSAGE);
    expect(result.messages[2].content).toBe("recent");
  });

  it("should handle empty messages gracefully", () => {
    const result = microCompactByTime([]);
    expect(result.cleared).toBe(0);
    expect(result.messages).toEqual([]);
  });

  it("should handle messages with no tool calls", () => {
    const messages: Message[] = [
      createAssistant(90), // No tool calls
    ];
    const result = microCompactByTime(messages);
    expect(result.cleared).toBe(0);
  });

  it("should respect custom gap threshold from env var", () => {
    process.env.CCR_MICROCOMPACT_GAP_MINUTES = "30"; // Custom 30min threshold
    process.env.CCR_MICROCOMPACT_KEEP_RECENT = "0"; // Try to clear all (will floor to 1)

    const messages: Message[] = [
      createAssistant(45, [
        { id: "call_1", name: "read" },
        { id: "call_2", name: "bash" },
      ]), // 45min > 30min threshold
      createTool("call_1", "old result"),
      createTool("call_2", "recent result"),
    ];

    const result = microCompactByTime(messages);
    expect(result.cleared).toBe(1); // call_1 cleared, call_2 kept (floor at 1)
    expect(result.messages[1].content).toBe(CLEARED_MESSAGE);
    expect(result.messages[2].content).toBe("recent result");
  });

  it("drives the trigger from an explicit lastActivityMs (session updatedAt)", () => {
    process.env.CCR_MICROCOMPACT_KEEP_RECENT = "1";
    // No message timestamps at all — the wiring at session load passes the
    // session's updatedAt, which must be enough to fire.
    const messages: Message[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "read", arguments: "{}" } },
          { id: "call_2", type: "function", function: { name: "bash", arguments: "{}" } },
        ],
      },
      createTool("call_1", "stale dump"),
      createTool("call_2", "recent dump"),
    ];
    // 90 minutes idle — over the default 60min threshold.
    const idle = microCompactByTime(messages, Date.now() - 90 * 60 * 1000);
    expect(idle.cleared).toBe(1);
    expect(idle.messages[1].content).toBe(CLEARED_MESSAGE);

    // 5 minutes idle — under threshold, same reference back.
    const fresh = microCompactByTime(messages, Date.now() - 5 * 60 * 1000);
    expect(fresh.cleared).toBe(0);
    expect(fresh.messages).toBe(messages);
  });

  it("explicit lastActivityMs overrides stale message timestamps", () => {
    // Message says 90min ago (would fire), but the session was actually
    // saved 5 minutes ago — the explicit value wins and nothing clears.
    const messages: Message[] = [
      createAssistant(90, [{ id: "call_1", name: "read" }]),
      createTool("call_1", "keep me"),
    ];
    const result = microCompactByTime(messages, Date.now() - 5 * 60 * 1000);
    expect(result.cleared).toBe(0);
  });

  it("archives only exact, unambiguous old results and keeps pending outcomes", () => {
    process.env.CCR_MICROCOMPACT_KEEP_RECENT = "1";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-idle-archive-"));
    const original = "complete diagnostic\n".repeat(120);
    const old = createTool("original", original);
    const pending = createTool(
      "pending",
      `<tool_use_error>${UNKNOWN_TOOL_OUTCOME}</tool_use_error>`,
    );
    const partial = createTool("partial", `[Partial earlier tool result original]\n${original}`);
    const messages: Message[] = [
      createAssistant(90, [
        { id: "original", name: "Read" },
        { id: "pending", name: "bash" },
        { id: "partial", name: "grep" },
        { id: "duplicate", name: "read" },
      ]),
      old,
      pending,
      partial,
      createTool("duplicate", "first\n".repeat(300)),
      createAssistant(90, [{ id: "recent", name: "Bash" }]),
      createTool("duplicate", "second\n".repeat(300)),
      createTool("recent", "keep recent"),
    ];
    try {
      const stale = Date.now() - 90 * 60 * 1000;
      const result = microCompactByTime(messages, stale, {
        workspaceRoot: root,
        sessionId: "idle-fixture",
      });
      expect(result.cleared).toBe(1);
      expect(result.messages[1]?.content).toContain("id: original");
      expect(result.messages.slice(2, -1)).toEqual(messages.slice(2));
      const archives = collectToolResultArchives(result.messages);
      expect(archives).toEqual([
        { toolCallId: "original", toolName: "read", path: expect.any(String) },
      ]);
      expect(fs.readFileSync(archives[0].path, "utf8")).toBe(original);
      const reopened = microCompactByTime(result.messages, stale, {
        workspaceRoot: root,
        sessionId: "fork-fixture",
      });
      expect(reopened.messages).toBe(result.messages);
      expect(reopened.cleared).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the original result when archive storage is unavailable", () => {
    process.env.CCR_MICROCOMPACT_KEEP_RECENT = "1";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-idle-archive-"));
    try {
      const messages: Message[] = [
        createAssistant(90, [
          { id: "old", name: "bash" },
          { id: "recent", name: "read" },
        ]),
        createTool("old", "unarchived diagnostic\n".repeat(120)),
        createTool("recent", "keep recent"),
      ];
      const result = microCompactByTime(messages, Date.now() - 90 * 60 * 1000, {
        workspaceRoot: path.join(root, "missing-workspace"),
        sessionId: "idle-fixture",
      });
      expect(result).toEqual({ messages, cleared: 0, tokensSaved: 0 });
      expect(result.messages).toBe(messages);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
