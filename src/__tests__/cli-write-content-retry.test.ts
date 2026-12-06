import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { query, type SDKMessage } from "../sdk.js";

type WireMessage = {
  role: string;
  content: unknown;
  tool_calls?: { id: string; function: { arguments: string } }[];
  tool_call_id?: string;
};

it("reuses a failed Write body after CLI restart only in its owning session and with fresh approval", async ({
  annotate,
}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-write-retry-"));
  const files = path.join(root, "files");
  fs.mkdirSync(files);
  const body = `引号 "、反斜线 \\、换行\r\n${randomBytes(12_288).toString("hex")}\n🙂\n`;
  const originalId = randomUUID();
  const calls = {
    original: { id: originalId, input: { content: body } },
    foreign: {
      id: "foreign",
      input: { file_path: path.join(files, "foreign"), content_from_tool_use_id: originalId },
    },
    deny: {
      id: "deny",
      input: { file_path: path.join(files, "denied"), content_from_tool_use_id: originalId },
    },
    allow: {
      id: "allow",
      input: { file_path: path.join(files, "allowed"), content_from_tool_use_id: originalId },
    },
  };
  type Phase = keyof typeof calls;
  const prompts: Record<Phase, string> = {
    original: "Start the draft.",
    foreign: "Try the reference in a separate session.",
    deny: "Request the denied destination.",
    allow: "Request the allowed destination.",
  };
  const receipts = new Map<
    Phase,
    { args: string; requestBytes: number; originalInHistory: boolean; result: unknown }
  >();
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const messages: WireMessage[] = JSON.parse(raw).messages;
    const user = messages.filter((m) => m.role === "user").at(-1);
    const phase = (Object.keys(calls) as Phase[]).find((key) =>
      JSON.stringify(user?.content).includes(prompts[key]),
    );
    if (!phase) {
      response.writeHead(400).end("Unknown fixture prompt");
      return;
    }
    const { id, input } = calls[phase];
    const result = messages.find((m) => m.role === "tool" && m.tool_call_id === id);
    const attempts = messages.flatMap((m) => m.tool_calls ?? []);
    if (result)
      receipts.set(phase, {
        args: attempts.find((call) => call.id === id)?.function.arguments ?? "",
        requestBytes: Buffer.byteLength(raw),
        originalInHistory: attempts.some(
          (call) => call.id === originalId && JSON.parse(call.function.arguments).content === body,
        ),
        result: result.content,
      });
    const delta = result
      ? { content: "Tool result received." }
      : {
          tool_calls: [
            {
              index: 0,
              id,
              type: "function",
              function: { name: "Write", arguments: JSON.stringify(input) },
            },
          ],
        };
    response.setHeader("content-type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: result ? "stop" : "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
    );
  });

  const approvals: {
    phase: Phase;
    name: string;
    input: Record<string, unknown>;
    filesBefore: string[];
  }[] = [];
  async function turn(phase: Phase, resume?: string) {
    const frames: SDKMessage[] = [];
    for await (const frame of query({
      prompt: prompts[phase],
      options: {
        cwd: root,
        cliModule: path.resolve("src/cli.ts"),
        resume,
        tools: ["Write"],
        maxTurns: 3,
        signal: AbortSignal.timeout(30_000),
        env: {
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
          WORKSPACE_ROOT: root,
          CCR_USER_CONFIG_DIR: path.join(root, "user"),
          CCR_CONFIG_TRUST_STORE: path.join(root, "trust.json"),
          CCR_AUTO_MEMORY_EXTRACT: "0",
          PERMISSION_MODE: "default",
          LLM_PROVIDER: "custom",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          LLM_MODEL: "fixture",
          LLM_API_KEY: "fixture",
        },
        canUseTool: async (name, input) => {
          approvals.push({ phase, name, input, filesBefore: fs.readdirSync(files) });
          return phase === "allow"
            ? { behavior: "allow" }
            : { behavior: "deny", message: "Denied by fixture owner" };
        },
      },
    }))
      frames.push(frame);
    const final = frames.find((f) => f.type === "result");
    expect(final).toMatchObject({ is_error: false, result: "Tool result received." });
    expect(frames.filter((f) => f.type === "user")).toMatchObject([
      {
        message: { content: [{ tool_use_id: calls[phase].id, is_error: phase !== "allow" }] },
      },
    ]);
    assert.ok(final?.session_id, "Expected the CLI's session ID");
    return final.session_id;
  }

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const session = await turn("original");
    expect(receipts.get("original")?.result).toContain("content_from_tool_use_id");
    expect(receipts.get("original")?.result).toContain(originalId);
    expect(receipts.get("original")?.result).toMatch(/file_?path/i);
    expect(approvals).toHaveLength(0);
    expect(fs.readdirSync(files)).toEqual([]);

    expect(await turn("foreign")).not.toBe(session);
    expect(receipts.get("foreign")?.originalInHistory).toBe(false);
    expect(receipts.get("foreign")?.result).toMatch(/reference/i);
    expect(approvals).toHaveLength(0);
    expect(fs.readdirSync(files)).toEqual([]);

    expect(await turn("deny", session)).toBe(session);
    expect(receipts.get("deny")?.result).toMatch(/permission denied/i);
    expect(fs.readdirSync(files)).toEqual([]);
    expect(await turn("allow", session)).toBe(session);
    expect(approvals.map((approval) => approval.phase)).toEqual(["deny", "allow"]);
    for (const approval of approvals) {
      const { name, phase, filesBefore, input } = approval;
      assert.ok(phase === "deny" || phase === "allow");
      expect(name.toLowerCase()).toBe("write");
      expect(filesBefore).toEqual([]);
      expect(input.filePath ?? input.file_path).toBe(calls[phase].input.file_path);
      expect(input.content === body).toBe(true);
      expect(input).not.toHaveProperty("content_from_tool_use_id");
    }
    expect(fs.readdirSync(files)).toEqual(["allowed"]);
    expect(fs.readFileSync(calls.allow.input.file_path).equals(Buffer.from(body))).toBe(true);

    // Measure the model's actual tool arguments echoed in subsequent provider requests.
    // Prior conversation (including the first body) is also visible to the resumed model.
    const first = receipts.get("original");
    assert.ok(first);
    const firstBytes = Buffer.byteLength(first.args);
    expect(firstBytes).toBeGreaterThan(24_576);
    for (const phase of ["deny", "allow"] as const) {
      const receipt = receipts.get(phase);
      assert.ok(receipt, `Expected the provider to see the ${phase} retry`);
      expect(receipt.originalInHistory).toBe(true);
      expect(JSON.parse(receipt.args)).toEqual(calls[phase].input);
      const retryBytes = Buffer.byteLength(receipt.args);
      expect(retryBytes).toBeLessThan(512);
      await annotate(
        `${phase}: original/retry tool arguments in UTF-8 bytes ${firstBytes}/${retryBytes}; full follow-up provider request ${receipt.requestBytes} bytes`,
      );
    }
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 100_000);
