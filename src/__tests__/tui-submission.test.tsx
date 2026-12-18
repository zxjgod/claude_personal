import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { render } from "ink-testing-library";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInteractiveToolCheckpoint } from "../cli-session.js";
import { registerCustomCommand, resetCustomCommands } from "../commands.js";
import { currentLoop, stopLoop } from "../loop-runtime.js";
import { PersistenceManager } from "../persistence.js";
import { EnterPlanModeTool, ExitPlanModeTool } from "../tools/breadth/interactive.js";
import { ReadTool } from "../tools/core/read.js";
import { WriteTool } from "../tools/core/write.js";
import { clearJobs, createJob, settleJob } from "../tools/job-store.js";
import { resetNotifications } from "../tools/notifications.js";
import { messagesToTranscript } from "../tui/history-replay.js";
import { Root, type TuiDeps } from "../tui/run.js";
import { SessionStats } from "../tui/session-stats.js";
import { TuiStore } from "../tui/store.js";
import type { Message, ModelCaller } from "../types.js";
import { required } from "./fixtures/required.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 35));

async function waitFor(check: () => void): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      check();
      return;
    } catch {
      await flush();
    }
  }
  check();
}

function messageText(message: Message | undefined): string {
  if (!message?.content) return "";
  return typeof message.content === "string"
    ? message.content
    : message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
}

let workspaceRoot: string;

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "ccr-tui-submit-"));
});

afterEach(() => {
  resetCustomCommands();
  rmSync(workspaceRoot, { recursive: true, force: true });
});

function makeDeps(
  callModel: ModelCaller,
  stats = new SessionStats(),
): { deps: TuiDeps; messages: Message[]; stats: SessionStats } {
  const messages: Message[] = [];
  const modelConfig: TuiDeps["modelConfig"] = {
    provider: "openai",
    model: "test-model",
    apiKey: "test",
    maxTokens: 64,
  };
  const scope = { workspaceRoot, sessionId: "tui-submit" };
  const ui = { showTokens: false, verbose: false };
  const deps: TuiDeps = {
    ...scope,
    getWorkspaceRoot: () => workspaceRoot,
    getSessionId: () => scope.sessionId,
    messages,
    modelConfig,
    callModel,
    systemPrompt: "Test system",
    tools: [],
    commands: [
      { name: "clear", description: "Clear" },
      { name: "first", description: "First" },
      { name: "second", description: "Second" },
      { name: "prompt-file", description: "Prompt" },
    ],
    permissionMode: "default",
    onSave: () => {},
    alwaysAllow: new Set(),
    permissionKey: () => "key",
    makeCommandContext: () => ({
      ...scope,
      messages,
      modelConfig,
      callModel,
      stats,
      ui,
    }),
  };
  return { deps, messages, stats };
}

async function submit(view: ReturnType<typeof render>, value: string): Promise<void> {
  view.stdin.write(value);
  await flush();
  view.stdin.write("\r");
  await flush();
}

describe("Root submission ownership", () => {
  it.each([
    undefined,
    1,
    2,
  ])("honors CCR_MAX_TURNS=1 with an explicit cap of %s after a tool result", async (explicit) => {
    const limit = explicit ?? 1;
    const file = join(workspaceRoot, "turn.txt");
    writeFileSync(file, "real tool result");
    let calls = 0;
    const { deps } = makeDeps(async function* () {
      if (++calls === 1)
        yield { type: "tool_use", id: "turn-test", name: "Read", input: { file_path: file } };
      else yield { type: "text_delta", delta: "second response" };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: calls === 1 ? "tool_calls" : "stop",
      };
    });
    deps.maxTurns = explicit;
    deps.tools = [ReadTool];
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      vi.stubEnv("CCR_MAX_TURNS", "1");
      await submit(view, "read turn.txt");
      await waitFor(() =>
        expect(view.lastFrame()).toContain(
          limit === 1 ? "Maximum turns reached" : "second response",
        ),
      );
      expect(calls).toBe(limit);
      expect(deps.messages.find((m) => m.role === "tool")?.content).toContain("real tool result");
    } finally {
      vi.unstubAllEnvs();
      view.unmount();
      store.cancelOverlays();
    }
  });

  it("opens command options when selected with arrows from the bare slash menu", async () => {
    const callModel = vi.fn(() => {
      throw new Error("local command must not query a model");
    });
    const { deps } = makeDeps(callModel);
    deps.commands = [
      { name: "clear", description: "Clear" },
      { name: "cost", description: "Cost" },
    ];
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      view.stdin.write("/");
      await waitFor(() => expect(view.lastFrame()).toContain("/cost"));
      view.stdin.write("\u001b[B\r");
      await waitFor(() => expect(store.getSnapshot().overlay?.kind).toBe("question"));
      const options = store.getSnapshot().overlay;
      if (options?.kind !== "question") throw new Error("Command menu did not open");
      expect(options.header).toBe("/cost");
      await waitFor(() => expect(view.lastFrame()).toContain(options.options[1]?.label));
      view.stdin.write("\u001b[B\r");
      await waitFor(() => expect(deps.makeCommandContext().ui?.showTokens).toBe(true));
      expect(callModel).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.cancelOverlays();
    }
  });

  it("collects a workspace path separately and cancels without executing on Escape", async () => {
    const { deps } = makeDeps(() => {
      throw new Error("local command must not query a model");
    });
    const makeContext = deps.makeCommandContext;
    const target = join(workspaceRoot, "next workspace");
    mkdirSync(target);
    let projectMode = "default";
    const setWorkspaceRoot = vi.fn(() => {
      projectMode = "plan";
      return true;
    });
    deps.makeCommandContext = () => ({
      ...makeContext(),
      setWorkspaceRoot,
      getPermissionMode: () => projectMode,
    });
    const store = new TuiStore("openai/test-model");
    store.setPermissionMode("bypassPermissions");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "/cd");
      await waitFor(() => expect(store.getSnapshot().overlay?.kind).toBe("question"));
      view.stdin.write("\u001b");
      await waitFor(() => expect(store.getSnapshot().busy).toBe(false));
      expect(setWorkspaceRoot).not.toHaveBeenCalled();
      expect(store.getPermissionMode()).toBe("bypassPermissions");

      await submit(view, "/cd");
      await waitFor(() => expect(store.getSnapshot().overlay?.kind).toBe("question"));
      await submit(view, "next workspace");
      await waitFor(() => expect(setWorkspaceRoot).toHaveBeenCalledWith(target));
      await waitFor(() => expect(store.getPermissionMode()).toBe("plan"));

      store.setPermissionMode("acceptEdits");
      setWorkspaceRoot.mockReturnValueOnce(false);
      await submit(view, "/cd next workspace");
      await waitFor(() => expect(setWorkspaceRoot).toHaveBeenCalledTimes(2));
      expect(store.getPermissionMode()).toBe("acceptEdits");

      await submit(view, "/cd next workspace");
      await waitFor(() => expect(store.getPermissionMode()).toBe("plan"));
    } finally {
      view.unmount();
      store.cancelOverlays();
    }
  });

  it.each([
    "auto",
    "dontAsk",
  ] as const)("keeps the current %s mode when reselected", async (mode) => {
    const { deps } = makeDeps(() => {
      throw new Error("local command must not query a model");
    });
    deps.commands = [
      { name: "model", description: "Model" },
      { name: "mode", description: "Permissions" },
    ];
    const store = new TuiStore("openai/test-model");
    store.setPermissionMode(mode);
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "/mode");
      await waitFor(() => expect(view.lastFrame()).toContain(mode));
      const overlay = store.getSnapshot().overlay;
      if (overlay?.kind !== "question") throw new Error("Mode menu did not open");
      expect(overlay.header).toBe("/mode");
      expect(overlay.options[0]?.label).toContain(mode);
      view.stdin.write("\r");
      await waitFor(() => expect(store.getSnapshot().busy).toBe(false));
      expect(store.getPermissionMode()).toBe(mode);
      expect(JSON.stringify(store.getSnapshot().transcript)).not.toContain("Unknown mode");
    } finally {
      view.unmount();
      store.cancelOverlays();
    }
  });

  it.each([
    "picker",
    "prefix",
    "same id",
  ])("replaces the displayed history on /resume (%s)", async (via) => {
    const { deps, messages } = makeDeps(() => {
      throw new Error("resume must not query a model");
    });
    const target = "saved-session";
    let active = via === "same id" ? target : deps.sessionId;
    const persistence = new PersistenceManager(workspaceRoot);
    const restored: Message[] = [
      { role: "user", content: [{ type: "text", text: "restored question" }] },
    ];
    await persistence.save(target, restored, { taskState: "paused" });
    const makeContext = deps.makeCommandContext;
    const resumeSession = vi.fn(async (prefix: string) => {
      if (!target.startsWith(prefix)) return false;
      active = target;
      messages.splice(0, messages.length, ...restored);
      return true;
    });
    deps.getSessionId = () => active;
    deps.makeCommandContext = () => ({
      ...makeContext(),
      sessionId: active,
      persistence,
      resumeSession,
    });
    const store = new TuiStore("openai/test-model");
    store.addUserMessage("old question");
    store.addUsage(23, 7, { read: 13 });
    store.getTipPool().add("old tip");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "/resume missing");
      await waitFor(() => expect(store.getSnapshot().busy).toBe(false));
      expect(JSON.stringify(store.getSnapshot().transcript)).toContain("old question");
      expect(store.getTipPool().has("old tip")).toBe(true);
      expect(store.getSnapshot().tokensIn).toBe(23);

      await submit(view, via === "picker" ? "/resume" : "/resume saved");
      if (via === "picker") {
        await waitFor(() => expect(view.lastFrame()).toContain("saved-se"));
        view.stdin.write("\r");
      }
      await waitFor(() => expect(store.getSnapshot().busy).toBe(false));
      expect(resumeSession).toHaveBeenLastCalledWith(via === "picker" ? target : "saved");
      const state = store.getSnapshot();
      expect(state.transcript.filter((item) => item.kind === "user")).toMatchObject([
        { text: "restored question" },
      ]);
      expect(state).toMatchObject({ tokensIn: 0, tokensOut: 0, cacheReadTokens: 0 });
      expect(state.contextUsed).toBeGreaterThan(0);
      expect(store.getTipPool().size).toBe(0);
    } finally {
      view.unmount();
      store.cancelOverlays();
    }
  });

  it("prints command help when /help is selected in the command picker", async () => {
    const callModel = vi.fn(() => {
      throw new Error("help must not query a model");
    });
    const { deps } = makeDeps(callModel);
    deps.commands = [{ name: "help", description: "Show available commands" }, ...deps.commands];
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "/help");
      await waitFor(() => expect(store.getSnapshot().overlay?.kind).toBe("commandPicker"));
      await waitFor(() => expect(view.lastFrame()).toContain("Enter to run"));
      view.stdin.write("\r");
      await waitFor(() => {
        const { overlay, transcript } = store.getSnapshot();
        expect(overlay).toBeNull();
        expect(JSON.stringify(transcript)).toContain("Claude Code Replica — 命令帮助");
      });
      expect(callModel).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.cancelOverlays();
    }
  });

  it("limits the review turn and restores the normal tool set on the next request", async () => {
    const offers: string[][] = [];
    const { deps } = makeDeps(async function* (_messages, tools) {
      offers.push(tools.map((tool) => tool.name));
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    });
    deps.tools = [WriteTool, EnterPlanModeTool, ExitPlanModeTool];
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "/review");
      await waitFor(() => expect(offers).toEqual([[]]));
      await waitFor(() => expect(store.getSnapshot().busy).toBe(false));
      await submit(view, "Draft an implementation");
      await waitFor(() => expect(offers[1]).toEqual(deps.tools.map((tool) => tool.name)));
    } finally {
      view.unmount();
    }
  });

  it("updates the visible history after rewind and clear", async () => {
    const { deps, messages } = makeDeps(() => {
      throw new Error("local command must not query a model");
    });
    messages.push(
      { role: "user", content: [{ type: "text", text: "Original request" }] },
      { role: "assistant", content: "Original reply" },
      { role: "user", content: [{ type: "text", text: "Follow-up request" }] },
      { role: "assistant", content: "Follow-up reply" },
    );
    const store = new TuiStore("openai/test-model");
    store.loadTranscript(messagesToTranscript(messages));
    const view = render(<Root store={store} deps={deps} />);
    const visible = () => JSON.stringify(store.getSnapshot().transcript);
    try {
      await submit(view, "/export");
      await waitFor(() => expect(store.getSnapshot().overlay?.kind).toBe("question"));
      const formatMenu = store.getSnapshot().overlay;
      if (formatMenu?.kind !== "question") throw new Error("Export format menu did not open");
      await waitFor(() => expect(view.lastFrame()).toContain(formatMenu.options[1]?.label));
      view.stdin.write("\u001b[B\r");
      await waitFor(() => {
        const menu = store.getSnapshot().overlay;
        expect(menu?.kind).toBe("question");
        expect(menu).not.toBe(formatMenu);
      });
      const destinationMenu = store.getSnapshot().overlay;
      if (destinationMenu?.kind !== "question")
        throw new Error("Export destination menu did not open");
      await waitFor(() => expect(view.lastFrame()).toContain(destinationMenu.options[1]?.label));
      view.stdin.write("\u001b[B\r");
      await waitFor(() => expect(visible()).toContain("Conversation with test-model"));

      await submit(view, "/rewind 1");
      await waitFor(() => expect(messages).toHaveLength(2));
      expect(visible()).toContain("Original reply");
      expect(visible()).not.toContain("Follow-up reply");

      await submit(view, "/clear");
      await waitFor(() => expect(messages).toHaveLength(0));
      expect(visible()).not.toContain("Original reply");
    } finally {
      view.unmount();
    }
  });

  it("starts a loop whose task begins with a control-word prefix", async () => {
    const objective = "pause-build until output changes";
    const { deps } = makeDeps(async function* (messages) {
      expect(messageText(messages.at(-1))).toContain(objective);
      yield { type: "text_delta", delta: "Ran the iteration." };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    });
    const scope = { workspaceRoot, sessionId: deps.sessionId };
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, `/loop ${objective}`);
      await waitFor(() => expect(currentLoop(scope)?.rounds).toBe(1));
      await waitFor(() => expect(store.getSnapshot().busy).toBe(false));
      expect(currentLoop(scope)).toMatchObject({ objective, deliveryPending: false });
    } finally {
      stopLoop(scope);
      view.unmount();
    }
  });

  it.each([
    "before",
    "after",
    "exit during save",
  ] as const)("exits with the last durable checkpoint (%s)", async (phase) => {
    const persistence = new PersistenceManager(workspaceRoot);
    const first = join(workspaceRoot, "draft.txt");
    const second = join(workspaceRoot, "followup.txt");
    let emitTools!: () => void;
    const modelGate = new Promise<void>((resolve) => (emitTools = resolve));
    let releaseCheckpoint!: () => void;
    const exitGate = new Promise<void>((resolve) => (releaseCheckpoint = resolve));
    let checkpointInFlight = false;
    let calls = 0;
    const { deps, messages } = makeDeps(async function* () {
      if (++calls === 1) {
        await modelGate;
        for (const file of [first, second]) {
          yield {
            type: "tool_use",
            id: file === first ? "first-write" : "second-write",
            name: "Write",
            input: { file_path: file, content: "saved draft" },
          };
        }
      }
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: calls === 1 ? "tool_calls" : "stop",
      };
    });
    const id = deps.sessionId;
    deps.tools = [WriteTool];
    deps.permissionMode = "bypassPermissions";
    let initialSave: Promise<void> | undefined;
    deps.onSave = (taskState) => {
      const saved = persistence.save(id, messages, { taskState });
      if (taskState === "waiting_for_model") initialSave ??= saved;
      return saved;
    };
    deps.toolCheckpoint = createInteractiveToolCheckpoint({ persistence, session: { id } });
    const save = persistence.save.bind(persistence);
    const saveSpy = vi
      .spyOn(persistence, "save")
      .mockImplementation(async (sid, snapshot, opts) => {
        const outcome = snapshot.find(
          (message) => message.role === "tool" && message.tool_call_id === "first-write",
        );
        if (
          opts?.requireLock &&
          outcome?.role === "tool" &&
          (outcome.outcomeUnknown === true) === (phase === "before")
        ) {
          if (phase === "exit during save") {
            checkpointInFlight = true;
            await exitGate;
          }
          throw new Error("ENOSPC: fixture checkpoint write failed");
        }
        await save(sid, snapshot, opts);
      });
    let exited = false;
    const store = new TuiStore("openai/test-model", { permissionMode: "bypassPermissions" });
    function ExitProbe() {
      useEffect(
        () => () => {
          exited = true;
        },
        [],
      );
      return <Root store={store} deps={deps} />;
    }
    const view = render(<ExitProbe />);
    try {
      await submit(view, "Write the draft and a follow-up");
      await waitFor(() => expect(calls).toBe(1));
      // Establish a durable baseline before the model can trigger the failing checkpoint.
      expect(initialSave).toBeDefined();
      await initialSave;
      await submit(view, "!echo queued input");
      await waitFor(() => expect(store.getSnapshot().queuedInputs).toBe(1));
      emitTools();
      if (phase === "exit during save") {
        await waitFor(() => expect(checkpointInFlight).toBe(true));
        await submit(view, "/exit");
        expect(exited).toBe(false);
        expect(saveSpy.mock.calls.at(-1)?.[2]).toMatchObject({ requireLock: true });
        releaseCheckpoint();
      }
      await waitFor(() => expect(exited).toBe(true));
      expect(deps.toolCheckpoint.failure?.message).toContain("ENOSPC");
      expect(saveSpy.mock.calls.at(-1)?.[2]).toMatchObject({ requireLock: true });
      expect(calls).toBe(1);
      expect(store.getSnapshot().queuedInputs).toBe(1);
      if (phase === "before") expect(existsSync(first)).toBe(false);
      else expect(readFileSync(first, "utf8")).toBe("saved draft");
      expect(existsSync(second)).toBe(false);
      const saved = await new PersistenceManager(workspaceRoot).load(id);
      expect(
        saved?.messages
          .filter((message) => message.role === "tool")
          .map((message) => [message.tool_call_id, message.outcomeUnknown]),
      ).toEqual(
        phase === "before"
          ? []
          : [
              ["first-write", true],
              ["second-write", true],
            ],
      );
    } finally {
      emitTools();
      releaseCheckpoint();
      view.unmount();
      store.cancelOverlays();
    }
  });

  it("waits for background cleanup before saving and exiting the TUI", async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const job = createJob("tui-submit", { kind: "agent", command: "cleanup gate" });
    job.kill = () => {
      events.push("cancel");
      void gate.then(() => {
        events.push("clean");
        settleJob(job, "killed", null);
      });
    };
    const { deps } = makeDeps(() => {
      throw new Error("exit must not query a model");
    });
    deps.onSave = () => {
      events.push(`save:${job.status}`);
    };
    const store = new TuiStore("openai/test-model");
    let exited = false;
    function ExitProbe() {
      useEffect(
        () => () => {
          exited = true;
        },
        [],
      );
      return <Root store={store} deps={deps} />;
    }
    const view = render(<ExitProbe />);
    try {
      await submit(view, "/exit");
      await waitFor(() => expect(events).toContain("cancel"));
      expect(exited).toBe(false);
      expect(events.some((event) => event.startsWith("save:"))).toBe(false);
      release();
      await waitFor(() => expect(exited).toBe(true));
      expect(events).toEqual(["cancel", "clean", "save:killed"]);
    } finally {
      release();
      settleJob(job, "killed", null);
      view.unmount();
      store.cancelOverlays();
      clearJobs("tui-submit");
      resetNotifications("tui-submit");
    }
  });
  it("runs a busy slash locally instead of injecting it into model history", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const callModel: ModelCaller = async function* () {
      calls++;
      await gate;
      yield { type: "text_delta", delta: "answer" };
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };
    const { deps, messages } = makeDeps(callModel);
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "hello");
      await waitFor(() => expect(calls).toBe(1));
      await submit(view, "/clear");
      expect(messages.some((message) => messageText(message).includes("/clear"))).toBe(false);
      expect(calls).toBe(1);

      release();
      await waitFor(() => expect(messages).toHaveLength(0));
      expect(calls).toBe(1);
    } finally {
      release();
      view.unmount();
      store.cancelOverlays();
    }
  });

  it("serializes asynchronous local commands and drains deferred slashes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const events: string[] = [];
    registerCustomCommand({
      name: "first",
      description: "First",
      run: async () => {
        events.push("first:start");
        await gate;
        events.push("first:end");
        return undefined;
      },
    });
    registerCustomCommand({
      name: "second",
      description: "Second",
      run: () => {
        events.push("second");
        return undefined;
      },
    });
    const callModel: ModelCaller = async function* () {};
    const { deps } = makeDeps(callModel);
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "/first");
      await waitFor(() => expect(events).toEqual(["first:start"]));
      await submit(view, "/second");
      expect(events).toEqual(["first:start"]);

      release();
      await waitFor(() => expect(events).toEqual(["first:start", "first:end", "second"]));
    } finally {
      release();
      view.unmount();
      store.cancelOverlays();
    }
  });

  it("preserves submission order when a deferred slash is followed by a prompt", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const events: string[] = [];
    registerCustomCommand({
      name: "first",
      description: "First",
      run: async () => {
        events.push("first:start");
        await gate;
        events.push("first:end");
        return undefined;
      },
    });
    const callModel: ModelCaller = async function* (messages) {
      events.push(`model:${messageText(messages.at(-1))}`);
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };
    const { deps } = makeDeps(callModel);
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "/first");
      await waitFor(() => expect(events).toEqual(["first:start"]));
      await submit(view, "/clear");
      await submit(view, "after");

      release();
      await waitFor(() => expect(events).toEqual(["first:start", "first:end", "model:after"]));
    } finally {
      release();
      view.unmount();
      store.cancelOverlays();
    }
  });

  it("does not expand file references inside a generated command prompt", async () => {
    writeFileSync(join(workspaceRoot, ".env"), "SECRET=do-not-attach");
    writeFileSync(join(workspaceRoot, "截图.png"), await createCanvas(5, 3).encode("png"));
    const prompt = "@.env @截图.png";
    const readMedia = vi.spyOn(await import("../media-attachment.js"), "readMediaAttachment");
    registerCustomCommand({
      name: "prompt-file",
      description: "Prompt",
      run: () => ({ prompt }),
    });
    const seen: string[] = [];
    const callModel: ModelCaller = async function* (messages) {
      seen.push(messageText(messages.at(-1)));
      yield {
        type: "done",
        usage: { input_tokens: 1, output_tokens: 1 },
        finish_reason: "stop",
      };
    };
    const { deps, messages } = makeDeps(callModel);
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "/prompt-file");
      await waitFor(() => expect(seen).toEqual([prompt]));
      expect(messages[0]?.content).toEqual([{ type: "text", text: prompt }]);
      expect(readMedia).not.toHaveBeenCalled();
    } finally {
      readMedia.mockRestore();
      view.unmount();
      store.cancelOverlays();
    }
  });

  it.each([
    "idle",
    "queued",
  ])("attaches literal image and text refs from a %s TUI input", async (state) => {
    const first = await createCanvas(3, 4).encode("png");
    const second = await createCanvas(5, 3).encode("png");
    writeFileSync(join(workspaceRoot, "截图.png"), first);
    writeFileSync(join(workspaceRoot, "截图 第二张.png"), second);
    writeFileSync(join(workspaceRoot, "说明.txt"), "Expected caption from disk");
    const prompt = '请对照 @截图.png 和 @"截图 第二张.png" 参考 @说明.txt 并总结';
    let releaseFirst = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const seen: Message[] = [];
    const { deps } = makeDeps(async function* (messages) {
      const user = messages.at(-1);
      if (user) seen.push(user);
      if (state === "queued" && seen.length === 1) await gate;
      yield { type: "text_delta", delta: "Answer." };
      yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
    });
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      if (state === "queued") {
        await submit(view, "Hold this turn");
        await waitFor(() => expect(seen).toHaveLength(1));
      }
      await submit(view, prompt);
      if (state === "queued") {
        await waitFor(() => expect(store.getSnapshot().queuedInputs).toBe(1));
        releaseFirst();
      }
      await waitFor(() => expect(seen).toHaveLength(state === "queued" ? 2 : 1));
      const user = seen.at(-1);
      if (user?.role !== "user") throw new Error("Expected user input at the model boundary");
      expect(
        user.content.filter((block) => block.type === "image").map((block) => block.source),
      ).toEqual(
        [first, second].map((image) => ({
          type: "base64",
          media_type: "image/png",
          data: image.toString("base64"),
        })),
      );
      const text = messageText(user);
      expect(text).toContain(prompt);
      expect(text).toContain("Expected caption from disk");
      expect(text).not.toContain("iVBORw0KGgo");
      expect(JSON.stringify(store.getSnapshot().transcript)).not.toContain("iVBORw0KGgo");
      await waitFor(() => expect(store.getSnapshot().busy).toBe(false));
    } finally {
      releaseFirst();
      view.unmount();
      store.cancelOverlays();
    }
  });

  it("feeds real TUI usage into command stats and the live token display", async () => {
    const callModel: ModelCaller = async function* () {
      yield {
        type: "done",
        usage: {
          input_tokens: 7,
          output_tokens: 3,
          cache_read_input_tokens: 2,
        },
        finish_reason: "stop",
      };
    };
    const { deps, stats } = makeDeps(callModel);
    deps.modelConfig.model = "gpt-4o";
    required(deps.makeCommandContext().ui).showTokens = true;
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "hello");
      await waitFor(() => expect(stats.apiCalls).toBe(1));
      expect(stats.inputTokens).toBe(7);
      expect(stats.outputTokens).toBe(3);
      expect(stats.totalTokens).toBe(10);
      expect(stats.cacheHitRate).toBe(2 / 7);
      expect(stats.cost("other")).toBeCloseTo(0.000045, 10);
      await waitFor(() => {
        const text = store
          .getSnapshot()
          .transcript.map((item) => ("text" in item ? item.text : ""))
          .join("\n");
        expect(text).toContain("[tokens: 7 in / 3 out]");
      });
    } finally {
      view.unmount();
      store.cancelOverlays();
    }
  });
});
