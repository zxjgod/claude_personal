import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  beginUserTurn,
  bindCheckpointSession,
  forkCheckpoints,
  latestCheckpointTurn,
  listTurns,
  restoreToTurn,
  setCheckpointWorkspaceRootResolver,
} from "../../checkpoint.js";
import { sessionGoal, setSessionGoal } from "../../goal-runtime.js";
import { HookRegistry } from "../../hooks.js";
import { PersistenceManager } from "../../persistence.js";
import {
  restoreSessionRuntime,
  saveBackgroundJobRuntime,
  saveSessionRuntime,
} from "../../session-runtime.js";
import { createTask, listTasks, updateTask } from "../../structured-tasks.js";
import { listRuns, type SubagentRunRecord } from "../../subagent-store.js";
import { setCoreToolsForSubagents } from "../../subagents.js";
import { createAgents, deleteAgent, listAgents, runAgentTurn } from "../../team.js";
import { executeSingleTool } from "../../tool-executor.js";
import { NotebookEditTool } from "../../tools/breadth/index.js";
import {
  SendMessageTool,
  TaskGetTool,
  TaskStopTool,
  TeamDeleteTool,
} from "../../tools/breadth/team.js";
import { EditTool, MultiEditTool } from "../../tools/core/edit.js";
import { ReadTool } from "../../tools/core/read.js";
import { WriteTool } from "../../tools/core/write.js";
import { AgentTool } from "../../tools/extended/agent.js";
import {
  collectDueCronJobs,
  listScheduledJobs,
  loadDurableJobs,
  persistDurableJobs,
  registerScheduledJob,
} from "../../tools/extended/cron-shared.js";
import {
  enqueueScheduledInput,
  type ScheduledInput,
  savePendingScheduledInputs,
  takeScheduledInput,
} from "../../tools/extended/schedule-scope.js";
import { scheduleWakeup } from "../../tools/extended/schedule-wakeup.js";
import { schedulerTick, startScheduler } from "../../tools/extended/scheduler.js";
import { TaskTool } from "../../tools/extended/task.js";
import { createJob, listJobs, settleJob } from "../../tools/job-store.js";
import { TuiStore } from "../../tui/store.js";
import {
  type AskUserFn,
  isPendingToolResult,
  type Message,
  type SubAgentProgress,
  type ToolResultMessage,
} from "../../types.js";

const [mode, root, sessionId = "owner", runId, args = "original"] = process.argv.slice(2);
const emit = (value: unknown) => console.log(JSON.stringify(value));
if (mode === "checkpoints-seed" || mode === "checkpoints-write" || mode === "checkpoints-inspect") {
  bindCheckpointSession(sessionId, root);
  const persistence = new PersistenceManager(root);
  if (mode === "checkpoints-seed") {
    const message: Message = { role: "user", content: [{ type: "text", text: "initial turn" }] };
    beginUserTurn(sessionId, message);
    await persistence.save(sessionId, [message]);
    emit({ ready: true });
  } else if (mode === "checkpoints-inspect") {
    const saved = await persistence.load(sessionId);
    emit({ turns: listTurns(sessionId), messages: saved?.messages });
  } else {
    if (args === "observed-resume") emit({ resuming: true });
    const session = await persistence.loadForResume(sessionId);
    if (!session) throw new Error("Checkpoint test session missing");
    const { messages } = session;
    const context = { workspaceRoot: root, sessionId, permissionMode: "default" as const };
    emit({ turns: listTurns(sessionId).map(({ turn }) => turn) });
    for await (const line of readline.createInterface({ input: process.stdin })) {
      if (line === "begin") {
        const prompt: Message = { role: "user", content: [{ type: "text", text: "continue" }] };
        const turn = beginUserTurn(sessionId, prompt);
        messages.push(prompt, { role: "assistant", content: "done" });
        emit({ turn });
      } else if (line === "save") {
        await persistence.save(sessionId, messages, { waitForLock: true });
        emit({ saved: true });
      } else if (line === "save-stale") {
        messages.push(
          {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "old-call", type: "function", function: { name: "write", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "old-call", content: "Old write finished" },
        );
        try {
          await persistence.save(sessionId, messages, { waitForLock: true });
          emit({ saved: true });
        } catch (error) {
          emit({ error: String(error) });
        }
      } else if (line === "refresh") {
        const current = await persistence.loadForResume(sessionId);
        if (!current) throw new Error("Checkpoint test session missing");
        messages.splice(0, messages.length, ...current.messages);
        emit({ resumed: true });
      } else if (
        line === "rewind" ||
        line === "rewind-observed" ||
        line === "fork-rewind" ||
        line.startsWith("rewind:")
      ) {
        const visibleThrough = latestCheckpointTurn(messages, sessionId);
        const turn = line.startsWith("rewind:")
          ? Number(line.slice("rewind:".length))
          : visibleThrough;
        if (line === "rewind-observed" || line === "fork-rewind") emit({ rewindStarted: true });
        emit(
          line === "fork-rewind"
            ? forkCheckpoints(sessionId, `${sessionId}-fork`, { turn, visibleThrough })
            : restoreToTurn(sessionId, turn, visibleThrough),
        );
      } else {
        const torn = line.startsWith("tear:");
        const parked = torn || line.startsWith("park:");
        const observed = line.startsWith("write-observed:");
        const file = parked || observed ? line.slice(line.indexOf(":") + 1) : line;
        const filePath = path.join(root, file);
        if (fs.existsSync(filePath)) {
          const read = await ReadTool.call({ filePath }, context);
          if (read.error) throw new Error(read.error);
        }
        if (observed) emit({ fileRead: file });
        const tools = {
          write: [WriteTool, { filePath, content: "changed" }],
          edit: [EditTool, { filePath, old_string: "original", new_string: "changed" }],
          multi_edit: [
            MultiEditTool,
            { filePath, edits: [{ old_string: "original", new_string: "changed" }] },
          ],
          notebook_edit: [NotebookEditTool, { filePath, cellIndex: 0, source: "changed" }],
        } as const;
        const [tool, input] = parked
          ? tools[args as keyof typeof tools]
          : [WriteTool, { filePath, content: args }];
        const writeFileSync = fs.writeFileSync;
        try {
          if (parked) {
            const canonicalFilePath = path.join(fs.realpathSync.native(root), file);
            fs.writeFileSync = (target, ...params) => {
              const staging =
                typeof target === "string" &&
                ((path.dirname(target) === path.dirname(canonicalFilePath) &&
                  path.basename(target).startsWith(".ccr-write-")) ||
                  (path.dirname(path.dirname(target)) === path.dirname(canonicalFilePath) &&
                    path.basename(path.dirname(target)).startsWith(".ccr-write-")));
              if (target === canonicalFilePath || staging) {
                if (torn) writeFileSync(target, "partial", params[1]);
                emit({ paused: file });
                const release = path.join(root, "release-write");
                const deadline = Date.now() + 8000;
                const wait = new Int32Array(new SharedArrayBuffer(4));
                while (!fs.existsSync(release)) {
                  if (Date.now() >= deadline) throw new Error("File write was not released");
                  Atomics.wait(wait, 0, 0, 20);
                }
              }
              writeFileSync(target, ...params);
            };
            syncBuiltinESMExports();
          }
          const write = await tool.call(input, context);
          emit(write.error ? { error: write.error } : { written: file });
        } finally {
          if (parked) {
            fs.writeFileSync = writeFileSync;
            syncBuiltinESMExports();
          }
        }
      }
    }
  }
} else if (mode === "tasks-seed") {
  restoreSessionRuntime(root, sessionId);
  for (const title of ["compile", "test", "discard"]) createTask(sessionId, title, title);
  saveSessionRuntime(root, sessionId);
  emit(listTasks(sessionId).map(({ id, subject }) => ({ id, subject })));
} else if (mode === "tasks-write") {
  restoreSessionRuntime(root, sessionId);
  const tasks = new Map(listTasks(sessionId).map((task) => [task.subject, task.id]));
  const first = args === "first";
  const created = createTask(sessionId, `${args} follow-up`, "saved from a separate process");
  const target = tasks.get(first ? "compile" : "test");
  const discarded = tasks.get("discard");
  if (!target || !discarded) throw new Error("fixture tasks missing");
  updateTask(sessionId, target, { status: "completed", addBlocks: [created.id] });
  updateTask(sessionId, discarded, first ? { status: "deleted" } : { description: "stale update" });
  emit({ id: created.id });
  const stdin = readline.createInterface({ input: process.stdin });
  for await (const command of stdin) {
    if (command !== "save") throw new Error("invalid fixture command");
    saveSessionRuntime(root, sessionId);
    emit({ saved: true });
  }
} else if (mode === "tasks-inspect") {
  restoreSessionRuntime(root, sessionId);
  emit(
    listTasks(sessionId).map(({ id, subject, status, blocks, blockedBy }) => ({
      id,
      subject,
      status,
      blocks,
      blockedBy,
    })),
  );
} else if (mode === "agent-list") {
  emit(listRuns(root, sessionId));
} else if (mode === "agent-run" || mode === "agent-checkpoint") {
  const checkpointFixture = mode === "agent-checkpoint";
  const [kind, failurePhase] = args.split(":");
  const nested = failurePhase === "nested";
  if (nested) setCoreToolsForSubagents([AgentTool, TaskTool, ReadTool, WriteTool]);
  if (failurePhase === "rewind") {
    setCheckpointWorkspaceRootResolver(() => root);
    bindCheckpointSession(sessionId, root);
  }
  const review = failurePhase === "review" ? new HookRegistry() : undefined;
  review?.register({
    matcher: "*",
    stop: ({ stopHookActive }) =>
      stopHookActive ? {} : { blockingError: "Verify the original receipt before finishing." },
  });
  if (checkpointFixture) {
    process.env.CLAUDE_CODE_DISABLE_SUBAGENT_OUTPUT_SCAN = "1";
    process.env.CCR_AUDIT_LOG = path.join(root, "checkpoint-audit.jsonl");
    const runDirectory = path.join(root, ".claude", "sessions", `subagents-${sessionId}`);
    const receipt = path.join(fs.realpathSync.native(root), "receipt.txt");
    const effects = path.join(root, "receipt-writes.jsonl");
    const rename = fs.renameSync;
    let failed = false;
    fs.renameSync = (from, to) => {
      const destination = String(to);
      if (
        !failed &&
        failurePhase &&
        path.dirname(destination) === runDirectory &&
        destination.endsWith(".json")
      ) {
        const snapshot: SubagentRunRecord = JSON.parse(fs.readFileSync(from, "utf8"));
        const writeResult = snapshot.messages.find(
          (message): message is ToolResultMessage =>
            message.role === "tool" && message.tool_call_id === "initial-receipt-write",
        );
        const last = snapshot.messages.at(-1);
        const checkpoint =
          (failurePhase === "before" && writeResult?.outcomeUnknown === true) ||
          (failurePhase === "after" && writeResult && !isPendingToolResult(writeResult)) ||
          (failurePhase === "review" && last?.role === "user" && last.synthetic);
        if (checkpoint) {
          failed = true;
          emit({ checkpointFailure: failurePhase, agentId: snapshot.agentId });
          throw Object.assign(new Error("ENOSPC: simulated checkpoint disk full"), {
            code: "ENOSPC",
          });
        }
      }
      rename(from, to);
      if (destination === receipt) fs.appendFileSync(effects, `${process.pid}\n`, "utf8");
    };
    syncBuiltinESMExports();
  }
  const context = {
    workspaceRoot: root,
    sessionId,
    hooks: review,
    onSubAgentProgress: nested
      ? ({ phase, agentId }: SubAgentProgress) => {
          if (phase === "started") emit({ workerStarted: agentId });
        }
      : undefined,
    permissionMode: checkpointFixture ? ("bypassPermissions" as const) : ("default" as const),
    modelConfig: {
      provider: "custom" as const,
      model: "fixture",
      apiKey: "unused",
      baseURL: runId,
    },
  };
  emit({ ready: true });
  for await (const command of readline.createInterface({ input: process.stdin })) {
    const input = JSON.parse(command) as {
      prompt: string;
      resume?: string;
      isolation?: "worktree";
    };
    if (checkpointFixture) {
      const tool = kind === "task" ? TaskTool : AgentTool;
      emit(
        await executeSingleTool(
          {
            id: "parent-delegation",
            type: "function",
            function: {
              name: tool.name,
              arguments: JSON.stringify({ ...input, description: "fixture" }),
            },
          },
          [tool],
          context,
          async () => true,
        ),
      );
      continue;
    }
    emit(
      kind === "task"
        ? await TaskTool.call({ ...input, description: "fixture" }, context)
        : await AgentTool.call(
            {
              ...input,
              description: "fixture",
              ...(input.resume ? {} : { isolation: "worktree" }),
            },
            context,
          ),
    );
  }
} else if (mode === "team-send") {
  restoreSessionRuntime(root, sessionId);
  const store = args === "checkpoint-overlays" ? new TuiStore("fixture") : undefined;
  let approvePending: (() => void) | undefined;
  const askUser: AskUserFn = async (_tool, input, _risk, requestContext) => {
    if (args !== "checkpoint" && !store) return false;
    if (typeof input.filePath !== "string" || path.basename(input.filePath) !== "pending.txt")
      return true;
    if (store) {
      const pending = store.askPermission(
        "pending.txt",
        undefined,
        undefined,
        undefined,
        undefined,
        { signal: requestContext?.signal },
      );
      void store.askPermission("unrelated permission");
      emit({ waitingForApproval: true });
      return (await pending) === "yes";
    }
    emit({ waitingForApproval: true });
    return new Promise<boolean>((resolve) => {
      approvePending = () => resolve(true);
    });
  };
  const context = {
    workspaceRoot: root,
    sessionId,
    permissionMode: "default" as const,
    askUser,
    hooks: args.startsWith("idle-hook-")
      ? {
          runPre: async () => ({}),
          runPost: async () => ({}),
          runEvent: (event: string) => {
            if (event !== "TeammateIdle") return Promise.resolve();
            if (args === "idle-hook-error") throw new Error("TeammateIdle fixture failure");
            emit({ idleHook: true });
            return new Promise<void>(() => setInterval(() => {}, 1000));
          },
        }
      : undefined,
    modelConfig: {
      provider: "custom" as const,
      model: "fixture",
      apiKey: "unused",
      baseURL: runId,
    },
  };
  emit({ ready: true });
  for await (const command of readline.createInterface({ input: process.stdin })) {
    if (command === "save") {
      saveSessionRuntime(root, sessionId);
      emit({ saved: true });
      continue;
    }
    if (command === "stop" || command === "delete") {
      const tool = command === "stop" ? TaskStopTool : TeamDeleteTool;
      emit(await tool.call({ agent_id: "compile" }, context));
      continue;
    }
    if (command.startsWith("get ")) {
      emit(await TaskGetTool.call({ agent_id: command.slice(4) }, context));
      continue;
    }
    if (command === "approve pending") {
      approvePending?.();
      emit({ approved: !!approvePending });
      continue;
    }
    if (command === "which permission") {
      const visible = store?.getSnapshot().overlay;
      emit({ permission: visible?.kind === "permission" ? visible.header : null });
      continue;
    }
    const background = command.startsWith("bg ");
    const message = background ? command.slice(3) : command;
    const sibling = message.startsWith("sibling ");
    emit(
      await SendMessageTool.call(
        { agent_id: sibling ? "test" : "compile", message, background },
        context,
      ),
    );
  }
} else if (mode === "team-seed" || mode === "team-write" || mode === "team-inspect") {
  restoreSessionRuntime(root, sessionId);
  if (mode === "team-seed") {
    const { created } = createAgents(
      sessionId,
      ["compile", "test", "discard", "rotate"].map((name) => ({ name, role: "general" })),
    );
    // Exercise snapshots written before members carried an instance ID.
    for (const member of listAgents(sessionId)) delete member.instanceId;
    saveSessionRuntime(root, sessionId);
    emit(created);
  } else if (mode === "team-inspect") {
    emit(
      listAgents(sessionId).map(({ id, status, lastOutput, messages }) => ({
        id,
        status,
        lastOutput,
        messages,
      })),
    );
  } else {
    const first = args === "first";
    const name = first ? "compile" : "test";
    if (first) {
      for (const id of ["discard", "rotate"])
        if (!deleteAgent(sessionId, id)) throw new Error(`Missing ${id}`);
      createAgents(sessionId, [{ name: "rotate", role: "general" }]);
    }
    createAgents(sessionId, [{ name: `${args}-followup`, role: "general" }]);
    const context = {
      workspaceRoot: root,
      sessionId,
      permissionMode: "default" as const,
      modelConfig: {
        provider: "custom" as const,
        model: "fixture",
        apiKey: "unused",
        baseURL: runId,
      },
    };
    for (const id of first ? [name] : [name, "discard", "rotate"]) {
      const result = await runAgentTurn(context, id, `review ${id}`);
      if (result.error) throw new Error(result.error);
    }
    emit({ ready: true });
    for await (const command of readline.createInterface({ input: process.stdin })) {
      if (command !== "save") throw new Error(`invalid fixture command: ${command}`);
      saveSessionRuntime(root, sessionId);
      emit({ saved: true });
    }
  }
} else if (mode === "background-write") {
  restoreSessionRuntime(root, sessionId);
  const job = createJob(sessionId, { kind: "bash", command: args });
  job.stdout = `${args}: partial`;
  emit({ id: job.id });
  const stdin = readline.createInterface({ input: process.stdin });
  for await (const command of stdin) {
    if (command === "finish") {
      job.stdout = `${args}: finished`;
      settleJob(job, "done", 0);
    } else if (command === "save") saveSessionRuntime(root, sessionId);
    else if (command === "save-background") saveBackgroundJobRuntime(root, sessionId);
    else if (command === "reload") restoreSessionRuntime(root, sessionId);
    else throw new Error(`invalid fixture command: ${command}`);
    emit({ saved: true });
  }
} else if (mode === "background-inspect") {
  restoreSessionRuntime(root, sessionId);
  emit(
    listJobs(sessionId).map(({ id, command, stdout, stderr, status, exitCode }) => ({
      id,
      command,
      stdout,
      stderr,
      status,
      exitCode,
    })),
  );
} else if (mode === "queue-park") {
  const scope = { workspaceRoot: root, sessionId };
  restoreSessionRuntime(root, sessionId);
  setSessionGoal(sessionId, "keep running goal");
  const cron = registerScheduledJob({
    ...scope,
    cron: "+1",
    prompt: "busy sleep",
    recurring: false,
    durable: false,
  });
  if (!cron) throw new Error("fixture could not register a sleep");
  cron.createdAt -= 2_000_000_000n;
  cron.createdAtMs -= 2000;
  scheduleWakeup(0, "busy wakeup", "fixture", scope);
  saveSessionRuntime(root, sessionId);
  const snapshot = path.join(root, ".claude", "session-runtime", `${sessionId}.json`);
  const { savedAt } = JSON.parse(fs.readFileSync(snapshot, "utf8"));
  const parked: string[] = [];
  startScheduler({
    ...scope,
    isBusy: () => true,
    deliver: () => {
      throw new Error("scheduler delivered while busy");
    },
    displayNotifications: () => {},
    displayParked: (input) => {
      parked.push(input.prompt);
      if (parked.length === 2) emit({ ready: true, savedAt, parked });
    },
  });
  setInterval(() => {}, 1000);
} else if (mode === "queue-seed" || mode === "queue-write" || mode === "queue-inspect") {
  const scope = { workspaceRoot: root, sessionId };
  const persistence = new PersistenceManager(root);
  const accept = async (input: ScheduledInput | undefined) => {
    if (!input?.claim) return;
    const existing = await persistence.loadForResume(sessionId);
    await persistence.save(
      sessionId,
      [
        ...(existing?.messages ?? []),
        {
          role: "user",
          content: [{ type: "text", text: input.prompt }],
          scheduledInputKey: input.claim.key,
        },
      ],
      {
        taskState: "waiting_for_model",
        waitForLock: true,
        scheduledInputKey: input.claim.key,
      },
    );
  };
  const enqueue = (jobId: string, prompt: string, dueKey?: string) =>
    enqueueScheduledInput({
      ...scope,
      registry: "cron",
      source: "cron",
      jobId,
      prompt,
      label: prompt,
      dueKey,
    });
  restoreSessionRuntime(root, sessionId);
  if (mode === "queue-seed") {
    if (args === "cli") {
      await persistence.save(
        sessionId,
        [
          { role: "user", content: [{ type: "text", text: "earlier request" }] },
          { role: "assistant", content: "ready" },
        ],
        { waitForLock: true },
      );
    }
    enqueue("review", "first minute", "1");
    if (args === "original") enqueue("review", "second minute", "2");
    saveSessionRuntime(root, sessionId);
    emit({ seeded: true });
  } else if (mode === "queue-inspect") {
    const first = takeScheduledInput(scope);
    await accept(first);
    const second = takeScheduledInput(scope);
    await accept(second);
    emit([first?.prompt, second?.prompt]);
  } else {
    emit({ ready: true });
    let claimed: ScheduledInput | undefined;
    const stdin = readline.createInterface({ input: process.stdin });
    for await (const command of stdin) {
      if (command === "take" || command === "claim") {
        claimed = takeScheduledInput(scope);
        if (command === "take") await accept(claimed);
        emit({ prompt: claimed?.prompt });
        continue;
      }
      if (command === "enqueue") enqueue(args, args);
      else if (command === "save") saveSessionRuntime(root, sessionId);
      else if (command === "confirm") await accept(claimed);
      else throw new Error(`invalid fixture command: ${command}`);
      emit({ saved: true });
    }
  }
} else if (mode === "seed") {
  setSessionGoal(sessionId, "finish the saved task");
  const goal = sessionGoal(sessionId);
  if (goal) {
    goal.complete = true;
    goal.checks = 2;
  }
  createTask(sessionId, "unfinished task", "must remain actionable").status = "in_progress";
  const job = createJob(sessionId, { kind: "bash", command: "fixture worker" });
  job.stdout = "partial stdout";
  job.stderr = "original diagnostic";
  for (const [cron, ageMs, prompt] of [
    ["+1", 5000, "overdue sleep"],
    ["+3600", 1000, "future sleep"],
    ["* * * * *", 8 * 86400000, "expired cron"],
  ] as const) {
    const schedule = registerScheduledJob({
      cron,
      prompt,
      recurring: false,
      durable: false,
      workspaceRoot: root,
      sessionId,
    });
    if (schedule) schedule.createdAtMs -= ageMs;
  }
  enqueueScheduledInput({
    registry: "cron",
    source: "cron",
    jobId: "queued",
    prompt: "queued prompt",
    label: "saved input",
    workspaceRoot: root,
    sessionId,
  });
  saveSessionRuntime(root, sessionId);
  setInterval(() => {}, 1000);
  emit({ ready: true });
} else if (mode === "restore") {
  restoreSessionRuntime(root, sessionId);
  restoreSessionRuntime(root, sessionId); // replay must not duplicate a queued input
  const jobs = listJobs(sessionId);
  await Promise.all(jobs.map((job) => job.settled));
  emit({
    goal: sessionGoal(sessionId),
    tasks: listTasks(sessionId).map(({ subject, status }) => ({ subject, status })),
    jobs: jobs.map(({ stdout, stderr, status, kill }) => ({
      stdout,
      stderr,
      status,
      hasKill: !!kill,
    })),
    schedules: listScheduledJobs({ workspaceRoot: root, sessionId }).map(({ prompt }) => prompt),
    remaining: listScheduledJobs({ workspaceRoot: root, sessionId })
      .filter((job) => job.cron === "+3600")
      .map((job) => 3600 - Number(process.hrtime.bigint() - job.createdAt) / 1e9),
    wrongSessionInput: takeScheduledInput({ workspaceRoot: root, sessionId: "stranger" }),
    wrongWorkspaceInput: takeScheduledInput({ workspaceRoot: path.join(root, "other"), sessionId }),
    input: takeScheduledInput({ workspaceRoot: root, sessionId }),
    duplicateInput: takeScheduledInput({ workspaceRoot: root, sessionId }),
    due: collectDueCronJobs(new Date(), { workspaceRoot: root, sessionId }).map(
      ({ job }) => job.prompt,
    ),
  });
} else if (mode === "durable-seed") {
  const job = registerScheduledJob({
    cron: "+1",
    prompt: "durable sleep",
    recurring: false,
    durable: true,
    workspaceRoot: root,
  });
  if (!job) throw new Error("fixture could not register durable sleep");
  job.createdAtMs -= 5000;
  persistDurableJobs(root);
  setInterval(() => {}, 1000);
  emit({ ready: true });
} else if (
  [
    "durable-recurring-stage",
    "durable-recurring-queue",
    "durable-recurring-probe",
    "durable-one-shot-stage",
    "durable-one-shot-queue",
    "durable-one-shot-ack",
    "durable-one-shot-legacy",
  ].includes(mode)
) {
  const scope = { workspaceRoot: root, sessionId };
  const probe = mode === "durable-recurring-probe";
  const recurring = mode.startsWith("durable-recurring");
  const acknowledged = mode === "durable-one-shot-ack";
  const relative = acknowledged || mode === "durable-one-shot-queue";
  const when = new Date(probe ? Number(args) : Date.now() - 60_000);
  if (probe) loadDurableJobs(root);
  else {
    const persistence = new PersistenceManager(root);
    await persistence.save(
      sessionId,
      [{ role: "user", content: [{ type: "text", text: "Earlier request" }] }],
      { waitForLock: true },
    );
    restoreSessionRuntime(root, sessionId);
    const job = registerScheduledJob({
      cron: relative ? "+1" : `${when.getMinutes()} ${when.getHours()} * * *`,
      prompt: recurring ? "durable recurring recovery" : "durable one-shot recovery",
      recurring,
      durable: true,
      workspaceRoot: root,
    });
    if (!job) throw new Error("fixture could not register durable cron");
    if (relative) {
      job.createdAt -= 2_000_000_000n;
      job.createdAtMs -= 2000;
      persistDurableJobs(root);
    }
  }
  if (acknowledged) {
    startScheduler({
      ...scope,
      isBusy: () => true,
      deliver: () => {
        throw new Error("busy host must not deliver");
      },
      displayNotifications: () => {},
      displayParked: (item) => emit({ ready: true, parked: [item.prompt] }),
    });
  } else {
    const due = schedulerTick(when, scope, mode !== "durable-one-shot-legacy");
    if (mode.endsWith("-queue")) {
      for (const item of due) enqueueScheduledInput(item);
      savePendingScheduledInputs(sessionId);
    }
    emit({ ready: true, savedAt: when.getTime(), parked: due.map((item) => item.prompt) });
  }
  if (!probe) setInterval(() => {}, 1000);
} else if (mode === "durable-restore") {
  loadDurableJobs(root);
  const scope = { workspaceRoot: root, sessionId };
  emit({
    due: collectDueCronJobs(new Date(), scope).map(({ job }) => job.prompt),
    duplicate: collectDueCronJobs(new Date(), scope).map(({ job }) => job.prompt),
  });
} else {
  throw new Error(`Unknown fixture mode: ${mode}`);
}
