// ============================================================
// Tests: Auto-Compaction message-structure safety
// ============================================================
// Regression for the bug where slicing the tail at a fixed offset could
// strand a `tool` result whose originating assistant (with tool_calls)
// landed in the summarized half — the provider then rejects the request
// ("tool message must follow tool_calls").
// ============================================================

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentLoop } from "../agent-loop.js";
import { autoCompact, summarizeConversationRange } from "../auto-compact.js";
import {
  applyToolResultBudget,
  collectToolResultArchives,
  dedupeToolResults,
  MAX_TOOL_RESULT_ARCHIVES,
  microcompact,
  TOOL_RESULT_ARCHIVE_MARKER,
} from "../context-pipeline.js";
import { handleModelError, isFallbackableModelError } from "../error-recovery.js";
import { estimateTokens } from "../token-estimator.js";
import { RestoreContextTool } from "../tools/extended/restore-context.js";
import {
  type Message,
  type ModelCaller,
  type ModelConfig,
  STOP_REVIEW_INSTRUCTION,
  type StreamEvent,
  UNKNOWN_TOOL_OUTCOME,
} from "../types.js";
import { required } from "./fixtures/required.js";

const testConfig: ModelConfig = {
  provider: "openai",
  model: "gpt-4o",
  apiKey: "test-key",
};

it("keeps a pending Stop directive and bounded exact evidence from its own task through compaction", async () => {
  const root = mkdtempSync(join(tmpdir(), "ccr-review-compact-"));
  const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
  const batch = (id: string, content: string): Message[] => [
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id, type: "function", function: { name: "read", arguments: "{}" } }],
    },
    { role: "tool", name: "read", tool_call_id: id, content },
  ];
  const reason = "Check original-proof and cite the full long-report before releasing.";
  const legacy: Message = {
    role: "user",
    synthetic: true,
    content: [
      { type: "text", text: reason },
      { type: "text", text: STOP_REVIEW_INSTRUCTION },
    ],
  };
  const padding = Array.from({ length: 24 }, (_, i) => batch(`pad-${i}`, `noise ${i}`)).flat();
  const original = `Begin\n${"a".repeat(67_000)}\nVerified ending`;
  const history = (review: Message): Message[] => [
    user("Old unrelated task"),
    ...batch("old-secret", "Earlier task material"),
    user("Current handoff"),
    ...batch("original-proof", "verified text"),
    ...batch("long-report", original),
    { role: "assistant", content: "Rejected draft" },
    review,
    ...padding,
  ];
  const compact = (messages: Message[]) =>
    autoCompact(messages, makeRecordingCaller([]), testConfig, undefined, undefined, {
      workspaceRoot: root,
      sessionId: "review",
    });
  try {
    for (const review of [legacy, { ...legacy, stopReviewPending: true }]) {
      const result = await compact(history(review));
      expect(result).toContainEqual(review);
      expect(result.find((m) => m.role === "tool" && m.tool_call_id === "original-proof")).toEqual(
        batch("original-proof", "verified text")[1],
      );
      expect(result.some((m) => m.role === "tool" && m.tool_call_id === "old-secret")).toBe(false);
      expect(collectToolResultArchives(result).map((a) => a.toolCallId)).toContain("long-report");
      const page = await RestoreContextTool.call(
        { tool_call_id: "long-report", offset: 67_005 },
        {
          workspaceRoot: root,
          sessionId: "review",
          permissionMode: "default",
          getParentMessages: () => JSON.parse(JSON.stringify(result)),
        },
      );
      expect(page.content).toContain("Verified ending");
      expect(JSON.stringify(result)).not.toContain("a".repeat(15_000));
      // Ten batches are already in the twenty-message tail.
      expect(result.filter((m) => m.role === "tool").length).toBeLessThanOrEqual(10 + 8);
    }
    const accepted = await compact(history({ ...legacy, stopReviewPending: false }));
    expect(JSON.stringify(accepted)).not.toContain(reason);
    expect(collectToolResultArchives(accepted)).toEqual([]);
    expect(accepted.some((m) => m.role === "tool" && m.tool_call_id === "original-proof")).toBe(
      false,
    );
    const forgery = await compact(history({ ...legacy, synthetic: false }));
    expect(forgery.some((m) => m.role === "tool" && m.tool_call_id === "original-proof")).toBe(
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A caller that records the messages it is asked to summarize/respond to,
 * then returns a trivial text completion. Used to inspect what the loop
 * passes to the model after compaction.
 */
function makeRecordingCaller(captured: Message[][]): ModelCaller {
  return async function* (messages: Message[]): AsyncGenerator<StreamEvent> {
    captured.push(structuredClone(messages));
    yield { type: "text_delta", delta: "ok" };
    yield {
      type: "done",
      usage: { input_tokens: 1, output_tokens: 1 },
      finish_reason: "stop",
    };
  };
}

/** Build a long, well-formed history that ends right after a tool result,
 * so a naive `slice(-N)` tail would begin with an orphan `tool` message. */
function buildHistoryEndingInToolResult(pairs: number): Message[] {
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "start" }] }];
  for (let i = 0; i < pairs; i++) {
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `call_${i}`,
          type: "function",
          function: { name: "read", arguments: "{}" },
        },
      ],
    });
    messages.push({
      role: "tool",
      tool_call_id: `call_${i}`,
      name: "read",
      content: `result ${i}`.repeat(50),
    });
  }
  return messages;
}

/** A message sequence is valid if every `tool` message is immediately
 * preceded by an assistant message carrying a matching tool_call id. */
function assertNoOrphanToolMessages(messages: Message[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "tool") continue;
    const prev = messages[i - 1];
    expect(prev, `tool message at ${i} has no predecessor`).toBeDefined();
    expect(
      prev.role === "assistant" && Array.isArray(prev.tool_calls),
      `tool message at ${i} not preceded by assistant tool_calls`,
    ).toBe(true);
  }
}

describe("autoCompact message safety", () => {
  it("retains both forms of uncertain tool results through consecutive compactions", async () => {
    const messages = buildHistoryEndingInToolResult(40);
    const warning = `<tool_use_error>${UNKNOWN_TOOL_OUTCOME}</tool_use_error>`;
    const current = {
      role: "tool" as const,
      tool_call_id: "call_0",
      name: "read",
      content: warning,
      outcomeUnknown: true as const,
    };
    const legacy = {
      role: "tool" as const,
      tool_call_id: "call_1",
      name: "read",
      content: warning,
    };
    messages[2] = current;
    messages[4] = legacy;
    const uncertain = (history: Message[]) =>
      history.filter(
        (message) => message.role === "tool" && ["call_0", "call_1"].includes(message.tool_call_id),
      );

    expect(uncertain(dedupeToolResults(messages, { minChars: 1, keepRecent: 0 }).messages)).toEqual(
      [current, legacy],
    );
    expect(
      uncertain(microcompact(messages, { minEvictChars: 1, keepRecentToolResults: 0 }).messages),
    ).toEqual([current, legacy]);
    expect(
      uncertain(
        applyToolResultBudget(messages, {
          maxTotalChars: 0,
          headChars: 0,
          tailChars: 0,
          keepRecent: 0,
        }).messages,
      ),
    ).toEqual([current, legacy]);

    const caller = makeRecordingCaller([]);
    const compacted = await autoCompact(messages, caller, testConfig);
    expect(compacted).toContain(messages[1]);
    expect(compacted).toContain(messages[3]);
    expect(compacted).not.toContain(messages[5]);
    const moreHistory: Message[] = Array.from({ length: 25 }, () => ({
      role: "assistant",
      content: "later",
    }));
    const compactedAgain = await autoCompact([...compacted, ...moreHistory], caller, testConfig);
    expect(uncertain(compactedAgain)).toEqual([current, legacy]);
    assertNoOrphanToolMessages(compactedAgain);
  });

  it("does not leave an orphan tool result at the head of the tail", async () => {
    const captured: Message[][] = [];
    const caller = makeRecordingCaller(captured);

    // Large history ending in a tool result; tiny threshold forces compaction
    // on the very first loop iteration.
    const messages = buildHistoryEndingInToolResult(40);

    for await (const _event of agentLoop(messages, [], caller, testConfig, {
      systemPrompt: "sys",
      maxTurns: 1,
      autoCompactThreshold: 100, // force compaction immediately
    })) {
      // drain
    }

    // The summarization call and the post-compaction completion call both
    // received message arrays — none may contain an orphan tool message.
    expect(captured.length).toBeGreaterThan(0);
    for (const snapshot of captured) {
      assertNoOrphanToolMessages(snapshot);
    }
  });

  it("emits compacting/compacted events when over threshold", async () => {
    const captured: Message[][] = [];
    const caller = makeRecordingCaller(captured);
    const messages = buildHistoryEndingInToolResult(40);

    const types: string[] = [];
    for await (const event of agentLoop(messages, [], caller, testConfig, {
      systemPrompt: "sys",
      maxTurns: 1,
      autoCompactThreshold: 100,
    })) {
      types.push(event.type);
    }

    expect(types).toContain("compacting");
    expect(types).toContain("compacted");
  });
});

// ============================================================
// Error recovery: context_length & 429 retry behavior
// ============================================================
// Regression for the bug where handleModelError returned plain "retry" for a
// context_length error WITHOUT compressing, so the loop re-sent identical
// oversized messages every turn → infinite retry. Also covers the missing
// retry cap on sustained 429s.
// ============================================================

describe("handleModelError recovery behavior", () => {
  it("compacts once on context_length error instead of looping forever", async () => {
    // A COMPRESSIBLE history: plain text turns in front of the tool-pair
    // pipeline, so findSafeSplitIndex can cut a real oldMessages range.
    const history: Message[] = [];
    for (let i = 0; i < 30; i++) {
      history.push({ role: "user", content: [{ type: "text", text: `q ${i}` }] });
      history.push({ role: "assistant", content: `a ${i}` });
    }
    history.push(...buildHistoryEndingInToolResult(20).slice(1));
    let calls = 0;
    const retryLengths: number[] = [];
    const caller: ModelCaller = async function* (messages: Message[]) {
      calls++;
      if (calls === 1) {
        const e = new Error("context_length_exceeded: maximum context length");
        (e as any).status = 400;
        yield { type: "error", error: e };
        return;
      }
      // After the errored call, the loop compacts. The final successful
      // retry call receives a history far smaller than the original —
      // proving compression actually ran (not just a verbatim retry).
      // (Recorded, not asserted inline: an expect() throw inside the mock
      // generator surfaces as a confusing stream error.)
      if (calls >= 3) retryLengths.push(messages.length);
      yield { type: "text_delta", delta: "recovered" };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };

    const types: string[] = [];
    for await (const event of agentLoop(history, [], caller, testConfig, {
      systemPrompt: "sys",
      maxTurns: 5,
      autoCompactThreshold: Number.POSITIVE_INFINITY, // disable proactive compaction
    })) {
      types.push(event.type);
    }

    // Bounded number of model calls (errored + summarization + retry), NOT an
    // infinite loop of identical oversized retries.
    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThan(10);
    expect(retryLengths.every((length) => length < history.length)).toBe(true);
    // A compaction event was emitted in response to the error path.
    expect(types).toContain("compacted");
    // The loop completed successfully, not via an abort/error terminal.
    expect(types, types.join(",")).toContain("done");
  });

  it("aborts immediately when compaction cannot shrink the prompt (review fix)", async () => {
    // One parallel batch is indivisible: every candidate tail boundary is
    // inside its results, so autoCompact is a no-op. The old code retried
    // the IDENTICAL oversized request up to 3 more times before failing; the
    // fix aborts on the first pass with the honest reason.
    let calls = 0;
    const caller: ModelCaller = async function* () {
      calls++;
      const e = new Error("context_length_exceeded: maximum context length");
      (e as any).status = 400;
      yield { type: "error", error: e };
    };
    const types: string[] = [];
    const errors: string[] = [];
    const ids = Array.from({ length: 40 }, (_, index) => `parallel-${index}`);
    const indivisible: Message[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: ids.map((id) => ({
          id,
          type: "function",
          function: { name: "read", arguments: "{}" },
        })),
      },
      ...ids.map(
        (id): Message => ({
          role: "tool",
          tool_call_id: id,
          name: "read",
          content: "large result".repeat(50),
        }),
      ),
    ];
    for await (const event of agentLoop(indivisible, [], caller, testConfig, {
      systemPrompt: "sys",
      maxTurns: 5,
      autoCompactThreshold: Number.POSITIVE_INFINITY,
    })) {
      types.push(event.type);
      if (event.type === "error")
        errors.push(String((event as { error?: Error }).error?.message ?? ""));
    }
    expect(calls).toBe(1); // no identical oversized retries
    expect(types).toContain("error");
    expect(errors.join(" ")).toContain("prompt_too_long");
    expect(types).not.toContain("done");
  });

  it("aborts after the 429 retry budget is exhausted instead of looping forever", async () => {
    // Always 429 — would loop forever without the cap.
    let calls = 0;
    const caller: ModelCaller = async function* () {
      calls++;
      const e: any = new Error("rate limited");
      e.status = 429;
      // The backoff reads the RFC Retry-After HEADER (seconds), normalized to
      // ms — the old `retryAfter` property was dead code (Top10 follow-up E3).
      // "0" keeps this test fast (MIN_BACKOFF floor).
      e.headers = { "retry-after": "0" };
      yield { type: "error", error: e };
    };

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
    const types: string[] = [];
    for await (const event of agentLoop(messages, [], caller, testConfig, {
      systemPrompt: "sys",
      maxTurns: 50,
    })) {
      types.push(event.type);
    }

    // Cap is 3 retries → 4 total model calls, then abort.
    expect(calls).toBe(4);
    expect(types).toContain("error");
    expect(types).not.toContain("done");
  });
});

// ============================================================
// M31: light-to-heavy compaction pipeline
// ============================================================

describe("M31 compaction pipeline", () => {
  it("reclaims replaced tool results against reported usage before paying for a summary", async () => {
    const messages = buildHistoryEndingInToolResult(20);
    for (const message of messages) {
      if (message.role === "tool") message.content = "same result ".repeat(260);
    }
    const initial = estimateTokens(messages);
    let calls = 0;
    const caller: ModelCaller = async function* () {
      if (++calls === 1) {
        yield { type: "tool_use", id: "recent", name: "missing", input: {} };
        yield {
          type: "done",
          usage: { input_tokens: initial + 120, output_tokens: 20 },
          finish_reason: "tool_calls",
        };
      } else {
        yield { type: "text_delta", delta: "verified" };
        yield {
          type: "done",
          usage: { input_tokens: 200, output_tokens: 1 },
          finish_reason: "stop",
        };
      }
    };
    const events: string[] = [];
    for await (const event of agentLoop(messages, [], caller, testConfig, {
      systemPrompt: "sys",
      maxTurns: 3,
      autoCompactThreshold: initial + 125,
    }))
      events.push(event.type);
    expect(events).toContain("compacted");
    expect(events).not.toContain("compacting");
    expect(calls).toBe(2);
    assertNoOrphanToolMessages(messages);
  });

  it("returns blocking_limit when autoCompact is disabled and over the hard limit", async () => {
    // A small caller that would succeed — but the loop should refuse to call it
    // because the prepared context exceeds contextHardLimit with autoCompact off.
    let modelCalled = false;
    const caller: ModelCaller = async function* () {
      modelCalled = true;
      yield { type: "text_delta", delta: "ok" };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };

    // ~80 pairs × ~2500 chars ≈ 200k tool chars ≈ 50k tokens. The recent window
    // the cheap layers must leave intact keeps it over a low hard limit.
    const messages = buildHistoryEndingInToolResult(80);
    const types: string[] = [];
    for await (const event of agentLoop(messages, [], caller, testConfig, {
      systemPrompt: "sys",
      maxTurns: 3,
      autoCompactThreshold: Number.POSITIVE_INFINITY, // disable autoCompact
      contextHardLimit: 1000, // tiny ceiling → blocked
    })) {
      types.push(event.type);
    }

    expect(modelCalled).toBe(false);
    expect(types).toContain("error");
    expect(types).not.toContain("done");
  });

  it("runs the cheap layers (compacted notes) before calling the model when over threshold", async () => {
    const captured: Message[][] = [];
    const caller = makeRecordingCaller(captured);
    const messages = buildHistoryEndingInToolResult(40);

    const compactedSummaries: string[] = [];
    for await (const event of agentLoop(messages, [], caller, testConfig, {
      systemPrompt: "sys",
      maxTurns: 1,
      // Above the cheap-layer trigger but autoCompact still enabled.
      autoCompactThreshold: 100,
    })) {
      if (event.type === "compacted") compactedSummaries.push(event.summary);
    }

    // At least one cheap-layer note or the autoCompact note fired.
    expect(compactedSummaries.length).toBeGreaterThan(0);
    // The model received a window with no orphan tool messages.
    for (const snapshot of captured) assertNoOrphanToolMessages(snapshot);
  });

  it("estimates context from reported usage without re-tokenizing the full history", async () => {
    // The model reports a HUGE prompt token usage on turn 1. Even though the raw
    // message chars are tiny, the usage baseline should carry that figure into
    // the next turn's estimate — so with a threshold below the reported usage,
    // turn 2 triggers compaction despite a small char count.
    let turn = 0;
    const caller: ModelCaller = async function* () {
      turn++;
      if (turn === 1) {
        // Ask for a tool so the loop continues to a second turn.
        yield { type: "tool_use", id: "c1", name: "noop", input: {} };
        yield {
          type: "done",
          usage: { input_tokens: 50_000, output_tokens: 10 },
          finish_reason: "tool_calls",
        };
        return;
      }
      yield { type: "text_delta", delta: "done" };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    };

    const noop = {
      name: "noop",
      description: "noop",
      promptDescription: "noop",
      inputSchema: { type: "object" as const, properties: {}, required: [] },
      isEnabled: () => true,
      isReadOnly: () => true,
      isConcurrencySafe: () => true,
      call: async () => ({ content: "small" }),
      formatResult: (r: any) => r.content,
      checkPermissions: async () => ({ allowed: true as const }),
    };

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "go" }] }];
    const types: string[] = [];
    for await (const event of agentLoop(messages, [noop as any], caller, testConfig, {
      systemPrompt: "sys",
      maxTurns: 3,
      // Below the 50k reported usage → turn 2 should see "over threshold" purely
      // from the baseline, not from the (tiny) char count.
      autoCompactThreshold: 10_000,
    })) {
      types.push(event.type);
    }

    // Turn 2's prep saw the baseline (50k) > threshold (10k) and compacted.
    expect(types).toContain("compacting");
  });
});

describe("autoCompact failure safety", () => {
  // Regression: adapters signal mid-stream failures by YIELDING an error event
  // (not throwing). autoCompact used to ignore it and commit whatever partial/
  // empty summary resulted — silently deleting all old messages permanently.

  function longHistory(pairs = 30): Message[] {
    const messages: Message[] = [];
    for (let i = 0; i < pairs; i++) {
      messages.push({ role: "user", content: [{ type: "text", text: `q${i}` }] });
      messages.push({ role: "assistant", content: `a${i}` });
    }
    return messages;
  }

  it("throws (instead of destroying history) when the summary stream yields an error", async () => {
    const failingCaller: ModelCaller = async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "text_delta", delta: "partial summary" };
      yield { type: "error", error: new Error("stream blew up") };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };
    const messages = longHistory();
    await expect(autoCompact(messages, failingCaller, testConfig)).rejects.toThrow(
      "stream blew up",
    );
  });

  it("throws when the model returns an empty summary", async () => {
    const emptyCaller: ModelCaller = async function* (): AsyncGenerator<StreamEvent> {
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };
    await expect(autoCompact(longHistory(), emptyCaller, testConfig)).rejects.toThrow(
      /empty summary/,
    );
  });

  it("requires a completed text response before replacing or rewinding history", async () => {
    const history = longHistory();
    const original = structuredClone(history);
    for (const reason of [
      undefined,
      "length",
      "pause_turn",
      "refusal",
      "content_filter",
      "tool_calls",
    ]) {
      const caller: ModelCaller = async function* () {
        yield { type: "text_delta", delta: "The patch is ready." };
        if (reason)
          yield {
            type: "done",
            usage: { input_tokens: 3, output_tokens: 3 },
            finish_reason: reason,
          };
      };
      for (const summarize of [autoCompact, summarizeConversationRange]) {
        await expect(summarize(history, caller, testConfig)).rejects.toThrow(/incomplete summary/i);
      }
    }
    expect(history).toEqual(original);
  });

  it("accepts the text completion aliases used by third-party gateways", async () => {
    const history = longHistory();
    for (const reason of ["stop", "end_turn", "stop_sequence", "end", "completed"]) {
      const caller: ModelCaller = async function* () {
        yield { type: "text_delta", delta: "Verified handoff." };
        yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: reason };
      };
      await expect(summarizeConversationRange(history, caller, testConfig)).resolves.toBe(
        "Verified handoff.",
      );
    }
  });

  it("uses the original history on the main model when the fast summary hits the output limit", async () => {
    const history = longHistory();
    const captured: Message[][] = [];
    const fastCaller: ModelCaller = async function* () {
      yield { type: "text_delta", delta: "Discard this unfinished fast summary" };
      yield { type: "done", usage: { input_tokens: 3, output_tokens: 3 }, finish_reason: "length" };
    };
    const compacted = await autoCompact(
      history,
      makeRecordingCaller(captured),
      testConfig,
      undefined,
      {
        callModel: fastCaller,
        modelConfig: testConfig,
      },
    );
    expect(captured).toHaveLength(1);
    expect(captured[0][0]).toEqual(history[0]);
    expect(JSON.stringify(captured)).not.toContain("unfinished fast summary");
    expect(compacted[0]).toMatchObject({ role: "system", content: expect.stringContaining("ok") });
  });

  it("keeps the original history when a later summary section fails", async () => {
    const requests: Message[][] = [];
    const caller: ModelCaller = async function* (messages) {
      requests.push(messages);
      if (requests.length === 1) {
        yield { type: "error", error: new Error("maximum context length exceeded") };
      } else if (requests.length === 2) {
        yield { type: "text_delta", delta: "first successful section" };
        yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
      } else {
        yield { type: "text_delta", delta: "incomplete update" };
        yield { type: "error", error: new Error("provider disconnected") };
      }
    };
    const history = longHistory();
    const before = structuredClone(history);
    await expect(autoCompact(history, caller, testConfig)).rejects.toThrow("provider disconnected");
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[2]?.[0])).toContain("first successful section");
    expect(history).toEqual(before);
  });

  it("does not split an indivisible tool batch rejected during summarization", async () => {
    const batch = buildHistoryEndingInToolResult(1).slice(1);
    const messages: Message[] = [
      ...batch,
      ...Array.from({ length: 20 }, (): Message => ({ role: "assistant", content: "recent note" })),
    ];
    const requests: Message[][] = [];
    const caller: ModelCaller = async function* (messages) {
      requests.push(messages);
      yield { type: "error", error: new Error("prompt is too long") };
    };
    await expect(autoCompact(messages, caller, testConfig)).rejects.toThrow("prompt is too long");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.slice(0, -1)).toEqual(batch);
  });

  it("keeps the newest distinct archive references through consecutive summaries", async () => {
    const entries = Array.from({ length: MAX_TOOL_RESULT_ARCHIVES + 5 }, (_, index) => ({
      toolCallId: `archive-${index}`,
      toolName: "read",
      path: `/workspace/.ccr/tool-results/archive-${index}.txt`,
    }));
    const note: Message = {
      role: "system",
      content: TOOL_RESULT_ARCHIVE_MARKER,
      toolResultArchives: [...entries, required(entries.at(-1))],
    };
    const requests: Message[][] = [];
    const caller = makeRecordingCaller(requests);
    const first = await autoCompact([note, ...longHistory()], caller, testConfig);
    const second = await autoCompact([...first, ...longHistory()], caller, testConfig);
    expect(collectToolResultArchives(first)).toEqual(entries.slice(-MAX_TOOL_RESULT_ARCHIVES));
    expect(collectToolResultArchives(second)).toEqual(collectToolResultArchives(first));
    expect(requests[0]).not.toContainEqual(note);
  });

  it("still compacts normally on a healthy stream", async () => {
    const okCaller: ModelCaller = async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "text_delta", delta: "A faithful summary." };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };
    const messages = longHistory();
    const compacted = await autoCompact(messages, okCaller, testConfig);
    expect(compacted.length).toBeLessThan(messages.length);
    expect(compacted[0].role).toBe("system");
    expect(
      typeof compacted[0].content === "string" && compacted[0].content.includes("faithful"),
    ).toBe(true);
  });
});

// ============================================================
// Top10 #3: context overflow across BOTH provider dialects
// ============================================================
// Two compound bugs on the Anthropic native route: (H1) the usage baseline
// read raw input_tokens, which EXCLUDES cache_read — high cache-hit sessions
// under-counted the live context and proactive compaction never fired;
// (H2) isContextLengthError only matched OpenAI wording, so Anthropic's
// "prompt is too long" 400 skipped compact_and_retry and instead burned the
// whole fallback chain with the same oversized prompt before aborting.
// ============================================================

describe("context overflow — provider dialect coverage (Top10 #3)", () => {
  const anthropicConfig: ModelConfig = {
    provider: "anthropic",
    model: "claude-opus-4-8",
    apiKey: "test-key",
  };

  const noopTool = {
    name: "noop",
    description: "noop",
    promptDescription: "noop",
    inputSchema: { type: "object" as const, properties: {}, required: [] },
    isEnabled: () => true,
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    call: async () => ({ content: "small" }),
    formatResult: (r: any) => r.content,
    checkPermissions: async () => ({ allowed: true as const }),
  };

  it("compacts and recovers on Anthropic wording 'prompt is too long'", async () => {
    // COMPRESSIBLE history (text prefix + tool-pair tail) — see the OpenAI
    // dialect test above for why the pure tool pipeline cannot be compacted.
    const history: Message[] = [];
    for (let i = 0; i < 30; i++) {
      history.push({ role: "user", content: [{ type: "text", text: `q ${i}` }] });
      history.push({ role: "assistant", content: `a ${i}` });
    }
    history.push(...buildHistoryEndingInToolResult(20).slice(1));
    let calls = 0;
    const retryLengths: number[] = [];
    const caller: ModelCaller = async function* (messages: Message[]) {
      calls++;
      if (calls === 1) {
        const e = new Error("prompt is too long: 210000 tokens > 200000 maximum");
        (e as any).status = 400;
        yield { type: "error", error: e };
        return;
      }
      if (calls >= 3) retryLengths.push(messages.length);
      yield { type: "text_delta", delta: "recovered" };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };

    const types: string[] = [];
    for await (const event of agentLoop(history, [], caller, anthropicConfig, {
      systemPrompt: "sys",
      maxTurns: 5,
      autoCompactThreshold: Number.POSITIVE_INFINITY, // disable proactive compaction
    })) {
      types.push(event.type);
    }

    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThan(10);
    expect(retryLengths.every((length) => length < history.length)).toBe(true);
    expect(types).toContain("compacted");
    expect(types, types.join(",")).toContain("done");
  });

  it("anthropic high-cache-hit usage feeds the baseline and triggers proactive compaction", async () => {
    // RED under the old code: done reported input_tokens:10 with a 120k
    // cache_read prefix; the baseline stored 10, so turn 2 never crossed the
    // 50k threshold and compaction never fired on the native route.
    let turn = 0;
    const caller: ModelCaller = async function* () {
      turn++;
      if (turn === 1) {
        yield { type: "tool_use", id: "c1", name: "noop", input: {} };
        yield {
          type: "done",
          usage: {
            input_tokens: 10,
            output_tokens: 10,
            cache_read_input_tokens: 120_000,
            cache_creation_input_tokens: 0,
          },
          finish_reason: "tool_calls",
        };
        return;
      }
      yield { type: "text_delta", delta: "done" };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };

    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "go" }] }];
    const types: string[] = [];
    for await (const event of agentLoop(messages, [noopTool as any], caller, anthropicConfig, {
      systemPrompt: "sys",
      maxTurns: 3,
      autoCompactThreshold: 50_000,
    })) {
      types.push(event.type);
    }

    expect(types).toContain("compacting");
  });

  it("never re-sends an oversized prompt down the fallback chain", async () => {
    // Both the main call and each summary section exceed the context window.
    const calls: Array<{ length: number; model: string }> = [];
    const caller: ModelCaller = async function* (messages, _tools, _prompt, config) {
      calls.push({ length: messages.length, model: config.model });
      const e = new Error("prompt is too long: 210000 tokens > 200000 maximum");
      (e as any).status = 400;
      yield { type: "error", error: e };
    };
    const config: ModelConfig = { ...anthropicConfig, fallbackModels: ["backup-model"] };
    const messages = buildHistoryEndingInToolResult(10);
    const summaries: string[] = [];
    const types: string[] = [];
    for await (const event of agentLoop(messages, [], caller, config, {
      systemPrompt: "sys",
      maxTurns: 5,
      autoCompactThreshold: Number.POSITIVE_INFINITY,
    })) {
      types.push(event.type);
      if (event.type === "compacted") summaries.push(event.summary);
    }
    expect(summaries.some((s) => s.includes("Switched to fallback"))).toBe(false);
    // Each failed section shrinks before retry and stays within the compaction attempt budget.
    expect(calls.length).toBeLessThanOrEqual(10);
    expect(calls.every(({ model }) => model === config.model)).toBe(true);
    expect(calls.slice(1).every(({ length }, index) => length < calls[index]?.length)).toBe(true);
    expect(types).toContain("error");
    expect(types).not.toContain("done");
  });

  it("isFallbackableModelError rejects context overflow in both wordings", async () => {
    const anthropicErr = Object.assign(
      new Error("prompt is too long: 210000 tokens > 200000 maximum"),
      { status: 400 },
    );
    const openaiErr = Object.assign(new Error("context_length_exceeded: maximum context length"), {
      status: 400,
    });
    expect(isFallbackableModelError(anthropicErr)).toBe(false);
    expect(isFallbackableModelError(openaiErr)).toBe(false);
    // A genuinely model-specific 400 remains fallbackable.
    expect(
      isFallbackableModelError(Object.assign(new Error("unsupported parameter"), { status: 400 })),
    ).toBe(true);

    // handleModelError routes both wordings to compact_and_retry.
    const state = {
      rateLimitRetries: 0,
      contextLengthRetries: 0,
      transientRetries: 0,
      maxRateLimitRetries: 3,
      maxContextLengthRetries: 3,
      maxTransientRetries: 1,
    };
    expect(await handleModelError(anthropicErr, { ...state })).toBe("compact_and_retry");
    expect(await handleModelError(openaiErr, { ...state })).toBe("compact_and_retry");
  });
});
