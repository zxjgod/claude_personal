import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { query, type SDKMessage } from "../sdk.js";

const python = process.platform === "win32" ? "python" : "python3";
const hasPython =
  spawnSync(python, ["--version"], { stdio: "ignore", windowsHide: true }).status === 0;

it("delivers a timed-out shell's output to the next model request and across a streamed retry and CLI restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "ccr-cli-watchdog-"));
  const stdout = `checked-${randomUUID()}`,
    stderr = `waiting-${randomUUID()}`;
  writeFileSync(
    join(root, "check.cjs"),
    [
      "require('node:fs').appendFileSync('runs','1');",
      `console.log(${JSON.stringify(stdout)});`,
      `console.error(${JSON.stringify(stderr)});`,
      "setTimeout(() => {}, 9000);",
    ].join("\n"),
  );
  type Wire = {
    role: string;
    content: unknown;
    tool_call_id?: string;
    tool_calls?: { id: string }[];
  };
  const requests: Wire[][] = [];
  const tool = (id: string, name: string, input: object) => ({
    tool_calls: [
      { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } },
    ],
  });
  const chunk = (delta: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  let interrupted: ServerResponse | undefined;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { messages } = JSON.parse(body) as { messages: Wire[] };
    requests.push(messages);
    res.setHeader("Content-Type", "text/event-stream");
    if (requests.length === 3) {
      interrupted = res;
      res.write(
        chunk(
          tool("discarded", "Write", { file_path: "discarded.txt", content: "unconfirmed" }),
          null,
        ),
      );
      res.write(chunk({ content: "provider lost after the confirmed shell" }, null));
      return;
    }
    const delta =
      requests.length === 1
        ? tool("confirmed", "Write", { file_path: "receipt.txt", content: "confirmed" })
        : requests.length === 2
          ? tool("timeout", "Bash", {
              command: "node check.cjs",
              description: "Execute the scoped check",
              timeout: 2200,
            })
          : {
              content:
                "saved output: " +
                String(messages.find((m) => m.tool_call_id === "timeout")?.content)
                  .split("\n")
                  .filter((line) => line.startsWith("checked-") || line.startsWith("waiting-"))
                  .map((line) => line.trim())
                  .join(" "),
            };
    res.end(`${chunk(delta, "tool_calls" in delta ? "tool_calls" : "stop")}data: [DONE]\n\n`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const cli = resolve("src/cli.ts");
  const pidLog = join(root, "cli-pids");
  const pidProbe = join(root, "cli-pid.mjs");
  writeFileSync(
    pidProbe,
    "import {appendFileSync} from 'node:fs'; if(process.argv[1] === " +
      JSON.stringify(cli) +
      ") appendFileSync(" +
      JSON.stringify(pidLog) +
      ", String(process.pid)+'\\n');",
  );
  const env = {
    WORKSPACE_ROOT: root,
    CCR_USER_CONFIG_DIR: join(root, "user"),
    CCR_CONFIG_TRUST_STORE: join(root, "trust.json"),
    LLM_PROVIDER: "custom",
    LLM_MODEL: "watchdog-check",
    LLM_API_KEY: "loopback-unused",
    LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    CCR_AUTO_MEMORY_EXTRACT: "0",
    CLAUDE_CODE_TOOL_TIMEOUT_MS: "",
    NODE_OPTIONS:
      "--import=" +
      pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href +
      " --import=" +
      pathToFileURL(pidProbe).href,
  };
  async function tsRun(prompt: string, resume?: string) {
    const frames: SDKMessage[] = [];
    for await (const f of query({
      prompt,
      options: {
        cwd: root,
        cliModule: cli,
        env,
        resume,
        tools: ["Write", "Bash"],
        canUseTool: async (name, args) =>
          (name.toLowerCase() === "write" && (args.filePath ?? args.file_path) === "receipt.txt") ||
          (name.toLowerCase() === "bash" && args.command === "node check.cjs")
            ? { behavior: "allow" }
            : { behavior: "deny" },
        includePartialMessages: true,
        signal: AbortSignal.timeout(30000),
        onDiagnostic(event) {
          if (event.text_delta === "provider lost after the confirmed shell")
            interrupted?.destroy();
        },
      },
    }))
      frames.push(f);
    return frames;
  }
  try {
    const first = await tsRun("Run the local check and report captured progress.");
    const terminal = first.find((f) => f.type === "result");
    const sessionId = terminal?.session_id;
    if (!sessionId) throw Error("First CLI returned no session ID");
    expect(first.filter((f) => f.subtype === "model_retry")).toHaveLength(1);
    let resumed: SDKMessage[];
    if (hasPython) {
      const script = [
        "import asyncio,json,sys",
        "from ccr_sdk import query",
        "async def run():",
        "    frames=[f async for f in query('Recover the prior check output.', cwd=sys.argv[1], cli=sys.argv[2],resume=sys.argv[3],tools=[])]",
        "    print(json.dumps(frames))",
        "asyncio.run(run())",
      ].join("\n");
      const py = await promisify(execFile)(python, ["-c", script, root, cli, sessionId], {
        env: { ...process.env, ...env, PYTHONPATH: resolve("python") },
        windowsHide: true,
        timeout: 30000,
      });
      resumed = JSON.parse(py.stdout);
    } else resumed = await tsRun("Recover the prior check output.", sessionId);
    const pids = readFileSync(pidLog, "utf8").trim().split(/\r?\n/);
    expect(pids).toHaveLength(2);
    expect(new Set(pids).size).toBe(2);
    expect(requests).toHaveLength(5);
    expect(readFileSync(join(root, "runs"), "utf8")).toBe("1");
    expect(readFileSync(join(root, "receipt.txt"), "utf8")).toBe("confirmed");
    expect(existsSync(join(root, "discarded.txt"))).toBe(false);
    for (const history of requests.slice(2)) {
      expect(history.filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual([
        "confirmed",
        "timeout",
      ]);
      const evidence = String(history.find((m) => m.tool_call_id === "timeout")?.content);
      expect(evidence).toContain(stdout);
      expect(evidence).toContain(stderr);
      expect(evidence).toMatch(/Command timed out/);
      expect(JSON.stringify(history)).not.toContain("discarded.txt");
    }
    for (const frames of [first, resumed])
      expect(frames.find((f) => f.type === "result")).toMatchObject({
        session_id: sessionId,
        is_error: false,
        result: expect.stringContaining(`${stdout} ${stderr}`),
      });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 60000);
