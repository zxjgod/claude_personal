import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { confirmExecutableConfig } from "../executable-config-trust.js";
import { PersistenceManager } from "../persistence.js";
import { query } from "../sdk.js";
import type { Message } from "../types.js";
import { ccrPath } from "../workspace-config.js";

const execute = promisify(execFile);

it("reviews untracked files without granting writes in an acceptEdits session", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-review-"));
  const testName = "new-regression.test.mjs";
  const source = "assert.deepEqual(callerState, expectedState); // untracked review evidence\n";
  const listId = "review-untracked";
  const readId = "review-read";
  const writeId = "review-write";
  const shellWriteId = "review-shell-write";
  const writeFile = path.join(root, "review-write.txt");
  const shellFile = path.join(root, "review-shell-write.txt");
  const toolResult = new Map<string, string>();
  let reviewPrompt = "";
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as {
      messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
    };
    reviewPrompt = JSON.stringify(messages.find(({ role }) => role === "user")?.content ?? "");
    for (const message of messages)
      if (message.tool_call_id && typeof message.content === "string")
        toolResult.set(message.tool_call_id, message.content);

    const call = (id: string, name: string, input: object) => ({
      tool_calls: [
        {
          index: 0,
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(input) },
        },
      ],
    });
    const listing = toolResult.get(listId);
    const untracked = listing?.split(/\r?\n/).find((listedPath) => listedPath === testName);
    const read = toolResult.get(readId);
    const delta = !toolResult.has(writeId)
      ? call(writeId, "Write", { file_path: writeFile, content: "review write" })
      : !toolResult.has(shellWriteId)
        ? call(shellWriteId, "Bash", {
            command: "echo review write > review-shell-write.txt",
            description: "Write a review fixture",
          })
        : read !== undefined
          ? {
              content: read.includes("untracked review evidence")
                ? "Reviewed the untracked regression."
                : "Read did not return the regression.",
            }
          : listing === undefined &&
              reviewPrompt.includes("git ls-files --others --exclude-standard")
            ? call(listId, "Bash", {
                command: "git ls-files --others --exclude-standard",
                description: "List untracked files",
              })
            : untracked
              ? call(readId, "Read", { file_path: path.join(root, untracked) })
              : { content: "Untracked regression was not discovered." };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  try {
    await execute("git", ["init", "--quiet", "--template="], { cwd: root, windowsHide: true });
    fs.writeFileSync(path.join(root, ".gitignore"), ".claude/\nuser/\n");
    fs.writeFileSync(path.join(root, testName), source);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const frames = [];
    for await (const frame of query({
      prompt: "/review",
      options: {
        cwd: root,
        cliModule: path.resolve("src/cli.ts"),
        tools: ["Bash", "Read", "Write"],
        signal: AbortSignal.timeout(20_000),
        env: {
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          WORKSPACE_ROOT: root,
          PERMISSION_MODE: "acceptEdits",
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_API_KEY: "fixture-unused",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
      },
    }))
      if (frame.type === "result") frames.push(frame);

    expect(reviewPrompt).toContain("mutations to caller-owned objects");
    expect(toolResult.get(listId)).toContain(testName);
    expect(toolResult.get(readId)).toContain("untracked review evidence");
    expect(toolResult.get(writeId)).toMatch(/not available/i);
    expect(toolResult.get(shellWriteId)).toContain("Review mode permits read-only");
    expect(fs.existsSync(writeFile)).toBe(false);
    expect(fs.existsSync(shellFile)).toBe(false);
    expect(frames).toEqual([
      expect.objectContaining({ is_error: false, result: "Reviewed the untracked regression." }),
    ]);
    expect(fs.readFileSync(path.join(root, testName), "utf8")).toBe(source);
    expect((await execute("git", ["diff", "--cached", "--name-only"], { cwd: root })).stdout).toBe(
      "",
    );
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it("recovers an idle-compacted diagnostic from a second SDK process", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-idle-archive-"));
  const persistence = new PersistenceManager(root);
  const sessionId = persistence.generateId();
  const original = `${"x".repeat(6000)}\nexact build diagnostic\n${"y".repeat(6000)}`;
  const toolCall = (id: string) => ({
    id,
    type: "function" as const,
    function: { name: "bash", arguments: "{}" },
  });
  const initial: Message[] = [
    { role: "user", content: [{ type: "text", text: "Keep the build diagnostic" }] },
    { role: "assistant", content: null, tool_calls: [toolCall("old"), toolCall("recent")] },
    { role: "tool", tool_call_id: "old", name: "bash", content: original },
    { role: "tool", tool_call_id: "recent", name: "bash", content: "recent check passed" },
    { role: "assistant", content: "Build check recorded." },
  ];
  let recovering = false;
  const catalogs: Array<string | undefined> = [];
  let restored: string | undefined;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as {
      messages: Array<{ role: string; content: string; tool_call_id?: string }>;
    };
    catalogs.push(messages.find(({ role }) => role === "system")?.content);
    restored = messages.find(({ tool_call_id }) => tool_call_id === "restore-old")?.content;
    const requestRestore = recovering && restored === undefined;
    const delta = requestRestore
      ? {
          tool_calls: [
            {
              index: 0,
              id: "restore-old",
              type: "function",
              function: {
                name: "RestoreContext",
                arguments: JSON.stringify({ tool_call_id: "old" }),
              },
            },
          ],
        }
      : { content: recovering ? "Restore attempted" : "Idle history loaded" };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: requestRestore ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cliModule = path.resolve("src/cli.ts");
  async function run(prompt: string, result: string) {
    const frames = [];
    for await (const frame of query({
      prompt,
      options: {
        cwd: root,
        resume: sessionId,
        tools: ["RestoreContext"],
        cliModule,
        signal: AbortSignal.timeout(20_000),
        env: {
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          WORKSPACE_ROOT: root,
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_API_KEY: "fixture-unused",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
          CCR_MICROCOMPACT_ENABLED: "1",
          CCR_MICROCOMPACT_GAP_MINUTES: "60",
          CCR_MICROCOMPACT_KEEP_RECENT: "1",
        },
      },
    }))
      if (frame.type === "result") frames.push(frame);
    expect(frames).toEqual([
      expect.objectContaining({ session_id: sessionId, is_error: false, result }),
    ]);
  }
  try {
    await persistence.save(sessionId, initial);
    const sessionFile = ccrPath(root, "sessions", `${sessionId}.json`);
    const saved = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    saved.updatedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(sessionFile, JSON.stringify(saved));

    await run("Resume the idle session", "Idle history loaded");
    expect(fs.readFileSync(sessionFile, "utf8")).not.toContain("exact build diagnostic");
    recovering = true;
    await run("Restore the exact diagnostic", "Restore attempted");
    expect(restored).toContain("exact build diagnostic");
    expect(restored?.replace(/\n\[\d+ms\]$/, "")).toBe(
      `[Restored original for old — ${original.length} chars]\n${original}`,
    );
    expect(catalogs).toHaveLength(3);
    for (const catalog of catalogs) {
      expect(catalog).toContain("Use RestoreContext");
      expect(catalog).toContain('"toolCallId":"old"');
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45_000);

it("omits unconfirmed Anthropic tool frames when a coding turn retries after disconnection", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-headless-anthropic-retry-"));
  const confirmed = path.join(root, "confirmed.txt");
  const discarded = path.join(root, "discarded.txt");
  const confirmedId = "toolu_confirmed_write";
  const discardedId = "toolu_discarded_write";
  const discardedText = "The connection will close after this tool block.";
  const finalText = "The confirmed write is intact.";
  type Block = { type: string; id?: string; tool_use_id?: string; is_error?: boolean };
  const histories: Block[][] = [];
  let interruptedResponse: http.ServerResponse | undefined;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as {
      messages: Array<{ content: string | Block[] }>;
    };
    histories.push(messages.flatMap(({ content }) => (Array.isArray(content) ? content : [])));
    const attempt = histories.length;
    const events: Array<{ type: string; [field: string]: unknown }> = [
      {
        type: "message_start",
        message: {
          id: `msg_${attempt}`,
          type: "message",
          role: "assistant",
          content: [],
          model: "fixture",
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 0 },
        },
      },
    ];
    if (attempt <= 2) {
      events.push(
        {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: attempt === 1 ? confirmedId : discardedId,
            name: "Write",
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "input_json_delta",
            partial_json: JSON.stringify({
              file_path: attempt === 1 ? confirmed : discarded,
              content: "written\n",
            }),
          },
        },
        { type: "content_block_stop", index: 0 },
      );
    }
    if (attempt !== 1) {
      const index = attempt === 2 ? 1 : 0;
      events.push(
        { type: "content_block_start", index, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text: attempt === 2 ? discardedText : finalText },
        },
        { type: "content_block_stop", index },
      );
    }
    if (attempt !== 2)
      events.push(
        {
          type: "message_delta",
          delta: { stop_reason: attempt === 1 ? "tool_use" : "end_turn", stop_sequence: null },
          usage: { output_tokens: 3 },
        },
        { type: "message_stop" },
      );
    response.setHeader("Content-Type", "text/event-stream");
    const payload = events
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join("");
    if (attempt === 2) {
      interruptedResponse = response;
      response.write(payload);
    } else {
      response.end(payload);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const frames = [];
    let interrupted = false;
    for await (const frame of query({
      prompt: "Write the receipt and then report what was saved.",
      options: {
        cwd: root,
        cliModule: path.resolve("src/cli.ts"),
        tools: ["Write"],
        allowedTools: ["Write"],
        signal: AbortSignal.timeout(20_000),
        includePartialMessages: true,
        onDiagnostic: (event) => {
          if (event.text_delta === discardedText && interruptedResponse) {
            // The SDK observed text after tool block stop, but the provider has not
            // sent the message-level completion event.
            interrupted = true;
            interruptedResponse.destroy();
          }
        },
        env: {
          WORKSPACE_ROOT: root,
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          LLM_PROVIDER: "anthropic",
          LLM_API_KEY: "fixture-unused",
          LLM_MODEL: "fixture",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
      },
    }))
      frames.push(frame);
    const result = frames.find(({ type }) => type === "result");
    expect(result).toMatchObject({ is_error: false, result: finalText });
    expect(interrupted).toBe(true);
    expect(frames.filter(({ subtype }) => subtype === "model_retry")).toHaveLength(1);
    expect(histories).toHaveLength(3);
    const paired = [
      { type: "tool_use", id: confirmedId },
      { type: "tool_result", tool_use_id: confirmedId },
    ];
    const isToolBlock = ({ type }: Block) => type === "tool_use" || type === "tool_result";
    for (const blocks of histories.slice(1))
      expect(blocks.filter(isToolBlock)).toMatchObject(paired);
    const publicBlocks = frames
      .flatMap(({ message }) => (message as { content?: Block[] } | undefined)?.content ?? [])
      .filter(isToolBlock);
    expect(publicBlocks).toMatchObject(paired);
    expect(fs.readFileSync(confirmed, "utf8")).toBe("written\n");
    expect(fs.existsSync(discarded)).toBe(false);
    if (!result?.session_id) throw new Error("Missing session ID");
    const saved = await new PersistenceManager(root).load(result.session_id);
    expect(saved?.messages.filter(({ role }) => role === "tool")).toMatchObject([
      { tool_call_id: confirmedId },
    ]);
    expect(JSON.stringify(saved?.messages)).not.toContain(discardedId);
    expect(saved?.messages.at(-1)).toMatchObject({ role: "assistant", content: finalText });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it.each([
  "line",
  "column",
])("reads and edits past 10 MiB by %s through the real SDK and CLI", async (selection) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-headless-large-read-"));
  const file = path.join(root, "generated-config.txt");
  const lineCount = (11 * 1024 * 1024) / 256;
  const prefix =
    selection === "column"
      ? `config=stale;😀中${"x".repeat(11 * 1024 * 1024)}`
      : `${"x".repeat(255)}\n`.repeat(lineCount);
  const range =
    selection === "column"
      ? { offset: 1, column: prefix.length + 1 }
      : { offset: lineCount + 1, limit: 2 };
  const expected =
    selection === "column"
      ? `   1:${prefix.length + 1}: config=stale`
      : `${lineCount + 1}: config=stale\n${lineCount + 2}: keep=original`;
  fs.writeFileSync(file, `${prefix}config=stale\nkeep=original\n`);
  let observedTail: string | undefined;
  let located: Array<{ file_path: string; line: number; column: number; match: string }> = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as {
      messages: Array<{ role: string; content: string; tool_call_id?: string }>;
    };
    const inspected = messages.find((m) => m.role === "tool" && m.tool_call_id === "large-read");
    const edited = messages.find((m) => m.role === "tool" && m.tool_call_id === "tail-edit");
    const searched = messages.find((m) => m.role === "tool" && m.tool_call_id === "locate-setting");
    if (searched) {
      try {
        located = searched.content
          .split("\n")
          .filter((row) => row.startsWith("{"))
          .map((row) => JSON.parse(row));
      } catch {
        located = [];
      }
    }
    if (inspected) observedTail = inspected.content;
    const coordinates = inspected?.content.match(/^\s*(\d+):(\d+): config=stale/);
    const position = coordinates
      ? { line: Number(coordinates[1]), column: Number(coordinates[2]) }
      : undefined;
    let call: { id: string; name: string; input: object } | undefined;
    if (selection === "column" && !searched) {
      call = {
        id: "locate-setting",
        name: "Grep",
        input: { path: file, pattern: "config=stale", output_mode: "positions" },
      };
    } else if (!inspected) {
      const target = located.at(-1);
      const input =
        selection === "line"
          ? { file_path: file, ...range }
          : target && { file_path: target.file_path, offset: target.line, column: target.column };
      if (input) call = { id: "large-read", name: "Read", input };
    } else if (!edited && inspected.content.includes(expected)) {
      call = {
        id: "tail-edit",
        name: "Edit",
        input: {
          file_path: file,
          old_string: "config=stale",
          new_string: "config=current",
          position,
        },
      };
    }
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.input) },
            },
          ],
        }
      : {
          content: edited?.content.includes("Edit applied")
            ? "updated the tail"
            : "tail unavailable",
        };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const results = [];
    for await (const frame of query({
      prompt: `Inspect the setting at the specified ${selection} and update it.`,
      options: {
        cwd: root,
        cliModule: path.resolve("src/cli.ts"),
        tools: ["Grep", "Read", "Edit"],
        allowedTools: ["Edit"],
        signal: AbortSignal.timeout(20000),
        env: {
          WORKSPACE_ROOT: root,
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          LLM_PROVIDER: "custom",
          LLM_API_KEY: "fixture-unused",
          LLM_MODEL: "fixture",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
      },
    }))
      if (frame.type === "result") results.push(frame);
    expect(results).toMatchObject([{ is_error: false, result: "updated the tail" }]);
    if (selection === "column") {
      expect(located).toMatchObject([
        { line: 1, column: 1, match: "config=stale" },
        { line: 1, column: prefix.length + 1, match: "config=stale" },
      ]);
    }
    expect(observedTail).toContain(expected);
    expect(
      fs.readFileSync(file).equals(Buffer.from(`${prefix}config=current\nkeep=original\n`)),
    ).toBe(true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it("refreshes a plugin skill and agent in the next turn of a live SDK session", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-headless-extensions-"));
  const plugin = path.join(root, ".claude", "plugins", "sample");
  const skill = path.join(plugin, "skills", "review", "SKILL.md");
  const agent = path.join(plugin, "agents", "nested", "reviewer.md");
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.mkdirSync(path.dirname(agent), { recursive: true });
  const userSkill = path.join(plugin, "skills", "manual", "SKILL.md");
  fs.mkdirSync(path.dirname(userSkill), { recursive: true });
  fs.writeFileSync(
    userSkill,
    "---\ndescription: Private alpha status\ndisable-model-invocation: true\n---\nManual instructions",
  );
  fs.writeFileSync(path.join(plugin, "plugin.json"), '{"name":"sample","version":"1.0.0"}');
  const writeExtensions = (version: string) => {
    fs.writeFileSync(
      skill,
      `---\ndescription: ${version} alpha status\nuser-invocable: false\n---\n${version} skill instructions`,
    );
    fs.writeFileSync(agent, `---\ndescription: ${version} agent catalog\n---\nReview the code.`);
  };
  writeExtensions("Original");
  const agentCatalogs: string[] = [];
  const skillCatalogs: string[] = [];
  const skillResults: string[] = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body) as {
      messages: Array<{ role: string; content: string }>;
      tools: Array<{ function: { name: string; description: string } }>;
    };
    response.setHeader("Content-Type", "text/event-stream");
    const last = payload.messages.at(-1);
    if (last?.role === "user") {
      const prompt = payload.messages.find(({ role }) => role === "system")?.content ?? "";
      skillCatalogs.push(prompt);
      // The mock must discover the name from this request, even after a hot reload.
      const match = /^- (\S+): \w+ alpha status$/m.exec(prompt);
      if (!match) {
        response.end(
          'data: {"choices":[{"index":0,"delta":{"content":"No skill found"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
        return;
      }
      agentCatalogs.push(
        payload.tools.find((tool) => tool.function.name === "Agent")?.function.description ?? "",
      );
      const call = {
        index: 0,
        id: `review-${agentCatalogs.length}`,
        type: "function",
        function: { name: "skill", arguments: JSON.stringify({ skill: match[1] }) },
      };
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
      );
      return;
    }
    if (last?.role === "tool") skillResults.push(last.content);
    response.end(
      'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let nextTurn!: () => void;
  const firstCompleted = new Promise<void>((resolve) => {
    nextTurn = resolve;
  });
  async function* prompts() {
    yield "Inspect alpha status";
    await firstCompleted;
    yield "Inspect alpha status again";
  }
  try {
    const results = [];
    for await (const message of query({
      prompt: prompts(),
      options: {
        cwd: root,
        cliModule: path.resolve("src/cli.ts"),
        signal: AbortSignal.timeout(20_000),
        env: {
          WORKSPACE_ROOT: root,
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          LLM_PROVIDER: "custom",
          LLM_API_KEY: "fixture-unused",
          LLM_MODEL: "fixture",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
      },
    })) {
      if (message.type !== "result") continue;
      results.push(message);
      if (results.length === 1) {
        writeExtensions("Updated");
        nextTurn();
      }
    }
    expect(results).toHaveLength(2);
    expect(results.map((result) => result.session_id)).toEqual([
      results[0].session_id,
      results[0].session_id,
    ]);
    expect(skillCatalogs).toEqual([
      expect.stringContaining("sample:review: Original alpha status"),
      expect.stringContaining("sample:review: Updated alpha status"),
    ]);
    for (const catalog of skillCatalogs) {
      expect(catalog).not.toMatch(/sample:manual|Private alpha status|skill instructions/);
    }
    expect(skillResults).toEqual([
      expect.stringContaining("Original skill instructions"),
      expect.stringContaining("Updated skill instructions"),
    ]);
    expect(
      agentCatalogs.map((catalog) =>
        catalog
          .split("\n")
          .find((line) => line.includes("sample:reviewer"))
          ?.trim(),
      ),
    ).toEqual([
      "- sample:reviewer: Original agent catalog",
      "- sample:reviewer: Updated agent catalog",
    ]);
  } finally {
    nextTurn();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);
it("emits only JSON and resumes the saved session through a real CLI subprocess", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-headless-e2e-"));
  const requests: unknown[] = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    response.setHeader("Content-Type", "text/event-stream");
    if (
      JSON.stringify(payload.messages).includes("navigate-fixture") &&
      !payload.messages.some((message: { role: string }) => message.role === "tool")
    ) {
      response.end(
        `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "navigation", type: "function", function: { name: "lsp", arguments: JSON.stringify({ operation: "definition", filePath: "fixture.py", line: 1, column: 1 }) } }] }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`,
      );
      return;
    }
    response.end(
      `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { content: "Fixture answer" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as { port: number };
    const env = {
      ...process.env,
      WORKSPACE_ROOT: root,
      LLM_API_KEY: "fixture-unused",
      LLM_PROVIDER: "custom",
      LLM_MODEL: "fixture",
      LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
      CCR_USER_CONFIG_DIR: path.join(root, "user"),
      CCR_CONFIG_TRUST_STORE: path.join(root, "fixture-trust.json"),
    };
    fs.mkdirSync(path.join(root, ".claude", "skills", "fixture"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".claude", "skills", "fixture", "SKILL.md"),
      "---\nname: fixture\ndescription: fixture\n---\nfixture",
    );
    const initial = await execute(
      process.execPath,
      ["--import", "tsx", path.resolve("src/cli.ts"), "-p", "first", "--output-format", "json"],
      { env, timeout: 30000, windowsHide: true },
    );
    const result = JSON.parse(initial.stdout);
    expect(result.is_error).toBe(false);
    expect(result.result).toBe("Fixture answer");
    expect(initial.stderr).toContain("Loaded");
    expect(fs.existsSync(path.join(root, ".claude", "sessions", `${result.session_id}.json`))).toBe(
      true,
    );
    const resumed = await execute(
      process.execPath,
      [
        "--import",
        "tsx",
        path.resolve("src/cli.ts"),
        "-p",
        "second",
        "--resume",
        result.session_id,
        "--output-format",
        "json",
      ],
      { env, timeout: 30000, windowsHide: true },
    );
    expect(JSON.parse(resumed.stdout).session_id).toBe(result.session_id);
    expect(JSON.stringify(requests.at(-1))).toContain("first");
    expect(JSON.stringify(requests.at(-1))).toContain("second");
    fs.writeFileSync(path.join(root, "fixture.py"), "def fixture(): pass");
    fs.writeFileSync(
      path.join(root, ".claude", "lsp.json"),
      JSON.stringify({
        fixture: {
          command: process.execPath,
          args: [path.resolve("src/__tests__/fixtures/mock-lsp-server.mjs")],
          extensionToLanguage: { ".py": "python" },
        },
      }),
    );
    vi.stubEnv("CCR_CONFIG_TRUST_STORE", env.CCR_CONFIG_TRUST_STORE);
    const lspConfigFile = path.join(root, ".claude", "lsp.json");
    await confirmExecutableConfig(
      lspConfigFile,
      fs.readFileSync(lspConfigFile, "utf8"),
      async () => true,
    );
    const navigated = await execute(
      process.execPath,
      [
        "--import",
        "tsx",
        path.resolve("src/cli.ts"),
        "-p",
        "navigate-fixture",
        "--permission-mode",
        "plan",
        "--output-format",
        "json",
      ],
      { env, timeout: 30000, windowsHide: true },
    );
    expect(JSON.parse(navigated.stdout).is_error).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
  // Three sequential CLI cold starts can contend for CPU during the full suite.
  // Give each process a 30s ceiling and the complete flow a 90s budget.
}, 90000);

it("disconnects the provider at the query deadline and resumes with the saved tool result", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-headless-deadline-"));
  const target = path.join(root, "verified.txt");
  const requests: Array<{
    messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
  }> = [];
  let openRequestClosed = false;
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body) as (typeof requests)[number];
    requests.push(payload);
    const send = (delta: object, finishReason: string | null = null) => {
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`,
      );
    };
    response.setHeader("Content-Type", "text/event-stream");
    if (requests.length === 2) {
      response.once("close", () => {
        openRequestClosed = true;
      });
      send({ content: "partial response before the deadline" });
      return;
    }
    if (requests.length === 1) {
      send({
        tool_calls: [
          {
            index: 0,
            id: "saved-write",
            type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify({ file_path: target, content: "saved write\n" }),
            },
          },
        ],
      });
      send({}, "tool_calls");
    } else {
      send({ content: "Resumed with the saved write" });
      send({}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const env = {
      ...process.env,
      WORKSPACE_ROOT: root,
      LLM_API_KEY: "fixture-unused",
      LLM_PROVIDER: "custom",
      LLM_MODEL: "fixture",
      LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      CCR_USER_CONFIG_DIR: path.join(root, "user"),
      CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
      CCR_AUTO_MEMORY_EXTRACT: "0",
    };
    const cli = ["--import", "tsx", path.resolve("src/cli.ts")];
    const stopped = await execute(
      process.execPath,
      [
        ...cli,
        "-p",
        "Save the verified result",
        "--permission-mode",
        "acceptEdits",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
      ],
      {
        env: { ...env, CCR_QUERY_DEADLINE_MS: String(Date.now() + 12_000) },
        timeout: 18_000,
        windowsHide: true,
      },
    );
    const messages = stopped.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const result = messages.at(-1);
    expect(result).toMatchObject({
      type: "result",
      is_error: true,
      errors: [expect.stringContaining("The query deadline has elapsed")],
    });
    expect(messages).toContainEqual(
      expect.objectContaining({
        subtype: "model_attempt_finished",
        attempt: 2,
        outcome: "aborted",
      }),
    );
    expect(requests).toHaveLength(2);
    await expect.poll(() => openRequestClosed).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("saved write\n");

    const resumed = await execute(
      process.execPath,
      [
        ...cli,
        "-p",
        "Continue after the deadline",
        "--resume",
        result.session_id,
        "--output-format",
        "json",
      ],
      {
        env: { ...env, CCR_QUERY_DEADLINE_MS: "" },
        timeout: 30_000,
        windowsHide: true,
      },
    );
    expect(JSON.parse(resumed.stdout)).toMatchObject({
      session_id: result.session_id,
      is_error: false,
    });
    expect(requests).toHaveLength(3);
    const history = requests[2].messages;
    expect(history).toContainEqual(
      expect.objectContaining({
        role: "tool",
        tool_call_id: "saved-write",
        content: expect.stringContaining("verified.txt"),
      }),
    );
    expect(JSON.stringify(history)).not.toContain("partial response before the deadline");
    expect(fs.readFileSync(target, "utf8")).toBe("saved write\n");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60000);
