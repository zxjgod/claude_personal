// ============================================================
// Tests: hooks (PreToolUse / PostToolUse)
// ============================================================

import { describe, expect, it } from "vitest";
import { HookRegistry } from "../hooks.js";
import type { ToolResult } from "../types.js";
import { required } from "./fixtures/required.js";

it("dispatches lifecycle events with event names and payloads", async () => {
  const seen: Record<string, unknown>[] = [];
  const reg = new HookRegistry();
  reg.register({
    matcher: "*",
    event: (payload) => {
      seen.push(payload);
    },
  });
  await reg.runEvent("Notification", { id: "n1" });
  await reg.runEvent("TeammateIdle", { teammate_id: "a" });
  expect(seen).toEqual([
    { event: "Notification", id: "n1" },
    { event: "TeammateIdle", teammate_id: "a" },
  ]);
});

it("filters lifecycle events by matcher", async () => {
  const seen: Record<string, unknown>[] = [];
  const reg = new HookRegistry();
  reg.register({
    matcher: "SessionStart",
    event: (payload) => {
      seen.push(payload);
    },
  });
  await reg.runEvent("SessionEnd", {});
  expect(seen).toEqual([]);
});

it("an event-shaped payload key cannot shadow the event name", async () => {
  // config-built lifecycle hooks branch on payload.event — a payload that
  // carries its own `event` field must not reroute them.
  const seen: Record<string, unknown>[] = [];
  const reg = new HookRegistry();
  reg.register({
    matcher: "*",
    event: (payload) => {
      seen.push(payload);
    },
  });
  await reg.runEvent("Notification", { event: "bogus", id: "n2" });
  expect(seen).toEqual([{ event: "Notification", id: "n2" }]);
});

describe("HookRegistry — PreToolUse", () => {
  it("passes input through unchanged when no hooks match", async () => {
    const reg = new HookRegistry();
    const out = await reg.runPre({ toolName: "read", input: { filePath: "a" } });
    expect(out.block).toBeUndefined();
    expect(out.input).toEqual({ filePath: "a" });
  });

  it("blocks a call and surfaces a reason", async () => {
    const reg = new HookRegistry();
    reg.register({
      matcher: "bash",
      pre: () => ({ block: true, reason: "no shell" }),
    });
    const out = await reg.runPre({ toolName: "bash", input: { command: "rm -rf /" } });
    expect(out.block).toBe(true);
    expect(out.reason).toBe("no shell");
  });

  it("rewrites input", async () => {
    const reg = new HookRegistry();
    reg.register({
      matcher: "*",
      pre: ({ input }) => ({ input: { ...input, injected: true } }),
    });
    const out = await reg.runPre({ toolName: "write", input: { filePath: "a" } });
    expect(out.input).toEqual({ filePath: "a", injected: true });
  });

  it("only runs hooks whose matcher matches the tool", async () => {
    const reg = new HookRegistry();
    reg.register({ matcher: "edit", pre: () => ({ block: true, reason: "x" }) });
    const out = await reg.runPre({ toolName: "read", input: {} });
    expect(out.block).toBeUndefined();
  });

  it("matches official capitalized matchers against lowercase tool names (既有 C)", async () => {
    // The documented config style ("Edit|Write", "Bash") used to silently
    // never fire: registry tool names are lowercase and the matcher compared
    // case-sensitively — a security hook that never runs reads as protected.
    const reg = new HookRegistry();
    reg.register({
      matcher: "Edit|Write",
      pre: () => ({ block: true, reason: "blocked by doc example" }),
    });
    expect((await reg.runPre({ toolName: "edit", input: {} })).block).toBe(true);
    expect((await reg.runPre({ toolName: "write", input: {} })).block).toBe(true);
    expect((await reg.runPre({ toolName: "read", input: {} })).block).toBeUndefined();

    const reg2 = new HookRegistry();
    reg2.register({ matcher: "Bash", pre: () => ({ block: true, reason: "no shell" }) });
    expect((await reg2.runPre({ toolName: "bash", input: {} })).block).toBe(true);
  });

  it("first blocking hook short-circuits", async () => {
    const reg = new HookRegistry();
    let secondRan = false;
    reg.register({ matcher: "*", pre: () => ({ block: true, reason: "stop" }) });
    reg.register({
      matcher: "*",
      pre: (): undefined => {
        secondRan = true;
      },
    });
    const out = await reg.runPre({ toolName: "read", input: {} });
    expect(out.block).toBe(true);
    expect(secondRan).toBe(false);
  });
});

describe("HookRegistry — event decision merging", () => {
  it("a later allow does NOT override an earlier deny", async () => {
    const reg = new HookRegistry();
    reg.register({ matcher: "*", event: () => ({ permissionDecision: "deny" as const }) });
    reg.register({ matcher: "*", event: () => ({ permissionDecision: "allow" as const }) });
    const out = await reg.runEvent("PermissionRequest", {});
    expect(out?.permissionDecision).toBe("deny");
  });

  it("a later allow does NOT override an earlier ask", async () => {
    const reg = new HookRegistry();
    reg.register({ matcher: "*", event: () => ({ permissionDecision: "ask" as const }) });
    reg.register({ matcher: "*", event: () => ({ permissionDecision: "allow" as const }) });
    const out = await reg.runEvent("PermissionRequest", {});
    expect(out?.permissionDecision).toBe("ask");
  });

  it("allow survives when no stronger decision exists", async () => {
    const reg = new HookRegistry();
    reg.register({ matcher: "*", event: () => ({ additionalContext: "note" }) });
    reg.register({ matcher: "*", event: () => ({ permissionDecision: "allow" as const }) });
    const out = await reg.runEvent("PermissionRequest", {});
    expect(out?.permissionDecision).toBe("allow");
    expect(out?.additionalContext).toBe("note");
  });
});

describe("HookRegistry — PostToolUse", () => {
  it("returns the original result when no hooks match", async () => {
    const reg = new HookRegistry();
    const result: ToolResult = { content: "original" };
    const out = await reg.runPost({ toolName: "read", input: {}, result });
    expect(out.result).toBe(result);
  });

  it("rewrites the result and chains across hooks", async () => {
    const reg = new HookRegistry();
    reg.register({
      matcher: "*",
      post: ({ result }) => ({ result: { content: `${result.content}-a` } }),
    });
    reg.register({
      matcher: "*",
      post: ({ result }) => ({ result: { content: `${result.content}-b` } }),
    });
    const out = await reg.runPost({
      toolName: "read",
      input: {},
      result: { content: "x" },
    });
    expect(required(out.result).content).toBe("x-a-b");
  });
});

describe("HookRegistry — Stop (M32)", () => {
  it("reports blocking Stop capability from the current project and plugin registrations", () => {
    const registry = new HookRegistry();
    const project = new HookRegistry();
    const plugin = new HookRegistry();
    const noHooks = new HookRegistry();
    const stop = () => ({ blockingError: "review" });

    registry.register({ matcher: "Write", pre: () => ({}) });
    registry.register({ matcher: "*", eventName: "SubagentStop", event: () => ({}) });
    project.register({ matcher: "unused-on-stop", stop });
    plugin.register({ matcher: "*", stop });

    expect(registry.hasBlockingStopHook()).toBe(false);
    registry.replaceProjectHooks(project);
    expect(registry.hasBlockingStopHook()).toBe(true);
    registry.replacePluginHooks(plugin);
    registry.replaceProjectHooks(noHooks);
    expect(registry.hasBlockingStopHook()).toBe(true);
    registry.replacePluginHooks(noHooks);
    expect(registry.hasBlockingStopHook()).toBe(false);

    registry.register({ matcher: "*", stop });
    expect(registry.hasBlockingStopHook()).toBe(true);
  });

  it("returns empty when no stop hooks are registered", async () => {
    const reg = new HookRegistry();
    const out = await reg.runStop({ messages: [], stopHookActive: false });
    expect(out).toEqual({});
  });

  it("preventContinuation short-circuits over any blockingError", async () => {
    const reg = new HookRegistry();
    reg.register({ matcher: "*", stop: () => ({ blockingError: "more" }) });
    reg.register({ matcher: "*", stop: () => ({ preventContinuation: true, reason: "halt" }) });
    const out = await reg.runStop({ messages: [], stopHookActive: false });
    expect(out.preventContinuation).toBe(true);
    expect(out.reason).toBe("halt");
  });

  it("returns the first blockingError when not already active", async () => {
    const reg = new HookRegistry();
    reg.register({ matcher: "*", stop: () => ({ blockingError: "first" }) });
    reg.register({ matcher: "*", stop: () => ({ blockingError: "second" }) });
    const out = await reg.runStop({ messages: [], stopHookActive: false });
    expect(out.blockingError).toBe("first");
  });

  it("ignores blockingError when stopHookActive is set (anti-loop)", async () => {
    const reg = new HookRegistry();
    reg.register({ matcher: "*", stop: () => ({ blockingError: "again" }) });
    const out = await reg.runStop({ messages: [], stopHookActive: true });
    expect(out.blockingError).toBeUndefined();
  });

  it("still hard-stops via preventContinuation even when active", async () => {
    const reg = new HookRegistry();
    reg.register({ matcher: "*", stop: () => ({ preventContinuation: true }) });
    const out = await reg.runStop({ messages: [], stopHookActive: true });
    expect(out.preventContinuation).toBe(true);
  });
});
