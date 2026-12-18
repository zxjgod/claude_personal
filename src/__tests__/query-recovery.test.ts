import { describe, expect, it, vi } from "vitest";
import {
  advanceTurn,
  initialLoopState,
  prepareContinuation,
  terminal,
} from "../query/loop-state.js";
import { type RecoveryContext, recoverModel } from "../query/model-recovery.js";
import type { Message } from "../types.js";

function fixture(): RecoveryContext {
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "test" }] }];
  return {
    messages,
    state: initialLoopState(messages),
    modelConfig: {
      model: "first",
      provider: "custom",
      apiKey: "fixture",
      fallbackModels: ["second"],
    },
    baseContext: { workspaceRoot: process.cwd(), sessionId: "fixture", permissionMode: "default" },
    options: { systemPrompt: "test", maxTurns: 1 },
    advertisedTools: [],
    compactHistory: vi.fn(async () => messages.slice()),
    previewOversizedResults: vi.fn(() => 0),
  };
}

describe("query state and recovery", () => {
  it("counts an accepted reply once before choosing whether to continue", () => {
    const first = { ...initialLoopState([]), responsePrefix: "previous", contextLengthRetries: 1 };
    const accepted = advanceTurn(first);
    expect(accepted).toMatchObject({ turnCount: 1, responsePrefix: "previous" });
    const next = prepareContinuation(accepted, { stopHookContinuations: 1 });
    expect(first.turnCount).toBe(0);
    expect(next).toMatchObject({
      turnCount: 1,
      responsePrefix: "",
      contextLengthRetries: 1,
      stopHookContinuations: 1,
    });
    expect(terminal(next, "max_turns")).toMatchObject({ reason: "max_turns", turns: 1 });
  });

  it("previews large results before compaction and charges only the overflow counter", async () => {
    const context = fixture();
    context.previewOversizedResults = () => 1;
    const events = recoverModel(new Error("context_length_exceeded"), context);
    expect(await events.next()).toMatchObject({ done: false, value: { type: "compacted" } });
    expect(await events.next()).toMatchObject({
      done: true,
      value: {
        action: "retry",
        allowPartial: false,
        state: { turnCount: 0, contextLengthRetries: 1, rateLimitRetries: 0, transientRetries: 0 },
      },
    });
    expect(context.compactHistory).not.toHaveBeenCalled();
  });

  it("stops on unchanged history instead of looping or falling back", async () => {
    const context = fixture();
    const recovery = await recoverModel(new Error("prompt is too long"), context).next();
    expect(recovery).toMatchObject({
      done: true,
      value: {
        action: "abort",
        error: expect.objectContaining({ message: expect.stringMatching(/cannot be compacted/) }),
      },
    });
    expect(context.compactHistory).toHaveBeenCalledOnce();
  });

  it("allows one fallback and synchronizes the worker model without spending a turn", async () => {
    const context = fixture();
    const err = Object.assign(new Error("model not found"), { status: 404 });
    const events = recoverModel(err, context);
    expect(await events.next()).toMatchObject({
      done: false,
      value: { type: "model_switched", from: "first", to: "second" },
    });
    const result = await events.next();
    if (!result.done || result.value.action !== "retry") throw new Error("Expected a fallback");
    expect(result.value.state).toMatchObject({ turnCount: 0, fallbackIndex: 1 });
    expect(context.baseContext.modelConfig).toBe(result.value.modelConfig);
    expect(
      await recoverModel(err, {
        ...context,
        modelConfig: result.value.modelConfig,
        state: result.value.state,
      }).next(),
    ).toMatchObject({ done: true, value: { action: "abort", error: err } });
  });
});
