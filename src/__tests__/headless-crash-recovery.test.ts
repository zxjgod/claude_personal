import { execFile, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import { expect, it } from "vitest";
import { PersistenceManager } from "../persistence.js";
import { query, type SDKMessage } from "../sdk.js";
import { listRuns } from "../subagent-store.js";
import type { Message } from "../types.js";
import { required } from "./fixtures/required.js";

const execute = promisify(execFile);

it.each([
  { surface: "headless", phase: "before" },
  { surface: "headless", phase: "after" },
  { surface: "repl", phase: "before" },
  { surface: "repl", phase: "after" },
] as const)("stops a $surface batch when a checkpoint fails $phase its first write", async ({
  surface,
  phase,
}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-cli-write-checkpoint-"));
  const persistence = new PersistenceManager(root);
  const sessionId = persistence.generateId();
  await persistence.save(sessionId, [
    { role: "user", content: [{ type: "text", text: "Keep durable records of writes" }] },
  ]);
  const first = path.join(root, "draft.txt");
  const second = path.join(root, "followup.txt");
  const writes = path.join(root, "writes.jsonl");
  const cli = path.resolve("src/cli.ts");
  const entry = path.join(root, "fail-checkpoint.mjs");
  fs.writeFileSync(
    entry,
    `
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import disk from "node:fs/promises";
import path from "node:path";
const rename = disk.rename;
const renameSync = fs.renameSync;
let failed = false;
disk.rename = async (source, target) => {
  if (!failed && path.basename(target) === ${JSON.stringify(`${sessionId}.json`)}) {
    const { messages } = JSON.parse(await disk.readFile(source, "utf8"));
    const outcome = messages?.find((entry) => entry.tool_call_id === "first-write");
    if (outcome && (outcome.outcomeUnknown === true) === ${phase === "before"}) {
      failed = true;
      process.stderr.write("FIXTURE ENOSPC injected\\n");
      throw Object.assign(new Error("ENOSPC: fixture checkpoint write failed"), { code: "ENOSPC" });
    }
  }
  return rename(source, target);
};
fs.renameSync = (source, target) => {
  renameSync(source, target);
  const name = path.basename(target);
  if (name === "draft.txt" || name === "followup.txt")
    fs.appendFileSync(${JSON.stringify(writes)}, JSON.stringify(name) + "\\n");
};
syncBuiltinESMExports();
await import(${JSON.stringify(pathToFileURL(cli).href)});
`,
  );
  const calls = [
    { id: "first-write", name: "Write", input: { file_path: first, content: "approved draft\n" } },
    {
      id: "second-write",
      name: "Write",
      input: { file_path: second, content: "Unexpected write\n" },
    },
  ];
  const requests: Message[][] = [];
  let resumed: Message[] | undefined;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as { messages: Message[] };
    requests.push(messages);
    const prompt = JSON.stringify(messages.filter(({ role }) => role === "user").at(-1)?.content);
    const recovering = prompt.includes("Verify the workspace before any retry");
    if (recovering) resumed ??= messages;
    const check = messages.find(
      (message) => message.role === "tool" && message.tool_call_id === "verify-read",
    );
    const actions =
      requests.length === 1
        ? calls
        : recovering && phase === "after" && !check
          ? [{ id: "verify-read", name: "Read", input: { file_path: first } }]
          : [];
    const verified = phase === "before" || String(check?.content).includes("approved draft");
    const delta = actions.length
      ? {
          tool_calls: actions.map(({ id, name, input }, index) => ({
            index,
            id,
            type: "function",
            function: { name, arguments: JSON.stringify(input) },
          })),
        }
      : {
          content: recovering && verified ? "Recovered the durable history" : "The batch continued",
        };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: actions.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = {
    ...process.env,
    WORKSPACE_ROOT: root,
    CCR_USER_CONFIG_DIR: path.join(root, "user"),
    CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
    CCR_AUTO_MEMORY_EXTRACT: "0",
    LLM_API_KEY: "fixture-unused",
    LLM_PROVIDER: "custom",
    LLM_MODEL: "fixture",
    LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
  };
  const print = ["-p", "--output-format", "stream-json", "--include-partial-messages"];
  const run = (source: string, ...args: string[]) =>
    execute(
      process.execPath,
      [
        "--import",
        pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
        source,
        ...args,
      ],
      { cwd: root, env, windowsHide: true, timeout: 15000 },
    );
  const frames = (output: string) =>
    output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  try {
    const child = run(
      entry,
      ...(surface === "headless" ? [...print, "--input-format", "stream-json"] : ["--no-tui"]),
      "--resume",
      sessionId,
      "--permission-mode",
      "bypassPermissions",
    );
    const lines = [
      "Write the draft and then the followup",
      "Queued input must wait for a new process",
    ];
    const input =
      surface === "headless"
        ? lines.map((content) =>
            JSON.stringify({ type: "user", message: { role: "user", content } }),
          )
        : lines;
    child.child.stdin?.end(`${input.join("\n")}\n`);
    const initial = await child.catch(
      (error: { code?: number; stdout: string; stderr: string }) => {
        if (error.code !== 1) throw error;
        return error;
      },
    );
    const physicalWrites = () =>
      fs.existsSync(writes)
        ? fs
            .readFileSync(writes, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
    expect({
      injected: initial.stderr.includes("FIXTURE ENOSPC injected"),
      writes: physicalWrites(),
    }).toEqual({ injected: true, writes: phase === "before" ? [] : ["draft.txt"] });
    expect(fs.existsSync(second)).toBe(false);
    expect(initial).toMatchObject({ code: 1 });
    if (surface === "headless") {
      const terminal = frames(initial.stdout).filter((frame) => frame.type === "result");
      expect(terminal).toHaveLength(1);
      expect(terminal[0]).toMatchObject({
        session_id: sessionId,
        is_error: true,
        session_save_failed: true,
        errors: [expect.stringContaining("ENOSPC")],
      });
    } else {
      expect(initial.stderr).toContain("Resume the session and verify existing effects");
      expect(initial.stderr).toContain(sessionId);
    }
    expect(requests).toHaveLength(1);

    const checkpoint = await persistence.load(sessionId);
    expect(checkpoint?.messages.filter(({ role }) => role === "tool")).toEqual(
      phase === "before"
        ? []
        : calls.map(({ id }) =>
            expect.objectContaining({ tool_call_id: id, outcomeUnknown: true }),
          ),
    );
    const recovery = await run(
      cli,
      ...print,
      "--resume",
      sessionId,
      "--prompt=Verify the workspace before any retry",
    );
    expect(frames(recovery.stdout).find((frame) => frame.type === "result")).toMatchObject({
      session_id: sessionId,
      is_error: false,
      result: "Recovered the durable history",
    });
    expect(resumed?.filter(({ role }) => role === "tool")).toEqual(
      phase === "before"
        ? []
        : calls.map(({ id }) =>
            expect.objectContaining({
              tool_call_id: id,
              content: expect.stringContaining("outcome is unknown"),
            }),
          ),
    );
    expect(physicalWrites()).toEqual(phase === "before" ? [] : ["draft.txt"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 35000);

it("uses the tool receipt committed during manual compaction in the same SDK process", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-concurrent-compact-"));
  const persistence = new PersistenceManager(root);
  const sessionId = persistence.generateId();
  const receipt = `Write confirmation ${path.basename(root)}`;
  const file = path.join(root, "draft.txt");
  const seed: Message[] = [];
  for (let turn = 0; turn < 12; turn++) {
    seed.push(
      { role: "user", content: [{ type: "text", text: `Previous request ${turn}` }] },
      { role: "assistant", content: `Previous response ${turn}` },
    );
  }
  await persistence.save(sessionId, seed);

  let hookResponse: http.ServerResponse | undefined;
  let releaseHookReceived!: () => void;
  const hookReceived = new Promise<void>((resolve) => {
    releaseHookReceived = resolve;
  });
  const controller = new AbortController();
  let summaryInput: Message[] | undefined;
  let followupInput: Message[] | undefined;
  let writerOutcome: Message | undefined;
  let fixtureError: unknown;
  let writer: Promise<SDKMessage[]> | undefined;
  const server = http.createServer(async (request, response) => {
    try {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      if (request.url === "/after-write") {
        expect(hookResponse).toBeUndefined();
        hookResponse = response;
        releaseHookReceived();
        return;
      }
      const { messages } = JSON.parse(raw) as { messages: Message[] };
      const user = messages.filter(({ role }) => role === "user").at(-1);
      const prompt = JSON.stringify(user?.content);
      const priorResult = messages.find(
        (message) => message.role === "tool" && message.tool_call_id === "live-write",
      );
      const writing = prompt.includes("Write the concurrent draft") && !priorResult;
      let reply = "The draft is complete";
      if (prompt.includes("Summarize the conversation so far")) {
        summaryInput = messages;
        if (!hookResponse) throw new Error("Writer did not reach PostToolUse");
        hookResponse.end(JSON.stringify({ hookSpecificOutput: { additionalContext: receipt } }));
        const writerFrames = await writer;
        expect(writerFrames?.find(({ type }) => type === "result")).toMatchObject({
          is_error: false,
        });
        reply = "The earlier conversation was summarized.";
      } else if (prompt.includes("Use the saved draft receipt")) {
        followupInput = messages;
        reply =
          typeof priorResult?.content === "string" && priorResult.content.includes(receipt)
            ? "Confirmed receipt available"
            : "Confirmed receipt missing";
      } else if (priorResult) {
        writerOutcome = priorResult;
      }
      const delta = writing
        ? {
            tool_calls: [
              {
                index: 0,
                id: "live-write",
                type: "function",
                function: {
                  name: "write",
                  arguments: JSON.stringify({ file_path: file, content: "draft bytes\n" }),
                },
              },
            ],
          }
        : { content: reply };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: writing ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
      );
    } catch (error) {
      fixtureError = error;
      response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = {
    ...process.env,
    WORKSPACE_ROOT: root,
    CCR_USER_CONFIG_DIR: path.join(root, "user"),
    CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
    CCR_AUTO_MEMORY_EXTRACT: "0",
    LLM_API_KEY: "fixture-unused",
    LLM_PROVIDER: "custom",
    LLM_MODEL: "fixture",
    LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
  };
  fs.mkdirSync(env.CCR_USER_CONFIG_DIR);
  fs.writeFileSync(
    path.join(env.CCR_USER_CONFIG_DIR, "settings.json"),
    JSON.stringify({
      hooks: {
        PostToolUse: [
          {
            matcher: "Write",
            hooks: [{ type: "http", url: new URL("/after-write", env.LLM_BASE_URL).href }],
          },
        ],
      },
    }),
  );
  const options = {
    cwd: root,
    cliModule: path.resolve("src/cli.ts"),
    env,
    resume: sessionId,
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(22000)]),
  };
  const collect = async (iterable: AsyncIterable<SDKMessage>) => {
    const results: SDKMessage[] = [];
    for await (const result of iterable) results.push(result);
    return results;
  };
  try {
    writer = collect(
      query({
        prompt: "Write the concurrent draft",
        options: {
          ...options,
          tools: ["Write"],
          canUseTool: async (name, input) =>
            name.toLowerCase() === "write" && (input.filePath ?? input.file_path) === file
              ? { behavior: "allow" }
              : { behavior: "deny" },
        },
      }),
    );
    await Promise.race([
      hookReceived,
      writer.then((frames) => {
        throw new Error(
          `Writer exited before the output hook: ${JSON.stringify({ result: frames.at(-1), writerOutcome })}`,
          {
            cause: fixtureError,
          },
        );
      }),
    ]);
    expect((await persistence.load(sessionId))?.messages).toContainEqual(
      expect.objectContaining({ role: "tool", tool_call_id: "live-write", outputPending: true }),
    );
    async function* readerInputs() {
      yield "/compact";
      yield "Use the saved draft receipt";
    }
    const frames = await collect(
      query({ prompt: readerInputs(), options: { ...options, tools: [] } }),
    );
    expect(fixtureError).toBeUndefined();
    expect(JSON.stringify(summaryInput)).not.toContain(receipt);
    const stored = (await persistence.load(sessionId))?.messages.filter(
      (message) => message.role === "tool" && message.tool_call_id === "live-write",
    );
    expect(stored).toEqual([
      expect.objectContaining({ isError: false, content: expect.stringContaining(receipt) }),
    ]);
    const active = followupInput?.filter(
      (message) => message.role === "tool" && message.tool_call_id === "live-write",
    );
    expect(active).toEqual([
      expect.objectContaining({ content: expect.stringContaining(receipt) }),
    ]);
    expect(frames.find((frame) => frame.subtype === "compact_boundary")).toMatchObject({
      session_id: sessionId,
      compact_metadata: { persisted: true },
    });
    expect(frames.at(-1)).toMatchObject({
      type: "result",
      is_error: false,
      result: "Confirmed receipt available",
    });
    expect(fs.readFileSync(file, "utf8")).toBe("draft bytes\n");
  } finally {
    controller.abort();
    server.closeAllConnections();
    await writer?.catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 35000);

it("reports contended checkpoint writes and resumes from the durable session history", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-headless-save-lock-"));
  const sessionId = "00000000-0000-4000-8000-000000000111";
  const persistence = new PersistenceManager(root);
  const sessionFile = path.join(persistence.directory, `${sessionId}.json`);
  const source = path.join(root, "receipt.txt");
  const originalPrompt = "Inspect the receipt";
  const missingReply = "Receipt inspected without a durable reply";
  const nextPrompt = "Continue from the saved receipt history";
  fs.writeFileSync(source, "Fixture receipt\n");
  await persistence.save(sessionId, [
    { role: "user", content: [{ type: "text", text: "Use the receipt ledger" }] },
    { role: "assistant", content: "I will use the ledger" },
  ]);

  let release: (() => Promise<void>) | undefined;
  let fixtureError: unknown;
  let resumedHistory: Message[] | undefined;
  const server = http.createServer(async (request, response) => {
    try {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const messages: Message[] = JSON.parse(raw).messages;
      const user = messages.filter(({ role }) => role === "user").at(-1);
      const resuming = JSON.stringify(user?.content).includes(nextPrompt);
      if (resuming) resumedHistory = messages;
      const readReceipt = !resuming && !messages.some(({ role }) => role === "tool");
      // Hold the lock from just after the initial prompt save until the first CLI exits.
      if (readReceipt) release = await lockfile.lock(sessionFile, { stale: 10000 });
      const delta = readReceipt
        ? {
            tool_calls: [
              {
                index: 0,
                id: "receipt-read",
                type: "function",
                function: { name: "Read", arguments: JSON.stringify({ file_path: source }) },
              },
            ],
          }
        : { content: resuming ? "Continued the saved session" : missingReply };
      response.setHeader("Content-Type", "text/event-stream");
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: readReceipt ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
      );
    } catch (error) {
      fixtureError = error;
      response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const run = (prompt: string, ...flags: string[]) =>
    execute(
      process.execPath,
      [
        "--import",
        pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
        path.resolve("src/cli.ts"),
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "-p",
        prompt,
        ...flags,
      ],
      {
        cwd: root,
        windowsHide: true,
        timeout: 15000,
        env: {
          ...process.env,
          WORKSPACE_ROOT: root,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
          LLM_API_KEY: "fixture-unused",
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        },
      },
    );
  const frames = (output: string) =>
    output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  try {
    const contended = frames((await run(originalPrompt, "--resume", sessionId)).stdout);
    expect(fixtureError).toBeUndefined();
    expect(release).toBeDefined();
    expect(contended.find(({ type }) => type === "result")).toMatchObject({
      session_id: sessionId,
      is_error: false,
      result: missingReply,
      session_save_failed: true,
    });
    const checkpoints = contended
      .filter(({ subtype }) => subtype === "tool_batch_progress")
      .map(({ tool_batch }) => tool_batch);
    const completed = checkpoints.find(({ phase }) => phase === "finished");
    expect(completed?.checkpoint_count).toBeGreaterThan(0);
    expect(completed?.checkpoint_failures).toBe(completed?.checkpoint_count);

    await release?.();
    release = undefined;
    const resumed = frames((await run(nextPrompt, "--resume", sessionId)).stdout);
    expect(fixtureError).toBeUndefined();
    const result = resumed.find(({ type }) => type === "result");
    expect(result).toMatchObject({
      session_id: sessionId,
      is_error: false,
      result: "Continued the saved session",
    });
    expect(result).not.toHaveProperty("session_save_failed");
    const history = JSON.stringify(resumedHistory);
    expect(history).toContain(originalPrompt);
    expect(history).toContain(nextPrompt);
    expect(history).not.toContain("receipt-read");
    expect(history).not.toContain(missingReply);
  } finally {
    await release?.();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 35000);

it.each([
  "completed",
  "in progress",
  "being saved",
  "waiting for PostToolUse",
  "in progress, with later context compaction",
])("recovers a tool batch that was %s when the CLI was killed", async (boundary) => {
  const compacts = boundary === "in progress, with later context compaction";
  const partialBatch = boundary === "in progress" || compacts;
  const interruptedSave = boundary === "being saved";
  const waitingPost = boundary === "waiting for PostToolUse";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-headless-crash-"));
  const amountPath = path.join(root, "amount.mjs");
  const original = "value => value";
  const draft = "value => Math.round(value * 100)";
  const revised = "value => Math.trunc(value * 100)";
  const userNote = "// User's existing receipt note\n";
  const reference = "DRAFT_CRASH: round cents and preserve the existing receipt note";
  const imageData =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jK84AAAAASUVORK5CYII=";
  const referenceImage = `data:image/png;base64,${imageData}`;
  fs.writeFileSync(amountPath, `${userNote}export const cents = ${original};\n`);
  let reachedBatch!: () => void;
  const completedBatch = new Promise<void>((resolve) => {
    reachedBatch = resolve;
  });
  let resumedHistory: Message[] | undefined;
  let summaryCalls = 0;
  const summaryInputs: Message[][] = [];
  const firstSection = "Prior section preserves the original currency requirements.";
  const finalSummary = "Earlier source inspection complete.";
  let postHookCalls = 0;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    if (request.url === "/post-edit") {
      if (++postHookCalls === 1) reachedBatch();
      else response.end("{}");
      return;
    }
    const messages: Message[] = JSON.parse(raw).messages;
    let userIndex = messages.length - 1;
    while (userIndex >= 0 && messages[userIndex].role !== "user") userIndex--;
    const userText = JSON.stringify(messages[userIndex]?.content) ?? "";
    const resuming = userText.includes("CHANGE_REQUIREMENT");
    const summarizing = userText.includes("Summarize the conversation so far");
    if (summarizing) {
      summaryCalls++;
      summaryInputs.push(messages);
    }
    if (compacts && ((resuming && summaryCalls === 0) || (summarizing && summaryCalls === 1))) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
      return;
    }
    const results = messages.slice(userIndex + 1).filter((message) => message.role === "tool");
    if (!resuming && results.some((message) => message.tool_call_id === "draft-edit")) {
      if (!interruptedSave && !waitingPost) reachedBatch();
      return; // Leave the next model turn in flight until the host is killed.
    }
    if (resuming && !resumedHistory) resumedHistory = messages;
    const hasReference =
      !compacts ||
      !resuming ||
      messages.some((entry) => {
        const content = JSON.stringify(entry.content);
        return (
          entry.role === "user" && content.includes(reference) && content.includes(referenceImage)
        );
      });
    const action =
      !summarizing && results.length === 0
        ? {
            id: resuming ? "resumed-read" : "draft-read",
            name: "read",
            input: { file_path: amountPath },
          }
        : !summarizing && hasReference && results.length === 1
          ? {
              id: resuming ? "revised-edit" : "draft-edit",
              name: "edit",
              input: {
                file_path: amountPath,
                old_string: resuming ? draft : original,
                new_string: resuming ? revised : draft,
              },
            }
          : undefined;
    const delta = action
      ? {
          tool_calls: [
            {
              index: 0,
              id: action.id,
              type: "function",
              function: { name: action.name, arguments: JSON.stringify(action.input) },
            },
            ...(partialBatch && action.id === "draft-edit"
              ? [
                  {
                    index: 1,
                    id: "pending-command",
                    type: "function",
                    function: {
                      name: "bash",
                      arguments: JSON.stringify({
                        command: `node -e "require('node:fs').writeFileSync('unexpected-replay.txt','replayed')"`,
                        description: "Verify draft",
                      }),
                    },
                  },
                ]
              : []),
          ],
        }
      : {
          content: summarizing
            ? summaryCalls === 2
              ? firstSection
              : finalSummary
            : hasReference
              ? "Updated the cents rule"
              : "Original reference missing",
        };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: action ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = {
    ...process.env,
    WORKSPACE_ROOT: root,
    CCR_USER_CONFIG_DIR: path.join(root, "user"),
    CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
    CCR_AUTO_MEMORY_EXTRACT: "0",
    LLM_API_KEY: "fixture-unused",
    LLM_PROVIDER: "custom",
    LLM_MODEL: "fixture",
    LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
  };
  if (waitingPost) {
    fs.mkdirSync(env.CCR_USER_CONFIG_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(env.CCR_USER_CONFIG_DIR, "settings.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [
            {
              matcher: "Edit",
              hooks: [{ type: "http", url: new URL("/post-edit", env.LLM_BASE_URL).href }],
            },
          ],
        },
      }),
    );
  }
  const argv = [
    "--import",
    pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
    path.resolve("src/cli.ts"),
    "--output-format",
    "stream-json",
    "--permission-mode",
    "acceptEdits",
  ];
  const crashArgs = [...argv];
  if (interruptedSave) {
    const entry = path.join(root, "pause-before-rename.mjs");
    fs.writeFileSync(
      entry,
      `import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs/promises';
const rename = fs.rename;
fs.rename = async (source, target) => {
  if (target.endsWith('.json') && /[\\\\/]sessions[\\\\/]/.test(target)) {
    const snapshot = JSON.parse(await fs.readFile(source, 'utf8'));
    if (snapshot.messages?.some(message => message.tool_call_id === 'draft-edit' && message.content.includes('amount.mjs'))) {
      process.stderr.write('SNAPSHOT_READY_TO_RENAME ' + source + '\\n');
      await new Promise(() => {});
    }
  }
  return rename(source, target);
};
syncBuiltinESMExports();
await import(${JSON.stringify(pathToFileURL(path.resolve("src/cli.ts")).href)});
`,
    );
    crashArgs[2] = entry;
  }
  const child = spawn(
    process.execPath,
    [
      ...crashArgs,
      "-p",
      ...(compacts ? [] : ["DRAFT_CRASH: round cents"]),
      ...(partialBatch
        ? ["--input-format", "stream-json", "--permission-prompt-tool", "stdio"]
        : []),
    ],
    {
      cwd: root,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
    if (interruptedSave && stderr.includes("SNAPSHOT_READY_TO_RENAME")) reachedBatch();
  });
  const lines = readline.createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const frame = JSON.parse(line);
    if (partialBatch && frame.type === "control_request" && frame.request?.tool_name === "bash")
      reachedBatch();
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
      child.once("error", reject);
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (compacts)
      child.stdin.write(
        `${JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "text", text: reference },
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: imageData },
              },
            ],
          },
        })}\n`,
      );
    await Promise.race([
      completedBatch,
      closed.then(() => {
        throw new Error(`CLI stopped before the batch: ${stderr}`);
      }),
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Batch not reached: ${stderr}`)), 20000);
      }),
    ]);
    expect(fs.readFileSync(amountPath, "utf8")).toBe(`${userNote}export const cents = ${draft};\n`);
    expect(child.kill("SIGKILL")).toBe(true);
    expect((await closed).signal).toBe("SIGKILL");
    const frames = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const sessionId = frames.find(
      (frame) => frame.type === "system" && frame.subtype === "init",
    )?.session_id;
    expect(sessionId).toMatch(/^[\w-]+$/);
    expect(frames.some((frame) => frame.type === "result")).toBe(false);
    const saved = JSON.parse(
      fs.readFileSync(path.join(root, ".claude", "sessions", `${sessionId}.json`), "utf8"),
    );
    expect(saved.taskState, stderr).toBe(
      boundary === "completed" ? "waiting_for_model" : "waiting_for_tool",
    );
    const expectedResults = [
      expect.objectContaining({
        role: "tool",
        tool_call_id: "draft-edit",
        content: expect.stringContaining(
          waitingPost
            ? "completed successfully before its output"
            : interruptedSave
              ? "outcome is unknown"
              : "amount.mjs",
        ),
      }),
    ];
    if (partialBatch)
      expectedResults.push(
        expect.objectContaining({
          role: "tool",
          tool_call_id: "pending-command",
          content: expect.stringContaining("outcome is unknown"),
        }),
      );
    expect(saved.messages.slice(-expectedResults.length)).toEqual(expectedResults);
    if (waitingPost) {
      expect(postHookCalls).toBe(1);
      expect(saved.messages.at(-1)).toMatchObject({ outputPending: true });
      expect(saved.messages.at(-1).content).not.toContain("amount.mjs");
    }
    if (interruptedSave) {
      const pending = stderr.match(/^SNAPSHOT_READY_TO_RENAME (.+)$/m)?.[1];
      if (!pending) throw new Error("Missing temporary snapshot path");
      expect(path.dirname(pending)).toBe(path.join(root, ".claude", "sessions"));
      const pendingSnapshot = JSON.parse(fs.readFileSync(pending, "utf8"));
      expect(pendingSnapshot.messages.at(-1)).toMatchObject({
        tool_call_id: "draft-edit",
        content: expect.stringContaining("amount.mjs"),
      });
    }
    if (compacts) {
      const laterNotes: Message[] = Array.from({ length: 25 }, (_, index) => ({
        role: "assistant",
        content: `Inspected module ${index} while keeping the draft unchanged.`,
      }));
      for (const [index, text] of [
        [0, "Summarize the module layout"],
        [9, "List the changed exports"],
        [17, "Confirm the formatter settings"],
      ] as const) {
        laterNotes.splice(index, 0, { role: "user", content: [{ type: "text", text }] });
      }
      await new PersistenceManager(root).save(sessionId, [...saved.messages, ...laterNotes]);
    }

    const output = await execute(
      process.execPath,
      [...argv, "-p", "CHANGE_REQUIREMENT: truncate cents now", "--resume", sessionId],
      { cwd: root, env, windowsHide: true, timeout: 20000 },
    );
    const result = output.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((frame) => frame.type === "result");
    expect(result).toMatchObject({ session_id: sessionId, is_error: false });
    if (interruptedSave) {
      expect(output.stderr).not.toContain("session save failed");
      expect(result).not.toHaveProperty("session_save_failed");
    }
    expect(resumedHistory?.filter((entry) => entry.role === "tool")).toEqual(
      expect.arrayContaining(expectedResults),
    );
    if (waitingPost) {
      expect(postHookCalls).toBe(2);
      const savedAfterResume = await new PersistenceManager(root).load(sessionId);
      const revisedResult = savedAfterResume?.messages.find(
        (message) => message.role === "tool" && message.tool_call_id === "revised-edit",
      );
      expect(revisedResult).toMatchObject({ content: expect.stringContaining("amount.mjs") });
      expect(revisedResult).not.toHaveProperty("outputPending");
    }
    expect(fs.existsSync(path.join(root, "unexpected-replay.txt"))).toBe(false);
    if (compacts) {
      expect(summaryCalls).toBe(3);
      expect(
        summaryInputs.slice(1).every((messages) => messages.length < summaryInputs[0].length),
      ).toBe(true);
      expect(JSON.stringify(summaryInputs[2])).toContain(firstSection);
      expect(JSON.stringify(resumedHistory)).toContain(finalSummary);
      for (const messages of summaryInputs.slice(1)) {
        const ids = new Set<string>();
        for (const message of messages) {
          if (message.role === "assistant")
            for (const call of message.tool_calls ?? []) ids.add(call.id);
          if (message.role === "tool") expect(ids.delete(message.tool_call_id)).toBe(true);
        }
        expect(ids.size).toBe(0);
      }
      const originalRequest =
        resumedHistory?.findIndex(
          (entry) => entry.role === "user" && JSON.stringify(entry.content).includes(reference),
        ) ?? -1;
      expect(originalRequest).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(resumedHistory?.[originalRequest])).toContain(referenceImage);
      expect(JSON.stringify(resumedHistory)).not.toContain("Inspected module 0");
      const confirmedEdit =
        resumedHistory?.findIndex(
          (entry) => entry.role === "tool" && entry.tool_call_id === "draft-edit",
        ) ?? -1;
      expect(confirmedEdit).toBeGreaterThan(0);
      expect(originalRequest).toBeLessThan(confirmedEdit);
      expect(resumedHistory?.[confirmedEdit - 1]).toMatchObject({
        role: "assistant",
        tool_calls: [{ id: "draft-edit" }, { id: "pending-command" }],
      });
      expect(resumedHistory?.[confirmedEdit + 1]).toMatchObject({
        role: "tool",
        tool_call_id: "pending-command",
        content: expect.stringContaining("outcome is unknown"),
      });
      const persisted = await new PersistenceManager(root).load(sessionId);
      expect(persisted?.messages).toContainEqual(
        expect.objectContaining({
          role: "user",
          content: [
            { type: "text", text: reference },
            { type: "image", source: { type: "base64", media_type: "image/png", data: imageData } },
          ],
        }),
      );
      expect(
        persisted?.messages.filter(
          (entry) => entry.role === "tool" && entry.tool_call_id === "pending-command",
        ),
      ).toEqual([expect.objectContaining({ outcomeUnknown: true })]);
    }
    expect(fs.readFileSync(amountPath, "utf8")).toBe(
      `${userNote}export const cents = ${revised};\n`,
    );
    await execute(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import assert from 'node:assert/strict'; import { cents } from './amount.mjs'; assert.equal(cents(1.239), 123); assert.equal(cents(-1.239), -123);",
      ],
      { cwd: root, windowsHide: true, timeout: 5000 },
    );
  } finally {
    clearTimeout(timer);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed.catch(() => {});
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 50000);

it.each([
  { scenario: "after a hard stop", compact: false, interrupt: false },
  { scenario: "after a hard stop and manual compaction", compact: true, interrupt: false },
  {
    scenario: "after interrupting the Agent output hook and compacting",
    compact: true,
    interrupt: true,
  },
])("recovers original worktree agents $scenario", async ({ compact, interrupt }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-parallel-agent-recovery-"));
  type Role = "parser" | "renderer";
  const roles: Role[] = compact ? ["parser"] : ["parser", "renderer"];
  const source = (role: Role) => `src/${role}.mjs`;
  const contents = (value: string) => `export const mode = ${JSON.stringify(value)};\n`;
  const base = contents("baseline");
  const correctedMode = `corrected-${path.basename(root).slice(-6)}`;
  const correction = `START_PARALLEL: Correction. Publish mode ${correctedMode} after checking the draft.`;
  const receipt = `// Draft receipt ${path.basename(root).slice(-6)} written once`;
  const draftText = (role: Role) => (compact ? `${base}${receipt}\n` : contents(`${role}-draft`));
  const summary = "Earlier work was interrupted. Continue from the surviving records.";
  fs.mkdirSync(path.join(root, "src"));
  for (const role of roles) fs.writeFileSync(path.join(root, source(role)), base);
  const agents = path.join(root, ".claude", "agents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(
    path.join(agents, "revision-worker.md"),
    "---\nname: revision-worker\ndescription: Revise an isolated source file\ntools: Read, Edit\nomitClaudeMd: true\n---\nEdit only the assigned file.\n",
  );
  const git = (...args: string[]) =>
    execute("git", args, { cwd: root, windowsHide: true, timeout: 10000 });
  await git("init", "--quiet", "--template=");
  await git("config", "core.autocrlf", "false");
  await git("config", "core.hooksPath", path.join(root, ".git", "no-hooks"));
  await git("add", "src", ".claude/agents");
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
    "--no-gpg-sign",
    "-m",
    "seed",
  );

  const staged = new Set<Role>();
  let allDraftsStaged!: () => void;
  const draftsStaged = new Promise<void>((resolve) => {
    allDraftsStaged = resolve;
  });
  const markStaged = (role: Role) => {
    staged.add(role);
    if (staged.size === roles.length) allDraftsStaged();
  };
  const providerStages = new Map<string, number>();
  const observeStage = (stage: string) => {
    providerStages.set(stage, (providerStages.get(stage) ?? 0) + 1);
  };
  const parentToolResults = new Map<string, string>();
  const workerHistories = new Map<Role, Message[]>();
  let draftHookCalls = 0;
  let summaryInput: Message[] | undefined;
  let verifiedDraft: string | undefined;
  let parentHistory: Message[] | undefined;
  let forkHistory: Message[] | undefined;
  const call = (id: string, name: string, input: object) => ({
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(input) },
  });
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    if (request.url === "/hold-draft-output") {
      const hook = JSON.parse(raw);
      const matchedReceipt = interrupt
        ? hook.tool_input?.prompt === "DRAFT_parser"
        : hook.tool_input?.new_string?.includes(receipt);
      observeStage(matchedReceipt ? "hook:receipt" : "hook:other");
      if (matchedReceipt && ++draftHookCalls === 1) {
        response.on("close", () => {
          if (!response.writableEnded) observeStage("hook:cancelled");
        });
        markStaged("parser");
        return; // The tool returned, but the output hook has not completed.
      }
      response.end("{}");
      return;
    }
    observeStage("provider:request");
    const messages: Message[] = JSON.parse(raw).messages;
    let userIndex = messages.length - 1;
    while (userIndex >= 0 && messages[userIndex].role !== "user") userIndex--;
    const user = JSON.stringify(messages[userIndex]?.content) ?? "";
    const results = messages.slice(userIndex + 1).filter((message) => message.role === "tool");
    let calls: ReturnType<typeof call>[] = [];
    let report = "recovery complete";
    if (user.includes("Summarize the conversation so far")) {
      observeStage("summary");
      summaryInput = messages;
      report = summary;
    } else if (user.includes("RECOVERY_SPACER_")) {
      observeStage("spacer");
      report = "Spacer acknowledged";
    } else if (user.includes("START_PARALLEL")) {
      observeStage("parent:draft");
      for (const { tool_call_id: id, content } of results) {
        if (id && !parentToolResults.has(id) && roles.some((role) => id === `parent-${role}`)) {
          parentToolResults.set(id, (JSON.stringify(content) ?? "").slice(0, 1200));
        }
      }
      calls = roles.map((role) =>
        call(`parent-${role}`, "Agent", {
          isolation: "worktree",
          subagent_type: "revision-worker",
          prompt: `DRAFT_${role}`,
        }),
      );
    } else if (user.includes("CHECK_FORK")) {
      forkHistory = messages;
      report = "fork inspected";
    } else if (user.includes("RECOVER_PARENT") && !results.length) {
      parentHistory = messages;
      const retainedMode = messages
        .filter((message) => message.role === "user")
        .map((message) => JSON.stringify(message.content))
        .join("\n")
        .match(/Correction\. Publish mode ([\w-]+)/)?.[1];
      calls = roles.flatMap((role) => {
        const partial = messages.find(
          (message) => message.role === "tool" && message.tool_call_id === `parent-${role}`,
        );
        const id =
          typeof partial?.content === "string"
            ? partial.content.match(/resume:\s*"(revision-worker-[\w.-]+)"/)?.[1]
            : undefined;
        return id && (!compact || retainedMode)
          ? [
              call(`recover-${role}`, "Agent", {
                resume: id,
                prompt: `VERIFY_${role}${compact ? `: Publish mode ${retainedMode}` : ""}`,
              }),
            ]
          : [];
      });
      if (calls.length !== roles.length) report = "worker identity or user correction missing";
    } else {
      const role = roles.find(
        (entry) => user.includes(`DRAFT_${entry}`) || user.includes(`VERIFY_${entry}`),
      );
      if (role) {
        const verifying = user.includes(`VERIFY_${role}`);
        const stage = verifying ? `verify-${role}` : `draft-${role}`;
        observeStage(`${stage}:${Math.min(results.length, 3)}-results`);
        if (verifying && !results.length) workerHistories.set(role, messages);
        if (!results.length) calls = [call(`${stage}-read`, "read", { file_path: source(role) })];
        if (results.length === 1) {
          if (verifying && compact) {
            verifiedDraft = results[0].content;
            const mode = user.match(/Publish mode ([\w-]+)/)?.[1];
            if (mode && verifiedDraft?.includes(receipt))
              calls = [
                call(`${stage}-edit`, "edit", {
                  file_path: source(role),
                  old_string: base.trimEnd(),
                  new_string: contents(mode).trimEnd(),
                }),
              ];
            else report = "could not verify the existing draft";
          } else
            calls = [
              call(`${stage}-edit`, "edit", {
                file_path: source(role),
                old_string: verifying ? contents(`${role}-draft`).trimEnd() : base.trimEnd(),
                new_string: verifying
                  ? contents(`${role}-verified`).trimEnd()
                  : draftText(role).trimEnd(),
              }),
            ];
        }
        if (!verifying && !compact && results.length === 2) {
          markStaged(role);
          return; // Both workers remain active until the CLI is killed.
        }
        if (results.length === 2) report = `${role} verified`;
      }
    }
    const delta = calls.length
      ? { tool_calls: calls.map((toolCall, index) => ({ ...toolCall, index })) }
      : { content: report };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = {
    ...process.env,
    WORKSPACE_ROOT: root,
    CCR_USER_CONFIG_DIR: path.join(root, "user"),
    CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
    CCR_AUTO_MEMORY_EXTRACT: "0",
    LLM_API_KEY: "fixture-unused",
    LLM_PROVIDER: "custom",
    LLM_MODEL: "fixture",
    LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
  };
  if (compact) {
    fs.mkdirSync(env.CCR_USER_CONFIG_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(env.CCR_USER_CONFIG_DIR, "settings.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [
            {
              matcher: interrupt ? "Agent" : "Edit",
              hooks: [{ type: "http", url: new URL("/hold-draft-output", env.LLM_BASE_URL).href }],
            },
          ],
        },
      }),
    );
  }
  const argv = [
    "--import",
    pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
    path.resolve("src/cli.ts"),
    "--output-format",
    "stream-json",
    "--permission-mode",
    "bypassPermissions",
    "-p",
  ];
  const child = spawn(
    process.execPath,
    [
      ...argv,
      ...(interrupt
        ? ["--input-format", "stream-json"]
        : [compact ? correction : "START_PARALLEL"]),
    ],
    { cwd: root, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  const closed = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    child.once("close", (_code, signal) => resolve(signal));
    child.once("error", reject);
  });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (data) => {
    stderr += String(data);
  });
  child.stdout.on("data", (data) => {
    stdout += String(data);
  });
  let reportTerminal!: (frame: SDKMessage) => void;
  const terminal = new Promise<SDKMessage>((resolve) => {
    reportTerminal = resolve;
  });
  readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    try {
      const frame = JSON.parse(line);
      if (frame.type === "result") reportTerminal(frame);
    } catch {
      // A non-JSON line remains visible in the captured stdout tail.
    }
  });
  const draftFailure = (reason: string) =>
    new Error(
      `${reason} before the drafts were staged\n${JSON.stringify({
        expected: roles,
        staged: [...staged],
        providerStages: Object.fromEntries(providerStages),
        parentToolResults: Object.fromEntries(parentToolResults),
        child: { pid: child.pid, code: child.exitCode, signal: child.signalCode },
        stdoutTail: stdout.slice(-5000),
        stderrTail: stderr.slice(-3000),
      })}`,
    );
  const frames = (text: string) =>
    text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const run = (prompt: string, ...options: string[]) =>
    execute(process.execPath, [...argv, prompt, ...options], {
      cwd: root,
      env,
      windowsHide: true,
      timeout: 25000,
    });
  try {
    if (interrupt)
      child.stdin.write(
        `${JSON.stringify({ type: "user", message: { role: "user", content: correction } })}\n`,
      );
    let draftTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        draftsStaged,
        terminal.then((frame) => {
          throw draftFailure(`CLI emitted ${frame.subtype ?? "a result"}`);
        }),
        closed.then(() => {
          throw draftFailure("CLI exited");
        }),
        new Promise<never>((_resolve, reject) => {
          draftTimer = setTimeout(() => reject(draftFailure("Timed out after 18000ms")), 18000);
        }),
      ]);
    } finally {
      clearTimeout(draftTimer);
    }
    expect([...staged].sort()).toEqual([...roles]);
    if (interrupt) {
      child.stdin.write(
        `${JSON.stringify({
          type: "control_request",
          request_id: "interrupt-draft",
          request: { subtype: "interrupt" },
        })}\n`,
      );
      await expect.poll(() => stdout.includes('"type":"result"'), { timeout: 8000 }).toBe(true);
      expect(await terminal).toMatchObject({ is_error: true });
      await expect.poll(() => providerStages.get("hook:cancelled"), { timeout: 5000 }).toBe(1);
      child.stdin.end();
      expect(await closed).toBeNull();
      expect(frames(stdout)).toContainEqual(
        expect.objectContaining({
          type: "control_response",
          response: expect.objectContaining({ request_id: "interrupt-draft", subtype: "success" }),
        }),
      );
    } else {
      expect(child.kill("SIGKILL")).toBe(true);
      expect(await closed).toBe("SIGKILL");
      expect(frames(stdout).some((frame) => frame.type === "result")).toBe(false);
    }
    const sessionId: string = frames(stdout).find(
      (frame) => frame.type === "system" && frame.subtype === "init",
    ).session_id;
    const interrupted = listRuns(root, sessionId);
    expect(interrupted).toHaveLength(roles.length);
    const persistence = new PersistenceManager(root);
    const snapshot = await persistence.load(sessionId);
    for (const role of roles) {
      const record = required(interrupted.find(({ prompt }) => prompt === `DRAFT_${role}`));
      expect(record.status).toBe(interrupt ? "completed" : "interrupted");
      expect(snapshot?.messages).toContainEqual(
        expect.objectContaining({
          role: "tool",
          tool_call_id: `parent-${role}`,
          ...(interrupt
            ? { outputPending: true, content: expect.stringContaining("Inspect existing effects") }
            : { outcomeUnknown: true }),
          toolInvocationId: record.toolInvocationIds?.[0],
        }),
      );
      expect(record.messages).toContainEqual(
        expect.objectContaining({
          role: "tool",
          tool_call_id: `draft-${role}-edit`,
          ...(compact &&
            !interrupt && {
              outputPending: true,
              content: expect.stringContaining("completed successfully before its output"),
            }),
        }),
      );
      expect(fs.readFileSync(path.join(required(record.worktree).path, source(role)), "utf8")).toBe(
        draftText(role),
      );
    }

    let compactPid: number | undefined;
    if (compact) {
      async function* inputs() {
        for (let index = 0; index < 12; index++) yield `RECOVERY_SPACER_${index}`;
        yield "/compact";
      }
      const compactFrames: SDKMessage[] = [];
      for await (const frame of query({
        prompt: inputs(),
        options: {
          cwd: root,
          cliModule: path.resolve("src/cli.ts"),
          resume: sessionId,
          tools: [],
          env: { ...env, NODE_OPTIONS: `--import=${argv[1]}` },
          signal: AbortSignal.timeout(25000),
          onDiagnostic: (event) => {
            if (event.type === "process_spawned" && typeof event.pid === "number")
              compactPid = event.pid;
          },
        },
      })) {
        compactFrames.push(frame);
      }
      expect(compactPid).toBeDefined();
      expect(compactPid).not.toBe(child.pid);
      const compactResults = compactFrames.filter((frame) => frame.type === "result");
      expect(compactResults).toHaveLength(13);
      expect(
        compactResults.every((frame) => frame.session_id === sessionId && frame.is_error === false),
      ).toBe(true);
      expect(compactFrames.at(-2)).toMatchObject({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "manual", persisted: true },
      });
      expect(compactFrames.at(-1)).toMatchObject({ type: "result", is_error: false });
      expect(summaryInput).toContainEqual(
        expect.objectContaining({ role: "tool", tool_call_id: "parent-parser" }),
      );
      expect(JSON.stringify(summaryInput)).toContain(correction);
      expect(summary).not.toContain(correctedMode);
      expect(summary).not.toContain(interrupted[0].agentId);
      const persisted = await persistence.load(sessionId);
      expect(persisted?.messages[0]).toMatchObject({
        role: "system",
        content: expect.stringContaining(summary),
      });
      expect(persisted?.messages.length).toBeLessThan((snapshot?.messages.length ?? 0) + 24);
    } else {
      await run("CHECK_FORK", "--resume", sessionId, "--fork-session");
      expect(forkHistory).toBeDefined();
      for (const record of interrupted)
        expect(JSON.stringify(forkHistory)).not.toContain(record.agentId);
    }

    const resumeProcess = run(
      "RECOVER_PARENT: continue and verify the draft work",
      "--resume",
      sessionId,
    );
    const resumed = await resumeProcess;
    if (compact) {
      expect(resumeProcess.child.pid).toBeDefined();
      expect(resumeProcess.child.pid).not.toBe(child.pid);
      expect(resumeProcess.child.pid).not.toBe(compactPid);
      expect(JSON.stringify(parentHistory)).toContain(correction);
      expect(JSON.stringify(parentHistory)).toContain(summary);
      expect(verifiedDraft).toContain(receipt);
      expect(draftHookCalls).toBe(1);
    }
    expect(frames(resumed.stdout).find((frame) => frame.type === "result")).toMatchObject({
      session_id: sessionId,
      is_error: false,
    });
    const completed = listRuns(root, sessionId);
    expect(completed).toHaveLength(roles.length);
    for (const role of roles) {
      const original = required(interrupted.find(({ prompt }) => prompt === `DRAFT_${role}`));
      const record = required(completed.find(({ agentId }) => agentId === original.agentId));
      expect(parentHistory).toContainEqual(
        expect.objectContaining({
          role: "tool",
          tool_call_id: `parent-${role}`,
          content: expect.stringContaining(`resume: "${original.agentId}"`),
        }),
      );
      expect(parentHistory).toContainEqual(
        expect.objectContaining({
          role: "tool",
          tool_call_id: `parent-${role}`,
          content: expect.stringContaining(
            interrupt ? "Inspect existing effects" : "outcome is unknown",
          ),
        }),
      );
      expect(workerHistories.get(role)).toContainEqual(
        expect.objectContaining({
          role: "tool",
          tool_call_id: `draft-${role}-edit`,
          ...(compact && {
            content: expect.stringContaining(interrupt ? source(role) : "Inspect existing effects"),
          }),
        }),
      );
      expect(record).toMatchObject({ status: "completed", worktree: original.worktree });
      expect(fs.readFileSync(path.join(required(record.worktree).path, source(role)), "utf8")).toBe(
        compact ? `${contents(correctedMode)}${receipt}\n` : contents(`${role}-verified`),
      );
      expect(fs.readFileSync(path.join(root, source(role)), "utf8")).toBe(base);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    server.closeAllConnections();
    await closed.catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60000);

it("continues a Workflow under a new query budget after the host is killed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-parent-recovery-"));
  const effects = path.join(root, "workflow-effects.txt");
  fs.writeFileSync(
    path.join(root, "record-effect.cjs"),
    "require('node:fs').appendFileSync('workflow-effects.txt', 'verification ran\\n');\n",
  );
  const plan = JSON.stringify({
    steps: [{ agent: "WORKFLOW_BASELINE", label: "baseline" }, { agent: "WORKFLOW_VERIFY" }],
  });
  const call = (id: string, name: string, input: object) => ({
    index: 0,
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(input) },
  });
  let verificationWaiting = false;
  let workerRequests = 0;
  let recoveredCall: string | undefined;
  let forkCall: string | undefined;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const messages: Message[] = JSON.parse(raw).messages;
    let userIndex = messages.length - 1;
    while (userIndex >= 0 && messages[userIndex].role !== "user") userIndex--;
    const user = JSON.stringify(messages[userIndex]?.content) ?? "";
    const results = messages.slice(userIndex + 1).filter((message) => message.role === "tool");
    const original = messages.find(
      (message) => message.role === "tool" && message.tool_call_id === "start-workflow",
    )?.content;
    let action: ReturnType<typeof call> | undefined;
    let report = "workflow checkpoint unavailable";
    if (user.includes("WORKFLOW_BASELINE")) {
      workerRequests++;
      report = "saved baseline worker report";
    } else if (user.includes("WORKFLOW_VERIFY")) {
      workerRequests++;
      if (results.length) {
        verificationWaiting = true;
        return;
      }
      action = call("record-verification", "Bash", {
        command: "node record-effect.cjs",
        description: "Record the workflow verification",
      });
    } else if (user.includes("START_WORKFLOW")) {
      action = call("start-workflow", "Workflow", { plan });
    } else if (user.includes("FORK_WORKFLOW")) {
      forkCall = typeof original === "string" ? original : undefined;
      report = "fork inspected";
    } else if (user.includes("RECOVER_WORKFLOW")) {
      recoveredCall = typeof original === "string" ? original : undefined;
      const inspected = results.find(({ tool_call_id }) => tool_call_id === "inspect-verification");
      const resumed = results.find(({ tool_call_id }) => tool_call_id === "recover-workflow");
      const checkpointId = recoveredCall?.match(/resumeFromRunId: "(wf-[a-z0-9-]+)"/)?.[1];
      const worker = recoveredCall?.match(/steps\[1\] \(([a-f0-9]{64})\)/)?.[1];
      if (resumed) {
        if (
          resumed.content.includes("resumed: baseline") &&
          resumed.content.includes("inspected verification report")
        )
          report = "workflow recovered with both reports";
      } else if (
        checkpointId &&
        worker &&
        user.includes(`RECOVER_WORKFLOW ${checkpointId} ${worker}`)
      ) {
        if (!inspected) action = call("inspect-verification", "Read", { file_path: effects });
        else if (inspected.content.includes("verification ran"))
          action = call("recover-workflow", "Workflow", {
            resumeFromRunId: checkpointId,
            reconcileUnconfirmed: {
              checkpointId,
              reports: { [worker]: "inspected verification report" },
            },
          });
      }
    }
    const delta = action ? { tool_calls: [action] } : { content: report };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: action ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const options = {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      WORKSPACE_ROOT: root,
      CCR_USER_CONFIG_DIR: path.join(root, "user"),
      CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
      CCR_AUTO_MEMORY_EXTRACT: "0",
      LLM_API_KEY: "fixture-unused",
      LLM_PROVIDER: "custom",
      LLM_MODEL: "gpt-4o-mini",
      LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    },
  };
  const argv = [
    "--import",
    pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
    path.resolve("src/cli.ts"),
    "--output-format",
    "stream-json",
    "--permission-mode",
    "bypassPermissions",
    "-p",
  ];
  const child = spawn(process.execPath, [...argv, "START_WORKFLOW", "--max-budget-usd", "1"], {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    child.once("close", (_code, signal) => resolve(signal));
    child.once("error", reject);
  });
  child.stderr.resume();
  let stdout = "";
  child.stdout.on("data", (data) => {
    stdout += String(data);
  });
  const frames = (output: string) =>
    output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const run = (prompt: string, ...flags: string[]) =>
    execute(process.execPath, [...argv, prompt, ...flags], { ...options, timeout: 20000 });
  try {
    await expect.poll(() => verificationWaiting, { timeout: 15000 }).toBe(true);
    expect(fs.readFileSync(effects, "utf8")).toBe("verification ran\n");
    expect(child.kill("SIGKILL")).toBe(true);
    expect(await closed).toBe("SIGKILL");
    const sessionId: string = frames(stdout).find(
      (frame) => frame.type === "system" && frame.subtype === "init",
    ).session_id;
    expect(frames(stdout).some((frame) => frame.type === "result")).toBe(false);
    const snapshot = await new PersistenceManager(root).load(sessionId);
    expect(snapshot?.messages).toContainEqual(
      expect.objectContaining({
        role: "tool",
        tool_call_id: "start-workflow",
        outcomeUnknown: true,
      }),
    );

    const forked = await run("FORK_WORKFLOW", "--resume", sessionId, "--fork-session");
    expect(forkCall).toContain("outcome is unknown");
    expect(forkCall).not.toContain("resumeFromRunId");
    expect(frames(forked.stdout).find((frame) => frame.subtype === "init")).not.toHaveProperty(
      "workflow_recovery",
    );

    const cliModule = path.resolve("src/cli.ts");
    const env = { ...options.env, NODE_OPTIONS: `--import=${argv[1]}` };
    // The Python client can inspect the init frame without submitting a turn.
    const python = process.platform === "win32" ? "python" : "python3";
    let pythonRecovery: unknown;
    if (spawnSync(python, ["--version"], { windowsHide: true }).status === 0) {
      const script = `import asyncio, json, sys
from ccr_sdk import CCRClient

async def main():
    async with CCRClient(cli=sys.argv[1], resume=sys.argv[2], tools=[]) as client:
        await client.finish()
        async for frame in client.receive_messages():
            if frame.get("subtype") == "init":
                print(json.dumps(frame["workflow_recovery"]))

asyncio.run(asyncio.wait_for(main(), 20))
`;
      const opened = await execute(python, ["-c", script, cliModule, sessionId], {
        ...options,
        env: { ...env, PYTHONPATH: path.resolve("python") },
        timeout: 25000,
      });
      pythonRecovery = JSON.parse(opened.stdout);
    }

    let sendPrompt!: (prompt: string) => void;
    const nextPrompt = new Promise<string>((resolve) => {
      sendPrompt = resolve;
    });
    async function* prompts() {
      yield await nextPrompt;
    }
    const resumed = query({
      prompt: prompts(),
      options: {
        cwd: root,
        cliModule,
        resume: sessionId,
        maxBudgetUsd: 0.5,
        allowedTools: ["Workflow"],
        env,
        signal: AbortSignal.timeout(25000),
      },
    });
    const results: SDKMessage[] = [];
    for await (const frame of resumed) {
      if (frame.subtype === "init") {
        expect(frame.workflow_recovery).toMatchObject([
          {
            tool_use_id: "start-workflow",
            checkpoint_id: expect.stringMatching(/^wf-[a-z0-9-]+$/),
            status: "interrupted",
            unconfirmed_workers: [
              { invocation_id: expect.stringMatching(/^[a-f0-9]{64}$/), location: "steps[1]" },
            ],
          },
        ]);
        if (pythonRecovery !== undefined) expect(pythonRecovery).toEqual(frame.workflow_recovery);
        const checkpoint = required(frame.workflow_recovery)[0];
        sendPrompt(
          `RECOVER_WORKFLOW ${checkpoint.checkpoint_id} ${checkpoint.unconfirmed_workers[0].invocation_id}`,
        );
      }
      if (frame.type === "result") results.push(frame);
    }
    expect(recoveredCall).toContain("outcome is unknown");
    expect(recoveredCall).toContain("resumeFromRunId");
    expect(recoveredCall).toContain("already completed");
    expect(results).toMatchObject([
      {
        session_id: sessionId,
        is_error: false,
        result: "workflow recovered with both reports",
      },
    ]);
    expect(workerRequests).toBe(3);
    expect(fs.readFileSync(effects, "utf8")).toBe("verification ran\n");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed.catch(() => {});
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 75000);
