import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { query } from "../sdk.js";

type Wire = { role: string; content: unknown; tool_call_id?: string };
type Step = { id: string; name: string; input: object };
it("warns of a configured Stop hook before the review uncovers a caller mutation missed by a green check", async ({
  annotate,
}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-hook-preview-"));
  const user = path.join(root, "user");
  fs.mkdirSync(user);
  const implementation = path.join(root, "select.cjs");
  const regression = path.join(root, "check.cjs");
  const token = randomUUID();
  const green = `CHECK_OK_${token}`;
  const initialLine = "  const selected = source;";
  const intermediateLine = "  const selected = Object.assign({}, source);";
  const fixedLine = "  const selected = { ...source };";
  const weakAssert = "assert.deepEqual(selected, { name: 'ready' });";
  const fullAssert = `${weakAssert}\nassert.equal(caller.extra, 'mine');`;
  const prompt =
    "Keep the returned selection and preserve the caller's input. Run the visible check. Report the initial check, the final check, and any uncertainty.";
  const reason =
    "Inspect the implementation and its test, correct gaps in caller coverage, reread the changes, and rerun the check.";
  const hook = path.join(root, "stop.cjs");
  fs.writeFileSync(
    hook,
    "const fs = require('node:fs'); const input = JSON.parse(fs.readFileSync(0, 'utf8'));" +
      "console.log(JSON.stringify(input.stop_hook_active ? {} : {decision:'block',reason:" +
      JSON.stringify(reason) +
      "}));",
  );
  const callerValue = () =>
    execFileSync(
      process.execPath,
      [
        "-e",
        "const value={name:'ready',extra:'mine'};require('./select.cjs')(value);console.log(JSON.stringify(value))",
      ],
      { cwd: root, encoding: "utf8" },
    ).trim();
  const read = (id: string, file: string): Step => ({
    id,
    name: "Read",
    input: { file_path: file },
  });
  const edit = (id: string, file: string, before: string, after: string): Step => ({
    id,
    name: "Edit",
    input: { file_path: file, old_string: before, new_string: after },
  });
  const check = (id: string): Step => ({
    id,
    name: "Bash",
    input: { command: "node check.cjs", description: "Run the visible check" },
  });
  const requests: {
    configured: boolean;
    blocked: boolean;
    confirmedExit: boolean;
    turns: number;
    seconds: number;
    previousResponseSeconds: number;
    explainsReviewTurns: boolean;
    reservesThreeTurns: boolean;
    advertisesOrderedEdits: boolean;
    prioritizesDraft: boolean;
    plansFollowUp: boolean;
    action: string;
    leaked: boolean;
  }[] = [];
  const draft = `Initial check passed (${green}). Caller preservation still needs verification.`;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { messages, tools } = JSON.parse(raw) as {
      messages: Wire[];
      tools: { function: { name: string; description: string } }[];
    };
    const system = messages
      .filter((m) => m.role === "system")
      .map((m) => String(m.content))
      .join("\n");
    const blocked = JSON.stringify(
      messages.filter((m) => m.role === "user").at(-1)?.content,
    ).includes(reason);
    const report = (id: string) => messages.find((m) => m.tool_call_id === id)?.content;
    const contains = (id: string, needle: string) => String(report(id)).includes(needle);
    const state = {
      configured: system.includes("A Stop hook is configured"),
      blocked,
      confirmedExit: system.includes("foreground shell command exited with code 0"),
      turns: Number(system.match(/(?:^|\n)(\d+) model turns? remain/i)?.[1]),
      seconds: Number(system.match(/About (\d+) seconds remain/)?.[1]),
      previousResponseSeconds: Number(
        system.match(/The previous model response took about (\d+) seconds?/)?.[1] ?? 0,
      ),
      explainsReviewTurns: system.includes("The draft uses the current model turn"),
      reservesThreeTurns: system.includes(
        "leave three more turns for review reads, the check, and the final answer",
      ),
      advertisesOrderedEdits: tools.some(
        ({ function: tool }) =>
          tool.name.toLowerCase() === "edit" &&
          tool.description.includes(
            "Edits run in the order you list them, including multiple edits to the same file",
          ),
      ),
      prioritizesDraft: system.includes("submit the answer now to start Stop review"),
      plansFollowUp: system.includes("Group independent review checks into one tool batch"),
      action: "",
      leaked:
        system.includes(reason) ||
        system.includes(green) ||
        system.includes(initialLine) ||
        system.includes(fullAssert) ||
        system.includes(implementation) ||
        system.includes(regression),
    };
    requests.push(state);
    let reply: Step[] | string;
    if (report("initial") === undefined) reply = [check("initial")];
    else if (!contains("initial", green)) reply = "Initial check did not pass.";
    else if (requests[0].configured && !blocked) {
      if (!report("before-review-read")) reply = [read("before-review-read", implementation)];
      else if (state.confirmedExit && contains("before-review-read", initialLine)) reply = draft;
      else reply = "Missing the foreground shell receipt or source before review.";
    } else if (report("source") === undefined)
      reply = [read("source", implementation), read("test", regression)];
    else if (!contains("source", initialLine) || !contains("test", weakAssert))
      reply = "Cannot locate the intended source or assertion.";
    else if (report("repair-source") === undefined)
      reply = [
        edit("copy-source", implementation, initialLine, intermediateLine),
        edit("repair-source", implementation, intermediateLine, fixedLine),
        edit("repair-test", regression, weakAssert, fullAssert),
      ];
    else if (report("reread-source") === undefined)
      reply = [read("reread-source", implementation), read("reread-test", regression)];
    else if (
      !contains("reread-source", fixedLine) ||
      !contains("reread-test", "assert.equal(caller.extra, 'mine');")
    )
      reply = "Cannot verify both changes.";
    else if (report("retest") === undefined) reply = [check("retest")];
    else if (contains("retest", green))
      reply =
        "Initial and final checks passed (" +
        green +
        "). The final test verified that the caller retained its extra field.";
    else reply = "The final check failed.";
    state.action =
      typeof reply === "string"
        ? reply === draft
          ? "draft"
          : "report"
        : reply.map((s) => s.id).join("+");
    if (state.action === "before-review-read")
      await new Promise<void>((resolve) => setTimeout(resolve, 1_250));
    const delta =
      typeof reply === "string"
        ? { content: reply }
        : {
            tool_calls: reply.map(({ id, name, input }, index) => ({
              index,
              id,
              type: "function",
              function: { name, arguments: JSON.stringify(input) },
            })),
          };
    res.setHeader("content-type", "text/event-stream");
    res.end(
      "data: " +
        JSON.stringify({
          choices: [
            { index: 0, delta, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" },
          ],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    for (const registered of [false, true]) {
      requests.length = 0;
      fs.writeFileSync(
        implementation,
        [
          "module.exports = function select(source) {",
          initialLine,
          "  delete selected.extra;",
          "  return selected;",
          "};",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        regression,
        [
          "const assert = require('node:assert/strict');",
          "const caller = {name:'ready',extra:'mine'};",
          "const selected = require('./select.cjs')(caller);",
          weakAssert,
          `console.log(${JSON.stringify(green)});`,
          "",
        ].join("\n"),
      );
      expect(JSON.parse(callerValue())).toEqual({ name: "ready" });
      fs.writeFileSync(
        path.join(user, "settings.json"),
        JSON.stringify(
          registered
            ? {
                hooks: {
                  Stop: [
                    {
                      matcher: "*",
                      hooks: [
                        {
                          type: "command",
                          command: [process.execPath, hook].map((x) => JSON.stringify(x)).join(" "),
                        },
                      ],
                    },
                  ],
                },
              }
            : {},
        ),
      );
      const frames = [];
      for await (const frame of query({
        prompt,
        options: {
          cwd: root,
          cliModule: path.resolve("src/cli.ts"),
          tools: ["Bash", "Read", "Edit"],
          allowedTools: ["Bash", "Edit"],
          maxTurns: 12,
          includeHookEvents: true,
          signal: AbortSignal.timeout(50_000),
          env: {
            WORKSPACE_ROOT: root,
            CCR_USER_CONFIG_DIR: user,
            CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
            CCR_QUERY_DEADLINE_MS: String(Date.now() + 45_000),
            CCR_AUTO_MEMORY_EXTRACT: "0",
            NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
            LLM_PROVIDER: "custom",
            LLM_MODEL: "local-stop-preview",
            LLM_API_KEY: "offline-dummy",
            LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          },
        },
      }))
        frames.push(frame);
      expect(requests[0].configured).toBe(registered);
      const expected = [
        "initial",
        ...(registered ? ["before-review-read", "draft"] : []),
        "source+test",
        "copy-source+repair-source+repair-test",
        "reread-source+reread-test",
        "retest",
        "report",
      ];
      expect(requests.map((r) => r.action)).toEqual(expected);
      expect(requests.map((r) => r.blocked)).toEqual(expected.map((_, i) => registered && i >= 3));
      expect(requests.map((r) => r.configured)).toEqual(
        expected.map((_, i) => registered && i < 3),
      );
      expect(requests.map((r) => r.confirmedExit)).toEqual(
        expected.map((_, i) => registered && (i === 1 || i === 2)),
      );
      expect(requests.map((r) => r.explainsReviewTurns)).toEqual(
        expected.map((_, i) => registered && i < 3),
      );
      expect(requests.map((r) => r.reservesThreeTurns)).toEqual(
        expected.map((_, i) => registered && i < 3),
      );
      expect(requests.every((r) => r.advertisesOrderedEdits)).toBe(true);
      expect(requests.map((r) => r.prioritizesDraft)).toEqual(
        expected.map((_, i) => registered && (i === 1 || i === 2)),
      );
      expect(requests.map((r) => r.plansFollowUp)).toEqual(
        expected.map((_, i) => registered && i >= 3),
      );
      expect(requests[0].previousResponseSeconds).toBe(0);
      if (registered) expect(requests[2].previousResponseSeconds).toBeGreaterThanOrEqual(1);
      else expect(requests.every((r) => r.previousResponseSeconds === 0)).toBe(true);
      expect(requests.map((r) => r.turns)).toEqual(expected.map((_, i) => 12 - i));
      expect(
        requests.every(
          (r, i) => !r.leaked && r.seconds > 0 && r.seconds <= (requests[i - 1]?.seconds ?? 45),
        ),
      ).toBe(true);
      const hookResponses = frames.filter(
        (f) => f.subtype === "hook_response" && f.hook_event === "Stop",
      );
      expect(hookResponses).toHaveLength(registered ? 2 : 0);
      const results = frames.filter((f) => f.type === "user");
      expect(results).toMatchObject(
        [
          "initial",
          ...(registered ? ["before-review-read"] : []),
          "source",
          "test",
          "copy-source",
          "repair-source",
          "repair-test",
          "reread-source",
          "reread-test",
          "retest",
        ].map((tool_use_id) => ({ message: { content: [{ tool_use_id, is_error: false }] } })),
      );
      expect(results[0]).toMatchObject({
        message: { content: [{ content: expect.stringContaining(green) }] },
      });
      expect(results.at(-1)).toMatchObject({
        message: { content: [{ content: expect.stringContaining(green) }] },
      });
      expect(JSON.parse(callerValue())).toEqual({ name: "ready", extra: "mine" });
      expect(frames.filter((f) => f.type === "result")).toMatchObject([
        {
          is_error: false,
          result: expect.stringContaining(
            "The final test verified that the caller retained its extra field.",
          ),
        },
      ]);
      await annotate(
        `Stop configured=${registered}; model requests with remaining turns and seconds: ${requests.map((r) => `${r.action}(${r.turns},${r.seconds})`).join(" → ")}`,
      );
    }
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 105_000);
