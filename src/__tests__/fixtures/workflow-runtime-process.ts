import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { listWorkflows, runWorkflow } from "../../workflow.js";

const [mode, root, sessionId = "owner", runId, args = "original"] = process.argv.slice(2);
const emit = (value: unknown) => console.log(JSON.stringify(value));

if (mode === "workflow-list") {
  emit(listWorkflows({ workspaceRoot: root, sessionId }));
} else if (mode === "workflow-duplicate-crash" || mode === "workflow-duplicate-resume") {
  const hold = mode === "workflow-duplicate-crash";
  if (hold) setInterval(() => {}, 1000);
  const plan = JSON.stringify({
    steps: [{ pipeline: { items: ["left", "right"], stages: ["prepare {input}", "inspect"] } }],
  });
  const workflowDir = path.join(root, ".claude", "workflow-runs");
  let workerLocation: string | undefined;
  const result = await runWorkflow(
    hold ? plan : undefined,
    {
      workspaceRoot: root,
      sessionId,
      permissionMode: "default",
      onSubAgentProgress(progress) {
        if (progress.phase === "started") workerLocation = progress.agentId;
        if (
          hold &&
          progress.phase === "done" &&
          progress.reason === "end_turn" &&
          progress.agentId === "steps[0].pipeline[1].stages[1]"
        ) {
          const snapshot = fs.readdirSync(workflowDir).find((entry) => entry.endsWith(".json"));
          emit({ ready: true, runId: snapshot?.slice(sessionId.length + 1, -5) });
        }
      },
    },
    {
      ...(!hold && { resumeFromRunId: runId, reconcileUnconfirmed: JSON.parse(args) }),
      agentRunner: async (prompt) => {
        const side = workerLocation === "steps[0].pipeline[0].stages[1]" ? "left" : "right";
        const effect = prompt === "inspect" ? `${prompt} ${side}` : prompt;
        fs.appendFileSync(path.join(root, "calls.txt"), `${effect}\n`);
        if (hold && prompt === "prepare left") await new Promise(() => {});
        return `report:${effect}`;
      },
    },
  );
  emit({ status: result.status, result: result.result, logs: result.logs });
} else if (
  [
    "workflow-seed",
    "workflow-crash",
    "workflow-crash-before-report-rename",
    "workflow-crash-before-completion-rename",
    "workflow-resume",
    "workflow-resume-saved",
    "workflow-retry",
    "workflow-reconcile",
    "workflow-reconcile-saved",
    "workflow-hold-retry",
  ].includes(mode)
) {
  const revised = args === "revised-plan";
  const first = revised ? "revised first" : "first";
  const plan = JSON.stringify({ steps: [{ agent: first }, { agent: "second" }] });
  const useSavedPlan = mode.endsWith("-saved");
  const reconcile = mode === "workflow-reconcile" || mode === "workflow-reconcile-saved";
  const hold = ["workflow-seed", "workflow-crash", "workflow-hold-retry"].includes(mode);
  if (hold) setInterval(() => {}, 1000);
  if (
    mode === "workflow-crash-before-report-rename" ||
    mode === "workflow-crash-before-completion-rename"
  ) {
    const stage = mode === "workflow-crash-before-report-rename" ? "running" : "completed";
    const workflowDir = path.join(root, ".claude", "workflow-runs");
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (path.dirname(String(to)) === workflowDir) {
        const snapshot = JSON.parse(fs.readFileSync(from, "utf8"));
        if (snapshot.status === stage && Object.values(snapshot.cache).includes("report:second")) {
          fs.writeSync(
            process.stdout.fd,
            `${JSON.stringify({ ready: true, runId: snapshot.id })}\n`,
          );
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
      }
      rename(from, to);
    };
    syncBuiltinESMExports();
  }
  const result = await runWorkflow(
    useSavedPlan ? undefined : plan,
    { workspaceRoot: root, sessionId, permissionMode: "default" },
    {
      args: useSavedPlan ? undefined : revised || reconcile ? "original" : args,
      resumeFromRunId: runId || undefined,
      ...(["workflow-retry", "workflow-hold-retry"].includes(mode) && { retryUnconfirmed: true }),
      ...(reconcile && { reconcileUnconfirmed: JSON.parse(args) }),
      agentRunner: async (prompt) => {
        if (hold && prompt === (revised ? first : "second")) {
          if (mode !== "workflow-seed")
            fs.appendFileSync(path.join(root, "calls.txt"), `${prompt}\n`);
          const file = fs
            .readdirSync(path.join(root, ".claude", "workflow-runs"))
            .find((entry) => entry.endsWith(".json") && entry !== `${sessionId}-${runId}.json`);
          emit({ ready: true, runId: file?.slice(sessionId.length + 1, -5) });
          await new Promise(() => {});
        }
        fs.appendFileSync(path.join(root, "calls.txt"), `${prompt}\n`);
        return `report:${prompt}`;
      },
    },
  );
  emit({
    id: result.id,
    status: result.status,
    result: result.result,
    logs: result.logs,
    checkpointId: result.checkpointId,
    unconfirmedWorkers: result.unconfirmedWorkers,
  });
} else {
  throw new Error(`Unknown fixture mode: ${mode}`);
}
