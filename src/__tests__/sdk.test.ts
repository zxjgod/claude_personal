import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { type QueryOptions, query } from "../sdk.js";
import { required } from "./fixtures/required.js";

it("feeds prompts and yields protocol messages from a local CLI module", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-"));
  const file = path.join(root, "fixture.mjs");
  fs.writeFileSync(
    file,
    `import readline from 'node:readline'; console.error('diagnostic'); for await (const line of readline.createInterface({input:process.stdin})) { const input=JSON.parse(line); console.log(JSON.stringify({type:'result',session_id:'fixture',result:input.message.content})); }`,
  );
  try {
    const output = [];
    async function* prompts() {
      yield "first";
      yield "second";
    }
    for await (const message of query({
      prompt: prompts(),
      options: {
        cwd: root,
        cliModule: file,
        model: "fixture",
        maxTurns: 3,
        allowedTools: ["Read"],
        jsonSchema: { type: "string" },
      },
    }))
      output.push(message);
    expect(output.map((message) => message.result)).toEqual(["first", "second"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("passes directory grants and per-process inline agent definitions as distinct CLI arguments", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-add-dir-"));
  const file = path.join(root, "fixture.mjs");
  fs.writeFileSync(
    file,
    `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
  if (JSON.parse(line).type === 'user')
    console.log(JSON.stringify({type:'result',argv:process.argv.slice(2)}));
}`,
  );
  const directories = [path.join(root, "secondary checkout"), "other, checkout"];
  const agents = {
    reviewer: { description: "审阅", prompt: 'Check "a b".\nReport findings.', tools: ["Read"] },
    helper: { description: "Another agent", systemPrompt: "Keep this path: C:\\work" },
  };
  const baseArgs = [
    "--print",
    "--verbose",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ];
  try {
    const cases: QueryOptions[] = [
      {},
      { additionalDirectories: [] },
      { bare: true, settingSources: [] },
      { additionalDirectories: directories },
      { agents },
      { resume: "prior-session", agents, additionalDirectories: directories },
      { resume: "prior-session" },
      { agents: {} },
    ];
    for (const extra of cases) {
      const results = [];
      for await (const message of query({
        prompt: "go",
        options: { cwd: root, cliModule: file, ...extra },
      })) {
        if (message.type === "result") results.push(message.argv);
      }
      const directoryArgs = (extra.additionalDirectories ?? []).flatMap((dir) => [
        "--add-dir",
        dir,
      ]);
      const resumeArgs = extra.resume ? ["--resume", extra.resume] : [];
      const agentArgs =
        extra.agents === undefined ? [] : ["--agents", JSON.stringify(extra.agents)];
      const bareArgs = extra.bare ? ["--bare"] : [];
      const settingsArgs = extra.settingSources
        ? ["--setting-sources", extra.settingSources.join(",")]
        : [];
      expect(results).toEqual([
        [...baseArgs, ...resumeArgs, ...bareArgs, ...agentArgs, ...directoryArgs, ...settingsArgs],
      ]);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("forwards partial messages and observes real process cleanup", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-diagnostics-"));
  const file = path.join(root, "fixture.mjs");
  fs.writeFileSync(
    file,
    `import fs from 'node:fs';import readline from 'node:readline';
fs.writeFileSync('argv.json',JSON.stringify(process.argv.slice(2)));
for await (const line of readline.createInterface({input:process.stdin})) {
  const input=JSON.parse(line);
  if(input.type!=='user') continue;
  console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'partial'}}}));
  console.log(JSON.stringify({type:'system',subtype:'model_attempt_finished',attempt:1,event_count:3,event_type:'thinking',last_event_at:'2026-12-05T12:00:00.000Z',outcome:'stream_closed'}));
  console.log(JSON.stringify({type:'result',session_id:'fixture',result:'done'}));
}`,
  );
  const diagnostics: Array<Record<string, unknown>> = [];
  try {
    const output = [];
    for await (const message of query({
      prompt: "go",
      options: {
        cwd: root,
        cliModule: file,
        includePartialMessages: true,
        includeHookEvents: true,
        settings: path.join(root, "settings.json"),
        settingSources: [],
        onDiagnostic: (event) => {
          diagnostics.push(event);
          if (event.type === "message_received") throw new Error("observer must be isolated");
        },
      },
    }))
      output.push(message);
    expect(output.some((message) => message.type === "stream_event")).toBe(true);
    expect(output.find((message) => message.type === "result")?.result).toBe("done");
    const argv = JSON.parse(fs.readFileSync(path.join(root, "argv.json"), "utf8"));
    expect(argv).toContain("--include-partial-messages");
    expect(argv).toContain("--include-hook-events");
    expect(argv.slice(argv.indexOf("--settings"), argv.indexOf("--settings") + 2)).toEqual([
      "--settings",
      path.join(root, "settings.json"),
    ]);
    expect(
      argv.slice(argv.indexOf("--setting-sources"), argv.indexOf("--setting-sources") + 2),
    ).toEqual(["--setting-sources", ""]);
    const spawned = diagnostics.find((event) => event.type === "process_spawned");
    expect(spawned?.pid).toEqual(expect.any(Number));
    expect(
      diagnostics.some(
        (event) => event.type === "message_received" && event.text_delta === "partial",
      ),
    ).toBe(true);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        type: "message_received",
        message_subtype: "model_attempt_finished",
        event_type: "thinking",
        last_event_at: "2026-12-05T12:00:00.000Z",
      }),
    );
    expect(diagnostics.find((event) => event.type === "process_closed")).toMatchObject({
      exit_code: 0,
      signal: null,
    });
    expect(diagnostics.some((event) => event.type === "cleanup_finished")).toBe(true);
    const pid = Number(spawned?.pid);
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("throws a descriptive error when the default CLI entry is missing", async () => {
  // From a source checkout there is no src/cli.js (only dist has one) — the
  // SDK must fail fast with guidance instead of spawning a doomed child that
  // later dies with "CLI exited 1: Cannot find module".
  await expect(async () => {
    for await (const message of query({ prompt: "hi" })) void message;
  }).rejects.toThrow(/no CLI entry/);
});

it("survives a non-JSON stdout line and still delivers the result frame", async () => {
  // A hook/tool printing straight to stdout used to throw a raw SyntaxError
  // out of the generator: every already-yielded message was lost and the
  // caller got no result frame at all.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-noise-"));
  const file = path.join(root, "fixture.mjs");
  fs.writeFileSync(
    file,
    `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
  const input = JSON.parse(line);
  console.log('warning: stray line, not JSON');
  console.log(JSON.stringify({type:'result',session_id:'fixture',result:input.message.content}));
}`,
  );
  try {
    const output = [];
    for await (const message of query({ prompt: "hello", options: { cwd: root, cliModule: file } }))
      output.push(message);
    expect(output.some((m) => m.subtype === "non_json_stdout" && m.is_error === true)).toBe(true);
    expect(output.filter((m) => m.type === "result").map((m) => m.result)).toEqual(["hello"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Fixture CLI: asks can_use_tool for every user turn and embeds the peer's
// decision in the result frame, so the test observes the full round-trip.
const PERMISSION_FIXTURE = `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    console.log(JSON.stringify({type:'control_request',request_id:'perm-1',request:{subtype:'can_use_tool',tool_name:'Bash',input:{command:'ls'},permission_suggestions:[]}}));
  } else if (msg.type === 'control_response') {
    console.log(JSON.stringify({type:'result',session_id:'fixture',result:JSON.stringify(msg.response.response ?? msg.response)}));
  }
}`;

function writeFixture(prefix: string, source: string): { root: string; file: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(root, "fixture.mjs");
  fs.writeFileSync(file, source);
  return { root, file };
}

it("round-trips can_use_tool through the canUseTool callback", async () => {
  const { root, file } = writeFixture("ccr-sdk-perm-", PERMISSION_FIXTURE);
  try {
    const seen: Array<{ name: string; input: Record<string, unknown> }> = [];
    const output = [];
    for await (const message of query({
      prompt: "go",
      options: {
        cwd: root,
        cliModule: file,
        canUseTool: async (name, input, context) => {
          seen.push({ name, input });
          expect(context.suggestions).toEqual([]);
          expect(context.requestId).toBe("perm-1");
          expect(context.signal.aborted).toBe(false);
          return { behavior: "allow", updatedInput: { command: "pwd" } };
        },
      },
    }))
      output.push(message);
    expect(seen).toEqual([{ name: "Bash", input: { command: "ls" } }]);
    // Control frames are SDK plumbing and must not surface as messages.
    expect(output.some((m) => m.type === "control_request" || m.type === "control_response")).toBe(
      false,
    );
    const result = required(output.find((m) => m.type === "result"));
    expect(JSON.parse(required(result.result))).toEqual({
      behavior: "allow",
      updatedInput: { command: "pwd" },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("handles each approval ID once across queued turns", async () => {
  const { root, file } = writeFixture(
    "ccr-sdk-approval-replay-",
    `import readline from 'node:readline';
const emit=frame=>console.log(JSON.stringify(frame));
const approval=(id,content)=>emit({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:'Write',input:{content}}});
const respond=(id,content)=>emit({type:'result',input_id:id,result:content});
const inputs=[];
let firstAnswered=false, secondStarted=false;
function startSecond() {
  if(!firstAnswered||inputs.length!==2||secondStarted) return;
  secondStarted=true;
  approval('first','replay after response');
  approval('second','next turn');
}
for await(const line of readline.createInterface({input:process.stdin})) {
  const msg=JSON.parse(line);
  if(msg.type==='user') {
    inputs.push(msg.input_id);
    if(inputs.length===1) {
      approval(undefined,'missing ID');
      approval('first','original');
      approval('first','duplicate while pending');
      emit({type:'system',subtype:'fixture_requests_sent'});
    }
    startSecond();
  } else if(msg.type==='control_response') {
    if(msg.response.request_id==='first') {
      respond(inputs[0],'first complete');
      firstAnswered=true;
      startSecond();
    }
    if(msg.response.request_id==='second') respond(inputs[1],'second complete');
  }
}`,
  );
  async function* prompts() {
    yield "first";
    yield "second";
  }
  try {
    const callbacks: unknown[] = [];
    const results: unknown[] = [];
    const diagnostics: unknown[] = [];
    let releaseApproval!: () => void;
    const requestsSent = new Promise<void>((resolve) => {
      releaseApproval = resolve;
    });
    for await (const message of query({
      prompt: prompts(),
      options: {
        cwd: root,
        cliModule: file,
        signal: AbortSignal.timeout(10000),
        canUseTool: async (_name, payload) => {
          callbacks.push(payload.content);
          if (payload.content === "original") await requestsSent;
          return { behavior: "allow" };
        },
      },
    })) {
      if (message.type === "result") results.push(message.result);
      if (message.subtype === "invalid_protocol_message") diagnostics.push(message.message);
      if (message.subtype === "fixture_requests_sent") releaseApproval();
    }
    expect(callbacks).toEqual(["original", "next turn"]);
    expect(results).toEqual(["first complete", "second complete"]);
    expect(diagnostics).toEqual([
      expect.stringContaining("missing ID"),
      "Duplicate control request: first",
      "Duplicate control request: first",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("cancels one SDK approval before the result and ignores its late decision", async () => {
  const { root, file } = writeFixture(
    "ccr-sdk-withdraw-",
    `import readline from 'node:readline';
const emit=frame=>console.log(JSON.stringify(frame));
const responses=[];
let inputId;
for await (const line of readline.createInterface({input:process.stdin})) {
  const msg=JSON.parse(line);
  if(msg.type==='user') {
    inputId=msg.input_id;
    for(const id of ['withdrawn','sibling']) emit({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:'Write',input:{id}}});
    for(const id of ['missing','withdrawn','withdrawn']) emit({type:'control_cancel_request',request_id:id});
  } else if(msg.type==='control_response') {
    responses.push(msg.response.request_id);
    if(msg.response.request_id==='sibling') emit({type:'result',input_id:inputId,result:responses});
  }
}`,
  );
  try {
    let markCancelled!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      markCancelled = resolve;
    });
    const messages = [];
    for await (const message of query({
      prompt: "run both approvals",
      options: {
        cwd: root,
        cliModule: file,
        signal: AbortSignal.timeout(3500),
        canUseTool: async (_name, input, { signal }) => {
          if (input.id === "withdrawn") {
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
            markCancelled();
          } else {
            await cancelled;
            expect(signal.aborted).toBe(false);
          }
          return { behavior: "allow" };
        },
      },
    }))
      messages.push(message);
    expect(
      messages.filter((message) => message.type === "result").map((message) => message.result),
    ).toEqual([["sibling"]]);
    expect(
      messages.some(
        (message) =>
          message.type.startsWith("control_") || message.subtype === "invalid_protocol_message",
      ),
    ).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 12000);

it("delivers a deny decision and fails closed when the callback throws", async () => {
  const { root, file } = writeFixture("ccr-sdk-deny-", PERMISSION_FIXTURE);
  try {
    const output = [];
    for await (const message of query({
      prompt: "go",
      options: {
        cwd: root,
        cliModule: file,
        canUseTool: async () => ({ behavior: "deny", message: "not allowed" }),
      },
    }))
      output.push(message);
    expect(JSON.parse(required(output.find((m) => m.type === "result")?.result))).toEqual({
      behavior: "deny",
      message: "not allowed",
    });

    const errored = [];
    for await (const message of query({
      prompt: "go",
      options: {
        cwd: root,
        cliModule: file,
        canUseTool: async () => {
          throw new Error("callback exploded");
        },
      },
    }))
      errored.push(message);
    const errorFrame = JSON.parse(required(errored.find((m) => m.type === "result")?.result));
    expect(errorFrame.subtype).toBe("error");
    expect(errorFrame.error).toContain("callback exploded");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("interrupts a running turn through the control protocol", async () => {
  const { root, file } = writeFixture(
    "ccr-sdk-int-",
    `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    console.log(JSON.stringify({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'working'}]}}));
  } else if (msg.type === 'control_request' && msg.request.subtype === 'interrupt') {
    console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:msg.request_id,response:{}}}));
    console.log(JSON.stringify({type:'result',session_id:'fixture',result:'interrupted'}));
  }
}`,
  );
  try {
    const output = [];
    const q = query({ prompt: "go", options: { cwd: root, cliModule: file } });
    for await (const message of q) {
      output.push(message);
      if (message.type === "assistant") await q.interrupt();
    }
    expect(output.find((m) => m.type === "result")?.result).toBe("interrupted");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("round-trips setModel and setPermissionMode control requests", async () => {
  const { root, file } = writeFixture(
    "ccr-sdk-ctl-",
    `import readline from 'node:readline';
console.log(JSON.stringify({type:'system',subtype:'init',session_id:'fixture'}));
for await (const line of readline.createInterface({input:process.stdin})) {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:msg.request_id,response:{echo:msg.request}}}));
  } else if (msg.type === 'user') {
    console.log(JSON.stringify({type:'result',session_id:'fixture',result:'done'}));
  }
}`,
  );
  try {
    const pending: Promise<void>[] = [];
    const q = query({ prompt: "go", options: { cwd: root, cliModule: file } });
    for await (const message of q) {
      if (message.type === "system" && message.subtype === "init") {
        // Do not await here: the response arrives on the stream being read.
        pending.push(q.setModel("new-model"), q.setPermissionMode("acceptEdits"));
      }
    }
    await Promise.all(pending);
    expect(pending).toHaveLength(2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("rejects control methods called before iteration starts", async () => {
  const { root, file } = writeFixture("ccr-sdk-early-", PERMISSION_FIXTURE);
  try {
    const q = query({ prompt: "go", options: { cwd: root, cliModule: file } });
    await expect(q.interrupt()).rejects.toThrow(/require the generator to be iterating/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("aborts a pending approval callback before delivering its turn's result", async () => {
  const { root, file } = writeFixture(
    "ccr-sdk-approval-ended-",
    `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
  const msg=JSON.parse(line);
  if (msg.type==='user') {
    console.log(JSON.stringify({type:'control_request',request_id:'approval',request:{subtype:'can_use_tool',tool_name:'write',input:{}}}));
    console.log(JSON.stringify({type:'result',result:'turn ended'}));
  }
}`,
  );
  let callbackSignal: AbortSignal | undefined;
  try {
    for await (const message of query({
      prompt: "go",
      options: {
        cwd: root,
        cliModule: file,
        canUseTool: async (_name, _input, context) => {
          callbackSignal = context.signal;
          return await new Promise((resolve) =>
            context.signal.addEventListener("abort", () => resolve({ behavior: "deny" }), {
              once: true,
            }),
          );
        },
      },
    })) {
      if (message.type === "result") expect(callbackSignal?.aborted).toBe(true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("waits for its CLI process to exit when the consumer closes the query early", async () => {
  const { root, file } = writeFixture(
    "ccr-sdk-owned-exit-",
    `
process.on('SIGTERM',()=>{});
setInterval(()=>{},1000);
console.log(JSON.stringify({type:'assistant',pid:process.pid}));
`,
  );
  const q = query({ prompt: "go", options: { cwd: root, cliModule: file } });
  let pid: number | undefined;
  const alive = () => {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const first = await q.next();
    if (!first.done && typeof first.value.pid === "number") pid = first.value.pid;
    expect(pid).toBeDefined();
    await q.return(undefined);
    expect(alive()).toBe(false);
  } finally {
    await q.return(undefined).catch(() => {});
    if (alive() && pid) process.kill(pid, "SIGKILL");
    for (let attempt = 0; attempt < 50 && alive(); attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

it("reports invalid JSON message envelopes and continues to a valid result", async () => {
  const { root, file } = writeFixture(
    "ccr-sdk-invalid-envelope-",
    `import readline from 'node:readline';
for await (const line of readline.createInterface({input:process.stdin})) {
  if (JSON.parse(line).type==='user') {
    for (const value of [null,[],"banner",{foo:"bar"}]) console.log(JSON.stringify(value));
    console.log(JSON.stringify({type:'result',result:'survived'}));
  }
}`,
  );
  try {
    const messages = [];
    for await (const message of query({ prompt: "go", options: { cwd: root, cliModule: file } }))
      messages.push(message);
    expect(
      messages.filter((message) => message.subtype === "invalid_protocol_message"),
    ).toHaveLength(4);
    expect(messages.find((message) => message.type === "result")?.result).toBe("survived");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  undefined,
  "unexpected",
])("rejects control replies with invalid subtype %s", async (subtype) => {
  const { root, file } = writeFixture(
    "ccr-sdk-control-envelope-",
    `import readline from 'node:readline';
console.log(JSON.stringify({type:'system',subtype:'init'}));
for await (const line of readline.createInterface({input:process.stdin})) {
  const msg=JSON.parse(line);
  if(msg.type==='control_request') {
    console.log(JSON.stringify({type:'control_response',response:{subtype:${JSON.stringify(subtype) ?? "undefined"},request_id:msg.request_id,response:{}}}));
    console.log(JSON.stringify({type:'result',result:'done'}));
  }
}`,
  );
  const q = query({ prompt: "go", options: { cwd: root, cliModule: file } });
  try {
    for await (const message of q)
      if (message.type === "system" && message.subtype === "init")
        await expect(q.setModel("next")).rejects.toThrow(/Invalid control response subtype/);
  } finally {
    await q.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
