import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { type QueryOptions, query } from "../sdk.js";
import type { Message } from "../types.js";

type WireMessage = {
  role: string;
  content: string | { type: string; text?: string }[];
  tool_call_id?: string;
};

function writeStopSettings(user: string, hook: string): void {
  const command = [process.execPath, hook].map((part) => JSON.stringify(part)).join(" ");
  fs.writeFileSync(
    path.join(user, "settings.json"),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } }),
  );
}

function sourceCliOptions(root: string, user: string, server: http.Server): QueryOptions {
  return {
    cliModule: path.resolve("src/cli.ts"),
    cwd: root,
    includeHookEvents: true,
    env: {
      WORKSPACE_ROOT: root,
      CCR_USER_CONFIG_DIR: user,
      CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
      NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
      LLM_PROVIDER: "custom",
      LLM_MODEL: "fixture",
      LLM_API_KEY: "fixture",
      LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      CCR_AUTO_MEMORY_EXTRACT: "0",
    },
  };
}

it("carries the requested handoff into a Stop continuation that fixes a failed check and reruns it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-stop-handoff-"));
  const user = path.join(root, "user");
  fs.mkdirSync(user);
  const file = path.join(root, "state.txt");
  fs.writeFileSync(file, "stale\n");
  const label = `delivery-${randomUUID()}`;
  const handoff = `Report both check receipts under ${label}.`;
  const prompt = `Run node check.mjs and repair state.txt to ready. ${handoff}`;
  const reason = "Inspect the failing check and finish the repair.";
  const checkId = randomUUID();
  fs.writeFileSync(
    path.join(root, "check.mjs"),
    `import fs from 'node:fs';
const state = fs.readFileSync('state.txt','utf8').trim();
console.log('receipt-${checkId}=' + state);
process.exitCode = state === 'ready' ? 0 : 1;
`,
  );
  const hook = path.join(root, "stop.mjs");
  fs.writeFileSync(
    hook,
    `import fs from 'node:fs';
const {stop_hook_active} = JSON.parse(fs.readFileSync(0,'utf8'));
console.log(JSON.stringify(stop_hook_active ? {} : {decision:'block',reason:${JSON.stringify(reason)}}));
`,
  );
  writeStopSettings(user, hook);

  const call = (id: string, name: string, args: object) => ({
    tool_calls: [
      { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ],
  });
  const check = (id: string) =>
    call(id, "Bash", { command: "node check.mjs", description: "Check the state" });
  let afterBlock: WireMessage[] | undefined;
  let sawFailedExitBeforeReview = false;
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const history: WireMessage[] = JSON.parse(body).messages;
    const result = (id: string) =>
      history.find((m) => m.role === "tool" && m.tool_call_id === id)?.content;
    const latestUser = history.filter((m) => m.role === "user").at(-1);
    const continuation = JSON.stringify(latestUser?.content) ?? "";
    const failed = result("first-check");
    const retested = result("new-check");
    let delta: ReturnType<typeof call> | { content: string };
    if (failed === undefined) delta = check("first-check");
    else if (!continuation.includes(reason)) {
      sawFailedExitBeforeReview = history.some(
        (m) =>
          m.role === "system" &&
          JSON.stringify(m.content).includes("foreground shell command exited with code 1."),
      );
      delta = { content: "The first check has finished." };
    } else {
      afterBlock ??= history;
      if (!continuation.includes(handoff))
        delta = { content: "Missing the original handoff in the continuation." };
      else if (typeof failed !== "string" || !failed.includes(`receipt-${checkId}=stale`))
        delta = { content: "Missing the failing check." };
      else if (result("inspect") === undefined)
        delta = call("inspect", "Read", { file_path: file });
      else if (result("repair") === undefined)
        delta = call("repair", "Edit", {
          file_path: file,
          old_string: "stale",
          new_string: "ready",
        });
      else if (retested === undefined) delta = check("new-check");
      else {
        const receipt = (value: unknown) =>
          typeof value === "string"
            ? value.match(/receipt-[\w-]+=(?:stale|ready)/)?.[0]
            : undefined;
        const requestedLabel = continuation.match(/\bdelivery-[a-f\d-]+/)?.[0];
        delta = { content: [requestedLabel, receipt(failed), receipt(retested)].join("\n") };
      }
    }
    response.setHeader("content-type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const frames = [];
    for await (const frame of query({
      prompt,
      options: {
        ...sourceCliOptions(root, user, server),
        tools: ["Bash", "Read", "Edit"],
        allowedTools: ["Bash", "Edit"],
        maxTurns: 8,
        signal: AbortSignal.timeout(30_000),
      },
    }))
      frames.push(frame);

    expect(afterBlock).toBeDefined();
    expect(
      afterBlock?.some(
        (m) =>
          m.role === "tool" &&
          m.tool_call_id === "first-check" &&
          String(m.content).includes(`receipt-${checkId}=stale`),
      ),
    ).toBe(true);
    expect(
      afterBlock
        ?.slice(0, -1)
        .some((m) => m.role === "user" && JSON.stringify(m.content).includes(prompt)),
    ).toBe(true);
    const continuationMessage = afterBlock?.at(-1);
    expect(continuationMessage?.role).toBe("user");
    expect(continuationMessage?.content).toEqual(
      expect.arrayContaining([
        { type: "text", text: reason },
        expect.objectContaining({ text: expect.stringContaining(prompt) }),
      ]),
    );
    expect(sawFailedExitBeforeReview).toBe(true);
    expect(JSON.stringify(continuationMessage?.content)).toContain("final reporting requirements");
    expect(
      frames.filter((f) => f.subtype === "hook_response" && f.hook_event === "Stop"),
    ).toHaveLength(2);
    expect(frames.filter((f) => f.type === "user")).toMatchObject(
      ["first-check", "inspect", "repair", "new-check"].map((tool_use_id, index) => ({
        message: { content: [{ tool_use_id, is_error: index === 0 }] },
      })),
    );
    expect(frames.filter((f) => f.type === "result")).toEqual([
      expect.objectContaining({
        is_error: false,
        result: `${label}\nreceipt-${checkId}=stale\nreceipt-${checkId}=ready`,
      }),
    ]);
    expect(fs.readFileSync(file, "utf8")).toBe("ready\n");
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 40_000);

it("resumes a pending Stop review with the same hook state and resets after accepting it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-stop-review-resume-"));
  const user = path.join(root, "user");
  fs.mkdirSync(user);
  const reason = `Finish the pending review ${randomUUID()}.`;
  const hook = path.join(root, "stop.mjs");
  const log = path.join(root, "stop-log.jsonl");
  fs.writeFileSync(
    hook,
    `import fs from 'node:fs';
const {session_id, stop_hook_active} = JSON.parse(fs.readFileSync(0,'utf8'));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({session_id, stop_hook_active}) + '\\n');
console.log(JSON.stringify(stop_hook_active ? {} : {decision:'block',reason:${JSON.stringify(reason)}}));
`,
  );
  writeStopSettings(user, hook);

  const histories: WireMessage[][] = [];
  const answers = ["First draft", "Reviewed answer", "New task draft", "New task reviewed"];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    histories.push(JSON.parse(body).messages);
    const delta = { content: answers[histories.length - 1] ?? "Unexpected extra request" };
    response.setHeader("content-type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  const hookInputs = (): { session_id: string; stop_hook_active: boolean }[] =>
    fs
      .readFileSync(log, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
  const savedReviews = (sessionId: string): boolean[] => {
    const file = path.join(root, ".claude", "sessions", `${sessionId}.json`);
    const { messages } = JSON.parse(fs.readFileSync(file, "utf8")) as { messages: Message[] };
    return messages.flatMap((message) =>
      message.role === "user" && message.synthetic && message.stopReviewPending !== undefined
        ? [message.stopReviewPending]
        : [],
    );
  };

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const pids: number[] = [];
    const turn = async (prompt: string, maxTurns: number, resume?: string) => {
      const frames = [];
      for await (const frame of query({
        prompt,
        options: {
          ...sourceCliOptions(root, user, server),
          tools: [],
          maxTurns,
          resume,
          signal: AbortSignal.timeout(20_000),
          onDiagnostic: (event) => {
            if (event.type === "process_spawned" && typeof event.pid === "number")
              pids.push(event.pid);
          },
        },
      }))
        frames.push(frame);
      const results = frames.filter((frame) => frame.type === "result");
      expect(results).toHaveLength(1);
      return {
        result: results[0],
        stop: frames.filter(
          (frame) => frame.subtype === "hook_response" && frame.hook_event === "Stop",
        ),
      };
    };

    const first = await turn("Check the first task and give an answer.", 1);
    expect(first.result).toMatchObject({ subtype: "error_max_turns", is_error: true });
    expect(first.stop).toMatchObject([{ outcome: "blocking" }]);
    const id = first.result.session_id;
    if (typeof id !== "string") throw new Error("First query did not report its session id");
    expect(hookInputs()).toEqual([{ session_id: id, stop_hook_active: false }]);
    expect(savedReviews(id)).toEqual([true]);

    const continuation = "Resume the outstanding review, then complete this same task.";
    const second = await turn(continuation, 1, id);
    expect(histories).toHaveLength(2);
    expect(JSON.stringify(histories[1])).toContain(reason);
    expect(histories[1].at(-1)?.role).toBe("user");
    expect(JSON.stringify(histories[1].at(-1)?.content)).toContain(continuation);
    expect(hookInputs()).toEqual([
      { session_id: id, stop_hook_active: false },
      { session_id: id, stop_hook_active: true },
    ]);
    expect(second.stop).toMatchObject([{ outcome: "success" }]);
    expect(second.result).toMatchObject({ session_id: id, is_error: false, result: answers[1] });
    expect(savedReviews(id)).toEqual([false]);

    const third = await turn("New task: write a fresh answer.", 2, id);
    expect(new Set(pids).size).toBe(3);
    expect(histories).toHaveLength(4);
    expect(hookInputs()).toEqual(
      [false, true, false, true].map((stop_hook_active) => ({ session_id: id, stop_hook_active })),
    );
    expect(third.stop).toMatchObject([{ outcome: "blocking" }, { outcome: "success" }]);
    expect(third.result).toMatchObject({ session_id: id, is_error: false, result: answers[3] });
    expect(savedReviews(id)).toEqual([false, false]);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 55_000);
