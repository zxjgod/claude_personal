// ============================================================
// Tests: Workflow orchestration runtime + DSL
// ------------------------------------------------------------
// The runtime used to evaluate MODEL-WRITTEN JAVASCRIPT in a
// `node:vm` context. That was not a security boundary — a context
// escapes with `this.constructor.constructor("return process")()`,
// which we confirmed reaches the real `process` and therefore every
// credential in the environment. The runtime now interprets a
// DECLARATIVE plan (src/workflow-dsl.ts); nothing is evaluated.
//
// These tests cover the interpreter's semantics, the guard rails that
// replace what the sandbox used to provide, and the invariants that
// were already covered (timeout, abort propagation, concurrency cap).
// ============================================================

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowTool } from "../tools/extended/workflow.js";
import type { SubAgentProgress, ToolContext } from "../types.js";
import { __workerLifecycle, __workerSlots, resetWorkflows, runWorkflow } from "../workflow.js";
import {
  collectText,
  parseWorkflowPlan,
  runWorkflowPlan,
  WorkflowDslError,
} from "../workflow-dsl.js";

const ctx: ToolContext = {
  workspaceRoot: process.cwd(),
  sessionId: "wf-test",
  permissionMode: "default",
};

// A fake worker runner so the orchestration is testable without a live model.
const fakeAgent = async (prompt: string): Promise<string> => `result:${prompt}`;

/** Build a plan object literal for readability in the tests below. */
const plan = (steps: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ steps, ...extra });

afterEach(() => {
  resetWorkflows();
  __workerSlots.reset();
  vi.unstubAllEnvs();
});

describe("runWorkflow", () => {
  it("runs a single agent and returns its result", async () => {
    const record = await runWorkflow(plan([{ agent: "find X" }]), ctx, {
      agentRunner: fakeAgent,
    });
    expect(record.status).toBe("completed");
    expect(record.result).toBe("result:find X");
  });

  it("fans out with parallel and preserves result order", async () => {
    const record = await runWorkflow(
      plan([{ parallel: [{ agent: "a" }, { agent: "b" }, { agent: "c" }] }]),
      ctx,
      { agentRunner: fakeAgent },
    );
    expect(record.status).toBe("completed");
    expect(record.result).toBe("result:a\n\n---\n\nresult:b\n\n---\n\nresult:c");
  });

  it("threads each item through every pipeline stage via {input}", async () => {
    const record = await runWorkflow(
      plan([
        {
          pipeline: {
            items: ["alpha", "beta"],
            stages: ["review {input}", "condense {input}"],
          },
        },
      ]),
      ctx,
      { agentRunner: fakeAgent },
    );
    expect(record.status).toBe("completed");
    // Each stage's output feeds the next, per item.
    expect(record.result).toContain("result:condense result:review alpha");
    expect(record.result).toContain("result:condense result:review beta");
  });

  it("captures log/phase lines and records args", async () => {
    const record = await runWorkflow(
      plan([{ phase: "scan" }, { log: "halfway" }], { phase: "overall" }),
      ctx,
      { agentRunner: fakeAgent, args: "hello" },
    );
    expect(record.logs).toContain("[phase] overall");
    expect(record.logs).toContain("[phase] scan");
    expect(record.logs).toContain("halfway");
    expect(record.logs.some((l) => l.includes("hello"))).toBe(true);
  });

  it.each([
    "$&",
    "$$",
    "$`",
    "$'",
    "price $& and literal $$",
  ])("preserves literal pipeline input and reports: %s", async (input) => {
    const prompts: string[] = [];
    const record = await runWorkflow(
      plan([{ pipeline: { items: [input], stages: ["review {input}", "condense {input}"] } }]),
      ctx,
      {
        agentRunner: async (prompt) => {
          prompts.push(prompt);
          return `report:${prompt}`;
        },
      },
    );
    expect(record.status).toBe("completed");
    expect(prompts).toEqual([`review ${input}`, `condense report:review ${input}`]);
    expect(record.result).toBe(`report:condense report:review ${input}`);
  });

  it.each([
    "resolve",
    "reject",
  ])("fails a cancelled final pipeline on worker %s", async (outcome) => {
    const controller = new AbortController();
    const record = await runWorkflow(
      plan([{ pipeline: { items: ["item"], stages: ["review {input}"] } }]),
      { ...ctx, abortSignal: controller.signal },
      {
        agentRunner: async () => {
          controller.abort();
          if (outcome === "reject") throw new Error("worker aborted");
          return "partial report";
        },
      },
    );
    expect(record.status).toBe("failed");
    expect(record.result).toBeUndefined();
    expect(record.logs.some((line) => /aborted/i.test(line))).toBe(true);
  });

  it("preserves per-item failure tolerance when the workflow is not cancelled", async () => {
    const record = await runWorkflow(
      plan([{ pipeline: { items: ["bad", "good"], stages: ["review {input}"] } }]),
      ctx,
      {
        agentRunner: async (prompt) => {
          if (prompt === "review bad") throw new Error("worker failed");
          return "good report";
        },
      },
    );
    expect(record.status).toBe("completed");
    expect(record.result).toBe("[failed at stage 1: worker failed]\n\n---\n\ngood report");
  });

  it("synthesizes a final answer from earlier steps", async () => {
    const record = await runWorkflow(
      plan([
        { parallel: [{ agent: "audit auth" }, { agent: "audit db" }] },
        { synthesize: { from: [0], prompt: "Write the combined security report." } },
      ]),
      ctx,
      { agentRunner: fakeAgent },
    );
    expect(record.status).toBe("completed");
    // The synthesize worker receives BOTH reports plus the instruction.
    expect(record.result).toContain("Write the combined security report.");
    expect(record.result).toContain("result:audit auth");
    expect(record.result).toContain("result:audit db");
  });

  it("rejects a malformed plan with a precise message instead of running it", async () => {
    const record = await runWorkflow("{ not json", ctx, { agentRunner: fakeAgent });
    expect(record.status).toBe("failed");
    expect(record.logs.some((l) => /not valid JSON/i.test(l))).toBe(true);
  });

  it("rejects code where a plan is expected", async () => {
    // The old runtime would have happily executed this.
    const record = await runWorkflow(`const a = await agent("x"); return a;`, ctx, {
      agentRunner: fakeAgent,
    });
    expect(record.status).toBe("failed");
    expect(record.logs.some((l) => /not valid JSON/i.test(l))).toBe(true);
  });

  it("returns on timeout but keeps recovery blocked until the cancelled worker settles", async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-cancel-"));
    const scope = { ...ctx, workspaceRoot };
    const script = plan([{ agent: "hang" }]);
    let finish!: (result: string) => void;
    const hanging = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const retry = vi.fn(fakeAgent);
    try {
      const record = await runWorkflow(script, scope, {
        agentRunner: () => hanging,
        timeoutMs: 100,
      });
      expect(record.status).toBe("failed");
      expect(record.result).toBeUndefined();
      expect(record.logs.join("\n")).toContain("timed out");
      expect(__workerLifecycle.active).toBe(0);

      const options = { resumeFromRunId: record.id, retryUnconfirmed: true, agentRunner: retry };
      const stillBusy = await runWorkflow(script, scope, options);
      expect(stillBusy.logs.join("\n")).toContain("still running or stopping");
      expect(retry).not.toHaveBeenCalled();

      finish("late output");
      await new Promise<void>((resolve) => setImmediate(resolve));
      const recovered = await runWorkflow(script, scope, options);
      expect(recovered).toMatchObject({ status: "completed", result: "result:hang" });
      expect(retry).toHaveBeenCalledTimes(1);
    } finally {
      finish("cleanup");
      await new Promise<void>((resolve) => setImmediate(resolve));
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("aborts an active worker when the workflow times out", async () => {
    let aborted = false;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const blockingAgent = async (
      _prompt: string,
      _context: ToolContext,
      signal?: AbortSignal,
    ): Promise<string> => {
      markStarted();
      // Intentionally never resolves: the worker hangs until the abort rejects it.
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
        if (signal?.aborted) reject(new Error("aborted"));
      });
      return "unreachable";
    };
    const controller = new AbortController();
    const run = runWorkflow(
      plan([{ agent: "hang" }]),
      { ...ctx, abortSignal: controller.signal },
      {
        agentRunner: blockingAgent,
        timeoutMs: 10_000,
      },
    );
    await started;
    controller.abort();
    const record = await run;
    expect(record.status).toBe("failed");
    expect(aborted).toBe(true);
  });

  it.each([
    1, 2, 3,
  ])("reuses v%i reports and the confirmed worker on later recoveries", async (version) => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-old-keys-"));
    const savedModel =
      version === 3
        ? {
            provider: "custom" as const,
            model: "fixture",
            options: { ccrBudget: { limit: 2, spent: 0.5, reserved: 0 } },
          }
        : undefined;
    const scope = {
      ...ctx,
      workspaceRoot,
      ...(savedModel && { modelConfig: { ...savedModel, apiKey: "fixture-unused" } }),
    };
    const id = "wf-legacy-keys";
    const script = plan([{ agent: "first" }, { agent: "second" }]);
    const oldKey = (prompt: string, step: number) =>
      createHash("sha256")
        .update(
          JSON.stringify([prompt, savedModel ?? null, null, version === 3 ? `steps[${step}]` : 0]),
        )
        .digest("hex");
    const agentRunner = vi.fn(fakeAgent);
    try {
      const dir = path.join(workspaceRoot, ".claude", "workflow-runs");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `${scope.sessionId}-${id}.json`),
        JSON.stringify({
          version,
          id,
          sessionId: scope.sessionId,
          startedAt: 1,
          status: "running",
          cache: { [oldKey("first", 0)]: "saved first report" },
          unconfirmed: { [oldKey("second", 1)]: "steps[1]" },
        }),
      );
      const resumed = await runWorkflow(script, scope, {
        resumeFromRunId: id,
        agentRunner,
        reconcileUnconfirmed: {
          checkpointId: id,
          reports: { [oldKey("second", 1)]: "confirmed second report" },
        },
      });
      expect(resumed).toMatchObject({ status: "completed", result: "confirmed second report" });
      expect(
        await runWorkflow(undefined, scope, { resumeFromRunId: id, agentRunner }),
      ).toMatchObject({
        status: "completed",
        result: "confirmed second report",
      });
      expect(agentRunner).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("distinguishes identical calls in alternate branches of a revised plan", async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-branch-keys-"));
    const scope = { ...ctx, workspaceRoot };
    const branch = {
      if: {
        from: 0,
        includes: "enabled",
        // biome-ignore lint/suspicious/noThenProperty: This is the Workflow DSL's branch key.
        then: [{ agent: "inspect" }],
        else: [{ agent: "inspect" }],
      },
    };
    try {
      const initial = await runWorkflow(plan([{ agent: "enabled" }, branch]), scope, {
        agentRunner: fakeAgent,
      });
      const agentRunner = vi.fn(async (prompt: string) => `revised:${prompt}`);
      const resumed = await runWorkflow(plan([{ agent: "disabled" }, branch]), scope, {
        resumeFromRunId: initial.id,
        agentRunner,
      });
      expect(resumed).toMatchObject({ status: "completed", result: "revised:inspect" });
      expect(agentRunner.mock.calls.map(([prompt]) => prompt)).toEqual(["disabled", "inspect"]);
    } finally {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("preserves unknown effects from legacy Workflow branches on the first recovery", async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-legacy-"));
    const scope = { ...ctx, workspaceRoot };
    const dir = path.join(workspaceRoot, ".claude", "workflow-runs");
    fs.mkdirSync(dir, { recursive: true });
    const lineageId = "wf-legacy-root";
    for (const [index, id, unconfirmed] of [
      [1, lineageId, {}],
      [2, "wf-legacy-sibling", { sibling: "steps[2]" }],
      [3, "wf-legacy-latest", { latest: "steps[1]" }],
    ] as const) {
      fs.writeFileSync(
        path.join(dir, `${scope.sessionId}-${id}.json`),
        JSON.stringify({
          version: 2,
          sessionId: scope.sessionId,
          id,
          lineageId,
          startedAt: index,
          cache: {},
          unconfirmed,
        }),
      );
    }
    const worker = vi.fn(fakeAgent);
    try {
      const legacy = await runWorkflow(undefined, scope, {
        resumeFromRunId: lineageId,
        agentRunner: worker,
      });
      expect(legacy.status).toBe("failed");
      expect(legacy.logs.join("\n")).toContain("Supply plan or scriptPath to resume");
      const result = await runWorkflow(plan([{ agent: "review" }]), scope, {
        resumeFromRunId: lineageId,
        agentRunner: worker,
      });
      expect(result.status).toBe("failed");
      const log = result.logs.join("\n");
      expect(log).toContain("wf-legacy-latest has 2 unconfirmed worker");
      expect(log).toContain("steps[1]");
      expect(log).toContain("steps[2]");
      const partial = await runWorkflow(plan([{ agent: "review" }]), scope, {
        resumeFromRunId: lineageId,
        reconcileUnconfirmed: {
          checkpointId: "wf-legacy-latest",
          reports: { sibling: "Checked the earlier branch" },
        },
        agentRunner: worker,
      });
      expect(partial).toMatchObject({
        status: "failed",
        checkpointId: partial.id,
        unconfirmedWorkers: [{ location: "steps[1]", invocationId: "latest" }],
      });
      const later = await runWorkflow(plan([{ agent: "review" }]), scope, {
        resumeFromRunId: lineageId,
        agentRunner: worker,
      });
      expect(later).toMatchObject({
        status: "failed",
        checkpointId: partial.id,
        unconfirmedWorkers: [{ location: "steps[1]", invocationId: "latest" }],
      });
      expect(worker).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("reuses saved worker reports as the live model budget changes across recovery", async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-budget-resume-"));
    const effects = path.join(workspaceRoot, "effects.txt");
    const firstBudget = { limit: 2, spent: 0.1, reserved: 0 };
    const firstConfig = {
      provider: "custom" as const,
      model: "fixture",
      apiKey: "fixture-unused",
      options: { ccrBudget: firstBudget },
    };
    const scope = { ...ctx, workspaceRoot, modelConfig: firstConfig };
    const script = plan([
      { agent: "record verified receipt", label: "verified" },
      { agent: "record second receipt", label: "second" },
      { agent: "finish receipt ledger", label: "finish" },
    ]);
    try {
      const initial = await runWorkflow(script, scope, {
        agentRunner: async (prompt) => {
          fs.appendFileSync(effects, `${prompt}\n`);
          firstBudget.spent += 0.2;
          if (prompt === "record second receipt") throw new Error("stopped before reporting");
          return "verified receipt recorded";
        },
      });
      expect(initial.status).toBe("failed");
      expect(initial.unconfirmedWorkers).toMatchObject([{ location: "steps[1]" }]);
      const unknown = initial.unconfirmedWorkers?.[0];
      if (!unknown) throw new Error("missing unconfirmed receipt");
      resetWorkflows();

      const resumedBudget = { limit: 3, spent: 0.05, reserved: 0.01 };
      const modelConfig = { ...firstConfig, options: { ccrBudget: resumedBudget } };
      const options = {
        resumeFromRunId: initial.id,
        reconcileUnconfirmed: {
          checkpointId: initial.id,
          reports: { [unknown.invocationId]: "confirmed second receipt" },
        },
        agentRunner: vi.fn(async (prompt: string, workerContext: ToolContext) => {
          fs.appendFileSync(effects, `${prompt}\n`);
          expect(workerContext.modelConfig?.options?.ccrBudget).toBe(resumedBudget);
          return "receipt ledger complete";
        }),
      };
      const differentModel = await runWorkflow(
        undefined,
        { ...scope, modelConfig: { ...modelConfig, model: "different-model" } },
        options,
      );
      expect(differentModel.status).toBe("failed");
      expect(differentModel.logs.join("\n")).toContain("The model settings differ");
      expect(options.agentRunner).not.toHaveBeenCalled();

      const resumed = await runWorkflow(undefined, { ...scope, modelConfig }, options);
      expect(resumed, resumed.logs.join("\n")).toMatchObject({
        status: "completed",
        result: "receipt ledger complete",
      });
      expect(resumed.logs).toContain("resumed: verified");
      expect(resumed.logs).toContain("resumed: second (caller-confirmed)");
      expect(options.agentRunner.mock.calls.map(([prompt]) => prompt)).toEqual([
        "finish receipt ledger",
      ]);
      resetWorkflows();
      const withoutBudget = await runWorkflow(
        undefined,
        { ...scope, modelConfig: { ...firstConfig, options: undefined } },
        { resumeFromRunId: initial.id, agentRunner: options.agentRunner },
      );
      expect(withoutBudget, withoutBudget.logs.join("\n")).toMatchObject({
        status: "completed",
        result: "receipt ledger complete",
      });
      expect(options.agentRunner).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(effects, "utf8")).toBe(
        "record verified receipt\nrecord second receipt\nfinish receipt ledger\n",
      );
      const checkpoint = path.join(
        workspaceRoot,
        ".claude",
        "workflow-runs",
        `${scope.sessionId}-${resumed.id}.json`,
      );
      expect(JSON.parse(fs.readFileSync(checkpoint, "utf8"))).toMatchObject({ version: 4 });
    } finally {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("accepts inspected reports through WorkflowTool without starting a model call", async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-confirm-"));
    const scope: ToolContext = {
      ...ctx,
      workspaceRoot,
      modelConfig: { provider: "custom", model: "fixture", apiKey: "fixture-unused" },
    };
    const script = plan([{ agent: "first" }, { agent: "second" }]);
    try {
      const interrupted = await runWorkflow(script, scope, {
        args: { branch: "review", connector: { apiKey: "exclude-from-recovery" } },
        agentRunner: async (prompt) => {
          if (prompt === "second") throw new Error("report was unavailable after the write");
          return "first report";
        },
      });
      const snapshot = fs.readFileSync(
        path.join(
          workspaceRoot,
          ".claude",
          "workflow-runs",
          `${scope.sessionId}-${interrupted.id}.json`,
        ),
        "utf8",
      );
      expect(JSON.parse(snapshot).args).toEqual({ branch: "review", connector: {} });
      expect(snapshot).not.toContain("fixture-unused");
      vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() - 1));
      const input = { resumeFromRunId: interrupted.id };
      const blocked = await WorkflowTool.call(input, scope);
      const [worker] = interrupted.unconfirmedWorkers ?? [];
      expect(blocked.metadata).toMatchObject({
        checkpointId: interrupted.id,
        unconfirmedWorkers: [{ location: "steps[1]", invocationId: worker.invocationId }],
      });
      expect(blocked.content).toContain(worker.invocationId);
      expect(WorkflowTool.inputSchema.properties).toHaveProperty("reconcileUnconfirmed");
      const confirmed = WorkflowTool.validateInput?.({
        ...input,
        reconcileUnconfirmed: {
          checkpointId: interrupted.id,
          reports: { [worker.invocationId]: "checked the write" },
        },
      });
      if (!confirmed) throw new Error("Workflow input validation is missing");
      const resumed = await WorkflowTool.call(confirmed, {
        ...scope,
        modelConfig: { provider: "custom", model: "fixture", apiKey: "rotated-fixture" },
      });
      expect(resumed.error).toBeUndefined();
      expect(resumed.content).toContain("Result: checked the write");
      expect(resumed.content).toContain("caller-confirmed");
      const runWorker = vi.fn(fakeAgent);
      const changed = await runWorkflow(
        undefined,
        { ...scope, modelConfig: { provider: "custom", model: "different", apiKey: "unused" } },
        { ...input, agentRunner: runWorker },
      );
      expect(changed.logs.join("\n")).toContain("model settings differ");
      expect(runWorker).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("bounds a step worker without aborting the parent and preserves unconfirmed recovery", async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-budget-"));
    const parent = new AbortController();
    const progress: SubAgentProgress[] = [];
    const effects: string[] = [];
    let reconcileRetry = false;
    const context: ToolContext = {
      ...ctx,
      workspaceRoot,
      sessionId: "wf-budget",
      abortSignal: parent.signal,
      onSubAgentProgress: (event) => progress.push(event),
    };
    const script = plan([
      { agent: "confirm", label: "confirmed" },
      { agent: "hang", label: "unconfirmed" },
    ]);
    const agentRunner = async (
      prompt: string,
      workerContext: ToolContext,
      signal?: AbortSignal,
    ): Promise<string> => {
      if (prompt === "confirm") {
        effects.push("confirm");
        workerContext.onSubAgentProgress?.({
          subagentName: "inner-worker",
          phase: "tool_use",
          toolName: "read",
          input: { filePath: "fixture.ts" },
        });
        return "confirmed report";
      }
      effects.push(reconcileRetry ? "hang-retry" : "hang-started");
      if (reconcileRetry) return "recovered report";
      await new Promise<never>((_resolve, reject) => {
        const abort = () => reject(new Error("worker aborted"));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
      return "unreachable";
    };
    try {
      vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "200");
      vi.stubEnv("CCR_AGENT_PROGRESS_INTERVAL_MS", "10");
      vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 5000));
      const failed = await runWorkflow(script, context, {
        agentRunner,
        timeoutMs: 1000,
      });
      expect(failed.status).toBe("failed");
      expect(failed).toMatchObject({ budgetExhausted: true, budgetMs: 200 });
      expect(failed.logs.join("\n")).toContain("worker time budget exhausted");
      expect(failed.logs.join("\n")).not.toContain("workflow timed out after");
      expect(parent.signal.aborted).toBe(false);
      expect(effects).toEqual(["confirm", "hang-started"]);
      const snapshot = JSON.parse(
        fs.readFileSync(
          path.join(workspaceRoot, ".claude", "workflow-runs", `wf-budget-${failed.id}.json`),
          "utf8",
        ),
      );
      expect(Object.values(snapshot.unconfirmed)).toContain("steps[1]");
      expect(Object.keys(snapshot.cache)).toHaveLength(1);
      const targetProgress = progress.filter((event) => event.agentId === "steps[1]");
      expect(targetProgress[0]).toMatchObject({
        phase: "started",
        resumed: false,
        budgetMs: 200,
      });
      expect(targetProgress.some((event) => event.phase === "progress")).toBe(true);
      expect(targetProgress.at(-1)).toMatchObject({
        phase: "done",
        reason: "budget_exhausted",
        budgetExhausted: true,
      });
      expect(
        progress.some(
          (event) =>
            event.phase === "tool_use" &&
            event.agentId === "steps[0]" &&
            event.subagentName === "steps[0]" &&
            event.budgetMs === 200,
        ),
      ).toBe(true);

      const blocked = await runWorkflow(script, context, {
        agentRunner,
        resumeFromRunId: failed.id,
      });
      expect(blocked.status).toBe("failed");
      expect(blocked.logs.join("\n")).toContain("unconfirmed worker");
      expect(effects).toEqual(["confirm", "hang-started"]);

      reconcileRetry = true;
      vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "2000");
      vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 10000));
      const recovered = await runWorkflow(script, context, {
        agentRunner,
        resumeFromRunId: failed.id,
        retryUnconfirmed: true,
      });
      expect(recovered.status).toBe("completed");
      expect(recovered.logs.some((line) => line.startsWith("resumed:"))).toBe(true);
      expect(recovered.result).toContain("recovered report");
      expect(effects).toEqual(["confirm", "hang-started", "hang-retry"]);
      expect(
        progress.some(
          (event) =>
            event.phase === "done" &&
            event.agentId === "steps[1]" &&
            event.resumed === true &&
            event.reason === "end_turn",
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("scopes worker cleanup to each concurrent Workflow run", async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-concurrent-"));
    const parent = new AbortController();
    const progress: SubAgentProgress[] = [];
    let releaseA = () => {};
    const release = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markAStarted!: () => void;
    const aStarted = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });
    let running: Promise<unknown> | undefined;
    vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "2000");
    vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() + 10000));
    const context: ToolContext = {
      ...ctx,
      workspaceRoot,
      sessionId: "wf-concurrent",
      abortSignal: parent.signal,
      onSubAgentProgress: (event) => progress.push(event),
    };
    const agentRunner = async (prompt: string): Promise<string> => {
      if (prompt === "A") {
        markAStarted();
        await release;
        return "A report";
      }
      return "B report";
    };
    try {
      running = runWorkflow(plan([{ agent: "A" }]), context, {
        agentRunner,
        timeoutMs: 5000,
      });
      await aStarted;
      const b = await runWorkflow(plan([{ agent: "B" }]), context, {
        agentRunner,
        timeoutMs: 5000,
      });
      expect(b.status).toBe("completed");
      expect(__workerLifecycle.active).toBe(1);
      expect(progress.filter((event) => event.phase === "done")).toHaveLength(1);
      expect(progress.some((event) => event.phase === "done" && event.reason === "aborted")).toBe(
        false,
      );
      expect(parent.signal.aborted).toBe(false);

      releaseA();
      const a = await running;
      expect(a).toMatchObject({ status: "completed", result: "A report" });
      expect(progress.at(-1)).toMatchObject({ phase: "done", reason: "end_turn" });
      expect(__workerLifecycle.active).toBe(0);
    } finally {
      releaseA();
      if (running) await running;
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it.each([
    "active",
    "zero",
  ])("propagates %s worker budget failure through a pipeline", async (mode) => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-pipeline-"));
    const parent = new AbortController();
    const progress: SubAgentProgress[] = [];
    const effects: string[] = [];
    vi.stubEnv("CCR_AGENT_INVOCATION_TIMEOUT_MS", "200");
    vi.stubEnv(
      "CCR_QUERY_DEADLINE_MS",
      String(mode === "active" ? Date.now() + 5000 : Date.now() - 1),
    );
    try {
      const record = await runWorkflow(
        plan([{ pipeline: { items: ["item"], stages: ["review {input}"] } }]),
        {
          ...ctx,
          workspaceRoot,
          sessionId: `wf-pipeline-${mode}`,
          abortSignal: parent.signal,
          onSubAgentProgress: (event) => progress.push(event),
        },
        {
          agentRunner: async (_prompt, _context, signal) => {
            effects.push("started");
            await new Promise<never>((_resolve, reject) => {
              const abort = () => reject(new Error("worker aborted"));
              if (signal?.aborted) abort();
              else signal?.addEventListener("abort", abort, { once: true });
            });
            return "unreachable";
          },
          timeoutMs: 1000,
        },
      );
      expect(record.status).toBe("failed");
      expect(record.result).toBeUndefined();
      expect(record).toMatchObject({
        budgetExhausted: true,
        budgetMs: mode === "active" ? 200 : 0,
      });
      expect(record.logs.join("\n")).toContain(
        mode === "active" ? "worker time budget exhausted" : "no invocation budget remaining",
      );
      expect(parent.signal.aborted).toBe(false);
      expect(effects).toHaveLength(mode === "active" ? 1 : 0);
      expect(__workerLifecycle.active).toBe(0);
      if (mode === "active") {
        const snapshot = JSON.parse(
          fs.readFileSync(
            path.join(
              workspaceRoot,
              ".claude",
              "workflow-runs",
              `wf-pipeline-active-${record.id}.json`,
            ),
            "utf8",
          ),
        );
        expect(Object.keys(snapshot.unconfirmed)).toHaveLength(1);
        expect(progress.at(-1)).toMatchObject({ phase: "done", reason: "budget_exhausted" });
      } else {
        expect(fs.existsSync(path.join(workspaceRoot, ".claude", "workflow-runs"))).toBe(false);
        expect(progress).toEqual([]);
      }
    } finally {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("reports zero Workflow worker budget without starting a worker", async () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workflow-zero-"));
    const parent = new AbortController();
    const progress: SubAgentProgress[] = [];
    vi.stubEnv("CCR_QUERY_DEADLINE_MS", String(Date.now() - 1));
    try {
      const result = await WorkflowTool.call(
        { plan: plan([{ agent: "must not run" }]) },
        {
          ...ctx,
          workspaceRoot,
          sessionId: "wf-zero",
          modelConfig: { provider: "custom", model: "fixture", apiKey: "fixture-unused" },
          abortSignal: parent.signal,
          onSubAgentProgress: (event) => progress.push(event),
        },
      );
      expect(result.error).toBe("Workflow failed");
      expect(result.content).toContain("no invocation budget remaining");
      expect(result.content).not.toContain("unconfirmed worker:");
      expect(result.metadata).toMatchObject({
        incomplete: true,
        timedOut: true,
        budgetExhausted: true,
        budgetMs: 0,
      });
      expect(parent.signal.aborted).toBe(false);
      expect(progress).toEqual([]);
      expect(fs.existsSync(path.join(workspaceRoot, ".claude", "workflow-runs"))).toBe(false);
    } finally {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("never exceeds the worker concurrency cap", async () => {
    // Regression for the semaphore race: release() used to hand a slot to a
    // waiter AND let a newcomer take it too, overshooting the cap. The
    // semaphore lives inside runWorkerAgent (agentRunner injection bypasses
    // it), so exercise the slot primitives directly.
    const { acquire, release, max } = __workerSlots;
    let active = 0;
    let maxActive = 0;
    const worker = async (): Promise<void> => {
      await acquire();
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      release();
    };
    await Promise.all(Array.from({ length: 12 }, () => worker()));
    expect(maxActive).toBeLessThanOrEqual(max);
    expect(maxActive).toBeGreaterThan(1); // sanity: work actually overlapped
    expect(__workerSlots.active).toBe(0);
  });

  it("removes an aborted waiter from the worker queue", async () => {
    const { acquire, release, max } = __workerSlots;
    await Promise.all(Array.from({ length: max }, () => acquire()));
    const controller = new AbortController();
    const waiting = acquire(controller.signal);
    controller.abort();
    await expect(waiting).rejects.toThrow(/aborted/i);
    for (let i = 0; i < max; i++) release();
    await acquire();
    release();
  });
});

describe("parseWorkflowPlan validation", () => {
  const bad = (json: string, pattern: RegExp): void => {
    expect(() => parseWorkflowPlan(json)).toThrow(pattern);
  };

  it("rejects a non-string plan", () => {
    expect(() => parseWorkflowPlan({ steps: [] })).toThrow(/must be a JSON string/);
  });

  it("rejects a missing or empty steps array", () => {
    bad("{}", /requires a "steps" array/);
    bad('{"steps":[]}', /must not be empty/);
  });

  it("rejects a step with zero or multiple kind keys", () => {
    bad('{"steps":[{"agent":"a","log":"b"}]}', /exactly one kind key/);
    bad('{"steps":[{}]}', /exactly one kind key/);
  });

  it("allows `label` only on an agent step", () => {
    // `label` is the one permitted modifier; on any other kind it is
    // ambiguous input rather than something to silently ignore.
    expect(parseWorkflowPlan('{"steps":[{"agent":"a","label":"L"}]}').steps).toEqual([
      { agent: "a", label: "L" },
    ]);
    bad('{"steps":[{"log":"x","label":"L"}]}', /only valid on an agent step/);
  });

  it("rejects an unknown step kind", () => {
    bad('{"steps":[{"exec":"rm -rf /"}]}', /unknown step kind "exec"/);
  });

  it("rejects an empty or oversized prompt", () => {
    bad('{"steps":[{"agent":"   "}]}', /must not be empty/);
    bad(`{"steps":[{"agent":"${"x".repeat(9000)}"}]}`, /over the 8000 limit/);
  });

  it("rejects malformed synthesize indexes", () => {
    bad('{"steps":[{"synthesize":{"from":[],"prompt":"p"}}]}', /non-empty array/);
    bad('{"steps":[{"synthesize":{"from":["0"],"prompt":"p"}}]}', /non-negative integers/);
    bad('{"steps":[{"synthesize":{"from":[-1],"prompt":"p"}}]}', /non-negative integers/);
  });

  it("rejects nesting deeper than the depth limit", () => {
    // Build {"parallel":[{"parallel":[...{"agent":"x"}...]}]} 10 levels deep.
    let node: unknown = { agent: "x" };
    for (let i = 0; i < 10; i++) node = { parallel: [node] };
    expect(() => parseWorkflowPlan(JSON.stringify({ steps: [node] }))).toThrow(/nesting deeper/);
  });

  it("rejects a plan with too many steps", () => {
    const steps = Array.from({ length: 100 }, () => ({ agent: "x" }));
    expect(() => parseWorkflowPlan(JSON.stringify({ steps }))).toThrow(/more than 64 steps/);
  });

  it("accepts a well-formed plan", () => {
    const parsed = parseWorkflowPlan(
      plan([
        { phase: "survey" },
        { parallel: [{ agent: "a" }, { pipeline: { items: ["x"], stages: ["do {input}"] } }] },
        { synthesize: { from: [0, 1], prompt: "combine" } },
      ]),
    );
    expect(parsed.steps).toHaveLength(3);
  });
});

describe("DSL escape resistance", () => {
  /**
   * The regression this whole refactor exists for. Under the old vm sandbox
   * each of these reached the real `process`; the interpreter has no code
   * evaluation path at all, so they must fail as DATA errors.
   */
  it("cannot execute JavaScript in a prompt", async () => {
    const escapePayload = `this.constructor.constructor("return process.env")()`;
    const record = await runWorkflow(plan([{ agent: escapePayload }]), ctx, {
      // If anything tried to evaluate, this runner would be reached with the
      // real environment. It only ever receives the literal prompt string.
      agentRunner: async (prompt) => `saw:${prompt}`,
      timeoutMs: 2000,
    });
    expect(record.status).toBe("completed");
    // The payload stayed an inert string; it was never evaluated.
    expect(record.result).toContain(escapePayload);
    expect(record.result).not.toContain("PATH");
  });

  it("rejects a non-string label rather than stringifying it", () => {
    // A malformed modifier must fail loudly; coercing it would hide the
    // model's mistake and hand the host an "[object Object]".
    expect(() => parseWorkflowPlan('{"steps":[{"agent":"x","label":{}}]}')).toThrow(
      /label must be a string/,
    );
  });

  it("does not execute step objects that are not plain data", async () => {
    // Prototype-pollution style key must not become a step kind.
    expect(() => parseWorkflowPlan('{"steps":[{"__proto__":{"agent":"x"}}]}')).toThrow(
      WorkflowDslError,
    );
  });

  it("collectText flattens nested results without invoking anything", () => {
    expect(collectText(["a", ["b", null], "c"])).toBe("a\n\n---\n\nb\n\n---\n\nc");
    expect(collectText(null)).toBe("");
  });
});

describe("runWorkflowPlan abort handling", () => {
  it("rejects cancellation between pipeline stages instead of returning an aborted marker", async () => {
    const controller = new AbortController();
    const started: string[] = [];
    const parsed = parseWorkflowPlan(
      plan([{ pipeline: { items: ["item"], stages: ["first {input}", "second {input}"] } }]),
    );
    await expect(
      runWorkflowPlan(parsed, {
        agent: async (prompt) => {
          started.push(prompt);
          controller.abort();
          return "partial report";
        },
        log: () => {},
        signal: controller.signal,
      }),
    ).rejects.toThrow(/aborted/);
    expect(started).toEqual(["first item"]);
  });

  it("stops before starting the next step once aborted", async () => {
    const controller = new AbortController();
    const started: string[] = [];
    const parsed = parseWorkflowPlan(plan([{ agent: "first" }, { agent: "second" }]));
    await expect(
      runWorkflowPlan(parsed, {
        agent: async (prompt) => {
          started.push(prompt);
          controller.abort();
          return "ok";
        },
        log: () => {},
        signal: controller.signal,
      }),
    ).rejects.toThrow(/aborted/);
    expect(started).toEqual(["first"]);
  });
});
