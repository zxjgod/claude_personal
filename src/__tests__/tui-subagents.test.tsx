import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { beforeEach, expect, it, vi } from "vitest";
import { createRun, saveRun } from "../subagent-store.js";
import { clearJobs, createJob, settleJob } from "../tools/job-store.js";
import { resetNotifications } from "../tools/notifications.js";
import { App } from "../tui/App.js";
import { FullScreenApp } from "../tui/FullScreenApp.js";
import { setLanguage } from "../tui/i18n.js";
import { TuiStore } from "../tui/store.js";
import { inlineSubagentRows, SUBAGENT_HINT_MS } from "../tui/subagent-state.js";
import { visualWidth } from "../tui/terminal-width.js";
import type { SubAgentProgress, TodoDisplayItem } from "../types.js";

const session = "tui-subagents";

beforeEach(() => setLanguage("en"));

it.each([App, FullScreenApp])("Alt+A loads the current session's saved activity", async (View) => {
  const root = mkdtempSync(join(tmpdir(), "tui-subagent-history-"));
  const store = new TuiStore("model");
  const view = render(<View store={store} commands={[]} onSubmit={() => {}} />);
  try {
    const resumed = createRun(root, session, "general", "Resumed review", "Review");
    resumed.status = "completed";
    resumed.createdAt = "2026-01-01T00:00:00.000Z";
    resumed.invocationStartedAt = new Date(Date.now() - 5000).toISOString();
    saveRun(root, resumed);
    const older = createRun(root, session, "general", "Legacy review", "Review");
    older.status = "completed";
    saveRun(root, older);
    const other = createRun(root, "other-session", "general", "Other session", "Review");
    other.status = "completed";
    saveRun(root, other);

    store.setSubagentSession(session, root);
    expect(store.getSnapshot().subagents).toHaveLength(0);
    view.stdin.write("\x1ba");
    await vi.waitFor(() => {
      expect(view.lastFrame()).toContain("Resumed review");
      expect(view.lastFrame()).toContain("Legacy review");
    });
    const rows = store.getSnapshot().subagents;
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === resumed.agentId)?.startedAt).toBe(
      Date.parse(resumed.invocationStartedAt),
    );
    expect(rows.find((row) => row.id === older.agentId)?.startedAt).toBe(
      Date.parse(older.createdAt),
    );
  } finally {
    view.unmount();
    view.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([
  App,
  FullScreenApp,
])("shows nested activity, opens details, and stops the selected agent", async (View) => {
  const store = new TuiStore("model");
  const stopParent = vi.fn();
  const stopChild = vi.fn();
  const parent = {
    agentId: "parent",
    subagentName: "general",
    name: "Coordinator",
    description: "检查项目设置",
    stop: stopParent,
  };
  const child = {
    agentId: "child",
    parentAgentId: "parent",
    subagentName: "Explore",
    name: "Scout",
    description: "Inspect config",
    stop: stopChild,
  };
  const emit = (event: SubAgentProgress) => store.reportSubagent(session, event);
  const updateTodos = (todos: TodoDisplayItem[]) =>
    emit({
      ...parent,
      phase: "tool_results",
      results: [
        { toolName: "TodoWrite", formatted: "", result: { content: "", metadata: { todos } } },
      ],
    });
  store.setSubagentSession(session);
  store.setBusy(true);
  store.startTool("Agent", "Duplicate launch label");
  store.startTool("Task", "Duplicate legacy label");
  emit({ ...parent, phase: "starting" });
  emit({ ...parent, phase: "started" });
  emit({ ...child, phase: "starting" });
  emit({ ...child, phase: "started" });
  emit({
    ...child,
    phase: "progress",
    tokens: 135,
    usage: {
      calls: 3,
      unreported: 1,
      input: 120,
      output: 15,
      cacheRead: 50,
      cacheWrite: 4,
      repeatedReads: [{ path: "worker-config.ts", count: 3 }],
      summaries: 1,
    },
  });
  emit({ ...child, phase: "tool_use", toolName: "Read", input: { filePath: "worker-config.ts" } });
  emit({ ...parent, phase: "progress", tokens: 1250 });
  for (let i = 1; i <= 4; i++) {
    emit({
      phase: "started",
      subagentName: "general-purpose",
      agentId: `peer-${i}`,
      description: `Review module ${i}`,
    });
  }
  const view = render(<View store={store} commands={[]} onSubmit={() => {}} />);
  try {
    await vi.waitFor(() => {
      const frame = view.lastFrame() ?? "";
      expect(frame).toContain("● main");
      expect(frame).toMatch(/general-purpose \(\+1\) +检查项目设置 +\d+s · 1\.3k total tokens/);
      const workerRows = frame.split("\n").filter((line) => line.includes("○ general-purpose"));
      expect(workerRows).toHaveLength(5);
      const first = workerRows.find((line) => line.includes("检查项目设置")) ?? "";
      const peer = workerRows.find((line) => line.includes("Review module 4")) ?? "";
      expect(visualWidth(first.slice(0, first.indexOf("检查项目设置")))).toBe(
        visualWidth(peer.slice(0, peer.indexOf("Review module 4"))),
      );
      expect(visualWidth(first)).toBe(visualWidth(peer));
    });
    view.stdin.write("next prompt");
    await vi.waitFor(() => {
      const frame = view.lastFrame() ?? "";
      expect(frame).toContain("> next prompt");
      expect(frame.indexOf("esc to interrupt")).toBeGreaterThan(frame.indexOf("> next prompt"));
      expect(frame.indexOf("● main")).toBeGreaterThan(frame.indexOf("esc to interrupt"));
      expect(frame.indexOf("general-purpose")).toBeGreaterThan(frame.indexOf("● main"));
      expect(frame).not.toMatch(
        /Delegating|Duplicate launch label|Duplicate legacy label|worker-config\.ts/,
      );
    });
    updateTodos([
      { content: "Open the config", status: "in_progress" },
      { content: "Record the config defaults", status: "pending" },
    ]);
    await vi.waitFor(() => {
      expect(view.lastFrame()).toContain("Record the config defaults");
      expect(view.lastFrame()).not.toMatch(/Open the config|检查项目设置/);
    });
    updateTodos([{ content: "Record the config defaults", status: "in_progress" }]);
    emit({
      ...child,
      phase: "tool_use",
      toolName: "Read",
      input: { filePath: "worker-config.ts" },
    });
    await vi.waitFor(() => {
      expect(view.lastFrame()).toContain("Record the config defaults");
      expect(view.lastFrame()).not.toContain("worker-config.ts");
    });
    updateTodos([{ content: "Record the config defaults", status: "completed" }]);
    await vi.waitFor(() => expect(view.lastFrame()).not.toContain("Record the config defaults"));
    expect(store.getSnapshot().transcript).toEqual([]);

    view.stdin.write("\x1ba");
    await vi.waitFor(() => expect(store.getSnapshot().overlay?.kind).toBe("subagentPanel"));
    view.stdin.write("\x1b[B\r");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Agent ID child"));
    expect(view.lastFrame()).toContain("Model calls this run: 3");
    expect(view.lastFrame()).toContain("Reported tokens: 120 input · 15 output");
    expect(view.lastFrame()).toContain("Included in input: 50 cache read · 4 cache write");
    expect(view.lastFrame()).toContain("Calls without usage data: 1");
    expect(view.lastFrame()).toContain("Uncached input: 66");
    expect(view.lastFrame()).toContain("worker-config.ts ×3");
    view.stdin.write("x");
    await vi.waitFor(() => expect(stopChild).toHaveBeenCalledTimes(1));
    expect(stopParent).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Scout · stopping"));
    emit({ ...child, phase: "done", reason: "aborted", report: "Read was interrupted" });
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Read was interrupted"));
    view.stdin.write("\x1b");
    await vi.waitFor(() => expect(view.lastFrame()).not.toContain("Agent ID child"));
    view.stdin.write("\x1b");
    await vi.waitFor(() => expect(store.getSnapshot().overlay).toBeNull());
    expect(store.getSnapshot().subagents.find(({ id }) => id === "parent")?.status).toBe("running");

    Object.defineProperty(view.stdout, "columns", { configurable: true, value: 42 });
    view.stdout.emit("resize");
    await vi.waitFor(() => {
      const frame = view.lastFrame() ?? "";
      const workerRows = frame.split("\n").filter((line) => line.includes("○ general-purpose"));
      expect(workerRows).toHaveLength(5);
      expect(workerRows.every((line) => visualWidth(line) <= 42)).toBe(true);
      expect(frame).not.toContain("1.3k total tokens");
    });
  } finally {
    view.unmount();
    view.cleanup();
  }
});

it("uses background settlement for the final status and keeps sessions isolated", async () => {
  const store = new TuiStore("model");
  const job = createJob(session, { kind: "agent", agentId: "reviewer", command: "Review" });
  const event = { agentId: "reviewer", jobId: job.id, subagentName: "review", stop: vi.fn() };
  try {
    store.setSubagentSession(session);
    store.reportSubagent(session, { ...event, phase: "starting" });
    store.reportSubagent(session, { ...event, phase: "started" });
    store.reportSubagent(session, { ...event, phase: "done", reason: "end_turn" });
    expect(store.getSnapshot().subagents[0]?.status).toBe("running");
    store.setSubagentSession("another-session");
    job.stderr = "Connection failed while finishing";
    settleJob(job, "error", null);
    await job.settled;
    expect(store.getSnapshot().subagents).toEqual([]);
    store.setSubagentSession(session);
    const row = store.getSnapshot().subagents[0];
    expect(row).toMatchObject({ status: "failed", report: job.stderr });
    expect(inlineSubagentRows(row ? [row] : [], Date.now())).toHaveLength(1);
    expect(inlineSubagentRows(row ? [row] : [], Date.now() + SUBAGENT_HINT_MS)).toHaveLength(0);
    store.stopOrDismissSubagent("reviewer");
    expect(store.getSnapshot().subagents[0]?.dismissed).toBe(true);
  } finally {
    if (job.status === "running") settleJob(job, "killed", null);
    resetNotifications(session);
    clearJobs(session);
  }
});

it("prioritizes an approval over the activity panel", async () => {
  const store = new TuiStore("model");
  store.setSubagentSession(session);
  const event = { agentId: "reviewer", subagentName: "review" };
  store.reportSubagent(session, { ...event, phase: "started" });
  const panel = store.openSubagentPanel();
  store.subagentApproval(session, "reviewer", 1);
  const approval = store.askPermission("Reviewer requests Edit");
  await panel;
  expect(store.getSnapshot().subagents[0]?.approvals).toBe(1);
  const overlay = store.getSnapshot().overlay;
  if (overlay?.kind !== "permission") throw new Error("Expected the approval prompt");
  overlay.resolve("no");
  await expect(approval).resolves.toBe("no");
  store.subagentApproval(session, "reviewer", -1);
  expect(store.getSnapshot().subagents[0]?.approvals).toBe(0);
});
