import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { PersistenceManager } from "../persistence.js";
import { listRuns } from "../subagent-store.js";
import type { Message } from "../types.js";

const execute = promisify(execFile);

it.each([
  "completed",
  "in progress",
  "being saved",
  "in progress, with later context compaction",
])("recovers a tool batch that was %s when the CLI was killed", async (boundary) => {
  const compacts = boundary === "in progress, with later context compaction";
  const partialBatch = boundary === "in progress" || compacts;
  const interruptedSave = boundary === "being saved";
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
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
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
      if (!interruptedSave) reachedBatch();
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
        JSON.stringify({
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
        }) + "\n",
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
        content: expect.stringContaining(interruptedSave ? "outcome is unknown" : "amount.mjs"),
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
    expect(resumedHistory?.filter((entry) => entry.role === "tool")).toEqual(
      expect.arrayContaining(expectedResults),
    );
    expect(fs.existsSync(path.join(root, "unexpected-replay.txt"))).toBe(false);
    if (compacts) {
      expect(summaryCalls).toBe(3);
      expect(
        summaryInputs.slice(1).every((messages) => messages.length < summaryInputs[0]!.length),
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

it("recovers both active worktree agents from their parent tool calls after a hard stop", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-parallel-agent-recovery-"));
  const roles = ["parser", "renderer"] as const;
  type Role = (typeof roles)[number];
  const source = (role: Role) => `src/${role}.mjs`;
  const contents = (value: string) => `export const mode = ${JSON.stringify(value)};\n`;
  const base = contents("baseline");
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
  const workerHistories = new Map<Role, Message[]>();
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
    const messages: Message[] = JSON.parse(raw).messages;
    let userIndex = messages.length - 1;
    while (userIndex >= 0 && messages[userIndex].role !== "user") userIndex--;
    const user = JSON.stringify(messages[userIndex]?.content) ?? "";
    const results = messages.slice(userIndex + 1).filter(({ role }) => role === "tool");
    let calls: ReturnType<typeof call>[] = [];
    let report = "recovery complete";
    if (user.includes("START_PARALLEL")) {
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
      calls = roles.flatMap((role) => {
        const partial = messages.find(
          (message) => message.role === "tool" && message.tool_call_id === `parent-${role}`,
        );
        const id =
          typeof partial?.content === "string"
            ? partial.content.match(/resume:\s*"(revision-worker-[\w.-]+)"/)?.[1]
            : undefined;
        return id
          ? [call(`recover-${role}`, "Agent", { resume: id, prompt: `VERIFY_${role}` })]
          : [];
      });
      if (calls.length !== 2) report = "worker identities missing";
    } else {
      const role = roles.find(
        (entry) => user.includes(`DRAFT_${entry}`) || user.includes(`VERIFY_${entry}`),
      );
      if (role) {
        const verifying = user.includes(`VERIFY_${role}`);
        const stage = verifying ? `verify-${role}` : `draft-${role}`;
        if (verifying && !results.length) workerHistories.set(role, messages);
        if (!results.length) calls = [call(`${stage}-read`, "read", { file_path: source(role) })];
        if (results.length === 1)
          calls = [
            call(`${stage}-edit`, "edit", {
              file_path: source(role),
              old_string: verifying ? contents(`${role}-draft`).trimEnd() : base.trimEnd(),
              new_string: contents(`${role}-${verifying ? "verified" : "draft"}`).trimEnd(),
            }),
          ];
        if (!verifying && results.length === 2) {
          staged.add(role);
          return; // Both workers remain active until the CLI is killed.
        }
        report = `${role} verified`;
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
  const child = spawn(process.execPath, [...argv, "START_PARALLEL"], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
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
    await expect
      .poll(() => [...staged].sort(), { timeout: 18000, message: stderr })
      .toEqual([...roles]);
    expect(child.kill("SIGKILL")).toBe(true);
    expect(await closed).toBe("SIGKILL");
    expect(frames(stdout).some((frame) => frame.type === "result")).toBe(false);
    const sessionId: string = frames(stdout).find(
      (frame) => frame.type === "system" && frame.subtype === "init",
    ).session_id;
    const interrupted = listRuns(root, sessionId);
    expect(interrupted).toHaveLength(2);
    const snapshot = await new PersistenceManager(root).load(sessionId);
    for (const role of roles) {
      const record = interrupted.find(({ prompt }) => prompt === `DRAFT_${role}`)!;
      expect(record.status).toBe("interrupted");
      expect(snapshot?.messages).toContainEqual(
        expect.objectContaining({
          role: "tool",
          tool_call_id: `parent-${role}`,
          outcomeUnknown: true,
          toolInvocationId: record.toolInvocationIds?.[0],
        }),
      );
      expect(record.messages).toContainEqual(
        expect.objectContaining({ role: "tool", tool_call_id: `draft-${role}-edit` }),
      );
      expect(fs.readFileSync(path.join(record.worktree!.path, source(role)), "utf8")).toBe(
        contents(`${role}-draft`),
      );
    }

    await run("CHECK_FORK", "--resume", sessionId, "--fork-session");
    expect(forkHistory).toBeDefined();
    for (const record of interrupted)
      expect(JSON.stringify(forkHistory)).not.toContain(record.agentId);

    const resumed = await run(
      "RECOVER_PARENT: continue and verify both drafts",
      "--resume",
      sessionId,
    );
    expect(frames(resumed.stdout).find((frame) => frame.type === "result")).toMatchObject({
      session_id: sessionId,
      is_error: false,
    });
    const completed = listRuns(root, sessionId);
    expect(completed).toHaveLength(2);
    for (const role of roles) {
      const original = interrupted.find(({ prompt }) => prompt === `DRAFT_${role}`)!;
      const record = completed.find(({ agentId }) => agentId === original.agentId)!;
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
          content: expect.stringContaining("outcome is unknown"),
        }),
      );
      expect(workerHistories.get(role)).toContainEqual(
        expect.objectContaining({ role: "tool", tool_call_id: `draft-${role}-edit` }),
      );
      expect(record).toMatchObject({ status: "completed", worktree: original.worktree });
      expect(fs.readFileSync(path.join(record.worktree!.path, source(role)), "utf8")).toBe(
        contents(`${role}-verified`),
      );
      expect(fs.readFileSync(path.join(root, source(role)), "utf8")).toBe(base);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed.catch(() => {});
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60000);
