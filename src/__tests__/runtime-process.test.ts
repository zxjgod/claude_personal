import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { pathToFileURL } from "node:url";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SubagentRunRecord } from "../subagent-store.js";
import type { Message, ToolResultMessage } from "../types.js";
import { required } from "./fixtures/required.js";

const fixture = path.resolve("src/__tests__/fixtures/runtime-process.ts");
const workflowFixture = path.resolve("src/__tests__/fixtures/workflow-runtime-process.ts");
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-runtime-process-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});
const args = (mode: string, sessionId = "owner", runId = "", value = "original") => [
  "--import",
  "tsx",
  mode.startsWith("workflow-") ? workflowFixture : fixture,
  mode,
  root,
  sessionId,
  runId,
  value,
];
const env = () => ({ ...process.env, CCR_USER_CONFIG_DIR: path.join(root, "user") });

async function crashAfterSave(
  mode = "seed",
): Promise<{ runId?: string; savedAt?: number; parked?: string[] }> {
  const child = spawn(process.execPath, args(mode), {
    env: env(),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<void>((resolve, reject) => {
    child.once("close", () => resolve());
    child.once("error", reject);
  });
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  const lines = readline.createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
  try {
    for await (const line of lines) {
      const result = JSON.parse(line);
      if (result.ready) return result;
    }
    throw new Error(`fixture exited before save: ${stderr}`);
  } finally {
    clearTimeout(timer);
    lines.close();
    child.kill("SIGKILL");
    await closed;
  }
}

function restore(mode = "restore", sessionId = "owner", runId = "", value = "original") {
  const result = spawnSync(process.execPath, args(mode, sessionId, runId, value), {
    env: env(),
    windowsHide: true,
    timeout: 30000,
    encoding: "utf8",
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `Runtime fixture ${mode} failed (pid=${result.pid}, status=${result.status}, signal=${result.signal}).\n` +
        `stderr:\n${result.stderr ?? ""}\nstdout:\n${result.stdout ?? ""}`,
      { cause: result.error },
    );
  }
  return JSON.parse(result.stdout.trim());
}

it("reports the runtime fixture exit status and stderr when a child fails", () => {
  expect(() => restore("missing-diagnostic-mode")).toThrow(
    /missing-diagnostic-mode failed \(pid=\d+, status=1, signal=null\)\.[\s\S]*stderr:[\s\S]*Unknown fixture mode: missing-diagnostic-mode/,
  );
});

function writer(
  mode:
    | "checkpoints-write"
    | "tasks-write"
    | "background-write"
    | "queue-write"
    | "team-write"
    | "team-send"
    | "agent-run"
    | "agent-checkpoint"
    | "workflow-hold-retry",
  name: string,
  parameter = "",
  overrides: NodeJS.ProcessEnv = {},
) {
  const child = spawn(process.execPath, args(mode, "owner", parameter, name), {
    env: { ...env(), ...overrides },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = readline.createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  const closed = new Promise<NodeJS.Signals | null>((resolve) =>
    child.once("close", (_code, signal) => resolve(signal)),
  );
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  const timer = setTimeout(
    () => child.kill(),
    mode.startsWith("agent-") || mode.startsWith("team-") || mode === "checkpoints-write"
      ? 45000
      : 15000,
  );
  async function read() {
    const line = await messages.next();
    if (line.done) throw new Error(`Runtime writer exited: ${stderr}`);
    return JSON.parse(line.value);
  }
  return {
    read,
    write: (command: string) => child.stdin.write(`${command}\n`),
    async send(command: "save" | "finish" | "save-background" | "reload" | "enqueue") {
      child.stdin.write(`${command}\n`);
      expect(await read()).toMatchObject({ saved: true });
    },
    async take(confirm = true) {
      child.stdin.write(confirm ? "take\n" : "claim\n");
      return (await read()).prompt;
    },
    confirm: () => child.stdin.write("confirm\n"),
    async close(signal?: NodeJS.Signals) {
      clearTimeout(timer);
      child.stdin.end();
      if (child.exitCode === null) child.kill(signal);
      const result = await closed;
      lines.close();
      return result;
    },
  };
}

it("honors the current worktree requirement across Agent and Task processes", async () => {
  const git = (...command: string[]) =>
    execFileSync("git", command, {
      cwd: root,
      windowsHide: true,
      timeout: 10000,
      encoding: "utf8",
    });
  git("init", "--quiet", "--template=");
  git("config", "core.hooksPath", path.join(root, ".git", "no-hooks"));
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "--quiet",
    "-m",
    "baseline",
  );
  const receipt = "receipt.txt";
  const requests: Message[][] = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as { messages: Message[] };
    requests.push(messages);
    let user = messages.length - 1;
    while (user >= 0 && messages[user].role !== "user") user--;
    const prompt = JSON.stringify(messages[user]?.content);
    const prior = messages
      .slice(user + 1)
      .find((message): message is ToolResultMessage => message.role === "tool");
    const call = !prior
      ? prompt.includes("Review")
        ? { id: "review-read", name: "read", input: { filePath: receipt } }
        : {
            id: "draft-write",
            name: "write",
            input: {
              filePath: receipt,
              content: prompt.includes("Isolated") ? "isolated draft" : "main draft",
            },
          }
      : undefined;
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
          content: prior?.content?.includes("isolated draft")
            ? "Original isolated draft verified"
            : "Draft acknowledged",
        };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const invoke = async (
    tool: "agent" | "task",
    input: { prompt: string; resume?: string; isolation?: "worktree" },
    requirement: string,
  ) => {
    const child = writer("agent-checkpoint", tool, baseURL, {
      CCR_AGENT_WORKTREE_TYPES: requirement,
    });
    try {
      expect(await child.read()).toEqual({ ready: true });
      child.write(JSON.stringify(input));
      return await child.read();
    } finally {
      await child.close();
    }
  };
  try {
    const original = await invoke("task", { prompt: "Main draft" }, "");
    expect(original.isError).toBe(false);
    const originalId: string = original.result.metadata.agentId;
    const file = path.join(root, ".claude", "sessions", "subagents-owner", `${originalId}.json`);
    const snapshot = fs.readFileSync(file);
    const initialRequests = requests.length;
    expect(fs.readFileSync(path.join(root, receipt), "utf8")).toBe("main draft");
    for (const tool of ["agent", "task"] as const) {
      const rejected = await invoke(
        tool,
        { prompt: "Review", resume: originalId },
        "general-purpose",
      );
      expect(rejected).toMatchObject({
        isError: true,
        formatted: expect.stringContaining("has no original worktree"),
      });
    }
    const switched = await invoke(
      "agent",
      { prompt: "Review", resume: originalId, isolation: "worktree" },
      "",
    );
    expect(switched).toMatchObject({
      isError: true,
      formatted: expect.stringContaining("has no original worktree"),
    });
    expect(requests).toHaveLength(initialRequests);
    expect(fs.readFileSync(file)).toEqual(snapshot);
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);

    const isolated = await invoke("task", { prompt: "Isolated draft" }, "general-purpose");
    expect(isolated).toMatchObject({
      isError: false,
      result: {
        metadata: {
          isolationEnforced: true,
          agentId: expect.any(String),
          worktreePath: expect.any(String),
        },
      },
    });
    const { agentId, worktreePath } = isolated.result.metadata;
    const resumed = await invoke("agent", { prompt: "Review", resume: agentId }, "general-purpose");
    expect(resumed).toMatchObject({
      isError: false,
      formatted: expect.stringContaining("Original isolated draft verified"),
      result: { metadata: { agentId, worktreePath, isolationEnforced: true } },
    });
    expect(fs.readFileSync(path.join(root, receipt), "utf8")).toBe("main draft");
    expect(fs.readFileSync(path.join(worktreePath, receipt), "utf8")).toBe("isolated draft");
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 55000);

it("rewinds binary originals and turn boundaries byte-for-byte in a fresh process", async () => {
  const tracked = path.join(root, "tracked.bin");
  const firstWritten = path.join(root, "first-written.bin");
  const original = Buffer.from([0x89, 0x00, 0xff, 0x0d, 0x0a]);
  const betweenTurns = Buffer.from([0xfe, 0xed, 0x00, 0x0a, 0x81]);
  fs.writeFileSync(tracked, original);
  fs.writeFileSync(firstWritten, original);
  expect(restore("checkpoints-seed")).toEqual({ ready: true });

  const editing = writer("checkpoints-write", "replacement");
  try {
    expect(await editing.read()).toEqual({ turns: [1] });
    editing.write("begin");
    expect(await editing.read()).toEqual({ turn: 2 });
    editing.write(path.basename(tracked));
    expect(await editing.read()).toEqual({ written: path.basename(tracked) });
    await editing.send("save");

    // Replace a tracked file between turns so target 3 restores a boundary blob.
    fs.writeFileSync(tracked, betweenTurns);
    editing.write("begin");
    expect(await editing.read()).toEqual({ turn: 3 });
    for (const file of [tracked, firstWritten]) {
      editing.write(path.basename(file));
      expect(await editing.read()).toEqual({ written: path.basename(file) });
      expect(fs.readFileSync(file, "utf8")).toBe("replacement");
    }
    await editing.send("save");
  } finally {
    await editing.close();
  }

  const resumed = writer("checkpoints-write", "unused");
  try {
    expect(await resumed.read()).toEqual({ turns: [1, 2, 3] });
    resumed.write("rewind");
    expect(await resumed.read()).toEqual({
      restored: [fs.realpathSync.native(tracked), fs.realpathSync.native(firstWritten)],
      deleted: [],
    });
  } finally {
    await resumed.close();
  }
  expect(fs.readFileSync(tracked)).toEqual(betweenTurns);
  expect(fs.readFileSync(firstWritten)).toEqual(original);
}, 45000);

it("preserves existing file permissions and hard links when rewinding after resume", async () => {
  const source = path.join(root, "linked.txt");
  const alias = path.join(root, "alias.txt");
  const executable = path.join(root, "script.sh");
  const checkMode = process.platform !== "win32";
  const targets = checkMode ? [source, executable] : [source];
  const original = Buffer.from([0x89, 0x00, 0xff, 0x0d, 0x0a]);
  fs.writeFileSync(source, original);
  fs.linkSync(source, alias);
  const identity = fs.statSync(source, { bigint: true });
  if (checkMode) {
    fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(executable, 0o751);
  }

  expect(restore("checkpoints-seed")).toEqual({ ready: true });
  const editing = writer("checkpoints-write", "replacement");
  try {
    expect(await editing.read()).toEqual({ turns: [1] });
    editing.write("begin");
    expect(await editing.read()).toEqual({ turn: 2 });
    for (const file of targets) {
      editing.write(path.basename(file));
      expect(await editing.read()).toEqual({ written: path.basename(file) });
      expect(fs.readFileSync(file, "utf8")).toBe("replacement");
    }
    await editing.send("save");
  } finally {
    await editing.close();
  }
  expect(fs.readFileSync(alias, "utf8")).toBe("replacement");
  if (checkMode) expect(fs.statSync(executable).mode & 0o777).toBe(0o751);

  const resumed = writer("checkpoints-write", "unused");
  try {
    expect(await resumed.read()).toEqual({ turns: [1, 2] });
    resumed.write("rewind");
    expect(await resumed.read()).toEqual({
      restored: targets.map((file) => fs.realpathSync.native(file)),
      deleted: [],
    });
  } finally {
    await resumed.close();
  }
  expect([source, alias].map((file) => fs.readFileSync(file))).toEqual([original, original]);
  for (const file of [source, alias]) {
    expect(fs.statSync(file, { bigint: true })).toMatchObject({
      dev: identity.dev,
      ino: identity.ino,
      nlink: 2n,
    });
  }
  if (checkMode) {
    expect(fs.readFileSync(executable, "utf8")).toBe("#!/bin/sh\nexit 0\n");
    expect(fs.statSync(executable).mode & 0o777).toBe(0o751);
  }
}, 45000);

it("rewinds tracked hard-link aliases to the correct shared preimage in each turn", async () => {
  const source = path.join(root, "a.txt");
  const alias = path.join(root, "b.txt");
  fs.writeFileSync(source, "original");
  fs.linkSync(source, alias);
  const readBoth = () => [source, alias].map((file) => fs.readFileSync(file, "utf8"));
  expect(restore("checkpoints-seed")).toEqual({ ready: true });

  for (const [index, { file, text }] of [
    { file: source, text: "first write" },
    { file: alias, text: "second write" },
  ].entries()) {
    const editing = writer("checkpoints-write", text);
    try {
      expect(await editing.read()).toEqual({ turns: index === 0 ? [1] : [1, 2] });
      editing.write("begin");
      expect(await editing.read()).toEqual({ turn: index + 2 });
      editing.write(path.basename(file));
      expect(await editing.read()).toEqual({ written: path.basename(file) });
      await editing.send("save");
    } finally {
      await editing.close();
    }
  }
  expect(readBoth()).toEqual(["second write", "second write"]);

  const resumed = writer("checkpoints-write", "unused");
  try {
    expect(await resumed.read()).toEqual({ turns: [1, 2, 3] });
    // The fork rewinds shared files to turn 3 without pruning the source history.
    resumed.write("fork-rewind");
    expect(await resumed.read()).toEqual({ rewindStarted: true });
    expect((await resumed.read()).failures).toBeUndefined();
    expect(readBoth()).toEqual(["first write", "first write"]);

    // Both aliases are still tracked in the original history; only the earlier
    // preimage represents the inode before either name was written.
    resumed.write("rewind:2");
    expect((await resumed.read()).failures).toBeUndefined();
    expect(readBoth()).toEqual(["original", "original"]);
    expect(fs.statSync(source, { bigint: true }).ino).toBe(
      fs.statSync(alias, { bigint: true }).ino,
    );
  } finally {
    await resumed.close();
  }
}, 45000);

it("keeps identical prompts and rewinds their distinct file checkpoints after interleaved saves", async () => {
  expect(restore("checkpoints-seed")).toEqual({ ready: true });
  const first = writer("checkpoints-write", "first");
  const second = writer("checkpoints-write", "second");
  async function writeFile(process: ReturnType<typeof writer>, name: string) {
    process.write(name);
    expect(await process.read()).toEqual({ written: name });
  }
  try {
    expect(await Promise.all([first.read(), second.read()])).toEqual([
      { turns: [1] },
      { turns: [1] },
    ]);
    first.write("begin");
    expect(await first.read()).toEqual({ turn: 2 });
    await writeFile(first, "shared.txt");
    second.write("begin");
    expect(await second.read()).toEqual({ turn: 3 });
    await writeFile(second, "shared.txt");
    await writeFile(second, "second.txt");
    await second.send("save");
    first.write("rewind");
    expect(await first.read()).toMatchObject({
      restored: [],
      deleted: [],
      failures: [{ error: expect.stringContaining("newer turn") }],
    });
    await writeFile(first, "late.txt");
    await first.send("save");
    const saved = restore("checkpoints-inspect");
    expect(saved.turns.map(({ turn }: { turn: number }) => turn)).toEqual([1, 2, 3]);
    expect(saved.messages.filter((message: { role: string }) => message.role === "user")).toEqual([
      expect.objectContaining({ checkpoint: { sessionId: "owner", turn: 1 } }),
      expect.objectContaining({
        checkpoint: { sessionId: "owner", turn: 2 },
        content: [{ type: "text", text: "continue" }],
      }),
      expect.objectContaining({
        checkpoint: { sessionId: "owner", turn: 3 },
        content: [{ type: "text", text: "continue" }],
      }),
    ]);
    expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("second");
    expect(fs.readFileSync(path.join(root, "late.txt"), "utf8")).toBe("first");
    const cli = execFileSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
        path.resolve("src/cli.ts"),
        "--no-tui",
        "--resume",
        "owner",
      ],
      {
        cwd: root,
        env: {
          ...env(),
          WORKSPACE_ROOT: root,
          LLM_PROVIDER: "custom",
          LLM_API_KEY: "fixture-unused",
          LLM_MODEL: "fixture",
          LLM_BASE_URL: "http://127.0.0.1:1/v1",
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
        input: "/rewind\nexit\n",
        windowsHide: true,
        timeout: 20000,
        encoding: "utf8",
      },
    );
    expect(cli).toContain("Rewound 1 turn");
    expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("first");
    expect(fs.existsSync(path.join(root, "second.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, "late.txt"))).toBe(false);
    const rewound = restore("checkpoints-inspect");
    expect(rewound.turns.map(({ turn }: { turn: number }) => turn)).toEqual([1, 2]);
    expect(rewound.messages).toEqual(saved.messages.slice(0, 3));
    second.write("shared.txt");
    expect(await second.read()).toMatchObject({ error: expect.stringContaining("was rewound") });
    expect(fs.readFileSync(path.join(root, "shared.txt"), "utf8")).toBe("first");
    second.write("save-stale");
    expect(await second.read()).toMatchObject({
      error: expect.stringContaining("Resume"),
    });
    expect(restore("checkpoints-inspect").messages).toEqual(rewound.messages);

    second.write("refresh");
    expect(await second.read()).toEqual({ resumed: true });
    second.write("begin");
    expect(await second.read()).toEqual({ turn: 4 });
    await second.send("save");
    const continued = restore("checkpoints-inspect");
    expect(continued.turns.map(({ turn }: { turn: number }) => turn)).toEqual([1, 2, 4]);
    expect(continued.messages).toEqual([
      ...rewound.messages,
      expect.objectContaining({ role: "user", checkpoint: { sessionId: "owner", turn: 4 } }),
      { role: "assistant", content: "done" },
    ]);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
}, 60000);

it.each([
  "while restoring files",
  "before publishing history",
  "after publishing history",
])("completes an interrupted rewind %s in a new process", async (boundary) => {
  expect(restore("checkpoints-seed")).toEqual({ ready: true });
  const paths = ["a.txt", "b.txt"].map((file) => path.join(root, file));
  for (const file of paths) fs.writeFileSync(file, "original", "utf8");
  const editing = writer("checkpoints-write", "revised");
  try {
    await editing.read();
    editing.write("begin");
    expect(await editing.read()).toEqual({ turn: 2 });
    for (const file of paths) {
      editing.write(path.basename(file));
      expect(await editing.read()).toEqual({ written: path.basename(file) });
    }
    await editing.send("save");
  } finally {
    await editing.close();
  }

  const sessionFile = path.join(root, ".claude", "sessions", "owner.json");
  const partial = boundary === "while restoring files";
  const historyPublished = boundary === "after publishing history";
  const script = path.join(root, "pause-rewind.mjs");
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
if (${partial}) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (to !== ${JSON.stringify(fs.realpathSync.native(paths[0]))} ||
        typeof from !== 'string' || path.basename(from) !== 'content.tmp' ||
        !path.basename(path.dirname(from)).startsWith('.ccr-write-')) return;
    process.stderr.write('REWIND_PARKED\\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
  };
} else {
  const rename = promises.rename;
  promises.rename = async (from, to) => {
    if (to === ${JSON.stringify(sessionFile)} && JSON.parse(fs.readFileSync(from, 'utf8')).historyRevision) {
      if (${historyPublished}) await rename(from, to);
      process.stderr.write('REWIND_PARKED\\n');
      await new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Rewind fixture was not stopped')), 25000);
      });
    }
    return rename(from, to);
  };
}
syncBuiltinESMExports();
await import(${JSON.stringify(pathToFileURL(path.resolve("src/cli.ts")).href)});
`,
    "utf8",
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
      script,
      "--no-tui",
      "--resume",
      "owner",
    ],
    {
      cwd: root,
      env: {
        ...env(),
        WORKSPACE_ROOT: root,
        LLM_PROVIDER: "custom",
        LLM_API_KEY: "fixture-unused",
        LLM_MODEL: "fixture",
        LLM_BASE_URL: "http://127.0.0.1:1/v1",
        CCR_AUTO_MEMORY_EXTRACT: "0",
      },
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    },
  );
  const closed = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    child.once("close", (_code, signal) => resolve(signal));
    child.once("error", reject);
  });
  const lines = readline.createInterface({ input: child.stderr });
  const timer = setTimeout(() => child.kill("SIGKILL"), 18000);
  let parked = false;
  const diagnostics: string[] = [];
  try {
    child.stdin.end("/rewind\nexit\n");
    for await (const line of lines) {
      if (line !== "REWIND_PARKED") {
        diagnostics.push(line);
        continue;
      }
      parked = true;
      clearTimeout(timer);
      expect(paths.map((file) => fs.readFileSync(file, "utf8"))).toEqual([
        "original",
        partial ? "revised" : "original",
      ]);
      expect(JSON.parse(fs.readFileSync(sessionFile, "utf8")).messages).toHaveLength(
        historyPublished ? 1 : 3,
      );
      expect(child.kill("SIGKILL")).toBe(true);
      expect(await closed).toBe("SIGKILL");
      break;
    }
    expect(parked, diagnostics.join("\n")).toBe(true);
    expect(child.signalCode).toBe("SIGKILL");
    const resumed = JSON.parse(
      execFileSync(process.execPath, args("checkpoints-inspect"), {
        env: env(),
        windowsHide: true,
        timeout: 30000,
        encoding: "utf8",
      }).trim(),
    );
    expect(resumed.turns.map(({ turn }: { turn: number }) => turn)).toEqual([1]);
    expect(resumed.messages).toHaveLength(1);
    expect(paths.map((file) => fs.readFileSync(file, "utf8"))).toEqual(["original", "original"]);
    expect(fs.existsSync(`${sessionFile}.rewind`)).toBe(false);
    expect(restore("checkpoints-inspect")).toEqual(resumed);
  } finally {
    clearTimeout(timer);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed.catch(() => {});
  }
}, 60000);

it.each([
  { tool: "write", rewind: "rewind-observed" },
  { tool: "edit", rewind: "rewind-observed" },
  { tool: "multi_edit", rewind: "rewind-observed" },
  { tool: "notebook_edit", rewind: "rewind-observed" },
  { tool: "write", rewind: "fork-rewind" },
])("$rewind waits when a concurrent $tool reaches the file write", async ({ tool, rewind }) => {
  expect(restore("checkpoints-seed")).toEqual({ ready: true });
  const file = tool === "notebook_edit" ? "source.ipynb" : "source.txt";
  const target = path.join(root, file);
  const original =
    tool === "notebook_edit"
      ? JSON.stringify({ cells: [{ cell_type: "code", source: ["original"] }] })
      : "original";
  fs.writeFileSync(target, original, "utf8");
  const editing = writer("checkpoints-write", tool);
  let rewinding: ReturnType<typeof writer> | undefined;
  try {
    expect(await editing.read()).toEqual({ turns: [1] });
    editing.write("begin");
    expect(await editing.read()).toEqual({ turn: 2 });
    await editing.send("save");
    rewinding = writer("checkpoints-write", "rewinder");
    expect(await rewinding.read()).toEqual({ turns: [1, 2] });

    editing.write(`park:${file}`);
    expect(await editing.read()).toEqual({ paused: file });
    const lockedDuringWrite = fs.existsSync(
      path.join(root, ".claude", "checkpoints", "owner", "state.json.lock"),
    );
    rewinding.write(rewind);
    expect(await rewinding.read()).toEqual({ rewindStarted: true });
    const rewound = rewinding.read();
    let observationTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        rewound,
        new Promise<void>((resolve) => {
          observationTimer = setTimeout(resolve, 350);
        }),
      ]);
    } finally {
      clearTimeout(observationTimer);
      fs.writeFileSync(path.join(root, "release-write"), "");
    }
    expect(await editing.read()).toEqual({ written: file });
    expect(await rewound).toEqual({ restored: [fs.realpathSync.native(target)], deleted: [] });
    expect(fs.readFileSync(target, "utf8")).toBe(original);
    expect(lockedDuringWrite).toBe(true);
    if (rewind === "fork-rewind") {
      expect(restore("checkpoints-inspect", "owner").turns).toHaveLength(2);
      expect(restore("checkpoints-inspect", "owner-fork").turns).toHaveLength(1);
    }
  } finally {
    await Promise.all([editing.close(), rewinding?.close()]);
  }
}, 45000);

it.each([
  "existing",
  "new",
  "replaced stage",
])("keeps the %s target intact when killed during a write", async (kind) => {
  expect(restore("checkpoints-seed")).toEqual({ ready: true });
  const file = "source.txt";
  const target = path.join(root, file);
  const existed = kind !== "new";
  if (existed) fs.writeFileSync(target, "original", "utf8");
  const unrelated = ".ccr-write-maintainer.tmp";
  fs.writeFileSync(path.join(root, unrelated), "keep this");
  const editing = writer("checkpoints-write", "write");
  let stopped = false;
  let rewinding: ReturnType<typeof writer> | undefined;
  try {
    expect(await editing.read()).toEqual({ turns: [1] });
    editing.write("begin");
    expect(await editing.read()).toEqual({ turn: 2 });
    await editing.send("save");
    editing.write(`tear:${file}`);
    expect(await editing.read()).toEqual({ paused: file });
    const signal = await editing.close("SIGKILL");
    stopped = true;
    expect(signal).toBe("SIGKILL");
    if (existed) expect(fs.readFileSync(target, "utf8")).toBe("original");
    else expect(fs.existsSync(target)).toBe(false);
    const stagingEntries = () =>
      fs.readdirSync(root).filter((name) => name.startsWith(".ccr-write-"));
    expect(stagingEntries()).toHaveLength(2);
    const stage = path.join(root, required(stagingEntries().find((name) => name !== unrelated)));
    const movedStage = path.join(root, "moved-stage");
    if (kind === "replaced stage") {
      fs.renameSync(stage, movedStage);
      fs.mkdirSync(stage);
      fs.writeFileSync(path.join(stage, "content.tmp"), "user replacement");
    }

    rewinding = writer("checkpoints-write", "rewinder");
    expect(await rewinding.read()).toEqual({ turns: [1, 2] });
    if (kind === "replaced stage") {
      expect(fs.readFileSync(path.join(stage, "content.tmp"), "utf8")).toBe("user replacement");
      expect(fs.readFileSync(path.join(movedStage, "content.tmp"), "utf8")).toBe("partial");
    } else {
      expect(stagingEntries()).toEqual([unrelated]);
    }
    expect(fs.readFileSync(path.join(root, unrelated), "utf8")).toBe("keep this");
    rewinding.write("rewind");
    expect(await rewinding.read()).toEqual({
      restored: [],
      deleted: [],
    });
    if (existed) expect(fs.readFileSync(target, "utf8")).toBe("original");
    else expect(fs.existsSync(target)).toBe(false);
    rewinding.write("begin");
    expect(await rewinding.read()).toEqual({ turn: 3 });
    rewinding.write(file);
    expect(await rewinding.read()).toEqual({ written: file });
    expect(fs.readFileSync(target, "utf8")).toBe("rewinder");
  } finally {
    await Promise.all([!stopped ? editing.close() : undefined, rewinding?.close()]);
  }
}, 45000);

it("waits for a live staged writer when another process resumes the session", async () => {
  expect(restore("checkpoints-seed")).toEqual({ ready: true });
  const file = "source.txt";
  const target = path.join(root, file);
  fs.writeFileSync(target, "original");
  const editing = writer("checkpoints-write", "write");
  let resumed: ReturnType<typeof writer> | undefined;
  try {
    expect(await editing.read()).toEqual({ turns: [1] });
    editing.write("begin");
    expect(await editing.read()).toEqual({ turn: 2 });
    await editing.send("save");
    editing.write(`park:${file}`);
    expect(await editing.read()).toEqual({ paused: file });
    resumed = writer("checkpoints-write", "observed-resume");
    expect(await resumed.read()).toEqual({ resuming: true });

    const loaded = resumed.read();
    const waiting = Symbol("waiting for the checkpoint lock");
    const observation = await Promise.race([
      loaded,
      new Promise<symbol>((resolve) => setTimeout(() => resolve(waiting), 350)),
    ]);
    expect(observation).toBe(waiting);
    fs.writeFileSync(path.join(root, "release-write"), "");
    expect(await editing.read()).toEqual({ written: file });
    expect(await loaded).toEqual({ turns: [1, 2] });
    expect(fs.readFileSync(target, "utf8")).toBe("changed");
    expect(fs.readdirSync(root).filter((name) => name.startsWith(".ccr-write-"))).toEqual([]);
  } finally {
    await Promise.all([editing.close(), resumed?.close()]);
  }
}, 45000);

it.each([
  "existing",
  "new",
])("preserves a concurrent external write to a %s target", async (kind) => {
  expect(restore("checkpoints-seed")).toEqual({ ready: true });
  const file = "source.txt";
  const target = path.join(root, file);
  if (kind === "existing") fs.writeFileSync(target, "original", "utf8");
  const editing = writer("checkpoints-write", "write");
  try {
    expect(await editing.read()).toEqual({ turns: [1] });
    editing.write("begin");
    expect(await editing.read()).toEqual({ turn: 2 });
    editing.write(`park:${file}`);
    expect(await editing.read()).toEqual({ paused: file });
    fs.writeFileSync(target, "unrelated edit", "utf8");
    fs.writeFileSync(path.join(root, "release-write"), "");
    expect(await editing.read()).toMatchObject({
      error: expect.stringContaining("File has changed on disk during this edit"),
    });
    expect(fs.readFileSync(target, "utf8")).toBe("unrelated edit");
    expect(fs.readdirSync(root).filter((name) => name.startsWith(".ccr-write-"))).toEqual([]);
    await editing.send("save");
    editing.write("rewind");
    expect(await editing.read()).toEqual({ restored: [], deleted: [] });
    expect(fs.readFileSync(target, "utf8")).toBe("unrelated edit");
  } finally {
    await editing.close();
  }
}, 45000);

it("rechecks an earlier file read after waiting for a concurrent write", async () => {
  expect(restore("checkpoints-seed")).toEqual({ ready: true });
  const file = "source.txt";
  const target = path.join(root, file);
  fs.writeFileSync(target, "original", "utf8");
  const old = new Date("2000-01-01T00:00:00Z");
  fs.utimesSync(target, old, old);
  const first = writer("checkpoints-write", "write");
  const second = writer("checkpoints-write", "second");
  try {
    await Promise.all([first.read(), second.read()]);
    first.write("begin");
    expect(await first.read()).toEqual({ turn: 2 });
    second.write("begin");
    expect(await second.read()).toEqual({ turn: 3 });
    first.write(`park:${file}`);
    expect(await first.read()).toEqual({ paused: file });
    second.write(`write-observed:${file}`);
    expect(await second.read()).toEqual({ fileRead: file });
    fs.writeFileSync(path.join(root, "release-write"), "");
    expect(await first.read()).toEqual({ written: file });
    expect(await second.read()).toMatchObject({
      error: expect.stringMatching(/re-read|changed on disk/i),
    });
    expect(fs.readFileSync(target, "utf8")).toBe("changed");
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
}, 45000);

it("keeps independent task updates, creations and deletions across concurrent runtime saves", async () => {
  const seeded = restore("tasks-seed");
  expect(seeded).toHaveLength(3);
  const first = writer("tasks-write", "first");
  const second = writer("tasks-write", "second");
  try {
    const [a, b] = await Promise.all([first.read(), second.read()]);
    await first.send("save");
    await second.send("save");
    await first.send("save");
    const tasks = restore("tasks-inspect");
    expect(tasks).toHaveLength(4);
    expect(a.id).not.toBe(b.id);
    expect(tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subject: "compile", status: "completed", blocks: [a.id] }),
        expect.objectContaining({ subject: "test", status: "completed", blocks: [b.id] }),
        expect.objectContaining({
          subject: "first follow-up",
          id: a.id,
          blockedBy: [seeded[0].id],
        }),
        expect.objectContaining({
          subject: "second follow-up",
          id: b.id,
          blockedBy: [seeded[1].id],
        }),
      ]),
    );
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
}, 25000);

it("recovers independent team reports and keeps stale saves from restoring removed members", async () => {
  expect(restore("team-seed")).toHaveLength(4);
  const server = http.createServer(async (request, response) => {
    let data = "";
    for await (const chunk of request) data += chunk;
    const content = JSON.parse(data).messages.at(-1).content;
    const message =
      typeof content === "string"
        ? content
        : content.map((part: { text?: string }) => part.text ?? "").join("");
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `report for ${message}` }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseURL = `http://127.0.0.1:${address.port}/v1`;
  const first = writer("team-write", "first", baseURL);
  const second = writer("team-write", "second", baseURL);
  try {
    await Promise.all([first.read(), second.read()]);
    await first.send("save");
    await second.send("save");
    const results = restore("team-inspect");
    expect(results).toHaveLength(5);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "compile",
          status: "done",
          lastOutput: "report for review compile",
          messages: expect.arrayContaining([
            expect.objectContaining({ role: "assistant", content: "report for review compile" }),
          ]),
        }),
        expect.objectContaining({
          id: "test",
          status: "done",
          lastOutput: "report for review test",
          messages: expect.arrayContaining([
            expect.objectContaining({ role: "assistant", content: "report for review test" }),
          ]),
        }),
        expect.objectContaining({ id: "rotate", status: "idle", messages: [] }),
        expect.objectContaining({ id: "first-followup" }),
        expect.objectContaining({ id: "second-followup" }),
      ]),
    );
    await first.send("save");
    expect(restore("team-inspect")).toEqual(results);
  } finally {
    await Promise.all([first.close(), second.close()]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 40000);

it("allows one Team turn per member and restores the latest history after completion and a crash", async () => {
  expect(restore("team-seed")).toHaveLength(4);
  const histories = new Map<string, string[]>();
  let resolveHold: (() => void) | undefined;
  const server = http.createServer(async (request, response) => {
    let data = "";
    for await (const chunk of request) data += chunk;
    const history = JSON.parse(data).messages.map(
      ({ content }: { content: string | Array<{ text?: string }> }) =>
        typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""),
    );
    const message = history.at(-1);
    histories.set(message, history);
    const reply = () => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `report for ${message}` }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
      );
    };
    if (message === "hold") resolveHold = reply;
    else if (message !== "hold for crash") reply();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const first = writer("team-send", "first", baseURL);
  const second = writer("team-send", "second", baseURL);
  let firstClosed = false;
  try {
    await Promise.all([first.read(), second.read()]);
    first.write("hold");
    await expect.poll(() => resolveHold, { timeout: 12000 }).toBeTypeOf("function");
    await second.send("save");
    second.write("bg duplicate");
    expect(await second.read()).toMatchObject({ error: expect.stringMatching(/busy/i) });
    second.write("duplicate synchronously");
    expect(await second.read()).toMatchObject({ error: expect.stringMatching(/busy/i) });
    second.write("delete");
    expect(await second.read()).toMatchObject({
      error: expect.stringContaining("another process"),
    });
    resolveHold?.();
    expect(await first.read()).toMatchObject({
      content: expect.stringContaining("report for hold"),
    });

    second.write("follow-up");
    expect(await second.read()).toMatchObject({
      content: expect.stringContaining("report for follow-up"),
    });
    expect(histories.get("follow-up")).toEqual(expect.arrayContaining(["hold", "report for hold"]));

    first.write("hold for crash");
    await expect.poll(() => histories.has("hold for crash"), { timeout: 12000 }).toBe(true);
    await first.close();
    firstClosed = true;
    second.write("recover");
    expect(await second.read()).toMatchObject({
      content: expect.stringContaining("report for recover"),
    });
    expect(histories.get("recover")).toEqual(
      expect.arrayContaining(["report for follow-up", "hold for crash"]),
    );
    expect(histories.has("duplicate")).toBe(false);
    expect(histories.has("duplicate synchronously")).toBe(false);
    expect(restore("team-inspect")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "compile",
          status: "done",
          lastOutput: "report for recover",
        }),
      ]),
    );
  } finally {
    await Promise.all([firstClosed ? undefined : first.close(), second.close()]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 50000);

it("recovers the completed Team report when its idle hook is interrupted", async () => {
  expect(restore("team-seed")).toHaveLength(4);
  const histories: string[][] = [];
  const server = http.createServer(async (request, response) => {
    let data = "";
    for await (const chunk of request) data += chunk;
    const messages: Array<{ role: string; content: string | Array<{ text?: string }> }> =
      JSON.parse(data).messages;
    const history = messages
      .filter(({ role }) => role !== "system")
      .map(({ content }) =>
        typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""),
      );
    histories.push(history);
    const report = `report for ${history.at(-1)}`;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: report }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const owner = writer("team-send", "idle-hook-hold", baseURL);
  const peer = writer("team-send", "idle-hook-error", baseURL);
  let ownerClosed = false;
  try {
    await Promise.all([owner.read(), peer.read()]);
    owner.write("draft");
    expect(await owner.read()).toEqual({ idleHook: true });
    peer.write("duplicate during idle hook");
    expect(await peer.read()).toMatchObject({ error: expect.stringMatching(/busy/i) });
    await owner.close("SIGKILL");
    ownerClosed = true;

    expect(restore("team-inspect")).toContainEqual(
      expect.objectContaining({
        id: "compile",
        status: "done",
        lastOutput: "report for draft",
        messages: expect.arrayContaining([
          expect.objectContaining({ role: "assistant", content: "report for draft" }),
        ]),
      }),
    );
    peer.write("continue");
    expect(await peer.read()).toMatchObject({
      content: expect.stringContaining("report for continue"),
    });
    expect(histories).toEqual([["draft"], ["draft", "report for draft", "continue"]]);
    expect(restore("team-inspect")).toContainEqual(
      expect.objectContaining({ id: "compile", status: "done", lastOutput: "report for continue" }),
    );
  } finally {
    await Promise.all([ownerClosed ? undefined : owner.close(), peer.close()]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 50000);

it("stops only the requested Team turn from another process and preserves its history", async () => {
  expect(restore("team-seed")).toHaveLength(4);
  const held = new Map<string, () => void>();
  const disconnected = new Set<string>();
  const histories = new Map<string, string>();
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { messages } = JSON.parse(body);
    const content = messages.at(-1).content;
    const prompt =
      typeof content === "string"
        ? content
        : content.map(({ text }: { text: string }) => text).join("");
    histories.set(prompt, JSON.stringify(messages));
    const reply = () => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `report for ${prompt}` }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    };
    if (prompt === "cancel me" || prompt === "sibling hold") {
      response.once("close", () => disconnected.add(prompt));
      held.set(prompt, reply);
    } else reply();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const owner = writer("team-send", "owner", baseURL);
  const requester = writer("team-send", "requester", baseURL);
  try {
    await Promise.all([owner.read(), requester.read()]);
    owner.write("bg sibling hold");
    expect(await owner.read()).toMatchObject({ content: expect.stringContaining("background") });
    owner.write("cancel me");
    await expect.poll(() => held.size, { timeout: 12000 }).toBe(2);
    requester.write("get compile");
    expect(await requester.read()).toMatchObject({
      content: expect.stringContaining("status=running"),
    });
    requester.write("stop");
    expect(await requester.read()).toMatchObject({
      content: expect.stringContaining("Stop requested"),
    });
    expect(await owner.read()).toMatchObject({
      metadata: { incomplete: true, agentId: "compile" },
    });
    await expect.poll(() => disconnected.has("cancel me"), { timeout: 5000 }).toBe(true);
    expect(disconnected.has("sibling hold")).toBe(false);
    requester.write("get compile");
    expect(await requester.read()).toMatchObject({
      content: expect.stringContaining("status=stopped"),
    });
    requester.write("continue after stop");
    expect(await requester.read()).toMatchObject({
      content: expect.stringContaining("report for continue after stop"),
    });
    expect(histories.get("continue after stop")).toContain("cancel me");
    expect(disconnected.has("sibling hold")).toBe(false);
    required(held.get("sibling hold"))();
    await expect
      .poll(
        async () => {
          requester.write("get test");
          return await requester.read();
        },
        { timeout: 5000 },
      )
      .toMatchObject({ content: expect.stringContaining("report for sibling hold") });
    expect(restore("team-inspect")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "compile",
          status: "done",
          lastOutput: "report for continue after stop",
        }),
      ]),
    );
  } finally {
    await Promise.all([owner.close(), requester.close()]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 50000);

it.each([
  "process crash",
  "remote stop",
  "remote stop with TUI overlays",
])("recovers Team tool results after a %s during approval", async (interruption) => {
  expect(restore("team-seed")).toHaveLength(4);
  const written = path.join(root, "written.txt");
  const pending = path.join(root, "pending.txt");
  let resumedHistory: unknown;
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { messages } = JSON.parse(body);
    const writing = JSON.stringify(messages.at(-1)?.content).includes("write both fixtures");
    const delta = writing
      ? {
          tool_calls: [written, pending].map((filePath, index) => ({
            index,
            id: index === 0 ? "write-confirmed" : "write-pending",
            type: "function",
            function: {
              name: "write",
              arguments: JSON.stringify({ filePath, content: "fixture content" }),
            },
          })),
        }
      : { content: "reviewed existing results" };
    if (!writing) resumedHistory = messages;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: writing ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const usingOverlays = interruption === "remote stop with TUI overlays";
  const owner = writer("team-send", usingOverlays ? "checkpoint-overlays" : "checkpoint", baseURL);
  let ownerClosed = false;
  let resumed: ReturnType<typeof writer> | undefined;
  try {
    await owner.read();
    owner.write("bg write both fixtures");
    expect(await owner.read()).toMatchObject({ content: expect.stringContaining("in background") });
    expect(await owner.read()).toMatchObject({ waitingForApproval: true });
    if (usingOverlays) {
      owner.write("which permission");
      expect(await owner.read()).toEqual({ permission: "pending.txt" });
    }
    expect(fs.readFileSync(written, "utf8")).toBe("fixture content");
    const writeTime = fs.statSync(written).mtimeMs;
    expect(fs.existsSync(pending)).toBe(false);
    await owner.send("save");
    if (interruption === "process crash") {
      await owner.close();
      ownerClosed = true;
    }
    resumed = writer("team-send", "resumed", baseURL);
    await resumed.read();
    if (interruption !== "process crash") {
      resumed.write("stop");
      expect(await resumed.read()).toMatchObject({
        content: expect.stringContaining("Stop requested"),
      });
      await expect
        .poll(
          async () => {
            required(resumed).write("get compile");
            return await required(resumed).read();
          },
          { timeout: 5000 },
        )
        .toMatchObject({ content: expect.stringContaining("status=stopped") });
      if (usingOverlays) {
        owner.write("which permission");
        expect(await owner.read()).toEqual({ permission: "unrelated permission" });
      } else {
        owner.write("approve pending");
        expect(await owner.read()).toEqual({ approved: true });
      }
    }
    resumed.write("inspect before retrying");
    expect(await resumed.read()).toMatchObject({
      content: expect.stringContaining("reviewed existing results"),
    });
    expect(resumedHistory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          tool_calls: expect.arrayContaining([
            expect.objectContaining({ id: "write-confirmed" }),
            expect.objectContaining({ id: "write-pending" }),
          ]),
        }),
        expect.objectContaining({
          role: "tool",
          tool_call_id: "write-confirmed",
          content: expect.stringContaining("written.txt"),
        }),
        expect.objectContaining({
          role: "tool",
          tool_call_id: "write-pending",
          content: expect.stringContaining(
            interruption === "process crash" ? "outcome is unknown" : "stopped before approval",
          ),
        }),
      ]),
    );
    expect(fs.statSync(written).mtimeMs).toBe(writeTime);
    expect(fs.existsSync(pending)).toBe(false);
  } finally {
    await Promise.all([ownerClosed ? undefined : owner.close(), resumed?.close()]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 50000);

it("shares one isolated run claim across Agent and Task, then recovers it after a crash", async () => {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@localhost",
      "commit",
      "-qm",
      "seed",
      "--allow-empty",
    ],
    { cwd: root },
  );
  const requests = new Map<string, string[]>();
  const server = http.createServer(async (request, response) => {
    let data = "";
    for await (const chunk of request) data += chunk;
    const history = JSON.parse(data).messages.map(
      ({ content }: { content: string | Array<{ text?: string }> }) =>
        typeof content === "string" ? content : content.map((part) => part.text ?? "").join(""),
    );
    const prompt = history.at(-1);
    requests.set(prompt, history);
    if (prompt === "hold owner") return;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `report for ${prompt}` }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const agent = writer("agent-run", "agent", baseURL);
  const task = writer("agent-run", "task", baseURL);
  let agentClosed = false;
  try {
    await Promise.all([agent.read(), task.read()]);
    agent.write(JSON.stringify({ prompt: "initial draft" }));
    const draft = await agent.read();
    expect(draft).toMatchObject({
      metadata: { agentId: expect.any(String), worktreePath: expect.any(String) },
    });
    const { agentId, worktreePath } = draft.metadata;
    agent.write(JSON.stringify({ prompt: "hold owner", resume: agentId }));
    await expect.poll(() => requests.has("hold owner"), { timeout: 12000 }).toBe(true);
    task.write(JSON.stringify({ prompt: "attempt duplicate", resume: agentId }));
    expect(await task.read()).toMatchObject({ error: expect.stringMatching(/running/i) });
    expect(requests.has("attempt duplicate")).toBe(false);
    expect(restore("agent-list")).toEqual([
      expect.objectContaining({ agentId, status: "running" }),
    ]);
    await agent.close();
    agentClosed = true;
    expect(restore("agent-list")).toEqual([
      expect.objectContaining({ agentId, status: "interrupted" }),
    ]);
    task.write(JSON.stringify({ prompt: "continue after crash", resume: agentId }));
    expect(await task.read()).toMatchObject({
      content: expect.stringContaining("report for continue after crash"),
      metadata: { agentId, worktreePath },
    });
    expect(requests.get("continue after crash")).toEqual(
      expect.arrayContaining(["report for initial draft", "hold owner"]),
    );
    expect(restore("agent-list")).toEqual([
      expect.objectContaining({ agentId, status: "completed" }),
    ]);
  } finally {
    await Promise.all([agentClosed ? undefined : agent.close(), task.close()]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 55000);

it("rewinds same-checkout Agent writes in the parent and preserves isolated worktree writes", async () => {
  const file = "receipt.txt";
  const receipt = path.join(root, file);
  const original = "before either Agent writes\n";
  const checkoutWrite = "from the same checkout\n";
  const worktreeWrite = "from the isolated checkout\n";
  const checkoutPrompt = "Update the shared checkout";
  const worktreePrompt = "Update the isolated worktree";
  fs.writeFileSync(receipt, original);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: root });
  execFileSync("git", ["add", file], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "seed"],
    { cwd: root },
  );
  expect(restore("checkpoints-seed")).toEqual({ ready: true });

  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as { messages: Message[] };
    const content = messages.find(({ role }) => role === "user")?.content;
    const part = typeof content === "string" ? undefined : content?.[0];
    const prompt = typeof content === "string" ? content : part && "text" in part ? part.text : "";
    const replacement = prompt === worktreePrompt ? worktreeWrite : checkoutWrite;
    const results = messages.filter((message) => message.role === "tool");
    const operation = results.length === 0 ? "read" : results.length === 1 ? "write" : undefined;
    const delta = operation
      ? {
          tool_calls: [
            {
              index: 0,
              id: `agent-${operation}`,
              type: "function",
              function: {
                name: operation,
                arguments: JSON.stringify({
                  file_path: file,
                  ...(operation === "write" && { content: replacement }),
                }),
              },
            },
          ],
        }
      : { content: "Updated receipt" };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: operation ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const editing = writer("agent-checkpoint", "agent:rewind", baseURL);
  let isolatedReceipt = "";
  try {
    expect(await editing.read()).toEqual({ ready: true });
    editing.write(JSON.stringify({ prompt: checkoutPrompt }));
    expect(await editing.read()).toMatchObject({ isError: false });
    expect(fs.readFileSync(receipt, "utf8")).toBe(checkoutWrite);

    editing.write(JSON.stringify({ prompt: worktreePrompt, isolation: "worktree" }));
    const isolated = await editing.read();
    expect(isolated).toMatchObject({
      isError: false,
      result: { metadata: { worktreePath: expect.any(String) } },
    });
    isolatedReceipt = path.join(isolated.result.metadata.worktreePath, file);
    expect(fs.readFileSync(isolatedReceipt, "utf8")).toBe(worktreeWrite);
    expect(fs.readFileSync(receipt, "utf8")).toBe(checkoutWrite);
  } finally {
    await editing.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const resumed = writer("checkpoints-write", "unused");
  try {
    expect(await resumed.read()).toEqual({ turns: [1] });
    resumed.write("rewind");
    expect(await resumed.read()).toEqual({
      restored: [fs.realpathSync.native(receipt)],
      deleted: [],
    });
  } finally {
    await resumed.close();
  }
  expect(fs.readFileSync(receipt, "utf8")).toBe(original);
  expect(fs.readFileSync(isolatedReceipt, "utf8")).toBe(worktreeWrite);
}, 55000);

it.each([
  { format: "current", childTool: "task" },
  { format: "legacy", childTool: "task" },
  { format: "legacy", childTool: "agent" },
] as const)("recovers a nested Task and its confirmed Write from a $format Agent checkpoint using $childTool", async ({
  format,
  childTool,
}) => {
  const receipt = path.join(root, "receipt.txt");
  const writeLog = path.join(root, "receipt-writes.jsonl");
  const body = "confirmed nested receipt\n";
  const initialParent = "Delegate the receipt";
  const initialChild = "Write the nested receipt";
  const resumeParent = "Resume the original child and verify the receipt";
  const resumeChild = "Verify the previous Write receipt";
  const requests = new Map<string, Message[][]>();
  const findResult = (messages: Message[] | undefined, id: string) =>
    messages?.find(
      (message): message is ToolResultMessage =>
        message.role === "tool" && message.tool_call_id === id,
    );
  const call = (id: string, name: string, input: Record<string, string>) => ({
    index: 0,
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(input) },
  });
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as { messages: Message[] };
    const content = messages.filter(({ role }) => role === "user").at(-1)?.content;
    const part = typeof content === "string" ? undefined : content?.[0];
    const prompt = typeof content === "string" ? content : part && "text" in part ? part.text : "";
    requests.set(prompt, [...(requests.get(prompt) ?? []), messages]);

    const originalWrite = findResult(messages, "nested-write");
    if (prompt === initialChild && originalWrite) return;
    let toolCall: ReturnType<typeof call> | undefined;
    let reply = "Nested recovery is missing";
    if (prompt === initialParent) {
      toolCall = call("original-task", "task", {
        description: "Write receipt",
        prompt: initialChild,
      });
    } else if (prompt === initialChild) {
      toolCall = call("nested-write", "write", { file_path: receipt, content: body });
    } else if (prompt === resumeParent) {
      const childResult = findResult(messages, "resumed-task");
      const originalTask = findResult(messages, "original-task");
      const childId = /Saved Task run ([\w.-]+) \(interrupted\)/.exec(
        originalTask?.content ?? "",
      )?.[1];
      if (childResult?.content.includes("Verified the previous Write"))
        reply = "Original child verified";
      else if (!childResult && childId) {
        toolCall = call("resumed-task", childTool, {
          description: "Verify original receipt",
          prompt: resumeChild,
          resume: childId,
        });
      }
    } else if (prompt === resumeChild && originalWrite?.content.includes("receipt.txt")) {
      reply = "Verified the previous Write";
    }
    const delta = toolCall ? { tool_calls: [toolCall] } : { content: reply };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: toolCall ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const owner = writer("agent-checkpoint", "agent:nested", baseURL);
  let ownerClosed = false;
  let successor: ReturnType<typeof writer> | undefined;
  let legacyChildFile: string | undefined;
  try {
    expect(await owner.read()).toEqual({ ready: true });
    owner.write(JSON.stringify({ prompt: initialParent }));
    const { workerStarted: parentId } = await owner.read();
    const { workerStarted: childId } = await owner.read();
    expect(parentId).toEqual(expect.any(String));
    expect(childId).toEqual(expect.any(String));
    expect(childId).not.toBe(parentId);
    await expect.poll(() => requests.get(initialChild)?.length, { timeout: 12000 }).toBe(2);
    const confirmed = findResult(requests.get(initialChild)?.[1], "nested-write");
    expect(confirmed?.content).toContain("receipt.txt");
    expect(fs.readFileSync(receipt, "utf8")).toBe(body);
    const writes = fs.readFileSync(writeLog, "utf8");
    expect(writes.trim().split("\n")).toHaveLength(1);

    await owner.close("SIGKILL");
    ownerClosed = true;
    if (format === "legacy") {
      const sessions = path.join(root, ".claude", "sessions");
      const parentFile = path.join(sessions, "subagents-owner", `${parentId}.json`);
      const parent: SubagentRunRecord = JSON.parse(fs.readFileSync(parentFile, "utf8"));
      const currentChildFile = path.join(
        sessions,
        `subagents-${parent.workerSessionId}`,
        `${childId}.json`,
      );
      const child: SubagentRunRecord = JSON.parse(fs.readFileSync(currentChildFile, "utf8"));
      const legacySessionId = `owner-agent-${Date.parse(parent.createdAt)}`;
      const legacyDir = path.join(sessions, `subagents-${legacySessionId}`);
      fs.mkdirSync(legacyDir);
      delete child.workerSessionId;
      delete parent.workerSessionId;
      legacyChildFile = path.join(legacyDir, `${childId}.json`);
      fs.writeFileSync(legacyChildFile, JSON.stringify({ ...child, sessionId: legacySessionId }));
      fs.writeFileSync(parentFile, JSON.stringify(parent));
      fs.rmSync(currentChildFile);
    }
    expect(restore("agent-list")).toEqual([
      expect.objectContaining({ agentId: parentId, status: "interrupted" }),
    ]);
    successor = writer("agent-checkpoint", "task:nested", baseURL);
    expect(await successor.read()).toEqual({ ready: true });
    successor.write(JSON.stringify({ prompt: resumeParent, resume: parentId }));
    expect(await successor.read()).toEqual({ workerStarted: parentId });
    const resumed = await successor.read();

    expect(findResult(requests.get(resumeParent)?.[0], "original-task")?.content).toContain(
      `Saved Task run ${childId} (interrupted)`,
    );
    const recoveryResult = findResult(requests.get(resumeParent)?.at(-1), "resumed-task");
    expect(resumed, recoveryResult?.content ?? "No nested recovery result").toMatchObject({
      isError: false,
      formatted: expect.stringContaining("Original child verified"),
    });
    expect(requests.get(resumeChild)).toHaveLength(1);
    expect(findResult(requests.get(resumeChild)?.[0], "nested-write")).toEqual(confirmed);
    if (legacyChildFile) {
      const saved: SubagentRunRecord = JSON.parse(fs.readFileSync(legacyChildFile, "utf8"));
      expect(saved).toMatchObject({ agentId: childId, status: "completed" });
    }
    expect(fs.readFileSync(receipt, "utf8")).toBe(body);
    expect(fs.readFileSync(writeLog, "utf8")).toBe(writes);
  } finally {
    await Promise.all([ownerClosed ? undefined : owner.close(), successor?.close()]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 55000);

it.each([
  { kind: "agent", failure: "before" },
  { kind: "agent", failure: "after" },
  { kind: "task", failure: "before" },
  { kind: "task", failure: "after" },
])("$kind preserves recoverable state when a checkpoint fails $failure a delegated write", async ({
  kind,
  failure,
}) => {
  const receipt = path.join(root, "receipt.txt");
  const writeLog = path.join(root, "receipt-writes.jsonl");
  const writtenText = "confirmed receipt\n";
  const countWrites = () =>
    fs.existsSync(writeLog) ? fs.readFileSync(writeLog, "utf8").trim().split("\n").length : 0;
  const initialRequests: Message[][] = [];
  const resumedRequests: Message[][] = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages } = JSON.parse(raw) as { messages: Message[] };
    const latestUser = messages.filter(({ role }) => role === "user").at(-1);
    const resuming = JSON.stringify(latestUser?.content ?? "").includes(
      "Continue the receipt task",
    );
    const requests = resuming ? resumedRequests : initialRequests;
    requests.push(messages);
    const callId = resuming ? "continue-receipt" : "initial-receipt-write";
    const readOnly = resuming && failure === "after";
    const shouldCall = requests.length === 1;
    const delta = shouldCall
      ? {
          tool_calls: [
            {
              index: 0,
              id: callId,
              type: "function",
              function: {
                name: readOnly ? "read" : "write",
                arguments: JSON.stringify({
                  filePath: receipt,
                  ...(!readOnly && { content: writtenText }),
                }),
              },
            },
          ],
        }
      : { content: "Receipt verified" };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: shouldCall ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const owner = writer("agent-checkpoint", `${kind}:${failure}`, baseURL);
  let ownerClosed = false;
  let resumed: ReturnType<typeof writer> | undefined;
  try {
    expect(await owner.read()).toEqual({ ready: true });
    owner.write(JSON.stringify({ prompt: "Write the original receipt" }));
    const injected = await owner.read();
    expect(injected).toMatchObject({ checkpointFailure: failure, agentId: expect.any(String) });
    const parentResult = await owner.read();
    expect({ parentResult, writes: countWrites(), requests: initialRequests.length }).toMatchObject(
      {
        parentResult: {
          isError: true,
          result: { error: expect.stringMatching(/checkpoint.*ENOSPC/i) },
          formatted: expect.stringMatching(/checkpoint.*ENOSPC/i),
        },
        writes: failure === "after" ? 1 : 0,
        requests: 1,
      },
    );
    expect(fs.existsSync(receipt)).toBe(failure === "after");
    await owner.close("SIGKILL");
    ownerClosed = true;

    const unknownResult = expect.objectContaining({
      role: "tool",
      tool_call_id: "initial-receipt-write",
      outcomeUnknown: true,
      content: expect.stringContaining("outcome is unknown"),
    });
    const saved = restore("agent-list");
    expect(saved).toEqual([expect.objectContaining({ agentId: injected.agentId })]);
    if (failure === "before")
      expect(saved[0].messages.map((m: Message) => m.role)).toEqual(["user"]);
    else expect(saved[0].messages.at(-1)).toEqual(unknownResult);

    resumed = writer("agent-checkpoint", kind, baseURL);
    expect(await resumed.read()).toEqual({ ready: true });
    resumed.write(
      JSON.stringify({ prompt: "Continue the receipt task", resume: injected.agentId }),
    );
    expect(await resumed.read()).toMatchObject({
      isError: false,
      formatted: expect.stringContaining("Receipt verified"),
      result: { metadata: { agentId: injected.agentId } },
    });
    expect(resumedRequests).toHaveLength(2);
    expect(JSON.stringify(resumedRequests[0].filter(({ role }) => role === "user"))).toContain(
      "Write the original receipt",
    );
    const earlier = resumedRequests[0].filter(({ role }) => role === "tool");
    if (failure === "before") expect(earlier).toEqual([]);
    else {
      expect(earlier).toEqual([
        expect.objectContaining({
          tool_call_id: "initial-receipt-write",
          content: expect.stringContaining("outcome is unknown"),
        }),
      ]);
      expect(resumedRequests[1]).toContainEqual(
        expect.objectContaining({
          role: "tool",
          tool_call_id: "continue-receipt",
          content: expect.stringContaining("confirmed receipt"),
        }),
      );
    }
    expect(fs.readFileSync(receipt, "utf8")).toBe(writtenText);
    expect(countWrites()).toBe(1);
  } finally {
    await Promise.all([ownerClosed ? undefined : owner.close(), resumed?.close()]);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60000);

it.each([
  "agent",
  "task",
])("%s resumes a pathless Write and preserves an unconfirmed correction across a second restart", async (kind) => {
  const file = path.join(root, "receipt.txt");
  const content = `worker receipt from ${path.basename(root)}\n`;
  const sourceId = "pathless-receipt";
  const correction = { file_path: file, content_from_tool_use_id: sourceId };
  const write = (id: string, input: object) => ({
    tool_calls: [
      {
        index: 0,
        id,
        type: "function",
        function: { name: "write", arguments: JSON.stringify(input) },
      },
    ],
  });
  const replies = [
    write(sourceId, { content }),
    { content: "Waiting for the destination." },
    write("initial-receipt-write", correction),
    write("retry-after-crash", correction),
    { content: "Inspect the effect before continuing." },
  ];
  const histories: Message[][] = [];
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    histories.push(JSON.parse(raw).messages);
    const delta = replies[histories.length - 1] ?? { content: "Unexpected extra request" };
    const choice = {
      index: 0,
      delta,
      finish_reason: "tool_calls" in delta ? "tool_calls" : "stop",
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  let child = writer("agent-checkpoint", kind, baseURL);
  try {
    expect(await child.read()).toEqual({ ready: true });
    child.write(JSON.stringify({ prompt: "Prepare a receipt." }));
    const draft = await child.read();
    expect(draft.isError).toBe(false);
    expect(histories[1].at(-1)).toMatchObject({
      role: "tool",
      tool_call_id: sourceId,
      content: expect.stringContaining("content_from_tool_use_id"),
    });
    expect(fs.existsSync(file)).toBe(false);
    const resume = draft.result.metadata.agentId;
    await child.close();

    child = writer("agent-checkpoint", `${kind}:after`, baseURL);
    expect(await child.read()).toEqual({ ready: true });
    child.write(JSON.stringify({ prompt: "Write the prepared receipt here.", resume }));
    expect(await child.read()).toMatchObject({ checkpointFailure: "after", agentId: resume });
    expect(await child.read()).toMatchObject({
      isError: true,
      formatted: expect.stringContaining("ENOSPC"),
    });
    expect(fs.readFileSync(file, "utf8")).toBe(content);
    await child.close("SIGKILL");

    child = writer("agent-checkpoint", kind, baseURL);
    expect(await child.read()).toEqual({ ready: true });
    child.write(JSON.stringify({ prompt: "Recover the receipt task.", resume }));
    expect(await child.read()).toMatchObject({
      isError: false,
      result: { metadata: { agentId: resume } },
    });
    expect(histories).toHaveLength(5);
    expect(histories[3]).toContainEqual(
      expect.objectContaining({
        role: "tool",
        tool_call_id: "initial-receipt-write",
        content: expect.stringContaining("outcome is unknown"),
      }),
    );
    expect(histories[4].at(-1)).toMatchObject({
      role: "tool",
      tool_call_id: "retry-after-crash",
      content: expect.stringMatching(/unknown|unconfirmed|pending|uncertain/i),
    });
    expect(
      fs.readFileSync(path.join(root, "receipt-writes.jsonl"), "utf8").trim().split("\n"),
    ).toHaveLength(1);
  } finally {
    await child.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60000);

it.each([
  "agent",
  "task",
])("%s stops before requesting more work when the Stop review checkpoint fails", async (kind) => {
  const receipt = path.join(root, "receipt.txt");
  const histories: Message[][] = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { messages } = JSON.parse(body) as { messages: Message[] };
    histories.push(messages);
    const last = messages.at(-1);
    const resumed = messages.some(
      (message) =>
        message.role === "user" &&
        JSON.stringify(message.content).includes("Inspect the saved receipt"),
    );
    let delta: object;
    if ((!resumed && histories.length === 1) || (resumed && last?.role === "user")) {
      delta = {
        tool_calls: [
          {
            index: 0,
            type: "function",
            id: resumed ? "inspect-receipt" : "initial-receipt-write",
            function: {
              name: resumed ? "read" : "write",
              arguments: JSON.stringify(
                resumed ? { file_path: receipt } : { file_path: receipt, content: "recorded\n" },
              ),
            },
          },
        ],
      };
    } else {
      delta = { content: resumed ? "Inspected the saved receipt." : "The receipt was written." };
    }
    const choice = {
      index: 0,
      delta,
      finish_reason: "tool_calls" in delta ? "tool_calls" : "stop",
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  let child = writer("agent-checkpoint", `${kind}:review`, url);
  try {
    expect(await child.read()).toEqual({ ready: true });
    child.write(JSON.stringify({ prompt: "Write the requested receipt." }));
    const fault = await child.read();
    expect(fault).toMatchObject({ checkpointFailure: "review", agentId: expect.any(String) });
    expect(await child.read()).toMatchObject({
      isError: true,
      formatted: expect.stringContaining("ENOSPC"),
    });
    expect(histories).toHaveLength(2);
    await child.close("SIGKILL");
    child = writer("agent-checkpoint", kind, url);
    expect(await child.read()).toEqual({ ready: true });
    child.write(JSON.stringify({ prompt: "Inspect the saved receipt.", resume: fault.agentId }));
    expect(await child.read()).toMatchObject({
      isError: false,
      result: { metadata: { agentId: fault.agentId } },
    });
    expect(histories).toHaveLength(4);
    expect(histories[2]).toContainEqual(
      expect.objectContaining({
        role: "tool",
        tool_call_id: "initial-receipt-write",
        content: expect.stringContaining("Created file"),
      }),
    );
    expect(histories[3].at(-1)).toMatchObject({
      role: "tool",
      tool_call_id: "inspect-receipt",
      content: expect.stringContaining("recorded"),
    });
    expect(fs.readFileSync(receipt, "utf8")).toBe("recorded\n");
    expect(
      fs.readFileSync(path.join(root, "receipt-writes.jsonl"), "utf8").trim().split("\n"),
    ).toHaveLength(1);
  } finally {
    await child.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 40_000);

it("keeps owner-confirmed background results when a stale session saves after shutdown", async () => {
  const first = writer("background-write", "compile");
  let second: ReturnType<typeof writer> | undefined;
  try {
    const a = await first.read();
    await first.send("save");
    second = writer("background-write", "test");
    const b = await second.read();
    await first.send("finish");
    await first.send("reload");
    await first.send("save-background");
    const firstResult = {
      id: a.id,
      command: "compile",
      status: "done",
      stdout: "compile: finished",
      exitCode: 0,
    };
    expect(restore("background-inspect")).toMatchObject([firstResult]);
    await second.send("finish");
    await second.send("save");
    const expected = [
      firstResult,
      { id: b.id, command: "test", status: "done", stdout: "test: finished", exitCode: 0 },
    ];
    expect(restore("background-inspect")).toMatchObject(expected);
    await first.send("save-background");
    expect(restore("background-inspect")).toMatchObject(expected);
  } finally {
    await Promise.all([first.close(), second?.close()]);
  }
}, 25000);

it("assigns distinct background job ids when two processes start from the same session", async () => {
  const first = writer("background-write", "compile");
  const second = writer("background-write", "test");
  try {
    const [a, b] = await Promise.all([first.read(), second.read()]);
    expect(a.id).not.toBe(b.id);
    await first.send("save");
    await second.send("save");
    expect(restore("background-inspect")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: a.id, stdout: "compile: partial" }),
        expect.objectContaining({ id: b.id, stdout: "test: partial" }),
      ]),
    );
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
}, 25000);

it("delivers each saved queue item once across stale readers and preserves newly queued work", async () => {
  expect(restore("queue-seed")).toMatchObject({ seeded: true });
  const first = writer("queue-write", "first new input");
  const second = writer("queue-write", "second new input");
  try {
    await Promise.all([first.read(), second.read()]);
    expect(await first.take()).toBe("first minute");
    expect(await second.take()).toBe("second minute");
    await first.send("enqueue");
    await second.send("enqueue");
    await second.send("save");
    await first.send("save");
    await second.send("save");
    expect(restore("queue-inspect")).toEqual(["second new input", "first new input"]);
    expect(restore("queue-inspect")).toEqual([null, null]);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
}, 25000);

it("recovers schedules parked by a busy CLI before its next full session save", async () => {
  const { savedAt, parked } = await crashAfterSave("queue-park");
  expect(parked).toEqual(["[Sleep elapsed (+1s)] busy sleep", "[Scheduled wakeup] busy wakeup"]);
  const snapshot = path.join(root, ".claude", "session-runtime", "owner.json");
  expect(JSON.parse(fs.readFileSync(snapshot, "utf8"))).toMatchObject({
    savedAt,
    goal: { objective: "keep running goal" },
  });
  expect(restore("queue-inspect")).toEqual(parked);
  expect(restore("queue-inspect")).toEqual([null, null]);
}, 25000);

it("recovers a claimed scheduled input when the owner dies before saving the turn", async () => {
  expect(restore("queue-seed")).toMatchObject({ seeded: true });
  const first = writer("queue-write", "crashed owner");
  try {
    await first.read();
    expect(await first.take(false)).toBe("first minute");
  } finally {
    await first.close();
  }
  expect(restore("queue-inspect")).toEqual(["first minute", "second minute"]);
}, 25000);

it("recovers the saved turn without redelivery when the owner dies before retiring its claim", async () => {
  expect(restore("queue-seed", "owner", "", "only")).toMatchObject({ seeded: true });
  const first = writer("queue-write", "crashed owner");
  const runtime = path.join(root, ".claude", "session-runtime", "owner.json");
  const transcript = path.join(root, ".claude", "sessions", "owner.json");
  let unlock: (() => void) | undefined;
  try {
    await first.read();
    expect(await first.take(false)).toBe("first minute");
    unlock = lockfile.lockSync(runtime, { realpath: false });
    first.confirm();
    await expect
      .poll(() => (fs.existsSync(transcript) ? fs.readFileSync(transcript, "utf8") : ""), {
        timeout: 5000,
      })
      .toContain("acceptedScheduledInputs");
    expect(JSON.parse(fs.readFileSync(runtime, "utf8")).scheduledInputClaims).toHaveLength(1);
  } finally {
    await first.close();
    unlock?.();
  }
  expect(restore("queue-inspect")).toEqual([null, null]);
  expect(JSON.parse(fs.readFileSync(transcript, "utf8")).messages).toEqual([
    {
      role: "user",
      content: [{ type: "text", text: "first minute" }],
      scheduledInputKey: expect.any(String),
    },
  ]);
}, 25000);

it.each([
  ["session queue", ""],
  ["crashed durable recurring firing", "durable-recurring-stage"],
  ["durable recurring input saved before registry acknowledgement", "durable-recurring-queue"],
  ["durable one-shot staged before queue", "durable-one-shot-stage"],
  ["durable one-shot sleep queued before registry acknowledgement", "durable-one-shot-queue"],
  ["durable one-shot acknowledged while its host was busy", "durable-one-shot-ack"],
  ["legacy durable one-shot awaiting delivery", "durable-one-shot-legacy"],
])(
  "persists a scheduled REPL turn from the %s before calling the model",
  async (_, mode) => {
    const recurring = mode.startsWith("durable-recurring");
    const prompt = mode
      ? recurring
        ? "durable recurring recovery"
        : "durable one-shot recovery"
      : "first minute";
    const registryPath = path.join(root, ".claude", "scheduled_tasks.json");
    if (mode) {
      const staged = await crashAfterSave(mode);
      expect(staged.parked).toEqual([expect.stringContaining(prompt)]);
      const { jobs } = JSON.parse(fs.readFileSync(registryPath, "utf8"));
      if (mode.endsWith("-ack")) {
        expect(jobs).toEqual([]);
      } else if (mode.endsWith("-legacy")) {
        expect(jobs[0]).toMatchObject({ pendingDelivery: true });
      } else {
        expect(jobs[0].pendingFirings).toEqual([expect.objectContaining({ sessionId: "owner" })]);
        expect(
          restore("durable-recurring-probe", "other", "", String(staged.savedAt)),
        ).toMatchObject({
          parked: [],
        });
      }
      if (mode.endsWith("-queue") || mode.endsWith("-ack")) {
        const runtime = path.join(root, ".claude", "session-runtime", "owner.json");
        expect(JSON.parse(fs.readFileSync(runtime, "utf8")).queuedInputs).toEqual([
          expect.objectContaining({ sessionId: "owner", prompt: expect.stringContaining(prompt) }),
        ]);
      }
    } else expect(restore("queue-seed", "owner", "", "cli")).toMatchObject({ seeded: true });
    const transcript = path.join(root, ".claude", "sessions", "owner.json");
    let observed: { prompt: string; saved: unknown } | undefined;
    let requests = 0;
    const server = http.createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests++;
      observed = { prompt: body, saved: JSON.parse(fs.readFileSync(transcript, "utf8")) };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "scheduled work finished" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const child = spawn(
      process.execPath,
      ["--import", "tsx", path.resolve("src/cli.ts"), "--no-tui", "--resume", "owner"],
      {
        env: {
          ...env(),
          WORKSPACE_ROOT: root,
          LLM_API_KEY: "fixture-unused",
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
        windowsHide: true,
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    try {
      await expect.poll(() => observed, { timeout: 12000 }).toBeDefined();
      expect(observed?.prompt).toContain(prompt);
      if (mode === "durable-one-shot-queue" || mode === "durable-one-shot-ack")
        expect(observed?.prompt).toContain("[Sleep elapsed (+1s)]");
      expect(observed?.saved).toMatchObject({
        acceptedScheduledInputs: [[expect.any(String), expect.any(Number)]],
        taskState: "waiting_for_model",
        messages: expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: [{ type: "text", text: expect.stringContaining(prompt) }],
          }),
        ]),
      });
      child.stdin.end("exit\n");
      await expect.poll(() => child.exitCode, { timeout: 8000, message: stderr }).toBe(0);
      expect(requests).toBe(1);
      if (mode) {
        expect(restore("queue-inspect")).toEqual([null, null]);
        const { jobs } = JSON.parse(fs.readFileSync(registryPath, "utf8"));
        if (recurring) expect(jobs[0].pendingFirings ?? []).toEqual([]);
        else expect(jobs).toEqual([]);
      }
    } finally {
      if (child.exitCode === null) child.kill();
      await closed;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  37000,
);

it("recovers completed goals and interrupted task state in a new process", async () => {
  await crashAfterSave();
  const state = restore();
  expect(state.goal).toMatchObject({
    complete: true,
    checks: 2,
    objective: "finish the saved task",
  });
  expect(state.tasks).toEqual([{ subject: "unfinished task", status: "pending" }]);
  expect(state.jobs).toMatchObject([{ status: "error", stdout: "partial stdout", hasKill: false }]);
});

it("retains background diagnostics when a new process marks a job interrupted", async () => {
  await crashAfterSave();
  expect(restore().jobs[0].stderr).toContain("original diagnostic");
  expect(restore().jobs[0].stderr).toContain("interrupted");
});

it("delivers an overdue relative sleep without restarting its full delay", async () => {
  await crashAfterSave();
  const state = restore();
  expect(state.schedules).toEqual(["overdue sleep", "future sleep"]);
  expect(state.due).toEqual(["overdue sleep"]);
  expect(state.remaining[0]).toBeLessThan(3599);
  expect(state.remaining[0]).toBeGreaterThan(3500);
});

it("restores elapsed durable sleeps and collects them once while awaiting delivery", async () => {
  await crashAfterSave("durable-seed");
  expect(restore("durable-restore")).toEqual({ due: ["durable sleep"], duplicate: [] });
});

it("keeps queued input in its original session and workspace without replay duplicates", async () => {
  await crashAfterSave();
  const state = restore();
  expect(state.wrongSessionInput).toBeUndefined();
  expect(state.wrongWorkspaceInput).toBeUndefined();
  expect(state.input).toMatchObject({
    prompt: "queued prompt",
    sessionId: "owner",
    workspaceRoot: root,
  });
  expect(state.duplicateInput).toBeUndefined();
  const other = restore("restore", "stranger");
  expect(other.tasks).toEqual([]);
  expect(other.jobs).toEqual([]);
  expect(other.input).toBeUndefined();
});

it("rejects concurrent Workflow recoveries of the active run and its original snapshot", async () => {
  const { runId } = await crashAfterSave("workflow-seed");
  expect(runId).toBeTruthy();
  const owner = writer("workflow-hold-retry", "original", runId);
  let recoveryId: string;
  try {
    const active = await owner.read();
    expect(active).toMatchObject({ ready: true, runId: expect.any(String) });
    recoveryId = active.runId;
    expect(restore("workflow-list")).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: recoveryId, status: "running" })]),
    );
    for (const source of [runId, recoveryId]) {
      const duplicate = restore("workflow-retry", "owner", source);
      expect(duplicate).toMatchObject({ status: "failed" });
      expect(duplicate.logs.join("\n")).toMatch(/still running/);
    }
    expect(fs.readFileSync(path.join(root, "calls.txt"), "utf8")).toBe("first\nsecond\n");
  } finally {
    await owner.close();
  }
  const blocked = restore("workflow-resume", "owner", recoveryId);
  expect(blocked.logs.join("\n")).toContain("unconfirmed worker");
  expect(restore("workflow-retry", "owner", recoveryId).status).toBe("completed");
  expect(fs.readFileSync(path.join(root, "calls.txt"), "utf8")).toBe("first\nsecond\nsecond\n");
}, 35000);

it("uses later Workflow checkpoints even when recovery names the original run", async () => {
  const original = restore("workflow-resume");
  expect(original.status).toBe("completed");
  const worker = writer("workflow-hold-retry", "revised-plan", original.id);
  let interrupted: string;
  try {
    const active = await worker.read();
    expect(active).toMatchObject({ ready: true, runId: expect.any(String) });
    interrupted = active.runId;
  } finally {
    await worker.close();
  }
  const effects = () => fs.readFileSync(path.join(root, "calls.txt"), "utf8");
  expect(effects()).toBe("first\nsecond\nrevised first\n");
  const blocked = restore("workflow-resume", "owner", original.id, "revised-plan");
  expect(blocked.status).toBe("failed");
  expect(blocked.logs.join("\n")).toContain("unconfirmed worker");
  expect(blocked.logs.join("\n")).toContain(interrupted);
  expect(effects()).toBe("first\nsecond\nrevised first\n");

  const recovered = restore("workflow-retry", "owner", original.id, "revised-plan");
  expect(recovered).toMatchObject({ status: "completed", result: "report:second" });
  expect(restore("workflow-resume-saved", "owner", original.id)).toMatchObject({
    status: "completed",
    logs: expect.arrayContaining(["agent: revised first"]),
  });
  expect(effects()).toBe("first\nsecond\nrevised first\nrevised first\n");
}, 35000);

it("preserves the earlier unknown step when a revised Workflow crashes before reaching it", async () => {
  const { runId } = await crashAfterSave("workflow-crash");
  const retry = writer("workflow-hold-retry", "revised-plan", runId);
  let childId: string;
  try {
    const active = await retry.read();
    expect(active).toMatchObject({ ready: true, runId: expect.any(String) });
    childId = active.runId;
  } finally {
    await retry.close();
  }
  const effects = () => fs.readFileSync(path.join(root, "calls.txt"), "utf8");
  expect(effects()).toBe("first\nsecond\nrevised first\n");
  const blocked = restore("workflow-resume", "owner", childId, "revised-plan");
  expect(blocked).toMatchObject({ status: "failed" });
  expect(blocked.logs.join("\n")).toMatch(/2 unconfirmed worker/);
  expect(blocked.logs.join("\n")).toContain("steps[0]");
  expect(blocked.logs.join("\n")).toContain("steps[1]");
  expect(effects()).toBe("first\nsecond\nrevised first\n");

  const completed = restore("workflow-retry", "owner", childId, "revised-plan");
  expect(completed.status).toBe("completed");
  expect(restore("workflow-resume", "owner", completed.id, "revised-plan").status).toBe(
    "completed",
  );
  expect(effects()).toBe("first\nsecond\nrevised first\nrevised first\nsecond\n");
}, 35000);

it("returns a resumable Workflow id even when it only reused previously saved reports", async () => {
  const { runId } = await crashAfterSave("workflow-seed");
  const finished = restore("workflow-retry", "owner", runId);
  expect(finished.status).toBe("completed");
  const cached = restore("workflow-resume", "owner", finished.id);
  expect(cached.status).toBe("completed");
  expect(cached.id).not.toBe(finished.id);
  expect(restore("workflow-resume", "owner", cached.id)).toMatchObject({
    status: "completed",
    result: "report:second",
  });
  expect(fs.readFileSync(path.join(root, "calls.txt"), "utf8")).toBe("first\nsecond\n");
}, 35000);

it("reuses completed workflow reports after a process crash without repeating their side effects", async () => {
  const { runId } = await crashAfterSave("workflow-seed");
  expect(runId).toBeTruthy();
  const result = restore("workflow-retry", "owner", runId);
  expect(result.status).toBe("completed");
  expect(result.logs.some((line: string) => line.startsWith("resumed:"))).toBe(true);
  expect(fs.readFileSync(path.join(root, "calls.txt"), "utf8")).toBe("first\nsecond\n");
});

it("keeps identical Workflow prompts in their original pipeline stages across a crash", async () => {
  const { runId } = await crashAfterSave("workflow-duplicate-crash");
  expect(runId).toMatch(/^wf-/);
  const effects = () => fs.readFileSync(path.join(root, "calls.txt"), "utf8");
  expect(effects()).toBe("prepare left\nprepare right\ninspect right\n");

  const [checkpoint] = restore("workflow-list");
  expect(checkpoint).toMatchObject({
    checkpointId: runId,
    unconfirmedWorkers: [
      { location: "steps[0].pipeline[0].stages[0]", invocationId: expect.any(String) },
    ],
  });
  const [pending] = checkpoint.unconfirmedWorkers;
  const resumed = restore(
    "workflow-duplicate-resume",
    "owner",
    runId,
    JSON.stringify({
      checkpointId: runId,
      reports: { [pending.invocationId]: "report:prepare left" },
    }),
  );
  expect(resumed).toMatchObject({
    status: "completed",
    result: "report:inspect left\n\n---\n\nreport:inspect right",
  });
  expect(effects()).toBe("prepare left\nprepare right\ninspect right\ninspect left\n");
}, 35000);

it("discovers a Workflow stopped while publishing its final status and recovers without replay", async () => {
  const { runId } = await crashAfterSave("workflow-crash-before-completion-rename");
  expect(runId).toMatch(/^wf-/);
  const effects = () => fs.readFileSync(path.join(root, "calls.txt"), "utf8");
  expect(effects()).toBe("first\nsecond\n");

  expect(restore("workflow-list")).toMatchObject([
    {
      id: runId,
      status: "failed",
      checkpointId: runId,
      unconfirmedWorkers: [],
      logs: [expect.stringContaining("Resume to reuse saved reports")],
    },
  ]);
  expect(restore("workflow-list", "another-session")).toEqual([]);
  expect(restore("workflow-resume-saved", "another-session", runId).status).toBe("failed");
  const recovered = restore("workflow-resume-saved", "owner", runId);
  expect(recovered).toMatchObject({ status: "completed", result: "report:second" });
  expect(recovered.logs.filter((line: string) => line.startsWith("resumed:"))).toHaveLength(2);
  expect(effects()).toBe("first\nsecond\n");
  expect(restore("workflow-list")).not.toContainEqual(expect.objectContaining({ id: runId }));
}, 45000);

it("ignores a Workflow report staged before a crash until its effect is confirmed", async () => {
  const { runId } = await crashAfterSave("workflow-crash-before-report-rename");
  expect(runId).toMatch(/^wf-/);
  const effects = () => fs.readFileSync(path.join(root, "calls.txt"), "utf8");
  const blocked = restore("workflow-resume-saved", "owner", runId);
  expect(blocked).toMatchObject({
    status: "failed",
    checkpointId: runId,
    unconfirmedWorkers: [{ location: "steps[1]", invocationId: expect.any(String) }],
  });
  expect(effects()).toBe("first\nsecond\n");
  const [{ invocationId }] = blocked.unconfirmedWorkers;
  const recovered = restore(
    "workflow-reconcile-saved",
    "owner",
    runId,
    JSON.stringify({ checkpointId: runId, reports: { [invocationId]: "verified:second" } }),
  );
  expect(recovered).toMatchObject({ status: "completed", result: "verified:second" });
  expect(effects()).toBe("first\nsecond\n");
}, 35000);

it("executes changed workflow arguments while preserving unknown outcomes from the earlier inputs", async () => {
  const { runId } = await crashAfterSave("workflow-seed");
  const completed = restore("workflow-retry", "owner", runId, "changed");
  expect(completed.status).toBe("completed");
  expect(completed.logs.join("\n")).toContain("Unconfirmed workers from prior inputs: steps[1]");
  expect(restore("workflow-list")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: completed.id,
        status: "completed",
        logs: expect.arrayContaining([expect.stringContaining("steps[1]")]),
      }),
    ]),
  );
  const blocked = restore("workflow-resume", "owner", completed.id, "changed");
  expect(blocked.logs.join("\n")).toContain("1 unconfirmed worker");
  expect(fs.readFileSync(path.join(root, "calls.txt"), "utf8")).toBe("first\nfirst\nsecond\n");
});

it("does not replay a worker whose side effect survived but whose report did not", async () => {
  const { runId } = await crashAfterSave("workflow-crash");
  expect(runId).toBeTruthy();
  const readEffects = () => fs.readFileSync(path.join(root, "calls.txt"), "utf8");
  expect(readEffects()).toBe("first\nsecond\n");
  expect(restore("workflow-list")).toMatchObject([
    {
      id: runId,
      status: "failed",
      logs: expect.arrayContaining([expect.stringContaining("steps[1]")]),
    },
  ]);
  expect(restore("workflow-list", "another-session")).toEqual([]);
  for (const args of ["original", "changed"]) {
    const result = restore("workflow-resume", "owner", runId, args);
    expect(result.status).toBe("failed");
    expect(result.logs.join("\n")).toContain("unconfirmed worker");
    expect(result.logs.join("\n")).toContain("steps[1]");
    expect(readEffects()).toBe("first\nsecond\n");
  }
  // The caller has reconciled the prior side effect and opts into a retry.
  expect(restore("workflow-retry", "owner", runId).status).toBe("completed");
  expect(readEffects()).toBe("first\nsecond\nsecond\n");
}, 60000);

it("reconciles an inspected Workflow effect without rerunning the worker", async () => {
  const { runId } = await crashAfterSave("workflow-crash");
  const unresolved = restore("workflow-resume", "owner", runId);
  expect(unresolved).toMatchObject({
    status: "failed",
    checkpointId: runId,
    unconfirmedWorkers: [{ location: "steps[1]", invocationId: expect.any(String) }],
  });
  const [{ invocationId }] = unresolved.unconfirmedWorkers;
  expect(restore("workflow-list")).toMatchObject([
    {
      id: runId,
      checkpointId: runId,
      unconfirmedWorkers: [{ location: "steps[1]", invocationId }],
    },
  ]);
  const reconcile = (reports: Record<string, string>) =>
    restore("workflow-reconcile", "owner", runId, JSON.stringify({ checkpointId: runId, reports }));

  expect(reconcile({ [invocationId]: "inspected", unrelated: "other report" })).toMatchObject({
    status: "failed",
    checkpointId: runId,
    unconfirmedWorkers: [{ location: "steps[1]", invocationId }],
  });
  const confirmed = reconcile({ [invocationId]: "second write confirmed by caller" });
  expect(confirmed).toMatchObject({
    status: "completed",
    result: "second write confirmed by caller",
    logs: expect.arrayContaining([expect.stringContaining("caller-confirmed")]),
  });
  expect(reconcile({ [invocationId]: "stale report" })).toMatchObject({
    status: "failed",
    checkpointId: confirmed.id,
    logs: expect.arrayContaining([expect.stringContaining("checkpoint changed")]),
  });
  expect(restore("workflow-resume", "owner", runId)).toMatchObject({
    status: "completed",
    result: "second write confirmed by caller",
    logs: expect.arrayContaining([expect.stringContaining("caller-confirmed")]),
  });
  expect(fs.readFileSync(path.join(root, "calls.txt"), "utf8")).toBe("first\nsecond\n");
}, 60000);
