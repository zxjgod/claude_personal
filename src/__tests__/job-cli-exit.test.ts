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
import type { Message } from "../types.js";

const roles = ["parent", "child", "grandchild"];
const execute = promisify(execFile);
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const quote = (value: string) =>
  process.platform === "win32"
    ? `"${value.replaceAll('"', '""')}"`
    : `'${value.replaceAll("'", "'\\''")}'`;
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux" && /\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8")))
      return false;
    return true;
  } catch {
    return false;
  }
}

it.each([
  "headless",
  "repl",
  "headless-agent",
  "headless-crash",
  "headless-no-persistence",
  "repl-resume",
  "headless-foreground-bash-crash",
  ...(process.platform === "win32" ? ["headless-foreground-powershell-crash"] : []),
])("%s CLI exit stops owned jobs and honors session persistence", async (surface) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-job-cli-exit-"));
  const headless = surface.startsWith("headless");
  const delegated = surface === "headless-agent";
  const foreground = surface.includes("foreground");
  const shell = surface.includes("powershell") ? "powershell" : "bash";
  const crash = surface.endsWith("crash");
  const noPersistence = surface === "headless-no-persistence";
  if (surface === "repl-resume")
    await new PersistenceManager(root).save(
      "resume-target",
      [{ role: "user", content: [{ type: "text", text: "saved target" }] }],
      { taskState: "paused" },
    );
  const pids = () =>
    roles.flatMap((role) => {
      const file = path.join(root, `${role}.pid`);
      return fs.existsSync(file) ? [Number(fs.readFileSync(file, "utf8"))] : [];
    });
  const commandParts = [
    process.execPath,
    path.resolve("src/__tests__/fixtures/job-tree.mjs"),
    root,
    "parent",
  ];
  const command =
    shell === "powershell"
      ? `& ${commandParts.map((value) => `'${value.replaceAll("'", "''")}'`).join(" ")}`
      : commandParts.map(quote).join(" ");
  let recoveredForeground: Message[] | undefined;
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    const lastUser = payload.messages.findLastIndex(
      (message: { role: string }) => message.role === "user",
    );
    const restoring = JSON.stringify(payload.messages[lastUser]?.content ?? "").includes(
      "inspect interrupted job",
    );
    if (
      JSON.stringify(payload.messages[lastUser]?.content ?? "").includes(
        "inspect interrupted foreground",
      )
    )
      recoveredForeground = payload.messages;
    if (restoring) {
      const jobResult = payload.messages
        .slice(lastUser + 1)
        .find((message: { role: string }) => message.role === "tool");
      const delta = jobResult
        ? { content: String(jobResult.content) }
        : {
            tool_calls: [
              {
                index: 0,
                id: "restore-job",
                type: "function",
                function: {
                  name: "job_output",
                  arguments: JSON.stringify({ job_id: "job-1" }),
                },
              },
            ],
          };
      response.setHeader("Content-Type", "text/event-stream");
      response.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: jobResult ? "stop" : "tool_calls" }], usage: { prompt_tokens: 2, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
      );
      return;
    }
    const hasResult = payload.messages.some((message: { role: string }) => message.role === "tool");
    const worker = payload.messages.some(
      (message: { role: string; content: unknown }) =>
        message.role === "user" && JSON.stringify(message.content).includes("WORKER_BACKGROUND"),
    );
    if (hasResult) {
      const deadline = Date.now() + 5000;
      while (
        !roles.every((role) => fs.existsSync(path.join(root, `${role}.beat`))) &&
        Date.now() < deadline
      )
        await delay(20);
    }
    const delta = hasResult
      ? { content: foreground ? "foreground state retained" : "background ready" }
      : {
          tool_calls: [
            {
              index: 0,
              id: "start-build",
              type: "function",
              function: {
                name: delegated && !worker ? "Agent" : shell,
                arguments: JSON.stringify(
                  delegated && !worker
                    ? { prompt: "WORKER_BACKGROUND", subagent_type: "general" }
                    : {
                        command,
                        description: foreground
                          ? "owned foreground build"
                          : "owned background build",
                        ...(!foreground && { run_in_background: true }),
                      },
                ),
              },
            },
          ],
        };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: hasResult ? "stop" : "tool_calls" }], usage: { prompt_tokens: 2, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const argv = [
    path.resolve("src/cli.ts"),
    ...(headless
      ? [
          "-p",
          foreground ? "launch foreground" : "launch background",
          "--output-format",
          "stream-json",
        ]
      : ["--no-tui"]),
    ...(noPersistence ? ["--no-session-persistence"] : []),
  ];
  const env = {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
    WORKSPACE_ROOT: root,
    CCR_USER_CONFIG_DIR: path.join(root, "user"),
    CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
    LLM_API_KEY: "fixture-unused",
    LLM_PROVIDER: "custom",
    LLM_MODEL: "fixture",
    LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    PERMISSION_MODE: "bypassPermissions",
    CCR_AUTO_MEMORY_EXTRACT: "0",
  };
  const unrelated = crash
    ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        windowsHide: true,
        stdio: "ignore",
      })
    : undefined;
  const unrelatedClosed =
    unrelated && new Promise<void>((resolve) => unrelated.once("close", () => resolve()));
  const child = spawn(process.execPath, argv, {
    windowsHide: true,
    stdio: "pipe",
    env,
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("close", resolve);
    child.once("error", reject);
  });
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  let stdout = "";
  let ended = false;
  const lines = readline.createInterface({ input: child.stdout });
  const read = (async () => {
    for await (const line of lines) {
      stdout += `${line}\n`;
      if (headless && line.startsWith("{")) {
        const message = JSON.parse(line);
        if (message.type === "result") {
          ended = true;
          if (crash) child.kill("SIGKILL");
          else child.stdin.end();
        }
      } else if (!headless && line.includes("background ready") && !ended) {
        ended = true;
        child.stdin.end(surface === "repl-resume" ? "/resume resume-target\nexit\n" : "exit\n");
      }
    }
  })();
  if (headless) child.stdin.end();
  else child.stdin.write("launch background\n");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (foreground) {
      await expect.poll(() => pids().filter(alive), { timeout: 10000 }).toHaveLength(3);
      await expect
        .poll(() => roles.every((role) => fs.existsSync(path.join(root, `${role}.beat`))))
        .toBe(true);
      expect(ended).toBe(false);
      child.kill("SIGKILL");
      ended = true;
    }
    const outcome = await Promise.race([
      closed.then((code) => ({ code })),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 12000);
      }),
    ]);
    expect(outcome, `CLI did not close: ${stderr.slice(-800)} ${stdout.slice(-400)}`).toBeDefined();
    expect(outcome?.code).toBe(crash ? null : 0);
    await read;
    expect(ended).toBe(true);
    if (surface === "repl-resume") expect(stdout).toContain("Resumed session resume-t");
    expect(pids()).toHaveLength(3);
    await expect.poll(() => pids().filter(alive), { timeout: crash ? 8000 : 2000 }).toEqual([]);
    if (foreground) {
      const sessions = await new PersistenceManager(root).listSessions();
      expect(sessions).toMatchObject([{ taskState: "waiting_for_tool" }]);
      const beats = roles.map((role) => fs.readFileSync(path.join(root, `${role}.beat`), "utf8"));
      const resumed = await execute(
        process.execPath,
        [
          argv[0],
          "-p",
          "inspect interrupted foreground",
          "--resume",
          sessions[0].sessionId,
          "--output-format",
          "json",
        ],
        { env, windowsHide: true, timeout: 12000 },
      );
      expect(JSON.parse(resumed.stdout)).toMatchObject({
        is_error: false,
        result: "foreground state retained",
      });
      expect(recoveredForeground).toContainEqual(
        expect.objectContaining({
          role: "tool",
          tool_call_id: "start-build",
          content: expect.stringContaining("outcome is unknown"),
        }),
      );
      expect(roles.map((role) => fs.readFileSync(path.join(root, `${role}.beat`), "utf8"))).toEqual(
        beats,
      );
      expect(unrelated?.pid && alive(unrelated.pid)).toBe(true);
      return;
    }
    const runtime = path.join(root, ".claude", "session-runtime");
    if (noPersistence) {
      expect(fs.existsSync(runtime)).toBe(false);
      return;
    }
    const files = fs.readdirSync(runtime).filter((file) => file.endsWith(".json"));
    expect(files).toHaveLength(surface === "repl-resume" ? 2 : 1);
    const ownerFile = files.find((file) => file !== "resume-target.json");
    if (!ownerFile) throw new Error("missing owner runtime snapshot");
    const saved = JSON.parse(fs.readFileSync(path.join(runtime, ownerFile), "utf8"));
    expect(saved.backgroundJobs).toMatchObject(
      crash
        ? [{ status: "running", id: "job-1" }]
        : [{ status: "killed", killReason: "session exited" }],
    );
    if (crash) {
      const beats = roles.map((role) => fs.readFileSync(path.join(root, `${role}.beat`), "utf8"));
      const resumed = await execute(
        process.execPath,
        [
          argv[0],
          "-p",
          "inspect interrupted job",
          "--resume",
          ownerFile.slice(0, -5),
          "--output-format",
          "json",
        ],
        { env, windowsHide: true, timeout: 12000 },
      );
      const result = JSON.parse(resumed.stdout);
      expect(result).toMatchObject({ is_error: false, session_id: ownerFile.slice(0, -5) });
      expect(result.result).toContain("interrupted and was not restarted");
      expect(result.result).toContain("does not confirm the command's exit");
      expect(roles.map((role) => fs.readFileSync(path.join(root, `${role}.beat`), "utf8"))).toEqual(
        beats,
      );
      expect(unrelated?.pid && alive(unrelated.pid)).toBe(true);
    }
  } finally {
    unrelated?.kill("SIGKILL");
    await unrelatedClosed;
    clearTimeout(timer);
    for (const pid of pids())
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    child.kill("SIGKILL");
    await closed;
    lines.close();
    await read;
    await delay(150);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}, 30000);
