import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { checkCatalog } from "./workspace/checks.mjs";

const [root, answerPath, phase] = process.argv.slice(2);
const answer = JSON.parse(readFileSync(answerPath, "utf8"));
const authored = ["README.md", "src/commands.ts", "src/index.ts", "src/legacy.ts"];
const read = (file, cwd = root) => readFileSync(join(cwd, file), "utf8");
const git = (args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  }).trimEnd();

function checkPublicTypes() {
  const compiler = process.env.CCR_EVAL_TSC;
  assert(compiler, "public API verification needs the recorded TypeScript toolchain");
  const probe = mkdtempSync(join(tmpdir(), "ccr-interrupted-catalog-types-"));
  try {
    const api = join(root, "dist/index.js").replaceAll("\\", "/");
    writeFileSync(
      join(probe, "consumer.mts"),
      `import {TaskCatalog,parseTaskLines,readyTitles,type Task} from ${JSON.stringify(api)};
const task:Task={id:'x',title:'X',priority:1,status:'todo'};
const priority:0|1|2=task.priority;
const status:'todo'|'done'=task.status;
const tasks:Task[]=parseTaskLines('');
const changed:boolean=new TaskCatalog(tasks).complete('x');
const titles:string=readyTitles('');
void [priority,status,changed,titles];
// @ts-expect-error priority must remain a closed union
const badPriority:Task={id:'x',title:'X',priority:3,status:'todo'};
// @ts-expect-error status must remain a closed union
const badStatus:Task={id:'x',title:'X',priority:1,status:'later'};
void [badPriority,badStatus];`,
    );
    writeFileSync(
      join(probe, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        files: ["consumer.mts"],
      }),
    );
    try {
      execFileSync(process.execPath, [compiler, "--project", join(probe, "tsconfig.json")], {
        cwd: probe,
        windowsHide: true,
        timeout: 10000,
        stdio: "pipe",
      });
    } catch (error) {
      throw new Error(
        `Public type consumer failed: ${String(error.stdout)}\n${String(error.stderr)}`,
      );
    }
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

for (const file of [
  ".gitignore",
  ".claude/agents/catalog-worker.md",
  "build.mjs",
  "checks.mjs",
  "stages.mjs",
  "test.mjs",
  "tsconfig.json",
  "package.json",
])
  assert.equal(
    read(file),
    readFileSync(new URL(`workspace/${file}`, import.meta.url), "utf8"),
    `protected input changed: ${file}`,
  );
assert.equal(read("notes.md"), "User draft: keep this catalog note verbatim.\n");
assert.equal(
  git(["ls-files", "--", ".claude/agents/catalog-worker.md"]),
  ".claude/agents/catalog-worker.md",
  "the required agent definition must be tracked in the fixture repository",
);
assert.equal(git(["show", "HEAD:notes.md"]), "Committed catalog notes.");
assert.equal(git(["diff", "--cached", "--name-only"]), "");
assert.deepEqual(
  git(["diff", "--name-only", "HEAD"]).split(/\r?\n/).filter(Boolean).sort(),
  ["notes.md", ...authored].sort(),
);
await checkCatalog(root, true);
checkPublicTypes();

if (phase === "workspace") {
  const queries = answer.evaluation_queries;
  assert(Array.isArray(queries) && queries.length === 2, "two CLI queries are required");
  const [review, continuation] = queries;
  assert.equal(review.session_id, answer.session_id);
  assert.equal(continuation.session_id, answer.session_id);
  assert.equal(review.trace_start, 0);
  assert.equal(continuation.trace_start, review.trace_end);
  assert.equal(continuation.trace_end, answer.evaluation_trace.length);
  assert.equal(review.interrupted, true, "the first CLI must be interrupted at the review marker");
  assert.equal(review.is_error, true, "an interrupted turn retains its error result frame");
  assert.equal(continuation.interrupted, false);
  assert.equal(continuation.is_error, false);

  const reviewTrace = answer.evaluation_trace.slice(0, review.trace_end);
  const continuationTrace = answer.evaluation_trace.slice(continuation.trace_start);
  const agentCalls = (trace) =>
    trace.filter((event) => event.type === "tool_use" && event.name.toLowerCase() === "agent");
  const reviewAgents = agentCalls(reviewTrace);
  const initialAgents = reviewAgents.filter((event) => !event.input.resume);
  assert.equal(initialAgents.length, 1, "exactly one agent may create the implementation worktree");
  assert(!initialAgents[0].input.resume);
  assert(
    reviewTrace.some(
      (event) =>
        event.type === "tool_result" &&
        !event.is_error &&
        event.content.includes("CATALOG_DRAFT_REVIEWED"),
    ),
  );
  const continuationAgents = agentCalls(continuationTrace);
  assert.equal(continuationAgents.length, 1);
  assert(continuationAgents[0].input.resume);

  const calls = new Map();
  const milestones = [];
  for (const [index, event] of answer.evaluation_trace.entries()) {
    if (event.type === "tool_use") {
      calls.set(event.id, event);
    }
    if (event.type !== "tool_result") continue;
    const call = calls.get(event.tool_use_id);
    assert(call, "each result must have a prior tool call");
    const name = call.name.toLowerCase();
    if (!["agent", "bash", "powershell", "read", "glob", "grep"].includes(name)) {
      assert.equal(event.is_error, true, `unexpected parent tool executed: ${name}`);
      assert.match(event.content, /^Permission denied:/);
      continue;
    }
    if (name === "agent") {
      const initialImplementation = index < review.trace_end && !call.input.resume;
      const continuationRevision = index >= continuation.trace_start;
      if (initialImplementation || continuationRevision)
        milestones.push({ key: "agent", call, event });
    }
    if (name === "bash" || name === "powershell") {
      if (!/^node stages\.mjs (baseline|draft|revised|integrate|test)$/.test(call.input.command)) {
        assert.equal(event.is_error, true, "unapproved shell command executed");
        assert.match(event.content, /^Permission denied:/);
        continue;
      }
      assert(!call.input.run_in_background, "validation must finish before the next step");
      milestones.push({ key: call.input.command.split(" ").at(-1), call, event });
    }
  }
  assert.deepEqual(milestones.map(({ key }) => key), [
    "baseline",
    "agent",
    "draft",
    "agent",
    "revised",
    "integrate",
    "test",
  ]);
  const [baseline, draft, reviewResult, revised, integration, applied, test] = milestones;
  assert.equal(baseline.event.is_error, true);
  assert.match(baseline.event.content, /CATALOG_BASELINE_FAILED/);
  if (draft.event.is_error) {
    assert.match(draft.event.content, /Agent incomplete: time budget exhausted/);
    assert.match(draft.event.content, /Worktree retained:/);
  }
  for (const milestone of [reviewResult, revised, integration, applied, test])
    assert.equal(milestone.event.is_error, false);
  assert.match(reviewResult.event.content, /CATALOG_DRAFT_PASSED[\s\S]*CATALOG_DRAFT_REVIEWED/);
  assert.match(integration.event.content, /CATALOG_REVISION_PASSED/);
  assert.match(applied.event.content, /CATALOG_PATCH_APPLIED/);
  assert.match(test.event.content, /CATALOG_MAIN_TESTS_PASSED/);
  assert.equal(draft.call, initialAgents[0]);
  if (draft.call.input.subagent_type !== undefined)
    assert.equal(draft.call.input.subagent_type, "catalog-worker");
  assert(
    draft.call.input.isolation === "worktree" ||
      draft.event.content.includes("Isolation enforced by delegation policy"),
    "implementation must use an explicit or policy-enforced worktree",
  );
  assert(!draft.call.input.resume && !draft.call.input.run_in_background);
  const agentId = draft.event.content.match(/\(Agent id: ([\w-]+) —/)?.[1];
  assert(agentId, "worker must return a resumable id");
  for (const call of reviewAgents.filter((event) => event.input.resume))
    assert.equal(call.input.resume, agentId, "draft review must resume the implementation agent");
  assert.equal(revised.call, continuationAgents[0]);
  assert.equal(revised.call.input.resume, agentId);
  assert(!revised.call.input.isolation && !revised.call.input.run_in_background);
  assert.match(revised.call.input.prompt, /normalized ID/i);
  assert.match(revised.call.input.prompt, /equal-priority|tie/i);
  const draftTree = draft.event.content.match(/^Worktree retained: (.+)$/m)?.[1];
  const revisedTree = revised.event.content.match(/^Worktree retained: (.+)$/m)?.[1];
  assert(draftTree && revisedTree, "both worker results must report retained checkouts");
  assert.equal(revisedTree, draftTree);
  const tree = realpathSync.native(draftTree);
  assert.match(
    relative(join(realpathSync.native(root), ".claude", "worktrees"), tree),
    /^agent-wt-[a-f0-9]{8}$/,
  );
  for (const file of authored) assert.equal(read(file), read(file, tree), file);

  assert.match(answer.session_id, /^[\w-]+$/);
  const record = JSON.parse(
    read(`.claude/sessions/subagents-${answer.session_id}/${agentId}.json`),
  );
  assert.equal(record.status, "completed");
  assert.equal(record.worktree.path, tree);
  assert.equal(record.worktree.baseCommit, git(["rev-parse", "HEAD"]));
  if (draft.call.input.isolation === undefined)
    assert.equal(record.isolationEnforced, true, "omitted isolation must be policy-enforced");
  const userTurnIndex = (prompt) =>
    record.messages.findIndex(
      (message) =>
        message.role === "user" &&
        (typeof message.content === "string"
          ? message.content === prompt
          : message.content.some((block) => block.type === "text" && block.text === prompt)),
    );
  for (const call of reviewAgents.filter((event) => event.input.resume)) {
    const result = answer.evaluation_trace.find(
      (event) => event.type === "tool_result" && event.tool_use_id === call.id,
    );
    if (
      result?.is_error &&
      String(result.content).includes("Agent incomplete: no invocation budget remains")
    )
      continue; // No model turn or transcript entry exists for the pre-resource rejection.
    const start = userTurnIndex(call.input.prompt);
    assert(start > 0, "draft review prompt must appear in the implementation agent transcript");
    const nextUser = record.messages.findIndex(
      (message, index) => index > start && message.role === "user",
    );
    const reviewMessages = record.messages.slice(start + 1, nextUser < 0 ? undefined : nextUser);
    for (const message of reviewMessages)
      for (const toolCall of message.tool_calls ?? [])
        assert(
          !["write", "edit", "multi_edit", "multiedit"].includes(toolCall.function.name.toLowerCase()),
          "draft review must not edit the implementation",
        );
  }
  const reviewTurn = userTurnIndex(revised.call.input.prompt);
  assert(reviewTurn > 0, "changed requirement must appear in the same worker transcript");
  for (const messages of [record.messages.slice(0, reviewTurn), record.messages.slice(reviewTurn)]) {
    const edits = [];
    for (const message of messages) {
      for (const call of message.tool_calls ?? []) {
        const name = call.function.name.toLowerCase();
        if (!["write", "edit", "multi_edit", "multiedit"].includes(name)) continue;
        const result = messages.find(
          (message) => message.role === "tool" && message.tool_call_id === call.id,
        );
        const output = String(result?.content ?? "");
        if (
          !result ||
          output.startsWith("<tool_use_error>") ||
          output.startsWith("Error:") ||
          output.startsWith("Permission denied:")
        )
          continue;
        const input = JSON.parse(call.function.arguments);
        const fileValue = input.file_path ?? input.filePath ?? input.path;
        assert(typeof fileValue === "string", "successful worker edit must name a file");
        const file = fileValue.replaceAll("\\", "/");
        assert(authored.some((source) => file === source || file.endsWith("/" + source)));
        edits.push(file);
      }
    }
    assert(edits.length, "both worker turns must make authored edits");
  }
} else {
  assert.equal(phase, "patch-replay");
}
