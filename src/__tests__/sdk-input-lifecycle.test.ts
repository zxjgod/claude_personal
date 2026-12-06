import { type SpawnOptions, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it, vi } from "vitest";
import { query } from "../sdk.js";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    spawn(command: string, args: string[], options: SpawnOptions) {
      // CPython can close the OS stdout pipe independently of stdin on Windows.
      return args[0]?.endsWith(".py")
        ? original.spawn(
            process.platform === "win32" ? "python" : "python3",
            ["-u", args[0]],
            options,
          )
        : original.spawn(command, args, options);
    },
  };
});

const hasPython =
  spawnSync(process.platform === "win32" ? "python" : "python3", ["--version"], {
    windowsHide: true,
  }).status === 0;

function fixture(source: string, filename = "fixture.mjs") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-sdk-input-"));
  const file = path.join(root, filename);
  fs.writeFileSync(file, source);
  return { root, file };
}

function parkedInput() {
  let finishNext!: (result: IteratorResult<string>) => void;
  let returned = false;
  let calls = 0;
  const pending = new Promise<IteratorResult<string>>((resolve) => {
    finishNext = resolve;
  });
  const source: AsyncIterableIterator<string> = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      return ++calls === 1 ? { value: "first", done: false } : pending;
    },
    async return() {
      returned = true;
      return { value: undefined, done: true };
    },
  };
  return { source, finishNext, returned: () => returned, calls: () => calls };
}

async function settlesWithin<T>(promise: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ settled: true as const, value })),
      new Promise<{ settled: false }>((resolve) => {
        // Query completion now waits for native process-tree cleanup too.
        // Allow its bounded OS deadline while still catching parked-input hangs.
        timer = setTimeout(() => resolve({ settled: false }), 8000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

it("finishes after CLI exit even while the prompt producer is parked", async () => {
  const { root, file } = fixture(`import readline from 'node:readline';
for await(const line of readline.createInterface({input:process.stdin})) {
  console.log(JSON.stringify({type:'result',result:JSON.parse(line).message.content}));
  process.exit(0);
}`);
  const input = parkedInput();
  const stream = query({ prompt: input.source, options: { cwd: root, cliModule: file } });
  let outcome: Awaited<ReturnType<typeof settlesWithin<IteratorResult<unknown>>>>;
  try {
    expect((await stream.next()).value?.result).toBe("first");
    outcome = await settlesWithin(stream.next());
  } finally {
    input.finishNext({ value: undefined, done: true });
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
  expect(outcome.settled).toBe(true);
  expect(input.returned()).toBe(true);
});

it("return preempts a pending read and closes the prompt iterator without sending late input", async () => {
  const { root, file } = fixture(`import fs from 'node:fs';
import readline from 'node:readline';
for await(const line of readline.createInterface({input:process.stdin})) {
  fs.appendFileSync('prompts',JSON.parse(line).message.content+'\\n');
  console.log(JSON.stringify({type:'system',subtype:'ready'}));
}`);
  const input = parkedInput();
  const stream = query({ prompt: input.source, options: { cwd: root, cliModule: file } });
  let outcome: Awaited<ReturnType<typeof settlesWithin<IteratorResult<unknown>>>>;
  try {
    expect((await stream.next()).value?.subtype).toBe("ready");
    const next = stream.next();
    const closed = stream.return(undefined);
    outcome = await settlesWithin(closed);
    input.finishNext({ value: "late", done: false });
    await next;
    await closed;
    expect(fs.readFileSync(path.join(root, "prompts"), "utf8")).toBe("first\n");
  } finally {
    input.finishNext({ value: undefined, done: true });
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
  expect(outcome.settled).toBe(true);
  expect(input.returned()).toBe(true);
  expect(input.calls()).toBe(2);
});

it("rejects clean CLI exit when a submitted prompt never received a result", async () => {
  const { root, file } = fixture(`process.stdin.once('data',()=>process.exit(0));`);
  try {
    await expect(async () => {
      for await (const message of query({ prompt: "go", options: { cwd: root, cliModule: file } }))
        void message;
    }).rejects.toThrow(/before all query results/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(!hasPython).each(["before", "after"])(
  "reaps a CLI that closes stdout %s its result",
  async (when) => {
    const { root, file } = fixture(
      `import json, os, sys, time

def emit(frame):
    os.write(1, (json.dumps(frame) + "\\n").encode("utf-8"))

for line in sys.stdin:
    frame = json.loads(line)
    if frame["type"] == "user":
        emit({"type": "control_request", "request_id": "approval", "request": {"subtype": "can_use_tool", "tool_name": "Write", "input": {}}})
        emit({"type": "system", "subtype": "ready"})
    if frame.get("request", {}).get("subtype") == "set_model":
        emit({"type": "system", "subtype": "queued_before_eof"})
        if ${when === "after" ? "True" : "False"}:
            emit({"type": "result", "result": "completed"})
        os.close(1)
        while True:
            time.sleep(1)
`,
      "fixture.py",
    );
    const input = parkedInput();
    let approvalSignal: AbortSignal | undefined;
    let processClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      processClosed = resolve;
    });
    const stream = query({
      prompt: input.source,
      options: {
        cwd: root,
        cliModule: file,
        onDiagnostic: (event) => {
          if (event.type === "process_closed") processClosed();
        },
        canUseTool: async (_name, _input, { signal }) => {
          approvalSignal = signal;
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return { behavior: "allow" };
        },
      },
    });
    try {
      expect((await stream.next()).value).toMatchObject({ subtype: "ready" });
      expect(approvalSignal?.aborted).toBe(false);
      const pending = stream.setModel("not-answered").catch((error: Error) => error.message);
      // Keep the consumer paused while the peer drops only its output pipe.
      expect((await settlesWithin(closed)).settled).toBe(true);
      expect(approvalSignal?.aborted).toBe(true);
      expect(input.returned()).toBe(true);
      await expect(pending).resolves.toContain("CLI output ended");
      await expect(stream.setModel("after-eof")).rejects.toThrow("CLI output ended");
      expect((await stream.next()).value).toMatchObject({ subtype: "queued_before_eof" });
      if (when === "before") {
        expect((await stream.next()).value).toMatchObject({ subtype: "abnormal_exit" });
        await expect(stream.next()).rejects.toThrow("CLI closed before all query results (0/1)");
      } else {
        expect((await stream.next()).value).toMatchObject({ type: "result", result: "completed" });
        expect((await stream.next()).value).toMatchObject({ subtype: "abnormal_exit" });
        expect((await stream.next()).done).toBe(true);
      }
    } finally {
      input.finishNext({ value: undefined, done: true });
      await stream.return(undefined);
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  25000,
);

it.each([
  "correlated",
  "legacy",
])("%s duplicate results cannot complete a queued prompt", async (mode) => {
  const { root, file } = fixture(`import readline from 'node:readline';
const emit=frame=>console.log(JSON.stringify(frame));
const tagged=${mode === "correlated"};
if(tagged) emit({type:'system',subtype:'init',capabilities:{result_input_id:true}});
const prompts=[];
for await(const line of readline.createInterface({input:process.stdin})) {
  prompts.push(JSON.parse(line));
  if(prompts.length!==2) continue;
  const first={type:'result',uuid:'first-frame',result:'first',...(tagged&&{input_id:prompts[0].input_id})};
  if(tagged) emit({type:'result',input_id:prompts[1].input_id,result:'out of order'});
  emit(first);
  emit({...first,uuid:tagged?'duplicate-with-new-uuid':first.uuid});
  if(tagged) emit({type:'result',error_scope:'session',is_error:true,input_id:prompts[1].input_id,result:'contradictory session error'});
  if(tagged) emit({type:'result',result:'untagged'});
  process.stdin.destroy();
  break;
}`);
  async function* prompts() {
    yield "first";
    yield "second";
  }
  const results: unknown[] = [];
  const diagnostics: unknown[] = [];
  try {
    await expect(async () => {
      for await (const frame of query({
        prompt: prompts(),
        options: { cwd: root, cliModule: file, signal: AbortSignal.timeout(10000) },
      })) {
        if (frame.type === "result") results.push(frame.result);
        if (frame.subtype === "invalid_protocol_message") diagnostics.push(frame);
      }
    }).rejects.toThrow("before all query results (1/2)");
    expect(results).toEqual(["first"]);
    expect(diagnostics).toHaveLength(mode === "correlated" ? 4 : 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("stops the producer and rejects late control work after a session failure", async () => {
  const { root, file } = fixture(`import readline from 'node:readline';
const emit=frame=>console.log(JSON.stringify(frame));
for await(const line of readline.createInterface({input:process.stdin})) {
  const frame=JSON.parse(line);
  if(frame.request?.subtype==='shutdown') process.exit(0);
  if(frame.type==='user') emit({type:'system',subtype:'ready'});
  if(frame.request?.subtype!=='set_permission_mode') continue;
  emit({type:'result',error_scope:'session',is_error:true,result:'session failed'});
  emit({type:'control_request',request_id:'late',request:{subtype:'can_use_tool',tool_name:'Read'}});
  emit({type:'system',subtype:'after_failure'});
}`);
  const input = parkedInput();
  const approvals: string[] = [];
  const stream = query({
    prompt: input.source,
    options: {
      cwd: root,
      cliModule: file,
      canUseTool: async (name) => {
        approvals.push(name);
        return { behavior: "deny", message: "test" };
      },
    },
  });
  try {
    expect((await stream.next()).value).toMatchObject({ subtype: "ready" });
    const pendingControl = expect(stream.setPermissionMode("default")).rejects.toThrow(
      "CLI session failed before the control response arrived",
    );
    expect((await stream.next()).value).toMatchObject({
      type: "result",
      error_scope: "session",
    });
    await pendingControl;
    expect((await stream.next()).value).toMatchObject({ subtype: "invalid_protocol_message" });
    expect((await stream.next()).value).toMatchObject({ subtype: "after_failure" });
    expect(input.returned()).toBe(true);
    expect(approvals).toEqual([]);
    await expect(stream.setModel("another-model")).rejects.toThrow("CLI session failed");
    expect(await settlesWithin(stream.next())).toEqual({ settled: true, value: { done: true } });
  } finally {
    input.finishNext({ value: undefined, done: true });
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("reaps a CLI that ignores shutdown after a session failure while the consumer is paused", async () => {
  const { root, file } = fixture(`import readline from 'node:readline';
for await(const line of readline.createInterface({input:process.stdin})) {
  if(JSON.parse(line).type==='user')
    console.log(JSON.stringify({type:'result',error_scope:'session',is_error:true,result:'fatal'}));
}`);
  let processClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    processClosed = resolve;
  });
  const stream = query({
    prompt: "start",
    options: {
      cwd: root,
      cliModule: file,
      onDiagnostic: (event) => {
        if (event.type === "process_closed") processClosed();
      },
    },
  });
  try {
    expect((await stream.next()).value).toMatchObject({ type: "result", error_scope: "session" });
    expect((await settlesWithin(closed)).settled).toBe(true);
    expect((await stream.next()).value?.subtype).toBe("abnormal_exit");
    expect((await stream.next()).done).toBe(true);
  } finally {
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);

it("preserves an input producer failure and ignores approvals during cleanup", async () => {
  const { root, file } = fixture(`import readline from 'node:readline';
const emit=frame=>new Promise(resolve=>process.stdout.write(JSON.stringify(frame)+'\\n',resolve));
for await(const line of readline.createInterface({input:process.stdin})) {
  const frame=JSON.parse(line);
  if(frame.type==='user'&&frame.message.content==='first') {
    await emit({type:'system',subtype:'user_received'});
  }
  if(frame.request?.subtype==='shutdown') {
    await emit({type:'control_request',request_id:'late',request:{subtype:'can_use_tool',tool_name:'Read'}});
    await emit({type:'system',subtype:'late_approval_sent'});
    process.exit(0);
  }
}`);
  const canUseTool = vi.fn(async () => ({ behavior: "allow" as const }));
  const failure = new Error("producer failed with original detail");
  let failProducer!: () => void;
  const release = new Promise<void>((resolve) => {
    failProducer = resolve;
  });
  async function* prompts() {
    yield "first";
    await release;
    throw failure;
  }
  const stream = query({ prompt: prompts(), options: { cwd: root, cliModule: file, canUseTool } });
  try {
    expect((await stream.next()).value).toMatchObject({ subtype: "user_received" });
    failProducer();
    expect((await stream.next()).value).toMatchObject({ subtype: "late_approval_sent" });
    await expect(stream.next()).rejects.toBe(failure);
    expect(canUseTool).not.toHaveBeenCalled();
  } finally {
    failProducer();
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("preserves even an undefined input producer rejection instead of reporting success", async () => {
  const { root, file } = fixture(`process.stdin.resume();`);
  async function* prompts(): AsyncGenerator<string> {
    yield "first";
    throw undefined;
  }
  try {
    await expect(async () => {
      for await (const message of query({
        prompt: prompts(),
        options: { cwd: root, cliModule: file },
      }))
        void message;
    }).rejects.toBeUndefined();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("throw preempts a pending read and preserves the caller's error", async () => {
  const { root, file } = fixture(
    `process.stdin.once('data',()=>console.log(JSON.stringify({type:'system',subtype:'ready'})));`,
  );
  const input = parkedInput();
  const stream = query({ prompt: input.source, options: { cwd: root, cliModule: file } });
  try {
    await stream.next();
    const next = stream.next();
    const failed = stream
      .throw(new Error("consumer stopped with detail"))
      .catch((error: Error) => error);
    const outcome = await settlesWithin(failed);
    expect(outcome.settled).toBe(true);
    if (outcome.settled) expect(outcome.value).toEqual(new Error("consumer stopped with detail"));
    expect((await next).done).toBe(true);
    expect(input.returned()).toBe(true);
  } finally {
    input.finishNext({ value: undefined, done: true });
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("external abort releases the parked input producer and preserves AbortError", async () => {
  const { root, file } = fixture(
    `process.stdin.once('data',()=>console.log(JSON.stringify({type:'system',subtype:'ready'})));`,
  );
  const input = parkedInput();
  const abort = new AbortController();
  const stream = query({
    prompt: input.source,
    options: { cwd: root, cliModule: file, signal: abort.signal },
  });
  try {
    await stream.next();
    abort.abort();
    await expect(stream.next()).rejects.toMatchObject({ name: "AbortError" });
    expect(input.returned()).toBe(true);
  } finally {
    input.finishNext({ value: undefined, done: true });
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("external abort rejects pending RPCs and skips approvals received during shutdown", async () => {
  const { root, file } = fixture(`import readline from 'node:readline';
const emit=frame=>new Promise(resolve=>process.stdout.write(JSON.stringify(frame)+'\\n',resolve));
for await(const line of readline.createInterface({input:process.stdin})) {
  const frame=JSON.parse(line);
  if(frame.type==='user') await emit({type:'system',subtype:'ready'});
  if(frame.request?.subtype==='set_model') await emit({type:'system',subtype:'pending_rpc'});
  if(frame.request?.subtype==='shutdown') {
    await emit({type:'control_request',request_id:'late',request:{subtype:'can_use_tool',tool_name:'Read'}});
    await emit({type:'system',subtype:'late_approval_sent'});
    process.exit(0);
  }
}`);
  const abort = new AbortController();
  const abortFailure = { name: "AbortError", code: "ABORT_ERR", cause: "test cancellation" };
  const approvals: string[] = [];
  const stream = query({
    prompt: "start",
    options: {
      cwd: root,
      cliModule: file,
      signal: abort.signal,
      canUseTool: async (tool) => {
        approvals.push(tool);
        return { behavior: "allow" };
      },
    },
  });
  try {
    expect((await stream.next()).value).toMatchObject({ subtype: "ready" });
    const pending = stream.setModel("pending").catch((error: unknown) => error);
    expect((await stream.next()).value).toMatchObject({ subtype: "pending_rpc" });
    abort.abort(abortFailure.cause);
    const afterAbort = stream.setPermissionMode("default").catch((error: unknown) => error);
    expect((await stream.next()).value).toMatchObject({ subtype: "late_approval_sent" });
    await expect(stream.next()).rejects.toMatchObject(abortFailure);
    expect(approvals).toEqual([]);
    await expect(pending).resolves.toMatchObject(abortFailure);
    await expect(afterAbort).resolves.toMatchObject(abortFailure);
  } finally {
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("does not wait forever for a prompt iterator's uncooperative return", async () => {
  const { root, file } = fixture(
    `process.stdin.once('data',()=>console.log(JSON.stringify({type:'system',subtype:'ready'})));process.stdin.resume();`,
  );
  const input = parkedInput();
  input.source.return = () => new Promise(() => {});
  const stream = query({ prompt: input.source, options: { cwd: root, cliModule: file } });
  try {
    await stream.next();
    expect((await settlesWithin(stream.return(undefined))).settled).toBe(true);
  } finally {
    input.finishNext({ value: undefined, done: true });
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("allows the CLI to finish normal EOF cleanup before sending termination signals", async () => {
  const { root, file } = fixture(`import fs from 'node:fs';import readline from 'node:readline';
for await(const line of readline.createInterface({input:process.stdin})) {
  console.log(JSON.stringify({type:'result',result:'ready'}));
}
await new Promise(resolve=>setTimeout(resolve,50));fs.writeFileSync('cleanup','finished');`);
  const input = parkedInput();
  const stream = query({ prompt: input.source, options: { cwd: root, cliModule: file } });
  try {
    await stream.next();
    await stream.return(undefined);
    expect(fs.readFileSync(path.join(root, "cleanup"), "utf8")).toBe("finished");
  } finally {
    input.finishNext({ value: undefined, done: true });
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("does not let EOF execute queued work when closing before pending results", async () => {
  const { root, file } = fixture(`import fs from 'node:fs';import readline from 'node:readline';
for await(const line of readline.createInterface({input:process.stdin})) {
  const frame=JSON.parse(line);
  if(frame.type==='user'&&frame.message.content==='queued')
    console.log(JSON.stringify({type:'system',subtype:'queued_received',pid:process.pid}));
}
await new Promise(resolve=>setTimeout(resolve,100));
fs.writeFileSync('queued-effect','executed after cancellation');`);
  async function* prompts() {
    yield "first";
    yield "queued";
  }
  const stream = query({ prompt: prompts(), options: { cwd: root, cliModule: file } });
  try {
    const { value: queued } = await stream.next();
    expect(queued).toMatchObject({
      type: "system",
      subtype: "queued_received",
      pid: expect.any(Number),
    });
    const pid = Number(queued?.pid);
    await stream.return(undefined);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fs.existsSync(path.join(root, "queued-effect"))).toBe(false);
  } finally {
    await stream.return(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
