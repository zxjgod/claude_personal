import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseCliArgs } from "../cli-args.js";
import { initSession } from "../cli-session.js";
import { MemoryStore } from "../memory-extract.js";
import { PersistenceManager } from "../persistence.js";
import { query, type SDKMessage } from "../sdk.js";
import type { Message } from "../types.js";
import { worktreeGit } from "../worktrees.js";

let root: string;
const source: Message = { role: "user", content: [{ type: "text", text: "old request" }] };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-select-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

async function start(...argv: string[]) {
  const messages: Message[] = [];
  const state = await initSession({
    workspaceRoot: root,
    messages,
    verbose: false,
    cliArgs: parseCliArgs(argv),
  });
  return { id: state.session.id, messages };
}

it("creates the requested ID exclusively, while no selectors still start fresh", async () => {
  const attempts = await Promise.allSettled([
    start("--session-id", "new_1"),
    start("--session-id=new_1"),
  ]);
  expect(attempts.filter((result) => result.status === "fulfilled")).toEqual([
    { status: "fulfilled", value: { id: "new_1", messages: [] } },
  ]);
  expect(attempts.filter((result) => result.status === "rejected")).toEqual([
    expect.objectContaining({
      reason: expect.objectContaining({ message: expect.stringContaining("already exists") }),
    }),
  ]);
  expect((await start()).id).not.toBe("new_1");
  await expect(start("--session-id", "catalog")).rejects.toThrow("Invalid session id");
  await expect(start("--session-id", "../invalid")).rejects.toThrow("Invalid session id");
  await expect(start("--session-id", "new_1", "--no-session-persistence")).rejects.toThrow(
    "already exists",
  );
  expect((await start("--session-id", "scratch", "--no-session-persistence")).id).toBe("scratch");
  expect(await new PersistenceManager(root).load("scratch")).toBeNull();
});

it("resumes only an existing exact ID and forks into a separate unused ID", async () => {
  const persistence = new PersistenceManager(root);
  await persistence.save("old-id", [source]);
  for (const argv of [
    ["--resume", "old"],
    ["--session=missing"],
    ["--resume", "../invalid"],
    ["--resume="],
    ["--resume", "old-id", "--continue"],
    ["--session-id", "old-id"],
    ["--session-id", "new-id", "--resume", "old-id"],
  ])
    await expect(start(...argv)).rejects.toThrow();
  expect(await start("--session=old-id")).toEqual({ id: "old-id", messages: [source] });
  expect(await start("--resume", "old-id", "--fork-session", "--session-id", "branch")).toEqual({
    id: "branch",
    messages: [source],
  });
  expect((await persistence.load("old-id"))?.messages).toEqual([source]);
});

it("continues by update time, leaving the pin order intact for interactive selection", async () => {
  await expect(start("--continue")).rejects.toThrow("No saved session");
  const persistence = new PersistenceManager(root);
  await persistence.save("pinned", [source]);
  await persistence.setPinned("pinned", true);
  await persistence.save("recent", [source]);
  const oldFile = path.join(root, ".claude", "sessions", "pinned.json");
  const old = JSON.parse(fs.readFileSync(oldFile, "utf8"));
  old.updatedAt = "2024-01-01T00:00:00.000Z";
  fs.writeFileSync(oldFile, JSON.stringify(old));
  expect((await persistence.searchSessions(""))[0]?.sessionId).toBe("pinned");
  expect(await start("--continue")).toEqual({ id: "recent", messages: [source] });
});

const python = process.platform === "win32" ? "python" : "python3";
const hasPython = spawnSync(python, ["--version"], { windowsHide: true }).status === 0;
it.each([
  "TypeScript",
  ...(hasPython ? ["Python"] : []),
])("returns a session error to the %s SDK on a missing resume without calling the model", async (client) => {
  let calls = 0;
  const server = http.createServer((_request, response) => {
    calls++;
    response.writeHead(400).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const cli = path.resolve("src/cli.ts");
  const env = {
    WORKSPACE_ROOT: root,
    CCR_USER_CONFIG_DIR: path.join(root, "user"),
    LLM_PROVIDER: "custom",
    LLM_MODEL: "fixture",
    LLM_API_KEY: "fixture-unused",
    LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
  };
  try {
    const frames: SDKMessage[] = [];
    if (client === "TypeScript") {
      for await (const frame of query({
        prompt: "Must have prior context",
        options: {
          resume: "absent",
          cwd: root,
          cliModule: cli,
          env,
          signal: AbortSignal.timeout(20000),
        },
      }))
        frames.push(frame);
    } else {
      const script = `import asyncio,json,sys
from ccr_sdk import query
async def run():
    print(json.dumps([f async for f in query('Must have prior context',cli=sys.argv[1],resume='absent')]))
asyncio.run(run())`;
      const result = await promisify(execFile)(python, ["-c", script, cli], {
        cwd: root,
        env: { ...process.env, ...env, PYTHONPATH: path.resolve("python") },
        timeout: 20000,
        windowsHide: true,
      });
      frames.push(...JSON.parse(result.stdout));
    }
    expect(calls).toBe(0);
    expect(frames.filter((frame) => frame.type === "result")).toEqual([
      expect.objectContaining({
        session_id: "absent",
        error_scope: "session",
        is_error: true,
        errors: [expect.stringContaining("Cannot resume session absent")],
      }),
    ]);
    expect(await new PersistenceManager(root).listSessions()).toEqual([]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30000);

it("starts in a worktree, exits to the original checkout and keeps one transcript across /cd", async () => {
  const a = path.join(root, "A");
  const b = path.join(root, "B");
  for (const cwd of [a, b]) {
    fs.mkdirSync(cwd);
    await worktreeGit(["init", "--quiet", "--template="], cwd);
    new MemoryStore(cwd).append([
      { source: "manual", text: `fixture memory ${path.basename(cwd)}` },
    ]);
  }
  fs.mkdirSync(path.join(a, "docs"));
  fs.writeFileSync(path.join(a, "docs", "README.md"), "docs attachment");
  fs.writeFileSync(path.join(a, "README.md"), "original attachment");
  await worktreeGit(["add", "README.md", "docs/README.md"], a);
  await worktreeGit(
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "initial",
    ],
    a,
  );
  const requests: Array<Array<{ role: string; content: unknown }>> = [];
  const server = http.createServer(async (request, response) => {
    let data = "";
    for await (const chunk of request) data += chunk;
    requests.push(JSON.parse(data).messages);
    const exit = requests.length === 1;
    const delta = exit
      ? {
          tool_calls: [
            {
              index: 0,
              type: "function",
              id: "exit",
              function: { name: "ExitWorktree", arguments: '{"action":"keep"}' },
            },
          ],
        }
      : { content: "done" };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: exit ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const run = promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
        path.resolve("src/cli.ts"),
        "--no-tui",
        "--worktree",
        "project-scope",
        "--session-id",
        "project-scope",
        "--permission-mode",
        "bypassPermissions",
      ],
      {
        cwd: a,
        windowsHide: true,
        timeout: 30000,
        env: {
          ...process.env,
          WORKSPACE_ROOT: a,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_AUTO_MEMORY_EXTRACT: "",
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_API_KEY: "fixture-unused",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        },
      },
    );
    run.child.stdin?.end(
      [
        "/cd docs",
        "Always inspect fixture @README.md",
        "Always review fixture @README.md",
        `/cd ${b}`,
        "Always build fixture B",
        `/cd ${a}`,
        "Always lint fixture A",
        "exit",
        "",
      ].join("\n"),
    );
    const result = await run;
    expect(requests, result.stderr + result.stdout).toHaveLength(5);
    expect(JSON.stringify(requests[0])).toContain("docs attachment");
    expect(JSON.stringify(requests[1])).toContain("Exited worktree");
    expect(JSON.stringify(requests[2])).toContain("original attachment");
    expect(JSON.stringify(requests[3])).toContain("fixture memory B");
    expect(JSON.stringify(requests[3])).not.toContain("fixture memory A");
    expect(JSON.stringify(requests[4])).not.toContain("fixture memory B");
    expect(new MemoryStore(a).list().map(({ text }) => text)).toEqual([
      "fixture memory A",
      "Always inspect fixture @README.md",
      "Always review fixture @README.md",
      "Always lint fixture A",
    ]);
    expect(new MemoryStore(b).list().map(({ text }) => text)).toEqual([
      "fixture memory B",
      "Always build fixture B",
    ]);
    const transcript = await new PersistenceManager(a).load("project-scope");
    expect(transcript?.messages.filter(({ role }) => role === "user")).toHaveLength(4);
    expect(
      fs.existsSync(
        path.join(
          a,
          ".claude",
          "worktrees",
          "project-scope",
          ".claude",
          "sessions",
          "project-scope.json",
        ),
      ),
    ).toBe(false);
    expect(fs.existsSync(path.join(b, ".claude", "sessions", "project-scope.json"))).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 45000);
