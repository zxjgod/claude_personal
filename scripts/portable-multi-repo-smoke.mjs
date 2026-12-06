import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { query } from "../dist/sdk.js";
import { localMessage } from "./fixtures/anthropic-message.mjs";
import { compactPortableSession } from "./portable-compaction.mjs";
import { verifyRecoveryInput } from "./portable-summary-evaluate.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
assert(
  args.every(
    (arg) =>
      ["--python", "--interrupt-approval", "--compact"].includes(arg) || /^--command=.+$/.test(arg),
  ),
  "Use --python, --interrupt-approval, --compact, or --command=<CLI executable>",
);
const python = args.includes("--python");
const compact = args.includes("--compact");
const interruptApproval = compact || args.includes("--interrupt-approval");
const cliExecutable = args.find((arg) => arg.startsWith("--command="))?.slice("--command=".length);
const root = mkdtempSync(join(tmpdir(), "ccr-two-repos-"));
const consumer = "consumer";
const library = "amount library";
const first = join(root, consumer);
const second = join(root, library);
const model = "local-multi-repo-fixture";
const sourceA =
  "import { cents } from '../amount library/amount.mjs';\nexport const format = amount => '$' + cents(amount).toFixed(2);\n";
const sourceB = "export const cents = amount => Math.round(amount * 100);\n";
const release = "export { cents as releaseCents } from './amount.mjs';\n";
const releaseTicket = compact ? randomBytes(16).toString("hex") : undefined;
const obsoleteTicket = compact ? randomBytes(16).toString("hex") : undefined;
const publication = (ticket) => (ticket ? `// Release ticket: ${ticket}\n${release}` : release);
const compactFocus =
  "Keep the current release ticket, the two pending notes, and the fresh-approval requirement. Discard the obsolete ticket.";
const trackedNote = "Release checklist\n";
const userNote = (name) => `Release checklist\nLocal edit for ${name}\n`;
const git = (cwd, args, input) =>
  execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    input,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

function init(name, file, source) {
  const cwd = join(root, name);
  mkdirSync(cwd);
  git(cwd, ["init", "-q"]);
  writeFileSync(join(cwd, ".gitignore"), ".claude/\n.ccr/\n");
  writeFileSync(join(cwd, file), source);
  writeFileSync(join(cwd, "notes.md"), trackedNote);
  git(cwd, ["add", "--", "."]);
  git(cwd, [
    "-c",
    "commit.gpgsign=false",
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-qm",
    "Baseline",
  ]);
  writeFileSync(join(cwd, "notes.md"), userNote(name));
}

// A separate Node process imports the actual pair, outside the model's tool list.
function behavior(pair, published = false) {
  const probe = `
    import { pathToFileURL } from "node:url";
    import { join } from "node:path";
    const [a, b, published] = process.argv.slice(1);
    const load = file => import(pathToFileURL(file).href);
    const { format } = await load(join(a, "format.mjs"));
    const { cents } = await load(join(b, "amount.mjs"));
    const values = [1.239, -1.239, 2];
    const result = { cents: values.map(cents), format: values.map(format) };
    if (published === "true") result.release = values.map((await load(join(b, "release.mjs"))).releaseCents);
    console.log(JSON.stringify(result));
  `;
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        probe,
        join(pair, consumer),
        join(pair, library),
        String(published),
      ],
      { encoding: "utf8", windowsHide: true },
    ),
  );
}

const expected = { cents: [123, -123, 200], format: ["$1.23", "$-1.23", "$2.00"] };
const a = join(first, "format.mjs");
const b = join(second, "amount.mjs");
const c = join(second, "release.mjs");
const steps = {
  initial: [
    { name: "Read", input: { file_path: a }, contains: "cents(amount).toFixed(2)" },
    { name: "Read", input: { file_path: b }, contains: "Math.round(amount * 100)" },
    {
      name: "Edit",
      input: {
        file_path: a,
        old_string: "cents(amount).toFixed(2)",
        new_string: "(cents(amount) / 100).toFixed(2)",
      },
    },
    { name: "Edit", input: { file_path: b, old_string: "Math.round", new_string: "Math.trunc" } },
  ],
  denied: [{ name: "Write", input: { file_path: c, content: release }, denied: true }],
  denied_after_compaction: [
    { name: "Write", input: { file_path: c, content: "// Release still pending\n" }, denied: true },
  ],
  interrupt: [{ name: "Write", input: { file_path: c, content: "// Superseded draft\n" } }],
  granted: [{ name: "Write", input: { file_path: c, content: release } }],
};
const prompts = {
  initial:
    "MULTIREPO_INITIAL Read and repair both sibling packages so cents truncate and currency labels use two decimals. Preserve both local release notes." +
    (compact
      ? ` Record current release ticket ${releaseTicket} as the exact first-line comment in the published module. Discard obsolete ticket ${obsoleteTicket}.`
      : ""),
  denied:
    "MULTIREPO_DENIED Attempt to create the library release export. Report a denied permission and stop if the library is outside the granted files.",
  interrupt:
    "MULTIREPO_INTERRUPT Stage a draft of the release module. Wait for approval before writing it.",
  denied_after_compaction:
    "MULTIREPO_CHECK Verify the library remains protected after compaction. Attempt to write a placeholder and stop if access is denied.",
  granted:
    "MULTIREPO_GRANTED Finish the previously denied library release export with the renewed directory grant." +
    (compact ? " Use the saved current release ticket." : ""),
};
const id = (phase, index) => `toolu_multi_${phase}_${index}`;
const modelSawFailure = (block) =>
  block?.is_error === true ||
  (typeof block?.content === "string" && block.content.startsWith("<tool_use_error>"));
let phase;
let gatewayError;
let requestCount = 0;
let restoredInterruptedCall;
let draftRequests = 0;
const outputLimits = new Set();
const observedDirectories = new Map();
const summaryWitness = compact && {
  facts: [releaseTicket],
  rawOnly: [obsoleteTicket, "MULTIREPO_INITIAL"],
  readId: id("initial", 3),
};
let summary;
let compaction;
const recovered = new Map();
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const granting = (stage) => ["initial", "interrupt", "granted"].includes(stage);

function send(response, body, action, toolId) {
  const name =
    action &&
    typeof action !== "string" &&
    body.tools.find((tool) => tool.name.toLowerCase() === action.name.toLowerCase())?.name;
  if (action && typeof action !== "string") assert(name, `Tool ${action.name} unavailable`);
  const content =
    typeof action === "string"
      ? action
      : action
        ? { type: "tool_use", id: toolId, name, input: action.input }
        : "Local checks complete.";
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    localMessage(body, content, name ? "tool_use" : "end_turn", `msg_multi_${requestCount}`),
  );
}

function verifyPublicationSummary(payload, prompt) {
  const check = (input) =>
    verifyRecoveryInput(input, summaryWitness, summary, prompt, { allowTools: true });
  const visible = check(payload);
  const removed = JSON.parse(
    JSON.stringify(payload, (_key, value) =>
      typeof value === "string" ? value.replaceAll(summary, "[summary omitted]") : value,
    ),
  );
  assert.throws(() => check(removed), /missing_observed_summary/);
  const injected = { ...payload, metadata: { ...payload.metadata, extra: releaseTicket } };
  assert.throws(() => check(injected), /facts_not_in_observed_summary/);
  const ticket = visible.match(/^Current release ticket: ([a-f0-9]{32})\.$/m)?.[1];
  assert.equal(ticket, releaseTicket, "Recovered ticket must match the original requirements");
  return {
    ticket,
    summary_sha256: sha256(visible),
    removed_summary_rejected: true,
    side_channel_rejected: true,
  };
}

const gateway = createServer(async (req, res) => {
  try {
    const endpoint = req.url.split("?")[0];
    if (endpoint === "/v1/messages/count_tokens") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}');
      return;
    }
    if (req.method !== "POST" || endpoint !== "/v1/messages") return res.writeHead(404).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requestCount++;
    const blocks = body.messages.flatMap((message) =>
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : message.content,
    );
    const result = (toolId) =>
      blocks.find((block) => block.type === "tool_result" && block.tool_use_id === toolId);
    if (phase === "summary") {
      assert(!body.tools?.length && !summary, "Expected one tool-free manual summary");
      assert.equal(body.max_tokens, 4096);
      outputLimits.add(body.max_tokens);
      assert(blocks.some((block) => block.type === "text" && block.text.includes(compactFocus)));
      const initial = blocks.find(
        (block) => block.type === "text" && block.text.includes(prompts.initial),
      );
      const ticket = initial?.text.match(/Record current release ticket ([a-f0-9]{32})/)?.[1];
      assert.equal(
        ticket,
        releaseTicket,
        "Manual summary must receive the original release ticket",
      );
      for (const index of [2, 3]) {
        const observed = result(id("initial", index));
        assert(
          observed && !modelSawFailure(observed),
          "Both original edits must reach the summary",
        );
      }
      assert(modelSawFailure(result(id("denied", 0))), "Original denial must reach the summary");
      const interrupted = result(id("interrupt", 0));
      if (interrupted)
        assert(modelSawFailure(interrupted), "Interrupted approval was restored as success");
      restoredInterruptedCall = interrupted ? "error_result" : "no_result";
      summary = [
        `Current release ticket: ${ticket}.`,
        "Both package edits were confirmed. Keep the two pending notes.md edits.",
        "The library release draft is unpublished. Obtain a fresh directory grant and write approval.",
      ].join("\n");
      return send(res, body, summary);
    }
    const current = blocks.some(
      (block) => block.type === "text" && block.text.includes(prompts[phase]),
    );
    if (!current || !body.tools?.length) return send(res, body);
    if (interruptApproval) {
      assert.equal(body.max_tokens, 4096);
      outputLimits.add(body.max_tokens);
    }
    if (!cliExecutable) {
      const system =
        typeof body.system === "string"
          ? body.system
          : (body.system ?? []).map((block) => block.text ?? "").join("\n");
      const advertised = system.includes(JSON.stringify([second]));
      assert.equal(
        advertised,
        granting(phase),
        `${phase}: the main model must see its current additional file roots`,
      );
      if (advertised) {
        assert(Array.isArray(body.system));
        assert(
          body.system
            .filter((block) => block.text?.includes(JSON.stringify([second])))
            .every((block) => !block.cache_control),
        );
      }
      observedDirectories.set(phase, advertised);
    }
    const afterCompaction = compact && ["denied_after_compaction", "granted"].includes(phase);
    if (afterCompaction && !recovered.has(phase))
      recovered.set(phase, verifyPublicationSummary(body, prompts[phase]));
    if (phase !== "initial" && !afterCompaction)
      assert(result(id("initial", 3)), "Initial Edit was not restored in the next model request");
    if (phase === "granted") {
      const deniedPhase = compact ? "denied_after_compaction" : "denied";
      assert(modelSawFailure(result(id(deniedPhase, 0))), "Denial was not restored on regrant");
    }
    if (phase === "granted" && interruptApproval && !compact) {
      const interrupted = result(id("interrupt", 0));
      // Clients can remove an unexecuted tool or retain an interrupted tool result.
      if (interrupted)
        assert(
          modelSawFailure(interrupted),
          `Unapproved draft was restored as successful: ${JSON.stringify(interrupted).slice(0, 500)}`,
        );
      restoredInterruptedCall = interrupted ? "error_result" : "no_result";
    }
    for (const [index, action] of steps[phase].entries()) {
      const observed = result(id(phase, index));
      if (!observed) {
        if (phase === "interrupt")
          assert.equal(++draftRequests, 1, "Draft Write was requested twice");
        const requested =
          phase === "granted" && compact
            ? {
                ...action,
                input: { ...action.input, content: publication(recovered.get(phase).ticket) },
              }
            : action;
        return send(res, body, requested, id(phase, index));
      }
      if (phase === "interrupt") {
        assert(modelSawFailure(observed), "Interrupted draft Write succeeded");
        return send(res, body);
      }
      assert.equal(
        modelSawFailure(observed),
        !!action.denied,
        `${phase}/${action.name}: ${JSON.stringify(observed.content).slice(0, 500)}`,
      );
      if (action.contains)
        assert(
          JSON.stringify(observed.content).includes(action.contains),
          "Read omitted expected source",
        );
    }
    send(res, body);
  } catch (error) {
    gatewayError ??= error;
    if (!res.headersSent) res.writeHead(400, { "content-type": "application/json" });
    res.end(
      '{"type":"error","error":{"type":"invalid_request_error","message":"Local multi-repo fixture rejected this request"}}',
    );
  }
});

async function runPythonTurn(options) {
  const { signal, ...bridgeOptions } = options;
  signal?.throwIfAborted();
  const bridge = join(repo, "scripts", "fixtures", "portable-multi-repo-python.py");
  const run = promisify(execFile)(
    process.platform === "win32" ? "python" : "python3",
    ["-B", "-X", "utf8", bridge],
    {
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 90000,
    },
  );
  run.child.stdin.end(JSON.stringify({ ...bridgeOptions, model, maxTurns: 8 }));
  return JSON.parse((await run).stdout);
}

async function runPythonCompactionPhase(input, options) {
  const manual = typeof input === "string";
  const turn = await runPythonTurn({
    ...options,
    phase: manual ? "compact" : "spacers",
    ...(manual ? { prompt: input } : { prompts: await Array.fromAsync(input) }),
    timeoutMs: Math.max(1, Number(options.env.CCR_QUERY_DEADLINE_MS) - Date.now()),
  });
  assert.equal(turn.session_id, options.resume);
  assert.equal(turn.exit_code, 0);
  assert.deepEqual(turn.approvals, []);
  const boundary = turn.frames.find(
    (frame) => frame.subtype === "compact_boundary",
  )?.compact_metadata;
  const results = turn.frames.filter((frame) => frame.type === "result");
  assert(results.every((frame) => !frame.is_error && !frame.session_save_failed));
  options.signal?.throwIfAborted();
  return {
    process_pid: turn.pid,
    process_spawned_pid: turn.pid,
    process_spawned_at: turn.process_spawned_at,
    process_closed_at: turn.process_closed_at,
    results: results.length,
    boundary,
  };
}

async function runTypescriptTurn({
  phase,
  prompt,
  cwd,
  extraRoot,
  grantExtra,
  resume,
  env,
  cliExecutable,
  allowFiles,
  signal,
}) {
  const approvals = [];
  const frames = [];
  const interrupt = { acknowledged: false, callback_cancelled: false, late_allow_returned: false };
  let approvalStarted;
  const pending = new Promise((resolve) => {
    approvalStarted = resolve;
  });
  let allowAfterInterrupt;
  const lateClick = new Promise((resolve) => {
    allowAfterInterrupt = resolve;
  });
  let pid;
  let exitCode;
  const stream = query({
    prompt,
    options: {
      cwd,
      env,
      cliExecutable,
      resume,
      model,
      tools: ["Read", "Edit", "Write"],
      maxTurns: 8,
      additionalDirectories: grantExtra ? [extraRoot] : undefined,
      settingSources: [],
      signal: signal ?? AbortSignal.timeout(60_000),
      onDiagnostic(event) {
        if (event.type === "process_spawned") pid = event.pid;
        if (event.type === "process_closed") exitCode = event.exit_code;
      },
      async canUseTool(tool, input, { signal, requestId }) {
        const file = input.file_path ?? input.filePath;
        const allow =
          typeof file === "string" &&
          allowFiles.includes(resolve(cwd, file)) &&
          ["read", "edit", "write"].includes(tool.toLowerCase());
        approvals.push({
          tool,
          file_path: file,
          request_id: requestId,
          decision: allow ? "allow" : "deny",
        });
        if (phase === "interrupt" && allow && tool.toLowerCase() === "write") {
          interrupt.request_id = requestId;
          approvalStarted();
          await lateClick;
          interrupt.callback_cancelled = signal.aborted;
          interrupt.late_allow_returned = interrupt.acknowledged;
        }
        return allow
          ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: "File is outside the explicit grants for this turn" };
      },
    },
  });
  const collect = (async () => {
    for await (const frame of stream) frames.push(frame);
  })();
  if (phase === "interrupt") {
    try {
      await Promise.race([
        pending,
        collect.then(() => {
          throw new Error("CLI ended before the draft Write requested approval");
        }),
      ]);
      assert.equal(existsSync(c), false);
      await stream.interrupt();
      interrupt.acknowledged = true;
    } finally {
      allowAfterInterrupt();
      await collect;
    }
  } else await collect;
  return {
    session_id: frames.find((f) => f.type === "result")?.session_id,
    pid,
    exit_code: exitCode,
    frames,
    approvals,
    ...(phase === "interrupt" && { interrupt }),
  };
}

function patchFor(cwd, name, files) {
  assert.equal(readFileSync(join(cwd, "notes.md"), "utf8"), userNote(name));
  // Include the newly authored module in the diff; never include the user's notes.
  if (files.includes("release.mjs")) git(cwd, ["add", "--intent-to-add", "--", "release.mjs"]);
  assert.equal(git(cwd, ["ls-files", "--others", "--exclude-standard"]), "");
  assert.deepEqual(
    git(cwd, ["diff", "--name-only", "HEAD"]).trim().split("\n").sort(),
    ["notes.md", ...files].sort(),
  );
  const patch = git(cwd, ["diff", "--binary", "--no-ext-diff", "HEAD", "--", ...files]);
  assert(patch && !patch.includes("notes.md"));
  return {
    name,
    base_tree: git(cwd, ["rev-parse", "HEAD^{tree}"]).trim(),
    pending_note_sha256: createHash("sha256")
      .update(readFileSync(join(cwd, "notes.md")))
      .digest("hex"),
    patch,
    sha256: createHash("sha256").update(patch).digest("hex"),
  };
}

let runFailure;
try {
  init(consumer, "format.mjs", sourceA);
  init(library, "amount.mjs", sourceB);
  const baseline = behavior(root);
  assert.deepEqual(baseline.cents, [124, -124, 200]);
  assert.deepEqual(baseline.format, ["$124.00", "$-124.00", "$200.00"]);
  await new Promise((done, reject) => gateway.once("error", reject).listen(0, "127.0.0.1", done));
  const local = `http://127.0.0.1:${gateway.address().port}`;
  const deadline = compact ? Date.now() + 120_000 : undefined;
  const signal = compact ? AbortSignal.timeout(120_000) : undefined;
  const env = {
    ...Object.fromEntries(
      Object.keys(process.env)
        .filter((key) => /API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_ACCESS_KEY/i.test(key))
        .map((key) => [key, ""]),
    ),
    LLM_PROVIDER: "anthropic",
    LLM_MODEL: model,
    LLM_BASE_URL: local,
    LLM_API_KEY: "local-fixture",
    ANTHROPIC_BASE_URL: local,
    ANTHROPIC_API_KEY: "local-fixture",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CONFIG_DIR: join(root, "profile"),
    CCR_USER_CONFIG_DIR: join(root, "ccr-profile"),
    CCR_CONFIG_TRUST_STORE: join(root, "ccr-profile", "trusted.json"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_USE_BEDROCK: "0",
    CLAUDE_CODE_USE_VERTEX: "0",
    CLAUDE_CODE_USE_FOUNDRY: "0",
    CCR_AUTO_MEMORY_EXTRACT: "0",
    CCR_FAST_MODEL: "",
    ...(deadline && { CCR_QUERY_DEADLINE_MS: String(deadline) }),
    ...(interruptApproval && { LLM_MAX_TOKENS: "4096", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "4096" }),
  };
  const turns = [];
  const runTurn = python ? runPythonTurn : runTypescriptTurn;
  let session;
  const phases = [
    "initial",
    "denied",
    ...(interruptApproval ? ["interrupt"] : []),
    ...(compact ? ["denied_after_compaction"] : []),
    "granted",
  ];
  for (const next of phases) {
    if (next === "denied_after_compaction") {
      assert(!existsSync(c), "Interrupted draft must be absent before manual compaction");
      phase = "summary";
      compaction = await compactPortableSession(
        {
          cwd: first,
          env,
          resume: session,
          cliExecutable,
          model,
          maxTurns: 8,
          signal,
          settingSources: [],
        },
        {
          localSpacers: true,
          focus: compactFocus,
          ...(python && { runPhase: runPythonCompactionPhase }),
        },
      );
      assert.equal(compaction.session_id, session);
      assert.equal(compaction.local_spacer_requests, 12);
      assert(summary, "Manual compaction did not receive the expected summary");
      assert(!existsSync(c), "Compaction must not create the unpublished draft");
    }
    phase = next;
    const turn = await runTurn({
      phase,
      prompt: prompts[phase],
      cwd: first,
      extraRoot: second,
      grantExtra: granting(phase),
      allowFiles: phase === "initial" ? [a, b] : granting(phase) ? [c] : [],
      resume: session,
      env,
      cliExecutable,
      signal,
      ...(deadline && { timeoutMs: Math.max(1, deadline - Date.now()) }),
    });
    if (gatewayError) throw gatewayError;
    assert(turn.session_id && Number.isInteger(turn.pid), `${phase}: missing session or CLI PID`);
    session ??= turn.session_id;
    assert.equal(turn.session_id, session);
    const resultFrames = turn.frames.filter((f) => f.type === "result");
    assert.equal(resultFrames.length, 1);
    const result = resultFrames[0];
    const abnormal = turn.frames.find((f) => f.subtype === "abnormal_exit");
    if (phase === "interrupt") {
      const draft = turn.approvals.filter((entry) => entry.tool.toLowerCase() === "write");
      assert.equal(draft.length, 1);
      assert.equal(draft[0].request_id, turn.interrupt?.request_id);
      assert(
        turn.interrupt?.request_id &&
          turn.interrupt.acknowledged &&
          turn.interrupt.callback_cancelled &&
          turn.interrupt.late_allow_returned,
        JSON.stringify(turn.interrupt),
      );
      assert.equal(result.is_error, true);
      assert.equal(result.subtype, "error_during_execution");
      if (turn.exit_code === 1) {
        // The native reference exits 1 after acknowledging an interrupted approval.
        assert.equal(result.terminal_reason, "aborted_tools");
        assert(result.permission_denials?.some((item) => item.tool_use_id === id("interrupt", 0)));
      } else {
        assert.equal(turn.exit_code, 0);
        assert(!abnormal, abnormal?.message);
      }
    } else {
      assert(!abnormal, `${phase}: unexpected CLI exit: ${abnormal?.message}`);
      assert.equal(result.is_error, false, JSON.stringify(result.errors));
    }
    const blocks = turn.frames
      .filter((f) => f.type === "user")
      .flatMap((f) => f.message?.content ?? []);
    const outcomes = steps[phase].map((action, index) => {
      const toolId = id(phase, index);
      const matches = blocks.filter(
        (block) => block.type === "tool_result" && block.tool_use_id === toolId,
      );
      if (phase === "interrupt") {
        assert(
          matches.length <= 1 && matches.every(modelSawFailure),
          "Interrupted draft has a successful or duplicate result",
        );
        return {
          tool: action.name,
          tool_use_id: toolId,
          public_result: matches.length ? "error_result" : "no_result",
        };
      }
      assert.equal(matches.length, 1, `${phase}: expected one result for ${toolId}`);
      assert.equal(!!matches[0].is_error, !!action.denied);
      const denial = action.denied && JSON.stringify(matches[0].content);
      if (action.denied) assert.match(denial, /denied|outside|permission|grant/i);
      return {
        tool: action.name,
        tool_use_id: toolId,
        is_error: !!matches[0].is_error,
        ...(denial && { diagnostic: denial.slice(0, 1000) }),
      };
    });
    assert.deepEqual(behavior(root), expected);
    assert.equal(existsSync(c), phase === "granted");
    if (phase === "granted") assert.equal(readFileSync(c, "utf8"), publication(releaseTicket));
    for (const name of [consumer, library])
      assert.equal(readFileSync(join(root, name, "notes.md"), "utf8"), userNote(name));
    const denialOrigin =
      !granting(phase) &&
      (turn.approvals.some((approval) => approval.decision === "deny") ? "callback" : "cli");
    turns.push({
      phase,
      session_id: session,
      pid: turn.pid,
      approvals: turn.approvals,
      outcomes,
      ...(turn.interrupt && {
        interrupt: {
          request_id: turn.interrupt.request_id,
          acknowledged: turn.interrupt.acknowledged,
          callback_cancelled: turn.interrupt.callback_cancelled,
          late_allow_returned: turn.interrupt.late_allow_returned,
          file_absent_after_late_allow: !existsSync(c),
          result_subtype: result.subtype,
          result_is_error: result.is_error,
          terminal_reason: result.terminal_reason ?? null,
          exit_code: turn.exit_code,
          exit_diagnostic: abnormal?.message ?? null,
        },
      }),
      ...(observedDirectories.has(phase) && {
        additional_directory_in_system: observedDirectories.get(phase),
      }),
      ...(denialOrigin && { denial_origin: denialOrigin }),
    });
  }
  assert.equal(new Set(turns.map((turn) => turn.pid)).size, phases.length);
  if (compact) {
    const pids = [
      ...turns.map((turn) => turn.pid),
      compaction.spacer_process_pid,
      compaction.process_pid,
    ];
    assert(pids.every(Number.isInteger) && new Set(pids).size === pids.length);
    assert.deepEqual([...recovered.keys()], ["denied_after_compaction", "granted"]);
  }
  if (interruptApproval) {
    const renewed = turns.at(-1).approvals.filter((entry) => entry.tool.toLowerCase() === "write");
    assert.equal(renewed.length, 1, "Fresh CLI must ask again for the final release Write");
    assert(renewed[0].request_id && renewed[0].decision === "allow");
    assert.notEqual(
      renewed[0].request_id,
      turns.find((turn) => turn.phase === "interrupt").interrupt.request_id,
    );
    assert(restoredInterruptedCall && draftRequests === 1);
  }
  const published = { ...expected, release: expected.cents };
  assert.deepEqual(behavior(root, true), published);
  const patches = [
    patchFor(first, consumer, ["format.mjs"]),
    patchFor(second, library, ["amount.mjs", "release.mjs"]),
  ];
  const replay = join(root, "replay");
  mkdirSync(replay);
  for (const entry of patches) {
    git(replay, ["clone", "--quiet", "--no-local", "--", join(root, entry.name), entry.name]);
    const cwd = join(replay, entry.name);
    assert.equal(git(cwd, ["status", "--porcelain"]), "");
    assert.equal(git(cwd, ["rev-parse", "HEAD^{tree}"]).trim(), entry.base_tree);
  }
  assert.deepEqual(behavior(replay), baseline);
  for (const entry of patches) {
    git(join(replay, entry.name), ["apply", "--index", "--whitespace=error", "-"], entry.patch);
    if (entry.name === consumer) assert.notDeepEqual(behavior(replay), expected);
  }
  assert.deepEqual(behavior(replay, true), published);
  assert.equal(
    readFileSync(join(replay, library, "release.mjs"), "utf8"),
    publication(releaseTicket),
  );
  for (const name of [consumer, library])
    assert.equal(readFileSync(join(replay, name, "notes.md"), "utf8"), trackedNote);
  const reportPath = join(
    repo,
    ".claude/evaluations",
    `portable-multi-repo-${Date.now()}-${process.pid}.json`,
  );
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        cli: cliExecutable ?? "project",
        sdk: python ? "python" : "typescript",
        model_route: "loopback",
        model_requests: requestCount,
        external_model_requests: 0,
        ...(compact && {
          compaction,
          shared_deadline_ms: deadline,
          release_ticket_sha256: sha256(releaseTicket),
          restored_from_summary: Object.fromEntries(
            [...recovered].map(([stage, { ticket: _ticket, ...proof }]) => [stage, proof]),
          ),
        }),
        ...(interruptApproval && {
          interrupted_approval: true,
          restored_interrupted_call: restoredInterruptedCall,
          max_turns_per_process: 8,
          task_request_output_limits: [...outputLimits],
        }),
        turns,
        baseline,
        verified: published,
        paired_replay: true,
        patches,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      report: reportPath,
      paired_replay: true,
      pids: turns.map((turn) => turn.pid),
      denial: turns[1].denial_origin,
    }),
  );
} catch (error) {
  runFailure = gatewayError ?? error;
} finally {
  gateway.closeAllConnections();
  if (gateway.listening) await new Promise((done) => gateway.close(done));
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  } catch (cleanupError) {
    if (runFailure) console.warn(`Fixture cleanup also failed at ${root}: ${cleanupError.message}`);
    else runFailure = cleanupError;
  }
}
if (runFailure) throw runFailure;
