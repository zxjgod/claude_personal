import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { collectToolResultArchives } from "../context-pipeline.js";
import { PersistenceManager } from "../persistence.js";
import { query, type SDKMessage, type SDKPrompt } from "../sdk.js";
import type { ContentBlock, Message, ToolResultMessage } from "../types.js";
import { required } from "./fixtures/required.js";

it("stops an already resumed CLI after another process rewinds its conversation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-rewind-"));
  const persistence = new PersistenceManager(root);
  const sessionId = persistence.generateId();
  const retained: Message[] = [
    { role: "user", content: [{ type: "text", text: "retained requirement" }] },
    { role: "assistant", content: "acknowledged" },
  ];
  const original: Message[] = [
    ...retained,
    { role: "user", content: [{ type: "text", text: "discarded requirement" }] },
    { role: "assistant", content: "discarded plan" },
  ];
  const requests: string[] = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.stringify(JSON.parse(body).messages));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "continued" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  let releasePrompt!: () => void;
  const ready = new Promise<void>((resolve) => {
    releasePrompt = resolve;
  });
  async function* input() {
    await ready;
    yield "stale continuation";
  }
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const options = {
    cwd: root,
    cliModule: path.resolve("src/cli.ts"),
    resume: sessionId,
    signal: AbortSignal.timeout(40000),
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
      WORKSPACE_ROOT: root,
      LLM_API_KEY: "fixture-unused",
      LLM_PROVIDER: "custom",
      LLM_MODEL: "fixture",
      LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      CCR_USER_CONFIG_DIR: path.join(root, "user"),
      CCR_AUTO_MEMORY_EXTRACT: "0",
    },
  };
  await persistence.save(sessionId, original);
  const stale = query({ prompt: input(), options });
  try {
    let frame = await stale.next();
    while (!frame.done && frame.value.subtype !== "init") frame = await stale.next();
    expect(frame.value).toMatchObject({ type: "system", subtype: "init", session_id: sessionId });
    await persistence.rewriteHistory(sessionId, original, retained);
    releasePrompt();
    const results: SDKMessage[] = [];
    for await (const message of stale) if (message.type === "result") results.push(message);
    expect(results).toMatchObject([
      { error_scope: "session", is_error: true, errors: [expect.stringContaining("Resume")] },
    ]);
    expect(requests).toEqual([]);
    expect((await persistence.load(sessionId))?.messages).toEqual(retained);

    const resumed: SDKMessage[] = [];
    for await (const message of query({ prompt: "continue after rewind", options }))
      if (message.type === "result") resumed.push(message);
    expect(resumed).toMatchObject([
      { session_id: sessionId, is_error: false, result: "continued" },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("retained requirement");
    expect(requests[0]).toContain("continue after rewind");
    expect(requests[0]).not.toContain("discarded");
  } finally {
    releasePrompt();
    await stale.return(undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 50000);

it.each([
  false,
  true,
])("resumes both writers' turns after concurrent saves (both compact = %s)", async (bothCompact) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-concurrent-compaction-"));
  const persistence = new PersistenceManager(root);
  const sessionId = persistence.generateId();
  let markCompactorStarted!: () => void;
  const compactorStarted = new Promise<void>((resolve) => {
    markCompactorStarted = resolve;
  });
  let releaseCompactor!: () => void;
  const foreignSaved = new Promise<void>((resolve) => {
    releaseCompactor = resolve;
  });
  const summary = "Previous modules summarized.";
  const foreignSummary = "Foreign CLI summarized earlier modules.";
  let restoredHistory: string | undefined;
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const messages = JSON.parse(body).messages;
    const last = JSON.stringify(messages.at(-1));
    const history = JSON.stringify(messages);
    const isForeign = request.url?.startsWith("/foreign/");
    const mainNeedsCompaction = last.includes("START_COMPACTION") && !history.includes(summary);
    const foreignNeedsCompaction =
      bothCompact && last.includes("FOREIGN_REQUIREMENT") && !history.includes(foreignSummary);
    if (mainNeedsCompaction || foreignNeedsCompaction) {
      if (mainNeedsCompaction) {
        markCompactorStarted();
        await foreignSaved;
      }
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
      return;
    }
    if (last.includes("VERIFY_MERGED_HISTORY")) restoredHistory = JSON.stringify(messages.slice(1));
    const text = last.includes("Summarize the conversation so far")
      ? isForeign
        ? foreignSummary
        : summary
      : last.includes("FOREIGN_REQUIREMENT")
        ? "foreign reply"
        : "compactor reply";
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const abort = new AbortController();
  const options = {
    cwd: root,
    cliModule: path.resolve("src/cli.ts"),
    resume: sessionId,
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(40000)]),
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
      WORKSPACE_ROOT: root,
      LLM_API_KEY: "fixture-unused",
      LLM_PROVIDER: "custom",
      LLM_MODEL: "fixture",
      LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      CCR_USER_CONFIG_DIR: path.join(root, "user"),
      CCR_AUTO_MEMORY_EXTRACT: "0",
    },
  };
  async function run(prompt: string | AsyncIterable<string>, foreign = false) {
    const selected = foreign
      ? {
          ...options,
          env: {
            ...options.env,
            LLM_BASE_URL: options.env.LLM_BASE_URL.replace("/v1", "/foreign/v1"),
          },
        }
      : options;
    const results: SDKMessage[] = [];
    for await (const message of query({ prompt, options: selected }))
      if (message.type === "result") results.push(message);
    return results;
  }
  async function* compactorPrompts() {
    yield "START_COMPACTION";
    yield "COMPACTOR_FOLLOW_UP";
  }
  let compactor: ReturnType<typeof run> | undefined;
  try {
    const seed: Message[] = Array.from({ length: 28 }, (_, index) => ({
      role: "assistant",
      content: `Source module ${index} inspected.`,
    }));
    seed.push(
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "shared-tool", type: "function", function: { name: "read", arguments: "{}" } },
        ],
      },
      {
        role: "tool",
        tool_call_id: "shared-tool",
        content: "shared exports",
      },
    );
    await persistence.save(sessionId, seed);
    compactor = run(compactorPrompts());
    const compactorExited = compactor.then(() => {
      throw new Error("Compactor exited before the provider barrier");
    });
    await Promise.race([compactorStarted, compactorExited]);
    expect(await run("FOREIGN_REQUIREMENT", true)).toMatchObject([
      { is_error: false, result: "foreign reply", session_id: sessionId },
    ]);
    releaseCompactor();
    expect(await compactor).toMatchObject([
      { is_error: false, result: "compactor reply", session_id: sessionId },
      { is_error: false, result: "compactor reply", session_id: sessionId },
    ]);
    expect(await run("VERIFY_MERGED_HISTORY")).toMatchObject([
      { is_error: false, session_id: sessionId },
    ]);
    expect(restoredHistory).toContain(summary);
    if (bothCompact) expect(restoredHistory).toContain(foreignSummary);
    expect(restoredHistory).toContain("foreign reply");
    expect(restoredHistory?.split("shared-tool")).toHaveLength(3);
    expect(restoredHistory).toMatch(/START_COMPACTION.*compactor reply.*FOREIGN_REQUIREMENT/);
  } finally {
    releaseCompactor();
    abort.abort();
    await compactor?.catch(() => {});
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 50000);

it("recovers completed tool results when another CLI compacts the in-progress batch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-tool-compaction-"));
  const persistence = new PersistenceManager(root);
  const sessionId = persistence.generateId();
  const outputs = [path.join(root, "first.txt"), path.join(root, "second.txt")];
  const callIds = ["first-write", "second-write"];
  const summary = "Earlier source inspection summarized.";
  let allowSecond!: () => void;
  const secondApproval = new Promise<void>((resolve) => {
    allowSecond = resolve;
  });
  let markPending!: () => void;
  const pending = new Promise<void>((resolve) => {
    markPending = resolve;
  });
  let markCompacting!: () => void;
  const compacting = new Promise<void>((resolve) => {
    markCompacting = resolve;
  });
  let releaseCompactor!: () => void;
  const writerFinished = new Promise<void>((resolve) => {
    releaseCompactor = resolve;
  });
  let recovered: Message[] | undefined;

  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const messages: Message[] = JSON.parse(body).messages;
    const last = JSON.stringify(messages.at(-1));
    const history = JSON.stringify(messages);
    if (last.includes("COMPACT_PENDING_BATCH") && !history.includes(summary)) {
      markCompacting();
      await writerFinished;
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
      return;
    }
    if (last.includes("VERIFY_COMPLETED_BATCH")) recovered = messages;
    const start = last.includes("START_APPROVED_BATCH");
    const delta = start
      ? {
          tool_calls: outputs.map((file_path, index) => ({
            index,
            id: callIds[index],
            type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify({ file_path, content: `Output ${index + 1}` }),
            },
          })),
        }
      : {
          content: last.includes("Summarize the conversation so far")
            ? summary
            : messages.at(-1)?.role === "tool"
              ? "Both writes completed."
              : "Continuing the session.",
        };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: start ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const abort = new AbortController();
  const options = {
    cwd: root,
    cliModule: path.resolve("src/cli.ts"),
    resume: sessionId,
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(45000)]),
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
      WORKSPACE_ROOT: root,
      LLM_API_KEY: "fixture-unused",
      LLM_PROVIDER: "custom",
      LLM_MODEL: "fixture",
      LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      CCR_USER_CONFIG_DIR: path.join(root, "user"),
      CCR_AUTO_MEMORY_EXTRACT: "0",
      PERMISSION_MODE: "default",
    },
  };
  async function run(
    prompt: string,
    canUseTool?: NonNullable<Parameters<typeof query>[0]["options"]>["canUseTool"],
  ) {
    const results: SDKMessage[] = [];
    for await (const frame of query({ prompt, options: { ...options, canUseTool } }))
      if (frame.type === "result") results.push(frame);
    return results;
  }
  let writer: ReturnType<typeof run> | undefined;
  let compactor: ReturnType<typeof run> | undefined;
  try {
    await persistence.save(
      sessionId,
      Array.from({ length: 30 }, (_, index) => ({
        role: "assistant",
        content: `Source ${index} inspected.`,
      })),
    );
    writer = run("START_APPROVED_BATCH", async (_tool, input) => {
      if ((input.file_path ?? input.filePath) === outputs[1]) {
        markPending();
        await secondApproval;
      }
      return { behavior: "allow" };
    });
    await Promise.race([
      pending,
      writer.then(() => {
        throw new Error("Missing write approval");
      }),
    ]);
    expect(fs.existsSync(outputs[0])).toBe(true);
    expect(fs.existsSync(outputs[1])).toBe(false);
    compactor = run("COMPACT_PENDING_BATCH");
    await Promise.race([
      compacting,
      compactor.then(() => {
        throw new Error("Missing compaction barrier");
      }),
    ]);
    allowSecond();
    expect(await writer).toMatchObject([{ is_error: false, result: "Both writes completed." }]);
    releaseCompactor();
    expect(await compactor).toMatchObject([{ is_error: false }]);
    expect(await run("VERIFY_COMPLETED_BATCH")).toMatchObject([{ is_error: false }]);
    for (const [index, id] of callIds.entries()) {
      const results = recovered?.filter(
        (message) => message.role === "tool" && message.tool_call_id === id,
      );
      expect(results).toHaveLength(1);
      expect(results?.[0].content).toContain(path.basename(outputs[index]));
      expect(results?.[0].content).not.toContain("outcome is unknown");
      expect(fs.readFileSync(outputs[index], "utf8")).toBe(`Output ${index + 1}`);
    }
    const recoveredText = JSON.stringify(recovered);
    expect(recoveredText).toContain(summary);
    expect(recoveredText).toMatch(
      /START_APPROVED_BATCH.*second-write.*Both writes completed\..*COMPACT_PENDING_BATCH/,
    );
  } finally {
    allowSecond();
    releaseCompactor();
    abort.abort();
    await Promise.allSettled([writer, compactor]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 55000);

it("recovers a single oversized tool batch and reads its exact original result", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-tool-archive-"));
  const source = path.join(root, "source.txt");
  const checkpointText = "checkpoint from the middle of the original output";
  fs.writeFileSync(
    source,
    Array.from({ length: 200 }, (_, index) =>
      index === 99 ? checkpointText : `record ${index} ${"details ".repeat(18)}`,
    ).join("\n"),
  );
  let fullOriginal = "";
  const archives: string[] = [];
  let overflow = 0;
  const compactSummary = "Earlier investigation complete.";
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { messages } = JSON.parse(body) as { messages: Message[] };
    const latest = messages.filter((entry) => entry.role === "user").at(-1);
    const prompt = JSON.stringify(latest?.content ?? "");
    const compacting = prompt.includes("Compact the saved history");
    const afterCompaction = prompt.includes("Read the archived checkpoint after compaction");
    const summarizing = prompt.includes("Summarize the conversation so far");
    const archiveId = afterCompaction
      ? "catalog-archive-read"
      : prompt.includes("Check the stored result")
        ? "resumed-archive-read"
        : "archive-read";
    const result = messages.find(
      (entry) => entry.role === "tool" && entry.tool_call_id === "original-read",
    );
    const recovered = messages.find(
      (entry) => entry.role === "tool" && entry.tool_call_id === archiveId,
    );
    if (
      !summarizing &&
      ((result?.role === "tool" && result.content.length > 8000) ||
        (compacting && !JSON.stringify(messages).includes(compactSummary)))
    ) {
      if (result?.role === "tool" && result.content.length > 8000) {
        fullOriginal = result.content;
        overflow++;
      }
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
      return;
    }
    let read: { id: string; input: Record<string, unknown> } | undefined;
    if (summarizing || compacting) {
      // Deliberately omit any mention of the archive from the summary.
    } else if (afterCompaction && !recovered) {
      const recorded = messages.find(
        (entry) => entry.role === "system" && entry.content.includes("[ARCHIVED TOOL RESULTS]"),
      );
      const catalog =
        recorded?.role === "system"
          ? (recorded.content.split("[ARCHIVED TOOL RESULTS]\n").at(-1)?.split("\n") ?? [])
          : [];
      const archive = catalog
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line))
        .find((entry) => entry.toolCallId === "original-read")?.path;
      if (archive) {
        archives.push(archive);
        read = { id: archiveId, input: { file_path: archive, offset: 100, limit: 1 } };
      }
    } else if (!result && !afterCompaction)
      read = { id: "original-read", input: { file_path: source } };
    else if (!recovered && result?.role === "tool") {
      const archive = result.content.match(/written to (.+?); use the read tool/)?.[1];
      if (archive) {
        archives.push(archive);
        fs.writeFileSync(source, "source changed after the read\n");
        read = { id: archiveId, input: { file_path: archive, offset: 100, limit: 1 } };
      }
    }
    const delta = read
      ? {
          tool_calls: [
            {
              index: 0,
              id: read.id,
              type: "function",
              function: { name: "read", arguments: JSON.stringify(read.input) },
            },
          ],
        }
      : {
          content: summarizing
            ? compactSummary
            : compacting
              ? "history compacted"
              : recovered?.role === "tool" && recovered.content.includes(checkpointText)
                ? "original output recovered"
                : "original output unavailable",
        };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: read ? "tool_calls" : "stop" }], usage: { prompt_tokens: 8, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  async function run(prompt: string, resume?: string, expected = "original output recovered") {
    const results: SDKMessage[] = [];
    for await (const message of query({
      prompt,
      options: {
        cwd: root,
        resume,
        cliModule: path.resolve("src/cli.ts"),
        signal: AbortSignal.timeout(30000),
        env: {
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          WORKSPACE_ROOT: root,
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_API_KEY: "unused",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
      },
    }))
      if (message.type === "result") results.push(message);
    expect(results).toEqual([expect.objectContaining({ is_error: false, result: expected })]);
    return required(results[0].session_id);
  }
  try {
    const sessionId = await run("Find the checkpoint in the source file");
    expect(await run("Check the stored result", sessionId)).toBe(sessionId);
    expect(overflow).toBe(2);
    expect(archives).toEqual([expect.any(String), archives[0]]);
    expect(fs.readFileSync(archives[0], "utf8")).toBe(fullOriginal);
    expect(fs.readFileSync(source, "utf8")).toBe("source changed after the read\n");
    const saved = await new PersistenceManager(root).load(sessionId);
    expect(saved?.messages).toContainEqual(
      expect.objectContaining({
        role: "tool",
        tool_call_id: "original-read",
        content: fullOriginal,
      }),
    );
    const persistence = new PersistenceManager(root);
    if (!saved) throw new Error("Missing saved history");
    await persistence.save(sessionId, [
      ...saved.messages,
      ...Array.from({ length: 27 }, () => ({
        role: "assistant" as const,
        content: "Inspected related modules",
      })),
    ]);
    expect(await run("Compact the saved history", sessionId, "history compacted")).toBe(sessionId);
    const compacted = await persistence.load(sessionId);
    expect(compacted?.messages).not.toContainEqual(
      expect.objectContaining({ role: "tool", tool_call_id: "original-read" }),
    );
    expect(await run("Read the archived checkpoint after compaction", sessionId)).toBe(sessionId);
    expect(archives).toEqual([expect.any(String), archives[0], archives[0]]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45000);

it("recovers exact character pages of a long archived line in a new CLI process", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-cheap-archive-"));
  const persistence = new PersistenceManager(root);
  const sessionId = persistence.generateId();
  const firstMarker = "FIRST EXACT PARSER DIAGNOSTIC";
  const expected = "PRESERVE THIS EXACT PARSER DIAGNOSTIC";
  const pageBoundary = 49_999;
  const prefix = `${"x".repeat(42_000)}${firstMarker}`.padEnd(pageBoundary, "y");
  const original = `${prefix}😀${"y".repeat(5000)}${expected}${"z".repeat(745_000)}`;
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "Keep the parser diagnostic" }] },
  ];
  for (let index = 0; index < 10; index++) {
    const id = `previous-${index}`;
    history.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id, type: "function", function: { name: "read", arguments: "{}" } }],
    });
    history.push({
      role: "tool",
      name: "read",
      tool_call_id: id,
      content: index === 0 ? original : `related file ${index}`,
    });
  }
  let observedArchive: string | undefined;
  let observedRecoveryInstructions: string | undefined;
  let firstPage: string | undefined;
  let secondPage: string | undefined;
  let resume = false;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as {
      messages: Array<{ role: string; content: string; tool_call_id?: string }>;
    };
    firstPage = messages.find(
      (m) => m.role === "tool" && m.tool_call_id === "recover-first",
    )?.content;
    secondPage = messages.find(
      (m) => m.role === "tool" && m.tool_call_id === "recover-second",
    )?.content;
    const system = messages.find(
      (m) => m.role === "system" && m.content.includes("[ARCHIVED TOOL RESULTS]"),
    );
    const catalog = system?.content.split("[ARCHIVED TOOL RESULTS]\n")[1]?.split("\n") ?? [];
    const archive = catalog
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line))
      .find((entry) => entry.toolCallId === "previous-0")?.path;
    if (archive) {
      observedArchive = archive;
      observedRecoveryInstructions = system?.content;
    }
    const call = resume && !secondPage && archive;
    const offset = Number(firstPage?.match(/call again with offset (\d+)/)?.[1] ?? 0);
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: firstPage ? "recover-second" : "recover-first",
              type: "function",
              function: {
                name: "RestoreContext",
                arguments: JSON.stringify({ tool_call_id: "previous-0", offset }),
              },
            },
          ],
        }
      : {
          content:
            firstPage?.includes(firstMarker) && secondPage?.includes(expected)
              ? "exact diagnostic recovered"
              : "history reviewed",
        };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  async function run(prompt: string, text: string) {
    const results: SDKMessage[] = [];
    for await (const frame of query({
      prompt,
      options: {
        cwd: root,
        resume: sessionId,
        tools: ["RestoreContext"],
        cliModule: path.resolve("src/cli.ts"),
        signal: AbortSignal.timeout(30000),
        env: {
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          WORKSPACE_ROOT: root,
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_API_KEY: "unused",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
      },
    }))
      if (frame.type === "result") results.push(frame);
    expect(results).toEqual([
      expect.objectContaining({ session_id: sessionId, is_error: false, result: text }),
    ]);
  }
  try {
    await persistence.save(sessionId, history);
    await run("Review the existing history", "history reviewed");
    const saved = await new PersistenceManager(root).load(sessionId);
    const prior = saved?.messages.find((m) => m.role === "tool" && m.tool_call_id === "previous-0");
    expect(prior).toMatchObject({ content: expect.stringContaining("[evicted:") });
    expect(observedArchive).toEqual(expect.any(String));
    expect(fs.readFileSync(required(observedArchive), "utf8")).toBe(original);
    observedArchive = undefined;
    resume = true;
    await run("Read the previous exact diagnostic", "exact diagnostic recovered");
    expect(observedArchive).toEqual(expect.any(String));
    expect(observedRecoveryInstructions).toContain("Use RestoreContext");
    expect(firstPage).toContain(`${prefix}\n[... restored`);
    expect(firstPage).toContain(`offset ${pageBoundary}`);
    expect(secondPage).toContain(original.slice(pageBoundary, pageBoundary + 50_000));
    expect(secondPage).toContain(`offset ${pageBoundary + 50_000}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 65000);

it("archives both reads when the provider reuses its tool ID and restores them after compaction", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-repeated-tool-id-"));
  const sources = ["first", "second"].map((label) => {
    const file = path.join(root, `${label}.txt`);
    fs.writeFileSync(
      file,
      Array.from({ length: 80 }, () => `${label} ${"value ".repeat(15)}`).join("\n"),
    );
    return file;
  });
  const repeatedId = "provider-read";
  const persistence = new PersistenceManager(root);
  const summary = "Both configuration files were read.";
  let firstRun = true;
  let captured: ToolResultMessage[] = [];
  let restored: string[] = [];
  let parentCallIds: string[] = [];
  let summaryCalls = 0;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as { messages: Message[] };
    const priorResults = messages.filter((message) => message.role === "tool");
    const user = messages.filter(({ role }) => role === "user").at(-1);
    let text = "configuration results captured";
    let tool: { id: string; name: string; input: Record<string, string> } | undefined;
    const overflow = () =>
      response
        .writeHead(400, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));

    if (firstRun) {
      if (priorResults.length < sources.length) {
        tool = {
          id: repeatedId,
          name: priorResults.length === 0 ? "read" : "Read",
          input: { file_path: sources[priorResults.length] },
        };
      } else if (!captured.length) {
        captured = priorResults;
        parentCallIds = messages.flatMap((entry) =>
          entry.role === "assistant" ? (entry.tool_calls ?? []).map(({ id }) => id) : [],
        );
        overflow();
        return;
      }
    } else if (JSON.stringify(user?.content).includes("Summarize the conversation so far")) {
      summaryCalls++;
      text = summary;
    } else if (
      !messages.some(({ role, content }) => role === "system" && content.includes(summary))
    ) {
      overflow();
      return;
    } else {
      const pages = priorResults.filter(({ tool_call_id }) => tool_call_id.startsWith("restore-"));
      const requested = captured[pages.length];
      if (requested) {
        tool = {
          id: `restore-${pages.length}`,
          name: "RestoreContext",
          input: { tool_call_id: requested.tool_call_id },
        };
      } else {
        restored = pages.map(({ content }) =>
          content.slice(content.indexOf("\n") + 1).replace(/\n\[\d+ms\]$/, ""),
        );
        text = "configuration results restored";
      }
    }
    const delta = tool
      ? {
          tool_calls: [
            {
              index: 0,
              id: tool.id,
              type: "function",
              function: { name: tool.name, arguments: JSON.stringify(tool.input) },
            },
          ],
        }
      : { content: text };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const run = async (prompt: string, resume?: string) => {
    const frames: SDKMessage[] = [];
    for await (const frame of query({
      prompt,
      options: {
        cwd: root,
        resume,
        tools: ["Read", "RestoreContext"],
        cliModule: path.resolve("src/cli.ts"),
        signal: AbortSignal.timeout(30_000),
        env: {
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          WORKSPACE_ROOT: root,
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_API_KEY: "fixture-unused",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
      },
    }))
      frames.push(frame);
    return frames;
  };
  try {
    const initial = await run("Read both configuration files");
    const result = initial.find(({ type }) => type === "result");
    expect(result).toMatchObject({ is_error: false, result: "configuration results captured" });
    const sessionId = result?.session_id;
    if (!sessionId) throw new Error("Missing session ID");
    const saved = await persistence.load(sessionId);
    if (!saved) throw new Error("Missing saved session");
    await persistence.save(sessionId, [
      ...saved.messages,
      ...Array.from({ length: 27 }, () => ({
        role: "assistant" as const,
        content: "Inspected related configuration",
      })),
    ]);
    for (const source of sources) fs.writeFileSync(source, "changed after reading");

    firstRun = false;
    const resumed = await run("Compact the history and restore the exact reads", sessionId);
    expect(resumed.find(({ type }) => type === "result")).toMatchObject({
      session_id: sessionId,
      is_error: false,
      result: "configuration results restored",
    });
    expect(summaryCalls).toBe(1);
    expect(captured.map(({ content }) => content)).toMatchObject([
      expect.stringContaining("first value"),
      expect.stringContaining("second value"),
    ]);
    expect(restored).toEqual(captured.map(({ content }) => content));
    const ids = captured.map(({ tool_call_id }) => tool_call_id);
    expect(ids[0]).toBe(repeatedId);
    expect(new Set(ids).size).toBe(2);
    expect(parentCallIds).toEqual(ids);
    const sdkBlocks = initial.flatMap(
      ({ message }) =>
        (message as { content?: Array<{ type: string; id?: string; tool_use_id?: string }> })
          ?.content ?? [],
    );
    expect(sdkBlocks.filter(({ type }) => type === "tool_use").map(({ id }) => id)).toEqual(ids);
    expect(
      sdkBlocks.filter(({ type }) => type === "tool_result").map(({ tool_use_id }) => tool_use_id),
    ).toEqual(ids);
    const compacted = await persistence.load(sessionId);
    expect(
      compacted?.messages
        .filter((message) => message.role === "tool")
        .map(({ tool_call_id }) => tool_call_id),
    ).toEqual(["restore-0", "restore-1"]);
    expect(
      collectToolResultArchives(compacted?.messages ?? []).map(({ toolCallId }) => toolCallId),
    ).toEqual(ids);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 65000);

it("resumes and compacts a saved image request through the real SDK, CLI and provider adapter", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-image-continuity-"));
  const original = "Match the screenshot and preserve the public API.";
  const correction = "Use the compact layout instead.";
  const summary = "Initial investigation completed.";
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jK84AAAAASUVORK5CYII=";
  const expectedImage = `data:image/png;base64,${data}`;
  const calls: string[] = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const messages = JSON.stringify(JSON.parse(body).messages);
    calls.push(messages);
    const summarizing = messages.includes("Summarize the conversation so far");
    const correcting = messages.includes(correction);
    if (!summarizing && correcting && !messages.includes(summary)) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "maximum context length exceeded" } }));
      return;
    }
    const text = summarizing
      ? summary
      : messages.includes(expectedImage) && messages.includes(original)
        ? "reference available"
        : "reference missing";
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const options = {
    cwd: root,
    cliModule: path.resolve("src/cli.ts"),
    signal: AbortSignal.timeout(35000),
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
      WORKSPACE_ROOT: root,
      LLM_API_KEY: "fixture-unused",
      LLM_PROVIDER: "custom",
      LLM_MODEL: "fixture",
      LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      CCR_USER_CONFIG_DIR: path.join(root, "user"),
      CCR_AUTO_MEMORY_EXTRACT: "0",
    },
  };
  async function result(prompt: string | ContentBlock[], resume?: string) {
    let result: SDKMessage | undefined;
    for await (const frame of query({ prompt, options: { ...options, resume } }))
      if (frame.type === "result") result = frame;
    expect(result).toMatchObject({ is_error: false, result: "reference available" });
    if (!result?.session_id) throw new Error("Missing session ID");
    return result.session_id;
  }
  try {
    const attachment: ContentBlock = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data },
    };
    const session = await result([{ type: "text", text: original }, attachment]);
    const persistence = new PersistenceManager(root);
    const saved = await persistence.load(session);
    if (!saved) throw new Error("Missing first CLI snapshot");
    saved.messages.push(
      ...Array.from({ length: 28 }, (_, index) => ({
        role: "assistant" as const,
        content: `Read source module ${index} and noted its exports.`,
      })),
    );
    await persistence.save(session, saved.messages);
    expect(await result(correction, session)).toBe(session);
    const compacted = await persistence.load(session);
    expect(compacted?.messages.length).toBeLessThan(saved.messages.length);
    expect(compacted?.messages.find((message) => message.role === "user")?.content).toContainEqual(
      attachment,
    );
    expect(
      calls.filter((request) => request.includes("Summarize the conversation so far")),
    ).toHaveLength(1);
    const retried = calls.at(-1) ?? "";
    expect(retried).toContain(correction);
    expect(retried).toContain(summary);
    expect(retried.split(expectedImage)).toHaveLength(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45000);

it("continues after interruption and resumes the same session in a new SDK-owned CLI", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-continuity-"));
  const original = path.join(root, "unapproved.txt");
  const approved = path.join(root, "approved.txt");
  let queuedStarted!: () => void;
  const queuedPending = new Promise<void>((resolve) => {
    queuedStarted = resolve;
  });
  let releaseQueued!: () => void;
  const queuedRelease = new Promise<void>((resolve) => {
    releaseQueued = resolve;
  });
  let timeoutStarted!: () => void;
  const timeoutRequest = new Promise<void>((resolve) => {
    timeoutStarted = resolve;
  });
  const requests: Array<{ model: string; messages: Array<{ role: string; content: unknown }> }> =
    [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    let lastUser = payload.messages.length - 1;
    while (lastUser >= 0 && payload.messages[lastUser].role !== "user") lastUser--;
    const user = JSON.stringify(payload.messages[lastUser].content);
    const resumed = user.includes("RESUMED_CHECK");
    if (user.includes("TIMEOUT_CHECK")) {
      timeoutStarted();
      return;
    }
    if (user.includes("CLOSE_SECOND")) {
      queuedStarted();
      await queuedRelease;
    }
    const hasResult = payload.messages
      .slice(lastUser + 1)
      .some((message: { role: string }) => message.role === "tool");
    const complete = hasResult || user.includes("CLOSE_FIRST");
    const delta = !complete
      ? {
          tool_calls: [
            {
              index: 0,
              id: `tool-${requests.length}`,
              type: "function",
              function: {
                name: resumed ? "read" : "write",
                arguments: JSON.stringify(
                  resumed
                    ? { file_path: approved }
                    : { file_path: original, content: "unapproved" },
                ),
              },
            },
          ],
        }
      : { content: resumed ? "restored file verified" : "approved write complete" };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: !complete ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const options = {
    cwd: root,
    cliModule: path.resolve("src/cli.ts"),
    signal: AbortSignal.timeout(45000),
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
      WORKSPACE_ROOT: root,
      LLM_API_KEY: "fixture-unused",
      LLM_PROVIDER: "custom",
      LLM_MODEL: "fixture-initial",
      LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      CCR_USER_CONFIG_DIR: path.join(root, "user"),
      CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
      PERMISSION_MODE: "default",
    },
  };
  let releaseSecond!: () => void;
  const secondReady = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  let releaseMalformed!: () => void;
  const malformedReady = new Promise<void>((resolve) => {
    releaseMalformed = resolve;
  });
  let approvalStarted!: () => void;
  const pendingApproval = new Promise<void>((resolve) => {
    approvalStarted = resolve;
  });
  let producerClosed = false;
  let firstCancelled = false;
  async function* prompts(): AsyncGenerator<string | ContentBlock[]> {
    try {
      yield "INTERRUPT_WRITE";
      await secondReady;
      yield "WRITE_NEXT";
      await malformedReady;
      yield [
        {
          type: "image",
          source: { type: "url", url: "invalid-image-uri", media_type: "image/png" },
        },
      ];
    } finally {
      producerClosed = true;
    }
  }
  let callbacks = 0;
  const stream = query({
    prompt: prompts(),
    options: {
      ...options,
      canUseTool: async (_name, _input, context) => {
        if (++callbacks === 1) {
          approvalStarted();
          return new Promise((resolve) => {
            context.signal.addEventListener(
              "abort",
              () => {
                firstCancelled = true;
                resolve({ behavior: "deny" });
              },
              { once: true },
            );
          });
        }
        return {
          behavior: "allow",
          updatedInput: { file_path: approved, content: "approved by TypeScript" },
        };
      },
    },
  });
  // Control must progress independently of both message consumption and input.
  const interrupt = pendingApproval.then(() => stream.interrupt());
  void interrupt.catch(() => {});
  try {
    const results: SDKMessage[] = [];
    const terminalFailures: SDKMessage[] = [];
    for await (const message of stream) {
      if (message.type !== "result") continue;
      if (message.error_scope === "session") {
        terminalFailures.push(message);
        continue;
      }
      results.push(message);
      if (results.length === 1) {
        expect(message.is_error).toBe(true);
        expect(firstCancelled).toBe(true);
        await interrupt;
        await stream.setModel("fixture-next");
        await stream.setPermissionMode("default");
        releaseSecond();
      }
      if (results.length === 2) releaseMalformed();
    }
    expect(results).toHaveLength(2);
    expect(results[1].is_error).toBe(false);
    expect(results[1].session_id).toBe(results[0].session_id);
    expect(terminalFailures).toMatchObject([
      {
        is_error: true,
        session_id: results[1].session_id,
        errors: [expect.stringContaining("Invalid stream-json image source")],
      },
    ]);
    expect(terminalFailures[0]).not.toHaveProperty("input_id");
    expect(producerClosed).toBe(true);
    expect(callbacks).toBe(2);
    expect(fs.existsSync(original)).toBe(false);
    expect(fs.readFileSync(approved, "utf8")).toBe("approved by TypeScript");
    const restored: SDKMessage[] = [];
    for await (const message of query({
      prompt: "RESUMED_CHECK",
      options: { ...options, resume: results[1].session_id },
    }))
      restored.push(message);
    const result = restored.find((message) => message.type === "result");
    expect(result?.is_error).toBe(false);
    expect(result?.session_id).toBe(results[0].session_id);
    const ids = [...results, result].map((frame) => frame?.input_id);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(3);
    expect(result?.result).toBe("restored file verified");
    expect(requests.some((request) => request.model === "fixture-next")).toBe(true);
    expect(JSON.stringify(requests)).not.toContain("invalid-image-uri");
    const history = JSON.stringify(requests.at(-1)?.messages);
    expect(history).toContain("WRITE_NEXT");
    expect(history).toContain("approved write complete");
    expect(history).toContain("approved by TypeScript");
    const readResult = requests.at(-1)?.messages.at(-1);
    expect(readResult?.role).toBe("tool");
    expect(JSON.stringify(readResult?.content)).toContain("approved by TypeScript");

    // Both prompts are already submitted. The queued model response would
    // write original with bypass permissions if close merely drained EOF.
    async function* queuedPrompts() {
      yield "CLOSE_FIRST";
      yield "CLOSE_SECOND";
    }
    const queued = query({
      prompt: queuedPrompts(),
      options: {
        ...options,
        env: { ...options.env, PERMISSION_MODE: "bypassPermissions" },
      },
    });
    try {
      for await (const message of queued) {
        if (message.type !== "result") continue;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("queued turn did not start")), 10000);
          void queuedPending.then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        releaseQueued();
        break; // SDK return must stop the pending turn, not drain it via EOF.
      }
      expect(fs.existsSync(original)).toBe(false);
    } finally {
      releaseQueued();
      await queued.return(undefined);
    }

    const deadline = new AbortController();
    let timedOutAtProvider = false;
    void timeoutRequest.then(() => {
      timedOutAtProvider = true;
      const timer = AbortSignal.timeout(25);
      timer.addEventListener("abort", () => deadline.abort(timer.reason), { once: true });
    });
    const timedResults: SDKMessage[] = [];
    await expect(async () => {
      for await (const message of query({
        prompt: "TIMEOUT_CHECK",
        options: {
          ...options,
          resume: results[1].session_id,
          signal: AbortSignal.any([deadline.signal, AbortSignal.timeout(12000)]),
        },
      })) {
        if (message.type === "result") timedResults.push(message);
      }
    }).rejects.toMatchObject({ name: "AbortError", cause: { name: "TimeoutError" } });
    expect(timedOutAtProvider).toBe(true);
    expect(
      timedResults.every(
        (frame) => frame.is_error && frame.input_id && !ids.includes(frame.input_id),
      ),
    ).toBe(true);

    const retried: SDKMessage[] = [];
    for await (const message of query({
      prompt: "RESUMED_CHECK after timeout",
      options: { ...options, resume: results[1].session_id },
    })) {
      if (message.type === "result") retried.push(message);
    }
    expect(retried).toHaveLength(1);
    expect(retried[0]).toMatchObject({
      is_error: false,
      session_id: results[1].session_id,
      input_id: expect.any(String),
    });
    expect(ids).not.toContain(retried[0].input_id);
    expect(timedResults.map((frame) => frame.input_id)).not.toContain(retried[0].input_id);
  } finally {
    releaseQueued();
    releaseSecond();
    releaseMalformed();
    await stream.return(undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60000);

async function* manualCompactionPrompts(...prompts: SDKPrompt[]) {
  yield* prompts;
}

async function openManualCompactionGateway() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-manual-compact-"));
  const source = path.join(root, "routing.txt");
  const readId = "manual-compact-read";
  const requests: Array<{ user: string; messages: Message[] }> = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { messages } = JSON.parse(body) as { messages: Message[] };
    const latestUser = messages.filter(({ role }) => role === "user").at(-1);
    const user = JSON.stringify(latestUser?.content ?? "");
    requests.push({ user, messages });
    const previousRead = messages.find(
      (message): message is ToolResultMessage =>
        message.role === "tool" && message.tool_call_id === readId,
    );
    const shouldRead = user.includes("SEED_MANUAL_COMPACTION") && !previousRead;
    let text = "routing task acknowledged";
    if (user.includes("Summarize the conversation so far")) {
      const constraint = JSON.stringify(messages).match(/keep route [a-f\d-]{36}/)?.[0];
      const observed = previousRead?.content.match(/Routing key: [a-f\d-]{36}/)?.[0];
      text = `Continuation summary. ${constraint ?? "Missing constraint"}. ${observed ?? "Missing routing key"}.`;
    }
    const delta = shouldRead
      ? {
          tool_calls: [
            {
              index: 0,
              id: readId,
              type: "function",
              function: { name: "Read", arguments: JSON.stringify({ file_path: source }) },
            },
          ],
        }
      : { content: text };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: shouldRead ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  async function run(prompt: SDKPrompt | AsyncIterable<SDKPrompt>, resume?: string) {
    const frames: SDKMessage[] = [];
    const pids: number[] = [];
    for await (const frame of query({
      prompt,
      options: {
        cwd: root,
        resume,
        tools: ["Read"],
        cliModule: path.resolve("src/cli.ts"),
        signal: AbortSignal.timeout(30_000),
        onDiagnostic(event) {
          if (event.type === "process_spawned" && typeof event.pid === "number")
            pids.push(event.pid);
        },
        env: {
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          WORKSPACE_ROOT: root,
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_API_KEY: "fixture-unused",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_FAST_MODEL: "",
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
      },
    }))
      frames.push(frame);
    return { frames, pids };
  }

  async function close() {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }

  return { close, requests, run, source, readId };
}

it("manually compacts real user and Read history and resumes the summary in a new SDK-owned CLI", async () => {
  const gateway = await openManualCompactionGateway();
  const constraint = `keep route ${randomUUID()}`;
  const routingKey = `Routing key: ${randomUUID()}`;
  const rawToolExcerpt = `raw implementation detail ${randomUUID()}`;
  const unsummarizedPrompt = `old preliminary sketch ${randomUUID()}`;
  const recentPrompt = "Final recent instruction: preserve dispatch ordering.";
  try {
    fs.writeFileSync(
      gateway.source,
      `${routingKey}\n${rawToolExcerpt}\n${"unneeded detail\n".repeat(70)}`,
    );
    const initial = await gateway.run(
      manualCompactionPrompts(
        `SEED_MANUAL_COMPACTION. Inspect routing.txt and ${constraint}. ${unsummarizedPrompt}.`,
        ...Array.from({ length: 11 }, (_, index) => `Reviewed recent routing detail ${index + 1}.`),
        recentPrompt,
      ),
    );
    const initialResults = initial.frames.filter(({ type }) => type === "result");
    expect(initialResults).toHaveLength(13);
    expect(initialResults.every(({ is_error }) => is_error === false)).toBe(true);
    const sessionId = initialResults[0].session_id;
    if (!sessionId) throw new Error("Missing session ID");
    const read = gateway.requests
      .flatMap(({ messages }) => messages)
      .find((message) => message.role === "tool" && message.tool_call_id === gateway.readId);
    expect(read).toMatchObject({ content: expect.stringContaining(routingKey) });
    expect(read).toMatchObject({ content: expect.stringContaining(rawToolExcerpt) });
    fs.writeFileSync(gateway.source, "routing key changed after inspection\n");

    const requestsBeforeCompact = gateway.requests.length;
    const compacted = await gateway.run(
      manualCompactionPrompts("/compact", "CHECK_SAME_CLI_SUMMARY"),
      sessionId,
    );
    const requestsAfterCompact = gateway.requests.slice(requestsBeforeCompact);
    expect(requestsAfterCompact.map(({ user }) => user)).toEqual([
      expect.stringContaining("Summarize the conversation so far"),
      expect.stringContaining("CHECK_SAME_CLI_SUMMARY"),
    ]);
    const summaryInput = JSON.stringify(requestsAfterCompact[0].messages);
    expect(summaryInput).toContain(constraint);
    expect(summaryInput).toContain(routingKey);
    expect(summaryInput).toContain(rawToolExcerpt);

    const results = compacted.frames.filter(({ type }) => type === "result");
    expect(results).toMatchObject([
      { session_id: sessionId, is_error: false, input_id: expect.any(String) },
      { session_id: sessionId, is_error: false, input_id: expect.any(String) },
    ]);
    const boundaries = compacted.frames.filter(({ subtype }) => subtype === "compact_boundary");
    expect(boundaries).toMatchObject([
      {
        type: "system",
        session_id: sessionId,
        input_id: results[0].input_id,
        compact_metadata: { trigger: "manual", persisted: true },
      },
    ]);
    const { pre_messages, post_messages } = boundaries[0].compact_metadata ?? {};
    if (typeof pre_messages !== "number" || typeof post_messages !== "number")
      throw new Error("Missing compaction message counts");
    expect(post_messages).toBeGreaterThan(0);
    expect(post_messages).toBeLessThan(pre_messages);
    expect(compacted.frames.indexOf(boundaries[0])).toBeLessThan(
      compacted.frames.indexOf(results[0]),
    );
    expect(results[0].input_id).not.toBe(results[1].input_id);

    const resumed = await gateway.run("CHECK_NEW_CLI_SUMMARY", sessionId);
    expect(resumed.frames.filter(({ type }) => type === "result")).toMatchObject([
      { session_id: sessionId, is_error: false, input_id: expect.any(String) },
    ]);
    expect([initial.pids, compacted.pids, resumed.pids].map(({ length }) => length)).toEqual([
      1, 1, 1,
    ]);
    expect(new Set([...initial.pids, ...compacted.pids, ...resumed.pids]).size).toBe(3);
    const resumedInput = gateway.requests.find(({ user }) =>
      user.includes("CHECK_NEW_CLI_SUMMARY"),
    );
    expect(resumedInput).toBeDefined();
    for (const request of [requestsAfterCompact[1], resumedInput]) {
      const history = JSON.stringify(request?.messages);
      expect(history).toContain(`Continuation summary. ${constraint}. ${routingKey}.`);
      expect(history).toContain(recentPrompt);
      expect(history).not.toContain(unsummarizedPrompt);
      expect(history).not.toContain(rawToolExcerpt);
      expect(history).not.toContain(gateway.readId);
      expect(history).not.toContain('"/compact"');
    }
  } finally {
    await gateway.close();
  }
}, 65_000);

it("keeps short history unchanged and does not send /compact to the model", async () => {
  const gateway = await openManualCompactionGateway();
  try {
    const prior = `Keep short-history requirement ${randomUUID()}.`;
    const next = "Check continuity after short-history compaction.";
    const { frames } = await gateway.run(
      manualCompactionPrompts(prior, [{ type: "text", text: "/compact" }], next),
    );
    const results = frames.filter(({ type }) => type === "result");
    expect(results).toHaveLength(3);
    expect(results.every(({ is_error }) => is_error === false)).toBe(true);
    expect(new Set(results.map(({ input_id }) => input_id)).size).toBe(3);
    expect(new Set(results.map(({ session_id }) => session_id)).size).toBe(1);
    expect(frames.some(({ subtype }) => subtype === "compact_boundary")).toBe(false);
    expect(gateway.requests.map(({ user }) => user)).toEqual([
      expect.stringContaining(prior),
      expect.stringContaining(next),
    ]);
    expect(JSON.stringify(gateway.requests[1].messages)).toContain(prior);
  } finally {
    await gateway.close();
  }
}, 45_000);
