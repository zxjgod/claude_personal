import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

// Count actual provider requests. A successful Read must not start a second
// request after the last permitted turn, regardless of the CLI entry point.
export async function checkTurnLimits(cli, temporary, env) {
  const cwd = join(temporary, "turn-limits");
  mkdirSync(cwd);
  const file = join(cwd, "fixture.txt");
  writeFileSync(file, "package-turn-fixture");
  let calls = 0;
  let readBack = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString());
    calls++;
    const result = messages.find((message) => message.role === "tool");
    readBack ||= result?.content?.includes("package-turn-fixture") ?? false;
    const delta =
      calls === 1
        ? {
            tool_calls: [
              {
                index: 0,
                id: "read",
                type: "function",
                function: { name: "Read", arguments: JSON.stringify({ file_path: file }) },
              },
            ],
          }
        : { content: "second turn completed" };
    const frames = [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      {
        choices: [{ index: 0, delta: {}, finish_reason: calls === 1 ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 3 },
      },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    for (const mode of ["print", "repl"]) {
      const print = mode === "print";
      const args = print ? ["-p", "read fixture.txt", "--output-format", "json"] : ["--no-tui"];
      for (const [cap, expected] of [
        [[], 1],
        [["--max-turns", "1"], 1],
        [["--max-turns=2"], 2],
      ]) {
        calls = 0;
        readBack = false;
        const proc = spawn(process.execPath, [cli, "--bare", "--tools", "Read", ...args, ...cap], {
          cwd,
          windowsHide: true,
          timeout: 20000,
          env: {
            ...env,
            WORKSPACE_ROOT: cwd,
            LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
            CCR_USER_CONFIG_DIR: join(cwd, "user"),
            CCR_MAX_TURNS: "1",
            CCR_AUTO_MEMORY_EXTRACT: "0",
          },
        });
        let stdout = "",
          stderr = "";
        proc.stdout.setEncoding("utf8").on("data", (chunk) => {
          stdout += chunk;
        });
        proc.stderr.setEncoding("utf8").on("data", (chunk) => {
          stderr += chunk;
        });
        proc.stdin.end(print ? "" : "read fixture.txt\nexit\n");
        const [code] = await once(proc, "close");
        const label = `${mode} ${cap.join(" ") || "environment"}`;
        assert.equal(calls, expected, `${label} request count: ${stderr.slice(-200)}`);
        assert.equal(code, print && expected === 1 ? 1 : 0, `${label} exit code`);
        if (print) {
          const result = JSON.parse(stdout);
          assert.equal(result.num_turns, expected, `${label} reported turns`);
          assert.equal(result.subtype, expected === 1 ? "error_max_turns" : "success", label);
        } else
          assert.match(
            stdout,
            expected === 1 ? /Maximum turns reached/ : /second turn completed/,
            label,
          );
        if (expected === 2) assert(readBack, `${label} lost the Read result`);
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}
