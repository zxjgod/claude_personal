import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInteractiveToolCheckpoint } from "../cli-session.js";
import { registerCustomCommand, resetCustomCommands } from "../commands.js";
import { PersistenceManager } from "../persistence.js";
import { WriteTool } from "../tools/core/write.js";
import { clearJobs, createJob, settleJob } from "../tools/job-store.js";
import { resetNotifications } from "../tools/notifications.js";
import { Root, type TuiDeps } from "../tui/run.js";
import { SessionStats } from "../tui/session-stats.js";
import { TuiStore } from "../tui/store.js";
import type { Message, ModelCaller } from "../types.js";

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
    const processExit =
      phase === "exit during save"
        ? vi.spyOn(process, "exit").mockReturnValue(undefined as never)
        : undefined;
    try {
      await submit(view, "Write the draft and a follow-up");
      await waitFor(() => expect(calls).toBe(1));
      // Establish a durable baseline before the model can trigger the failing checkpoint.
      expect(initialSave).toBeDefined();
      await initialSave;
      await submit(view, "!echo queued input");
      await waitFor(() => expect(store.getSnapshot().queuedInputs).toBe(1));
      emitTools();
      if (processExit) {
        await waitFor(() => expect(checkpointInFlight).toBe(true));
        await submit(view, "/exit");
        await waitFor(() => expect(processExit).toHaveBeenCalledWith(0));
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
      processExit?.mockRestore();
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
    const exited = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "/exit");
      await waitFor(() => expect(events).toContain("cancel"));
      expect(exited).not.toHaveBeenCalled();
      expect(events.some((event) => event.startsWith("save:"))).toBe(false);
      release();
      await waitFor(() => expect(exited).toHaveBeenCalled());
      expect(events).toEqual(["cancel", "clean", "save:killed"]);
    } finally {
      release();
      settleJob(job, "killed", null);
      view.unmount();
      store.cancelOverlays();
      exited.mockRestore();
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
    registerCustomCommand({
      name: "prompt-file",
      description: "Prompt",
      run: () => ({ prompt: "@.env" }),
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
      await waitFor(() => expect(seen).toEqual(["@.env"]));
      expect(messageText(messages[0])).toBe("@.env");
      expect(messageText(messages[0])).not.toContain("do-not-attach");
    } finally {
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
    deps.makeCommandContext().ui!.showTokens = true;
    const store = new TuiStore("openai/test-model");
    const view = render(<Root store={store} deps={deps} />);
    try {
      await submit(view, "hello");
      await waitFor(() => expect(stats.apiCalls).toBe(1));
      expect(stats.inputTokens).toBe(7);
      expect(stats.outputTokens).toBe(3);
      expect(stats.totalTokens).toBe(10);
      expect(stats.cacheHitRate).toBe(2 / 7);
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
