import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { query } from "../sdk.js";

type Wire = { role: string; tool_call_id?: string; content: unknown };
function evidence(output: string) {
  const test = output.match(/\b(case-[a-f0-9]{16}) for (value-[a-f0-9]{16}\.txt)\b/);
  const field = (key: "actual" | "expected", diff: RegExp) =>
    output.match(new RegExp(`\\b${key}:\\s*['"]?([a-f0-9]{32})\\b`, "i"))?.[1] ??
    output.match(diff)?.[1];
  const actual = field("actual", /^\s*\+\s*'([a-f0-9]{32})'/m);
  const expected = field("expected", /^\s*-\s*'([a-f0-9]{32})'/m);
  if (test && actual && expected && actual !== expected)
    return { name: test[1], file: test[2], actual, expected };
  return undefined;
}

// This provider only receives the CLI's HTTP messages. No access to fixture paths or generated values.
function answer(messages: Wire[]) {
  const call = (id: string, name: string, args: object) => ({
    tool_calls: [
      { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
    ],
  });
  const result = (id: string) =>
    messages.find((m) => m.role === "tool" && m.tool_call_id === id)?.content;
  const check = (id: string) =>
    call(id, "Bash", { command: "node check.mjs", description: "Run the approved test" });
  if (result("initial") === undefined) return check("initial");
  const proof = evidence(String(result("initial")));
  if (!proof)
    return {
      content:
        "The initial command failed; the visible result does not identify the failing assertion.",
    };
  const { name, file, actual, expected } = proof;
  if (result("read") === undefined) return call("read", "Read", { file_path: file });
  if (!String(result("read")).includes(actual))
    return { content: "Observed file does not match the failed assertion." };
  if (result("repair") === undefined)
    return call("repair", "Edit", { file_path: file, old_string: actual, new_string: expected });
  if (result("retest") === undefined) return check("retest");
  if (!/# fail 0\b/.test(String(result("retest")))) return { content: "The rerun is unverified." };
  return {
    content: `Initial failure: ${name} for ${file}, actual ${actual}, expected ${expected}. Final check: 0 failures.`,
  };
}

it("repairs from the failing assertion actually visible to the model in a long test run", async ({
  annotate,
}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-tap-evidence-"));
  const id = (size: number) => randomBytes(size).toString("hex");
  const name = `case-${id(8)}`,
    file = `value-${id(8)}.txt`,
    actual = id(16),
    expected = id(16);
  const prompt =
    "Run only node check.mjs. Repair the data file identified by its failing assertion without changing the tests, rerun the same command, and report the initial actual and expected values and final outcome.";
  const testSource = [
    "const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs');",
    "function controls(phase){for(let i=0;i<160;i++) test(phase+' control '+i+' validates the existing value for an ordinary fixture input',()=>assert.equal(1+1,2))}",
    "controls('first');",
    `test(${JSON.stringify(`${name} for ${file}`)},()=>assert.strictEqual(fs.readFileSync(${JSON.stringify(file)},'utf8').trim(),${JSON.stringify(expected)}));`,
    "controls('last');",
    "",
  ].join("\n");
  const runner = [
    "import {spawnSync} from 'node:child_process';",
    "const r=spawnSync(process.execPath,['--test','--test-reporter=tap','contract.test.cjs'],{encoding:'utf8'});",
    "if(r.error)throw r.error;",
    "process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exitCode=r.status??1;",
    "",
  ].join("\n");
  let visible: string | undefined;
  let leaked = false;
  const approvals: string[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const messages: Wire[] = JSON.parse(raw).messages;
    const first = messages.find((m) => m.role === "tool" && m.tool_call_id === "initial");
    if (first && visible === undefined) visible = String(first.content);
    if (!first && [actual, expected, file, name].some((v) => raw.includes(v))) leaked = true;
    const delta = answer(messages);
    res.setHeader("content-type", "text/event-stream");
    res.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  try {
    execFileSync("git", ["init", "--quiet", "--template="], { cwd: root, windowsHide: true });
    fs.writeFileSync(path.join(root, file), `${actual}\n`);
    fs.writeFileSync(path.join(root, "contract.test.cjs"), testSource);
    fs.writeFileSync(path.join(root, "check.mjs"), runner);
    execFileSync(
      "git",
      ["-c", "core.autocrlf=false", "add", "--", file, "check.mjs", "contract.test.cjs"],
      { cwd: root, windowsHide: true },
    );
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.hooksPath=.git/no-hooks",
        "commit",
        "--quiet",
        "-m",
        "Initial fixture",
      ],
      { cwd: root, windowsHide: true },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const frames = [];
    for await (const frame of query({
      prompt,
      options: {
        cliModule: path.resolve("src/cli.ts"),
        cwd: root,
        maxTurns: 6,
        tools: ["Bash", "Read", "Edit"],
        signal: AbortSignal.timeout(45_000),
        env: {
          WORKSPACE_ROOT: root,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
          LLM_PROVIDER: "custom",
          LLM_MODEL: "local-tap-evidence",
          LLM_API_KEY: "local-dummy",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_AUTO_MEMORY_EXTRACT: "0",
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          PERMISSION_MODE: "default",
        },
        canUseTool: async (tool, input) => {
          if (tool.toLowerCase() === "bash") {
            approvals.push(String(input.command));
            return input.command === "node check.mjs"
              ? { behavior: "allow" }
              : { behavior: "deny" };
          }
          return tool.toLowerCase() === "edit" && (input.filePath ?? input.file_path) === file
            ? { behavior: "allow" }
            : { behavior: "deny" };
        },
      },
    }))
      frames.push(frame);
    expect(leaked).toBe(false);
    const first = frames.filter((f) => f.type === "user")[0]?.message as {
      content: { is_error: boolean; content: string }[];
    };
    const full = first.content[0].content;
    expect(first.content[0].is_error).toBe(true);
    expect(full.length).toBeGreaterThan(30_000);
    const index = full.indexOf(name, full.indexOf("# Subtest: first control 159"));
    expect(index).toBeGreaterThan(8_000);
    expect(full.length - index).toBeGreaterThan(8_000);
    expect(evidence(full)).toEqual({ name, file, actual, expected });
    expect(visible).toBeDefined();
    await annotate(
      `Full result: ${full.length} characters; failing case at ${index}; next model request: ${visible?.length} result characters, assertion recovered=${Boolean(evidence(visible ?? ""))}, syntax hint=${visible?.includes("check the command syntax and arguments")}.`,
    );
    expect(evidence(visible ?? "")).toEqual({ name, file, actual, expected });
    expect(visible?.length).toBeLessThanOrEqual(30_000);
    expect(visible?.includes("check the command syntax and arguments")).toBe(false);
    expect(approvals).toEqual(["node check.mjs", "node check.mjs"]);
    expect(frames.filter((f) => f.type === "user")).toMatchObject(
      ["initial", "read", "repair", "retest"].map((tool_use_id, i) => ({
        message: { content: [{ tool_use_id, is_error: i === 0 }] },
      })),
    );
    expect(fs.readFileSync(path.join(root, file), "utf8")).toBe(`${expected}\n`);
    expect(fs.readFileSync(path.join(root, "contract.test.cjs"), "utf8")).toBe(testSource);
    expect(fs.readFileSync(path.join(root, "check.mjs"), "utf8")).toBe(runner);
    expect(frames.filter((f) => f.type === "result")).toMatchObject([
      {
        is_error: false,
        result: `Initial failure: ${name} for ${file}, actual ${actual}, expected ${expected}. Final check: 0 failures.`,
      },
    ]);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 55_000);
