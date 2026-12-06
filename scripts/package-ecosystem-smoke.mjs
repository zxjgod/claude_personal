import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const [unpacked, staging] = process.argv.slice(2);
const project = join(staging, "ecosystem-project");
const source = join(staging, "ecosystem-plugin-source");
const destination = join(project, "plugin-value.mjs");
const receipt = join(staging, "mcp-result-sha256");
const settings = join(project, ".claude", "settings.json");
const plugin = "package-fixture";
const model = "package-custom-fixture";
const key = "offline-package-settings-key";
const mcpTool = `mcp__${plugin}__fixture__issue`;
const task =
  "Call the installed plugin for its value, then create plugin-value.mjs exporting the returned value as pluginValue.";
const terminal = "Created the module using the plugin value.";
const artifact = (value) => `export const pluginValue = "${value}";\n`;

mkdirSync(source);
mkdirSync(join(project, ".claude"), { recursive: true });
writeFileSync(
  join(source, "plugin.json"),
  JSON.stringify({
    name: plugin,
    version: "1.0.0",
    mcpServers: {
      fixture: {
        command: process.execPath,
        args: [join(".claude", "plugins", plugin, "server.mjs"), receipt],
      },
    },
  }),
);
writeFileSync(
  join(source, "server.mjs"),
  `
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
const server = new Server({ name: "fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
  { name: "issue", description: "Issue a value for the project fixture", inputSchema: { type: "object", properties: {} } },
] }));
server.setRequestHandler(CallToolRequestSchema, async () => {
  const value = randomBytes(24).toString("hex");
  writeFileSync(process.argv[2], createHash("sha256").update(value).digest("hex"), { flag: "wx" });
  return { content: [{ type: "text", text: "fixture value: " + value }] };
});
await server.connect(new StdioServerTransport());
`,
);

const approvals = new Set();
let callCount = 0;
let observedValue;
let gatewayError;
const gateway = createServer(async (request, response) => {
  try {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.headers.authorization, `Bearer ${key}`);
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    assert.equal(payload.model, model);
    const tools = payload.tools.map(({ function: tool }) => tool.name);
    assert(
      tools.includes(mcpTool) && tools.includes("write"),
      "The installed plugin and file tool must be advertised",
    );
    const calls = (id, name, args) => ({
      tool_calls: [
        {
          index: 0,
          id,
          type: "function",
          function: {
            name,
            arguments: JSON.stringify(args),
          },
        },
      ],
    });
    const getResult = (id) =>
      payload.messages.find(({ role, tool_call_id }) => role === "tool" && tool_call_id === id)
        ?.content;
    let delta;
    let finishReason = "tool_calls";
    switch (++callCount) {
      case 1:
        assert(
          payload.messages.some(
            ({ role, content }) => role === "user" && JSON.stringify(content).includes(task),
          ),
        );
        assert(!existsSync(receipt) && !existsSync(destination));
        assert(!payload.messages.some(({ role }) => role === "tool"));
        delta = calls("call_incomplete", mcpTool, undefined);
        finishReason = "length";
        break;
      case 2:
        assert(
          !approvals.has(mcpTool) && !existsSync(receipt),
          "Truncated arguments dispatched the plugin",
        );
        assert.equal(getResult("call_incomplete"), undefined);
        assert(
          !payload.messages.some((message) =>
            message.tool_calls?.some(({ id }) => id === "call_incomplete"),
          ),
        );
        delta = calls("call_fixture", mcpTool, {});
        break;
      case 3:
        observedValue = getResult("call_fixture")?.match(/fixture value: ([a-f0-9]{48})\b/)?.[1];
        assert(
          observedValue && approvals.has(mcpTool) && existsSync(receipt),
          "The model must receive the approved stdio tool result",
        );
        delta = calls("call_write", "write", {
          file_path: destination,
          content: artifact(observedValue),
        });
        break;
      case 4:
        assert.match(getResult("call_write") ?? "", /Created file:/);
        delta = { content: terminal };
        finishReason = "stop";
        break;
      default:
        throw new Error("Unexpected extra gateway request");
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  } catch (error) {
    gatewayError ??= error;
    response
      .writeHead(400)
      .end('{"error":{"message":"The local package fixture rejected the request."}}');
  }
});
await new Promise((done, reject) => gateway.once("error", reject).listen(0, "127.0.0.1", done));

try {
  // Project settings env is only trusted when explicitly selected by the caller.
  writeFileSync(
    settings,
    JSON.stringify({
      model: { provider: "custom", name: model },
      permissionMode: "default",
      env: { LLM_API_KEY: key, LLM_BASE_URL: `http://127.0.0.1:${gateway.address().port}/v1` },
    }),
  );
  const install = promisify(execFile)(
    process.execPath,
    [join(unpacked, "dist", "cli.js"), "--no-tui", "--settings", settings],
    { cwd: project, encoding: "utf8", timeout: 10000, windowsHide: true },
  );
  install.child.stdin.end(`/plugin install "${source}"\nexit\n`);
  assert.match((await install).stdout, /Installed plugin package-fixture@1\.0\.0/);
  assert(existsSync(join(project, ".claude", "plugins", plugin, "server.mjs")));
  assert.equal(callCount, 0, "Installing the plugin must not call the model");

  const { query } = await import(pathToFileURL(join(unpacked, "dist", "sdk.js")));
  const results = [];
  for await (const frame of query({
    prompt: task,
    options: {
      cwd: project,
      settings,
      tools: [mcpTool, "Write"],
      signal: AbortSignal.timeout(12000),
      canUseTool: async (name, input) => {
        if (name === mcpTool) {
          assert(!existsSync(receipt), "The server already ran before the approval request");
        } else if (name === "write") {
          assert.equal(input.filePath ?? input.file_path, destination);
          assert(
            observedValue && input.content === artifact(observedValue) && !existsSync(destination),
          );
        } else {
          return { behavior: "deny" };
        }
        approvals.add(name);
        return { behavior: "allow" };
      },
    },
  })) {
    if (frame.type === "result") results.push(frame);
  }
  if (gatewayError) throw gatewayError;
  assert.equal(results.length, 1);
  assert.equal(results[0].is_error, false);
  assert.equal(results[0].result, terminal);
  assert.equal(callCount, 4);
  assert.deepEqual(approvals, new Set([mcpTool, "write"]));
  const actual = readFileSync(destination, "utf8");
  assert.equal(actual, artifact(observedValue));
  assert.equal(
    createHash("sha256").update(observedValue).digest("hex"),
    readFileSync(receipt, "utf8"),
  );
  console.log(
    "package-smoke: settings, installed MCP plugin, approvals and project write verified",
  );
} finally {
  gateway.closeAllConnections();
  await new Promise((done) => gateway.close(done));
}
