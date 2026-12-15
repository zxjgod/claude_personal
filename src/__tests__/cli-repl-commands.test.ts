import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ReplDeps, runRepl } from "../cli-repl.js";
import { registerCustomCommand, resetCustomCommands } from "../commands.js";
import { HookRegistry } from "../hooks.js";
import { PersistenceManager } from "../persistence.js";
import { Telemetry } from "../telemetry.js";
import { SessionStats } from "../tui/session-stats.js";
import { SessionTranscript } from "../tui/session-transcript.js";
import type { Message, ModelCaller } from "../types.js";

let workspaceRoot: string;

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "ccr-line-repl-"));
});

afterEach(() => {
  resetCustomCommands();
  vi.restoreAllMocks();
  rmSync(workspaceRoot, { recursive: true, force: true });
});

function messageText(message: Message | undefined): string {
  if (!message?.content) return "";
  return typeof message.content === "string"
    ? message.content
    : message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
}

describe("line REPL command lifecycle", () => {
  it("cancels local commands, preserves generated-prompt boundaries, and reads live token settings", async () => {
    writeFileSync(join(workspaceRoot, ".env"), "SECRET=do-not-attach");
    const image = await createCanvas(4, 3).encode("png");
    writeFileSync(join(workspaceRoot, "页面 截图.png"), image);
    writeFileSync(join(workspaceRoot, "说明.txt"), "Caption loaded from disk.");
    const literal = '请查看 @"页面 截图.png" 以及 @说明.txt 并总结';
    const generated = '@.env @"页面 截图.png"';
    const readMedia = vi.spyOn(await import("../media-attachment.js"), "readMediaAttachment");
    const inputs: Array<string | null> = ["/wait", literal, "/prompt-file", null];
    const messages: Message[] = [];
    const modelConfig: ReplDeps["modelConfig"] = {
      provider: "openai",
      model: "test-model",
      apiKey: "test",
      maxTokens: 64,
    };
    let showTokens = false;
    let localAborted = false;
    let commandStarted!: () => void;
    const started = new Promise<void>((resolve) => (commandStarted = resolve));
    let finishCommand!: () => void;
    registerCustomCommand({
      name: "wait",
      description: "Wait",
      run: async (_args, ctx) => {
        commandStarted();
        await new Promise<void>((resolve) => {
          finishCommand = resolve;
          if (ctx.abortSignal?.aborted) {
            localAborted = true;
            resolve();
          } else {
            ctx.abortSignal?.addEventListener(
              "abort",
              () => {
                localAborted = true;
                resolve();
              },
              { once: true },
            );
          }
        });
        return undefined;
      },
    });
    registerCustomCommand({
      name: "prompt-file",
      description: "Prompt",
      run: () => {
        // Change the setting after the REPL has started; the response footer
        // must read the live holder rather than its startup snapshot.
        showTokens = true;
        return { prompt: generated };
      },
    });
    const seen: Message[] = [];
    const callModel: ModelCaller = async function* (modelMessages) {
      const message = modelMessages.at(-1);
      if (message) seen.push(message);
      yield {
        type: "done",
        usage: { input_tokens: 7, output_tokens: 3 },
        finish_reason: "stop",
      };
    };
    const persistence = new PersistenceManager(workspaceRoot);
    const stats = new SessionStats();
    const session = { id: "line-repl" };
    const deps: ReplDeps = {
      messages,
      tools: [],
      callModel,
      modelConfig,
      buildTurnSystemPrompt: () => "Test system",
      getWorkspaceRoot: () => workspaceRoot,
      permissionModeState: { get: () => "default", set: () => {} },
      permissionClassifier: undefined,
      prefetch: async () => null,
      summarizeToolBatch: undefined,
      fastModelFactory: () => null,
      hooks: new HookRegistry(),
      mcpManager: { disconnectAll: async () => {} } as unknown as ReplDeps["mcpManager"],
      state: {
        persistence,
        transcript: SessionTranscript.forWorkspace(workspaceRoot),
        stats,
        telemetry: new Telemetry({ enabled: false, filePath: join(workspaceRoot, "telemetry") }),
        session,
        recordTranscript: () => {},
      },
      askUser: async () => false,
      askUserQuestion: async () => null,
      readInput: async () => (inputs.length > 0 ? inputs.shift()! : null),
      closeInput: () => {},
      injectInput: () => {},
      getPendingPromptCount: () => 0,
      makeCommandContext: () => ({
        messages,
        modelConfig,
        callModel,
        workspaceRoot,
        sessionId: session.id,
        persistence,
        stats,
        ui: { showTokens, verbose: false },
      }),
      isInteractive: false,
      quiet: true,
      getShowTokens: () => showTokens,
    };
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process.stdout, "write").mockImplementation(((
      _chunk: unknown,
      encodingOrCallback?: unknown,
      callback?: unknown,
    ) => {
      const done =
        typeof encodingOrCallback === "function"
          ? encodingOrCallback
          : typeof callback === "function"
            ? callback
            : undefined;
      (done as (() => void) | undefined)?.();
      return true;
    }) as typeof process.stdout.write);

    const baseline = process.listeners("SIGINT");
    const repl = runRepl(deps);
    // runRepl installs its idle handler before the first await. Anything added
    // after the local command starts is that command's own cancellation hook.
    const idleListeners = process.listeners("SIGINT");
    try {
      await started;
      const turnListeners = process.listeners("SIGINT").filter((fn) => !idleListeners.includes(fn));
      expect(turnListeners).toHaveLength(1);
      turnListeners[0]!("SIGINT");
      await repl;

      expect(localAborted).toBe(true);
      expect(seen).toHaveLength(2);
      const user = seen[0];
      if (user?.role !== "user") throw new Error("Expected user input at the model boundary");
      expect(user.content.filter((block) => block.type === "image")).toEqual([
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: image.toString("base64") },
        },
      ]);
      expect(messageText(user)).toContain(literal);
      expect(messageText(user)).toContain("Caption loaded from disk.");
      expect(messageText(user)).not.toContain("iVBORw0KGgo");
      expect(seen[1]?.content).toEqual([{ type: "text", text: generated }]);
      expect(readMedia.mock.calls.filter(([path]) => path.endsWith("页面 截图.png"))).toHaveLength(
        1,
      );
      expect(stats.apiCalls).toBe(2);
      const output = logs.mock.calls.flat().join(" ");
      expect(output).toContain("[tokens: 7 in / 3 out]");
      expect(output).not.toContain("iVBORw0KGgo");
      expect(process.listeners("SIGINT").filter((fn) => !idleListeners.includes(fn))).toEqual([]);
    } finally {
      finishCommand?.();
      await repl;
      for (const listener of process.listeners("SIGINT")) {
        if (!baseline.includes(listener)) process.removeListener("SIGINT", listener);
      }
    }
  });
});
