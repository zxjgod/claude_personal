import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { PersistenceManager } from "../persistence.js";
import { query } from "../sdk.js";
import { createAgents } from "../team.js";
import { TaskStopTool } from "../tools/breadth/team.js";

const require = createRequire(import.meta.url);
it.each([
  false,
  true,
])("executes SDK updatedInput through a real CLI, delegated=%s", async (delegated) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-delegated-"));
  const original = path.join(root, "original.txt");
  const approved = path.join(root, "approved.txt");
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    const worker = payload.messages.some(
      (message: any) =>
        message.role === "user" && JSON.stringify(message.content).includes("WORKER_CREATE_FILE"),
    );
    const hasResult = payload.messages.some((message: any) => message.role === "tool");
    let delta: Record<string, unknown>;
    let finish: string;
    if (!hasResult) {
      const agent = delegated && !worker;
      delta = {
        tool_calls: [
          {
            index: 0,
            id: agent ? "delegate" : "write",
            type: "function",
            function: {
              name: agent ? "Agent" : "write",
              arguments: JSON.stringify(
                agent
                  ? { prompt: "WORKER_CREATE_FILE", subagent_type: "general" }
                  : { file_path: original, content: "unapproved" },
              ),
            },
          },
        ],
      };
      finish = "tool_calls";
    } else {
      delta = { content: "finished" };
      finish = "stop";
    }
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 2, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const callbacks: string[] = [];
    const output = [];
    for await (const message of query({
      prompt: "PARENT_CREATE_FILE",
      options: {
        cwd: root,
        cliModule: path.resolve("src/cli.ts"),
        signal: AbortSignal.timeout(30000),
        env: {
          NODE_OPTIONS: `--import=${pathToFileURL(require.resolve("tsx")).href}`,
          WORKSPACE_ROOT: root,
          LLM_API_KEY: "fixture-unused",
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
          CLAUDE_CODE_DISABLE_SUBAGENT_OUTPUT_SCAN: "1",
          PERMISSION_MODE: "default",
        },
        canUseTool: async (name) => {
          callbacks.push(name);
          return {
            behavior: "allow",
            updatedInput: { file_path: approved, content: "approved rewrite" },
          };
        },
      },
    }))
      output.push(message);
    expect(callbacks).toEqual(["write"]);
    expect(fs.existsSync(original)).toBe(false);
    expect(fs.readFileSync(approved, "utf8")).toBe("approved rewrite");
    expect(output.some((message) => message.type === "result" && !message.is_error)).toBe(true);
    expect(output.some((message) => message.type.startsWith("control_"))).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45000);

const python = process.platform === "win32" ? "python" : "python3";
const pythonAvailable = spawnSync(python, ["--version"], { windowsHide: true }).status === 0;

it.each(
  ["TypeScript", "Python"].filter((client) => client !== "Python" || pythonAvailable),
)("withdraws a Team approval through the real CLI and %s SDK while the parent keeps working", async (client) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-withdraw-real-"));
  const blocked = path.join(root, "worker.txt");
  const approved = path.join(root, "parent.txt");
  const persistence = new PersistenceManager(root);
  const sessionId = persistence.generateId();
  createAgents(sessionId, [{ name: "compile", role: "general" }]);
  await persistence.save(sessionId, []);

  const stop = async () =>
    TaskStopTool.call(
      { agent_id: "compile" },
      { workspaceRoot: root, sessionId, permissionMode: "default" },
    );
  let stopReceipt = "";
  const server = http.createServer(async (request, response) => {
    if (request.url === "/fixture-stop") {
      const stopped = await stop();
      stopReceipt = stopped.content;
      response.statusCode = stopped.error ? 409 : 200;
      response.end(stopped.error ?? stopped.content);
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const { messages }: { messages: Array<{ role: string; content: unknown }> } = JSON.parse(body);
    const lastUser = messages.filter((message) => message.role === "user").at(-1);
    const worker = JSON.stringify(lastUser?.content ?? "").includes("WORKER_PENDING");
    const reports = messages.filter((message) => message.role === "tool");
    const call = worker
      ? { name: "write", args: { file_path: blocked, content: "must stay absent" } }
      : reports.length === 0
        ? { name: "send_message", args: { agent_id: "compile", message: "WORKER_PENDING" } }
        : reports.length === 1
          ? { name: "write", args: { file_path: approved, content: "parent continued" } }
          : undefined;
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: worker ? "worker-write" : `parent-${reports.length}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            },
          ],
        }
      : { content: "parent completed" };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const cli = path.resolve("src/cli.ts");
  const env = {
    NODE_OPTIONS: `--import=${pathToFileURL(require.resolve("tsx")).href}`,
    WORKSPACE_ROOT: root,
    LLM_API_KEY: "fixture-unused",
    LLM_PROVIDER: "custom",
    LLM_MODEL: "fixture",
    LLM_BASE_URL: `${url}/v1`,
    PERMISSION_MODE: "default",
    CCR_AUTO_MEMORY_EXTRACT: "0",
    CCR_USER_CONFIG_DIR: path.join(root, "user"),
    CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
  };
  try {
    let approvedAfterCancel = false;
    let output: { type: string; result?: unknown; is_error?: unknown }[];
    if (client === "TypeScript") {
      let cancelled = false;
      output = [];
      for await (const message of query({
        prompt: "PARENT_APPROVAL",
        options: {
          cliModule: cli,
          cwd: root,
          resume: sessionId,
          env,
          signal: AbortSignal.timeout(30000),
          canUseTool: async (_name, input, { signal }) => {
            if (input.file_path === blocked || input.filePath === blocked) {
              const withdrawn = new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), { once: true }),
              );
              stopReceipt = (await stop()).content;
              await withdrawn;
              cancelled = true;
            } else approvedAfterCancel = cancelled;
            return { behavior: "allow" };
          },
        },
      }))
        output.push(message);
    } else {
      const script = `import asyncio,json,os,urllib.request
from ccr_sdk import CCRClient
async def main():
    cancelled=False
    approved_after_cancel=False
    async def approve(name,payload,context):
        nonlocal cancelled,approved_after_cancel
        if (payload.get("file_path") or payload.get("filePath")) == os.environ["FIXTURE_BLOCKED"]:
            urllib.request.urlopen(os.environ["FIXTURE_STOP"], timeout=5).close()
            try: await asyncio.Event().wait()
            except asyncio.CancelledError: cancelled=True
        else:
            approved_after_cancel=cancelled
        return {"behavior":"allow"}
    async with CCRClient(cli=os.environ["FIXTURE_CLI"], resume=os.environ["FIXTURE_SESSION"], can_use_tool=approve) as client:
        await client.query("PARENT_APPROVAL")
        frames=[frame async for frame in client.receive_response()]
    print(json.dumps([frames,approved_after_cancel]))
asyncio.run(asyncio.wait_for(main(),30))
`;
      const { stdout } = await promisify(execFile)(python, ["-c", script], {
        cwd: root,
        timeout: 36000,
        windowsHide: true,
        env: {
          ...process.env,
          ...env,
          PYTHONPATH: path.resolve("python"),
          FIXTURE_BLOCKED: blocked,
          FIXTURE_STOP: `${url}/fixture-stop`,
          FIXTURE_CLI: cli,
          FIXTURE_SESSION: sessionId,
        },
      });
      [output, approvedAfterCancel] = JSON.parse(stdout);
    }
    expect(stopReceipt).toContain("Stop requested");
    expect(approvedAfterCancel).toBe(true);
    expect(fs.existsSync(blocked)).toBe(false);
    expect(fs.readFileSync(approved, "utf8")).toBe("parent continued");
    expect(output.filter((message) => message.type === "result")).toEqual([
      expect.objectContaining({ result: "parent completed", is_error: false }),
    ]);
    expect(output.some((message) => message.type.startsWith("control_"))).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45000);
