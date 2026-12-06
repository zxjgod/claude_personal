import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { parseCliArgs } from "../cli-args.js";
import { runHeadless } from "../headless.js";
import { type QueryOptions, query, type SDKMessage } from "../sdk.js";
import type { Message, ModelCaller } from "../types.js";

it("resumes the rejected draft and verified tool result after the review process dies while thinking", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-stop-checkpoint-"));
  const user = path.join(root, "user");
  fs.mkdirSync(user);
  const proof = randomUUID();
  const reason = `Review ${randomUUID()} before delivery.`;
  const file = path.join(root, "proof.txt");
  const hook = path.join(root, "review.cjs");
  fs.writeFileSync(file, proof);
  fs.writeFileSync(
    hook,
    `const fs=require('node:fs'),log=${JSON.stringify(path.join(root, "hook.log"))};
const first=!fs.existsSync(log); fs.appendFileSync(log,'review\\n');
console.log(JSON.stringify(first?{decision:'block',reason:${JSON.stringify(reason)}}:{}));`,
  );
  fs.writeFileSync(
    path.join(user, "settings.json"),
    JSON.stringify({
      hooks: {
        Stop: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: [process.execPath, hook].map((p) => JSON.stringify(p)).join(" "),
              },
            ],
          },
        ],
      },
    }),
  );
  const requests: Array<{ reason: boolean; proof: boolean; draft: boolean }> = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const messages: Array<{ role: string; content: unknown; tool_call_id?: string }> =
      JSON.parse(body).messages;
    const history = JSON.stringify(messages);
    const receipt = {
      reason: history.includes(reason),
      proof: messages.some(
        (m) =>
          m.role === "tool" &&
          m.tool_call_id === "original-read" &&
          String(m.content).includes(proof),
      ),
      draft: messages.some((m) => m.role === "assistant" && m.content === "First draft"),
    };
    requests.push(receipt);
    response.setHeader("Content-Type", "text/event-stream");
    const emit = (delta: object, finish: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
      );
    if (requests.length === 1) {
      emit({
        tool_calls: [
          {
            index: 0,
            id: "original-read",
            type: "function",
            function: { name: "Read", arguments: JSON.stringify({ file_path: file }) },
          },
        ],
      });
      emit({}, "tool_calls");
    } else if (requests.length === 3) {
      emit({ reasoning_content: "Review in progress" });
      return;
    } else {
      emit({
        content:
          requests.length === 2
            ? "First draft"
            : receipt.reason && receipt.proof && receipt.draft
              ? "Reviewed"
              : "Review missing",
      });
      emit({}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const pids: number[] = [];
  let session: string | undefined;
  let killed = false;
  try {
    const opts: QueryOptions = {
      cwd: root,
      cliModule: path.resolve("src/cli.ts"),
      model: "local",
      tools: ["Read"],
      includePartialMessages: true,
      canUseTool: async (name, input) => ({
        behavior:
          name.toLowerCase() === "read" && (input.filePath ?? input.file_path) === file
            ? "allow"
            : "deny",
      }),
      onDiagnostic: (e) => {
        if (e.type === "process_spawned" && typeof e.pid === "number") pids.push(e.pid);
      },
      env: {
        WORKSPACE_ROOT: root,
        CCR_USER_CONFIG_DIR: user,
        CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
        NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
        LLM_API_KEY: "local-test",
        LLM_PROVIDER: "custom",
        LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        CCR_AUTO_MEMORY_EXTRACT: "0",
      },
    };
    const turn = async (resume?: string) => {
      const frames: SDKMessage[] = [];
      for await (const frame of query({
        prompt: resume ? "Continue." : "Read the proof and submit the draft.",
        options: { ...opts, resume, signal: AbortSignal.timeout(35000) },
      })) {
        if (frame.type === "system" && frame.subtype === "init") session ??= frame.session_id;
        if (
          !resume &&
          frame.subtype === "model_attempt_activity" &&
          frame.attempt === 3 &&
          frame.event_type === "thinking"
        ) {
          expect(pids).toHaveLength(1);
          killed = true;
          process.kill(pids[0], "SIGKILL");
        }
        frames.push(frame);
      }
      return frames;
    };
    await expect(turn()).rejects.toThrow();
    expect(killed).toBe(true);
    expect(session).toBeTruthy();
    const frames = await turn(session);
    expect(requests).toHaveLength(4);
    expect(requests.slice(2)).toEqual(Array(2).fill({ reason: true, proof: true, draft: true }));
    expect(pids).toHaveLength(2);
    expect(pids[0]).not.toBe(pids[1]);
    expect(frames.find((f) => f.type === "result")).toMatchObject({
      session_id: session,
      is_error: false,
      result: "Reviewed",
    });
    expect(frames.some((f) => f.type === "user" && !f.isReplay)).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}, 90000);

it.each([true, false])("handles a blocked Stop with persistence enabled=%s", async (persist) => {
  const output: string[] = [];
  const saved: Array<{ state: string; review: boolean }> = [];
  const reason = "Inspect saved output";
  const calls = vi.fn<ModelCaller>(async function* () {
    yield { type: "text_delta", delta: "Draft" };
    yield { type: "done", usage: { input_tokens: 1, output_tokens: 1 }, finish_reason: "stop" };
  });
  const previousExit = process.exitCode;
  try {
    await runHeadless({
      args: parseCliArgs([
        "-p",
        "Make a draft",
        "--output-format",
        "stream-json",
        ...(persist ? [] : ["--no-session-persistence"]),
      ]),
      input: Readable.from([]),
      emit: (s) => output.push(s),
      messages: [],
      tools: [],
      callModel: calls,
      config: { provider: "custom", model: "local", apiKey: "unused" },
      context: { workspaceRoot: process.cwd(), sessionId: "review", permissionMode: "default" },
      systemPrompt: "",
      hooks: {
        runPre: async () => ({}),
        runPost: async () => ({}),
        runStop: async (s) => (s.stopHookActive ? {} : { blockingError: reason }),
      },
      save: async (messages: Message[], state) => {
        const review = JSON.stringify(messages).includes(reason);
        saved.push({ state, review });
        if (state === "waiting_for_model" && review) throw new Error("ENOSPC saving review");
      },
    });
    const result = JSON.parse(output.at(-1) ?? "{}");
    if (persist) {
      expect(calls).toHaveBeenCalledTimes(1);
      expect(saved).toContainEqual({ state: "waiting_for_model", review: true });
      expect(result).toMatchObject({
        is_error: true,
        session_save_failed: true,
        errors: [expect.stringContaining("ENOSPC saving review")],
      });
    } else {
      expect(calls).toHaveBeenCalledTimes(2);
      expect(saved).toEqual([]);
      expect(result).toMatchObject({ is_error: false, result: "Draft" });
    }
  } finally {
    process.exitCode = previousExit;
  }
});
