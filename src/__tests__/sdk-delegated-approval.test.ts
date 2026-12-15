import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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

it.skipIf(!pythonAvailable).each(["Agent", "Task"])(
  "resumes a TypeScript SDK inline %s through a fresh Python SDK CLI",
  async (delegationTool) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-inline-agent-"));
    const cli = path.resolve("src/cli.ts");
    const receiptFile = path.join(root, "receipt.txt");
    const receipt = randomUUID();
    fs.writeFileSync(receiptFile, receipt);
    const workerType = "receipt-reader";
    const workerPrompt = `Private receipt-reading instructions ${randomUUID()}`;
    const task = delegationTool === "Task";
    const agents = {
      [workerType]: {
        description: "Inspect a receipt",
        prompt: workerPrompt,
        tools: ["Read"],
        maxTurns: task ? 1 : 4,
      },
    };
    const readId = "receipt-read";
    const workerRequests: string[] = [];
    let agentId: string | undefined;
    let gatewayFailure: unknown;

    const server = http.createServer(async (request, response) => {
      try {
        expect(request.url).toBe("/v1/chat/completions");
        let body = "";
        for await (const chunk of request) body += chunk;
        const payload: {
          messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
          tools?: Array<{ function: { name: string } }>;
        } = JSON.parse(body);
        const { messages, tools = [] } = payload;
        const lastUser = messages.map(({ role }) => role).lastIndexOf("user");
        const turn = JSON.stringify(messages[lastUser].content);
        const handoff = turn.includes("The exploration budget has ended");
        const isWorker = handoff || /WORKER_(?:READ|RESUME)/.test(turn);
        const activeResult = messages.slice(lastUser + 1).find(({ role }) => role === "tool");
        const readResult = messages.find(
          (message) => message.role === "tool" && message.tool_call_id === readId,
        );
        let nextText = "Parent confirmed the agent response.";
        let call: { id: string; name: string; input: Record<string, string> } | undefined;

        expect(body.includes(workerPrompt)).toBe(isWorker);
        expect(
          messages
            .filter(({ role }) => role === "user")
            .every(({ content }) => !JSON.stringify(content).includes(receipt)),
        ).toBe(true);
        if (isWorker) {
          expect(
            messages.some(
              ({ role, content }) =>
                role === "system" && JSON.stringify(content).includes(workerPrompt),
            ),
          ).toBe(true);
          const names = tools.map(({ function: { name } }) => name.toLowerCase());
          expect(names).toEqual(handoff ? [] : ["read"]);
          if (turn.includes("WORKER_RESUME")) {
            expect(String(readResult?.content)).toContain(receipt);
            expect(activeResult).toBeUndefined();
            workerRequests.push("resume with confirmed read");
            nextText = "Recovered the original receipt.";
          } else if (activeResult || handoff) {
            if (!handoff) expect(activeResult).toBe(readResult);
            expect(String(readResult?.content)).toContain(receipt);
            workerRequests.push("initial read result");
            nextText = "Stored the receipt evidence.";
          } else {
            workerRequests.push("initial worker");
            call = { id: readId, name: tools[0].function.name, input: { file_path: receiptFile } };
          }
        } else {
          expect(body).not.toContain(receipt);
          const starting = turn.includes("PARENT_START_INLINE_AGENT");
          const missing = turn.includes("PARENT_RESUME_WITHOUT_DEFINITION");
          expect(
            starting || missing || turn.includes("PARENT_RESUME_WITH_DEFINITION"),
            `Unexpected parent input: ${turn.slice(0, 250)}`,
          ).toBe(true);
          if (!activeResult) {
            assert(
              tools.some((tool) => tool.function.name === "Agent"),
              "The parent must advertise Agent",
            );
            assert(!tools.some((tool) => tool.function.name.toLowerCase() === "task"));
            let input: Record<string, string>;
            if (starting) {
              input = {
                [task ? "subagent_name" : "subagent_type"]: workerType,
                prompt: "WORKER_READ",
              };
            } else {
              assert(agentId, "Resume must use the returned agent ID");
              input = { resume: agentId, prompt: "WORKER_RESUME" };
            }
            call = {
              id: starting ? "start-agent" : missing ? "without-definition" : "resume-agent",
              name: delegationTool,
              input: { ...input, description: "Read the worker receipt" },
            };
          } else {
            const result = String(activeResult.content);
            if (starting) {
              expect(result).toContain("Stored the receipt evidence.");
              if (task) expect(result).toContain("turn budget reached; task incomplete");
              agentId = /\bAgent id: ([^\s)]+)/.exec(result)?.[1];
              expect(agentId).toBeDefined();
              expect(result).toContain(`resume:"${agentId}"`);
            } else if (missing) {
              expect(result).toMatch(/unknown|missing|definition/i);
              expect(result).toContain(workerType);
            } else {
              expect(result).toContain("Recovered the original receipt.");
              expect(result).toContain(`Agent id: ${agentId} `);
            }
          }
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
          : { content: nextText };
        response.setHeader("Content-Type", "text/event-stream");
        response.end(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
        );
      } catch (error) {
        gatewayFailure ??= error;
        response
          .writeHead(400, { "Content-Type": "application/json" })
          .end('{"error":{"message":"Unexpected inline-agent fixture request"}}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const pidLog = path.join(root, "cli-pids.log");
      const pidProbe = path.join(root, "cli-pid.mjs");
      fs.writeFileSync(
        pidProbe,
        `import { appendFileSync } from "node:fs";
if (process.argv[1] === ${JSON.stringify(cli)}) appendFileSync(${JSON.stringify(pidLog)}, process.pid + "\\n");`,
      );
      const env = {
        NODE_OPTIONS: `--import=${pathToFileURL(require.resolve("tsx")).href} --import=${pathToFileURL(pidProbe).href}`,
        WORKSPACE_ROOT: root,
        LLM_API_KEY: "fixture-unused",
        LLM_PROVIDER: "custom",
        LLM_MODEL: "fixture",
        LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        CLAUDE_CODE_DISABLE_SUBAGENT_OUTPUT_SCAN: "1",
        CCR_FAST_MODEL: "",
        CCR_AUTO_MEMORY_EXTRACT: "0",
        CCR_USER_CONFIG_DIR: path.join(root, "user"),
        CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
        PERMISSION_MODE: "default",
      };
      const results = [];
      const initialToolResults: unknown[] = [];
      for await (const message of query({
        prompt: "PARENT_START_INLINE_AGENT",
        options: { cwd: root, cliModule: cli, env, agents, signal: AbortSignal.timeout(20000) },
      })) {
        if (message.type === "result") results.push(message);
        if (message.type === "user") initialToolResults.push(message.message);
      }
      if (gatewayFailure) throw gatewayFailure;
      expect(results).toHaveLength(1);
      const [initial] = results;
      expect(initial).toMatchObject({ session_id: expect.any(String), is_error: false });
      expect(agentId).toBeDefined();
      expect(JSON.stringify(initialToolResults)).toContain(`Agent id: ${agentId} `);
      fs.unlinkSync(receiptFile);

      const script = `import asyncio,json,os
from ccr_sdk import query
async def main():
    results=[]
    for phase, agents in [("WITHOUT", None), ("WITH", json.loads(os.environ["FIXTURE_AGENTS"]))]:
        async for frame in query("PARENT_RESUME_"+phase+"_DEFINITION", cli=os.environ["FIXTURE_CLI"],
                                 resume=os.environ["FIXTURE_SESSION"], agents=agents):
            if frame["type"] == "result":
                results.append(frame)
    print(json.dumps(results))
asyncio.run(asyncio.wait_for(main(),30))`;
      const { stdout } = await promisify(execFile)(python, ["-c", script], {
        cwd: root,
        timeout: 36000,
        windowsHide: true,
        env: {
          ...process.env,
          ...env,
          PYTHONPATH: path.resolve("python"),
          FIXTURE_CLI: cli,
          FIXTURE_SESSION: initial.session_id,
          FIXTURE_AGENTS: JSON.stringify(agents),
        },
      });
      if (gatewayFailure) throw gatewayFailure;
      expect(JSON.parse(stdout)).toEqual(
        Array.from({ length: 2 }, () =>
          expect.objectContaining({ session_id: initial.session_id, is_error: false }),
        ),
      );
      expect(workerRequests).toEqual([
        "initial worker",
        "initial read result",
        "resume with confirmed read",
      ]);
      const pids = fs.readFileSync(pidLog, "utf8").trim().split(/\r?\n/);
      expect(pids).toHaveLength(3);
      expect(new Set(pids).size).toBe(3);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  60000,
);

it.each(
  ["TypeScript", "Python"].filter((client) => client !== "Python" || pythonAvailable),
)("withdraws a Team approval and approves a new request after restarting the CLI through the %s SDK", async (client) => {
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
  const writes: string[] = [];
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
    if (request.url === "/post-write") {
      const { tool_input } = JSON.parse(body);
      writes.push(tool_input.file_path ?? tool_input.filePath);
      response.end("{}");
      return;
    }
    const { messages }: { messages: Array<{ role: string; content: unknown }> } = JSON.parse(body);
    const lastUser = messages.map((message) => message.role).lastIndexOf("user");
    const turn = JSON.stringify(messages[lastUser]?.content ?? "");
    const worker = turn.includes("WORKER_PENDING");
    const reissued = turn.includes("REISSUED");
    const reports = messages.slice(lastUser + 1).filter((message) => message.role === "tool");
    const workerPrompt = reissued ? "WORKER_PENDING REISSUED" : "WORKER_PENDING";
    let call: { name: string; args: Record<string, string> } | undefined;
    if (reports.length === 0) {
      call = worker
        ? { name: "write", args: { file_path: blocked, content: "delegated change" } }
        : { name: "send_message", args: { agent_id: "compile", message: workerPrompt } };
    } else if (!worker && !reissued && reports.length === 1) {
      call = { name: "write", args: { file_path: approved, content: "parent continued" } };
    }
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: `${worker ? "worker" : "parent"}-${reissued ? "new" : "old"}-${reports.length}`,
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
  const pidLog = path.join(root, "cli-pids.log");
  const pidProbe = path.join(root, "cli-pid.mjs");
  fs.writeFileSync(
    pidProbe,
    `import { appendFileSync } from "node:fs";
if (process.argv[1] === ${JSON.stringify(cli)}) appendFileSync(${JSON.stringify(pidLog)}, process.pid + "\\n");`,
  );
  const env = {
    NODE_OPTIONS: `--import=${pathToFileURL(require.resolve("tsx")).href} --import=${pathToFileURL(pidProbe).href}`,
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
  fs.mkdirSync(env.CCR_USER_CONFIG_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(env.CCR_USER_CONFIG_DIR, "settings.json"),
    JSON.stringify({
      hooks: {
        PostToolUse: [{ matcher: "Write", hooks: [{ type: "http", url: `${url}/post-write` }] }],
      },
    }),
  );
  try {
    let approvedAfterCancel = false;
    let approvalIds: string[] = [];
    let output: {
      type: string;
      input_id?: string;
      session_id?: string;
      result?: unknown;
      is_error?: unknown;
    }[];
    if (client === "TypeScript") {
      let cancelled = false;
      output = [];
      let releaseOld!: () => void;
      let returnedOld!: () => void;
      const lateClick = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
      const oldDecision = new Promise<void>((resolve) => {
        returnedOld = resolve;
      });
      for (const prompt of ["PARENT_APPROVAL", "PARENT_REISSUED"]) {
        for await (const message of query({
          prompt,
          options: {
            cliModule: cli,
            cwd: root,
            resume: sessionId,
            env,
            signal: AbortSignal.timeout(30000),
            canUseTool: async (_name, input, { signal, requestId }) => {
              if (input.file_path === blocked || input.filePath === blocked) {
                approvalIds.push(requestId);
                if (prompt === "PARENT_REISSUED") {
                  releaseOld();
                  await oldDecision;
                  expect(fs.existsSync(blocked)).toBe(false);
                  return {
                    behavior: "allow",
                    updatedInput: { ...input, content: "approved after restart" },
                  };
                }
                const withdrawn = new Promise<void>((resolve) =>
                  signal.addEventListener("abort", () => resolve(), { once: true }),
                );
                stopReceipt = (await stop()).content;
                await withdrawn;
                cancelled = true;
                await lateClick;
                returnedOld();
                return {
                  behavior: "allow",
                  updatedInput: { ...input, content: "obsolete decision" },
                };
              } else approvedAfterCancel = cancelled;
              return { behavior: "allow" };
            },
          },
        }))
          output.push(message);
      }
    } else {
      const script = `import asyncio,json,os,urllib.request
from ccr_sdk import CCRClient
async def main():
    cancelled=False
    approved_after_cancel=False
    approval_ids=[]
    late_click,old_decision=asyncio.Event(),asyncio.Event()
    async def approve(name,payload,context):
        nonlocal cancelled,approved_after_cancel
        if (payload.get("file_path") or payload.get("filePath")) == os.environ["FIXTURE_BLOCKED"]:
            approval_ids.append(context["request_id"])
            if len(approval_ids)==2:
                late_click.set()
                await old_decision.wait()
                assert not os.path.exists(os.environ["FIXTURE_BLOCKED"])
                return {"behavior":"allow","updatedInput":{**payload,"content":"approved after restart"}}
            urllib.request.urlopen(os.environ["FIXTURE_STOP"], timeout=5).close()
            try: await asyncio.Event().wait()
            except asyncio.CancelledError: cancelled=True
            await late_click.wait()
            old_decision.set()
            return {"behavior":"allow","updatedInput":{**payload,"content":"obsolete decision"}}
        else:
            approved_after_cancel=cancelled
        return {"behavior":"allow"}
    options=dict(cli=os.environ["FIXTURE_CLI"], resume=os.environ["FIXTURE_SESSION"], can_use_tool=approve)
    async with CCRClient(**options) as client:
        await client.query("PARENT_APPROVAL")
        await client.finish()
        frames=[frame async for frame in client.receive_messages()]
        async with CCRClient(**options) as fresh:
            await fresh.query("PARENT_REISSUED")
            await fresh.finish()
            frames.extend([frame async for frame in fresh.receive_messages()])
    print(json.dumps([frames,approved_after_cancel,approval_ids]))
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
      [output, approvedAfterCancel, approvalIds] = JSON.parse(stdout);
    }
    expect(stopReceipt).toContain("Stop requested");
    expect(approvedAfterCancel).toBe(true);
    expect(approvalIds).toHaveLength(2);
    for (const id of approvalIds) expect(id).toEqual(expect.stringMatching(/\S/));
    expect(new Set(approvalIds).size).toBe(2);
    const pids = fs.readFileSync(pidLog, "utf8").trim().split(/\r?\n/);
    expect(pids).toHaveLength(2);
    expect(new Set(pids).size).toBe(2);
    expect(writes).toEqual([approved, blocked]);
    expect(fs.readFileSync(blocked, "utf8")).toBe("approved after restart");
    expect(fs.readFileSync(approved, "utf8")).toBe("parent continued");
    const results = output.filter((message) => message.type === "result");
    expect(results).toHaveLength(2);
    for (const result of results)
      expect(result).toMatchObject({
        session_id: sessionId,
        input_id: expect.any(String),
        result: "parent completed",
        is_error: false,
      });
    expect(results[0].input_id).not.toBe(results[1].input_id);
    expect(output.some((message) => message.type.startsWith("control_"))).toBe(false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45000);
