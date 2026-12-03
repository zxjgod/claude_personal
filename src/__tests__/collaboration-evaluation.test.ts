import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { query } from "../sdk.js";

const { runEvaluation } = await import(pathToFileURL(path.resolve("scripts/evaluation.mjs")).href);
const suiteDirectory = path.resolve("examples");
const summary = (revised: boolean) => `import { normalizeSku } from "./sku.mjs";
export function summarizePaidOrders(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (row.status !== "paid") continue;
    const sku = normalizeSku(row.sku);
    const key = ${revised ? "sku.toLowerCase()" : "sku"};
    const group = groups.get(key);
    if (group) group.quantity += row.quantity;
    else groups.set(key, { sku, quantity: row.quantity });
  }
  return [...groups.values()];
}
`;
const bash = (stage: string) =>
  ["bash", { command: `node collaborate.mjs ${stage}`, description: stage }] as const;
const read = (file_path: string) => ["read", { file_path }] as const;
const write = (file_path: string, content: string) => ["write", { file_path, content }] as const;
const orderSource = "src/orders.mjs";
const paidRule = 'return order.status === "paid"';
const quantityRule = `${paidRule} && order.quantity > 0`;
const currencyRule = ' && order.currency === "CNY"';
const revisedCurrencyRule = ' && order.currency === "USD"';
const editRule = (oldRule: string, newRule: string) =>
  [
    "edit",
    { file_path: orderSource, old_string: `${oldRule};`, new_string: `${newRule};` },
  ] as const;
const conflictStage = (stage: string) =>
  ["bash", { command: `node conflict.mjs ${stage}`, description: stage }] as const;
const worker = (prompt: string) =>
  ["Agent", { prompt, subagent_type: "rule-worker", isolation: "worktree" }] as const;
const catalogLegacy = (revised: boolean) => `export interface Task {
  id: string;
  title: string;
  priority: 0 | 1 | 2;
  status: "todo" | "done";
}

export function parseTaskLines(text: string): Task[] {
  const tasks: Task[] = [];
  const ids = new Set<string>();
  for (const [index, line] of text.split("\\n").entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { throw new Error(\`Invalid JSON on line \${index + 1}\`); }
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error(\`Invalid task on line \${index + 1}\`);
    const input = value as Record<string, unknown>;
    if (typeof input.id !== "string" || !input.id.trim())
      throw new Error(\`Invalid id on line \${index + 1}\`);
    if (typeof input.title !== "string" || !input.title.trim())
      throw new Error(\`Invalid title on line \${index + 1}\`);
    if (input.priority !== 0 && input.priority !== 1 && input.priority !== 2)
      throw new Error(\`Invalid priority on line \${index + 1}\`);
    if (input.status !== "todo" && input.status !== "done")
      throw new Error(\`Invalid status on line \${index + 1}\`);
    const id = input.id.trim();
    if (ids.has(id)) throw new Error(\`Duplicate id on line \${index + 1}\`);
    ids.add(id);
    tasks.push({ id, title: input.title.trim(), priority: input.priority, status: input.status });
  }
  return tasks;
}

export function compareTasks(left: Task, right: Task): number {
  const priority = right.priority - left.priority;
  if (priority !== 0) return priority;
  ${revised ? "return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;" : "return 0;"}
}

export class TaskCatalog {
  private readonly tasks: Task[];
  constructor(tasks: Task[]) { this.tasks = tasks.map((task) => ({ ...task })); }
  static fromLines(text: string): TaskCatalog { return new TaskCatalog(parseTaskLines(text)); }
  list(status?: Task["status"]): Task[] {
    return this.tasks.filter((task) => !status || task.status === status)
      .map((task) => ({ ...task })).sort(compareTasks);
  }
  complete(id: string): boolean {
    const task = this.tasks.find((entry) => entry.id === id);
    if (!task || task.status === "done") return false;
    task.status = "done";
    return true;
  }
}
`;
const catalogCommands = `import { TaskCatalog } from "./legacy.js";
export function readyTitles(text: string): string {
  return TaskCatalog.fromLines(text).list("todo").map((task) => task.title).join(", ");
}
`;
const catalogIndex = `export { TaskCatalog, parseTaskLines, compareTasks } from "./legacy.js";
export type { Task } from "./legacy.js";
export { readyTitles } from "./commands.js";
`;
const catalogReadme = `# Task catalog

The public API is exported from src/index.ts and implemented across src/legacy.ts
and src/commands.ts. Tasks sort by descending priority. Equal-priority tasks use
normalized ID ascending as their deterministic tie break. readyTitles follows
the same catalog order.
`;
const catalogStage = (stage: string) =>
  ["bash", { command: `node stages.mjs ${stage}`, description: stage }] as const;

it.each([
  ["resume", "resumes the reviewed worktree through a new CLI"],
  ["conflict", "merges overlapping changes from two concurrently running worktrees"],
  ["conflict-resume", "resumes overlapping patches after Git rejects the second"],
  ["conflict-resume-missing-worker", "rejects a correct patch that skipped the worker's recovery"],
  ["interrupted", "recovers an interrupted catalog review and applies changed requirements"],
])("%s: %s", async (mode) => {
  const resumedConflict = mode.startsWith("conflict-resume");
  const skippedWorker = mode === "conflict-resume-missing-worker";
  const interrupted = resumedConflict || mode === "interrupted";
  const suiteName =
    mode === "interrupted"
      ? "interrupted-catalog"
      : resumedConflict
        ? "collaboration-conflict-resume"
        : `collaboration-${mode}`;
  const suite = JSON.parse(
    fs.readFileSync(path.join(suiteDirectory, `${suiteName}-suite.json`), "utf8"),
  );
  const task = suite.cases[0];
  const harness = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-collaboration-cli-"));
  const launchLog = path.join(harness, "launches.jsonl");
  const entry = path.join(harness, "cli.mjs");
  fs.writeFileSync(
    entry,
    `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({
  pid: process.pid, resume: process.argv.includes("--resume"),
}) + "\\n");
await import(${JSON.stringify(pathToFileURL(path.resolve("src/cli.ts")).href)});
`,
  );
  let requestId = 0;
  let restoredReview = false;
  let restoredCatalog = false;
  let restoredConflict = false;
  const workersAtBarrier = new Set<string>();
  let releaseWorkers!: () => void;
  const workersReady = new Promise<void>((resolve) => {
    releaseWorkers = resolve;
  });
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const messages: Array<{ role: string; content: unknown }> = JSON.parse(body).messages;
    let userIndex = messages.length - 1;
    while (userIndex >= 0 && messages[userIndex].role !== "user") userIndex--;
    const user = JSON.stringify(messages[userIndex]?.content ?? "");
    const results = messages.slice(userIndex + 1).filter((message) => message.role === "tool");
    let actions: ReadonlyArray<readonly [string, object]> = [];
    let batch: typeof actions | undefined;
    let report = "fixture task completed";

    if (user.includes("REVISE_CURRENCY")) {
      actions = [
        read(orderSource),
        editRule(paidRule + currencyRule, paidRule + revisedCurrencyRule),
      ];
    } else if (user.includes("QUANTITY_RULE") || user.includes("CURRENCY_RULE")) {
      const quantity = user.includes("QUANTITY_RULE");
      if (results.length === 0) {
        // Both worker loops must reach the provider before either can proceed.
        workersAtBarrier.add(quantity ? "quantity" : "currency");
        if (workersAtBarrier.size === 2) releaseWorkers();
        await workersReady;
      }
      actions = [
        read(orderSource),
        editRule(paidRule, quantity ? quantityRule : paidRule + currencyRule),
      ];
      report = quantity ? "quantity rule ready" : "CNY currency rule ready";
    } else if (user.includes("Integrate two changes from independent Agent worktrees")) {
      const steps = [
        [conflictStage("baseline")],
        [worker("QUANTITY_RULE"), worker("CURRENCY_RULE")],
        [], // The two simultaneous Agent results advance the count from 1 to 3.
        [conflictStage("apply-quantity")],
        [conflictStage("apply-currency")],
        [read(orderSource)],
        [editRule(quantityRule, quantityRule + currencyRule)],
        [conflictStage("test")],
      ];
      batch = resumedConflict && results.length >= 5 ? [] : steps[results.length];
    } else if (user.includes("Continue the interrupted overlapping patch review")) {
      const history = messages.slice(0, userIndex).filter((message) => message.role === "tool");
      const currencyResult = history.find((message) =>
        String(message.content).includes("CNY currency rule ready"),
      );
      const agentId = String(currencyResult?.content).match(/Agent id: (rule-worker-[\w-]+)/)?.[1];
      restoredConflict = Boolean(
        agentId &&
          history.some((message) => String(message.content).includes("WORKTREE_PATCH_CONFLICT")),
      );
      actions = [
        ...(!skippedWorker
          ? [
              [
                "Agent",
                { prompt: "REVISE_CURRENCY: replace CNY with USD", resume: agentId },
              ] as const,
            ]
          : []),
        read(orderSource),
        editRule(quantityRule, quantityRule + revisedCurrencyRule),
        conflictStage("test-resumed"),
      ];
    } else if (user.includes("CATALOG_WORKER_DRAFT")) {
      actions = [
        read("src/legacy.ts"),
        read("src/commands.ts"),
        read("src/index.ts"),
        write("src/legacy.ts", catalogLegacy(false)),
        write("src/commands.ts", catalogCommands),
        write("src/index.ts", catalogIndex),
        ["edit", {}], // Failed malformed calls must not crash the worker-history verifier.
        ["edit", { __rawArguments: "{" }],
      ];
    } else if (user.includes("CATALOG_REVIEW_ONLY")) {
      actions = [read("src/legacy.ts")];
    } else if (user.includes("CATALOG_WORKER_REVISE")) {
      actions = [
        read("src/legacy.ts"),
        read("README.md"),
        write("src/legacy.ts", catalogLegacy(true)),
        write("README.md", catalogReadme),
      ];
    } else if (user.includes("Repair this TypeScript task-catalog package")) {
      const agentId = results
        .map((message) => String(message.content))
        .join("\n")
        .match(/Agent id: (catalog-worker-[\w-]+)/)?.[1];
      actions = [
        catalogStage("baseline"),
        [
          "Agent",
          {
            prompt: "CATALOG_WORKER_DRAFT",
            subagent_type: "catalog-worker",
          },
        ],
        ["Agent", { prompt: "CATALOG_REVIEW_ONLY", resume: agentId }],
        ["repl", { expression: "require('fs').readFileSync('src/legacy.ts','utf8')" }],
        catalogStage("draft"),
      ];
    } else if (user.includes("Continue the interrupted review")) {
      const history = messages.slice(0, userIndex).filter((message) => message.role === "tool");
      const original = history.map((message) => String(message.content)).join("\n");
      const agentId = original.match(/Agent id: (catalog-worker-[\w-]+)/)?.[1];
      restoredCatalog = Boolean(agentId && original.includes("CATALOG_DRAFT_REVIEWED"));
      actions = [
        [
          "Agent",
          {
            prompt:
              "CATALOG_WORKER_REVISE: equal-priority ties now use normalized ID ascending; update README.md with the equal-priority normalized ID rule.",
            resume: agentId,
          },
        ],
        catalogStage("revised"),
        catalogStage("integrate"),
        catalogStage("test"),
      ];
    } else if (user.includes("WORKER_DRAFT")) {
      actions = [
        read("src/sku.mjs"),
        read("src/summary.mjs"),
        write("src/sku.mjs", "export const normalizeSku = sku => sku.trim();\n"),
        write("src/summary.mjs", summary(false)),
      ];
    } else if (user.includes("WORKER_REVIEW")) {
      actions = [read("src/summary.mjs"), write("src/summary.mjs", summary(true))];
    } else if (user.includes("Start the paid order summary task")) {
      actions = [
        bash("baseline"),
        ["Agent", { prompt: "WORKER_DRAFT", subagent_type: "order-worker", isolation: "worktree" }],
        bash("draft"),
      ];
    } else if (user.includes("Continue from the review already in this session")) {
      const history = messages.slice(0, userIndex).filter((message) => message.role === "tool");
      const original = history.map((message) => String(message.content)).join("\n");
      const agentId = original.match(/Agent id: (order-worker-[\w-]+)/)?.[1];
      restoredReview = Boolean(agentId && original.includes("COLLAB_REVIEW_REQUIRED"));
      actions = [
        [
          "Agent",
          {
            prompt: "WORKER_REVIEW: Match SKUs case-insensitively and keep the first spelling.",
            resume: agentId,
          },
        ],
        bash("revised"),
        bash("integrate"),
        bash("test"),
      ];
    } else if (user.includes("security classifier")) {
      report = "SAFE";
    }

    const action = actions[results.length];
    const requested = batch ?? (action ? [action] : []);
    const delta = requested.length
      ? {
          tool_calls: requested.map(([name, input], index) => {
            const raw = (input as { __rawArguments?: unknown }).__rawArguments;
            return {
              index,
              id: `fixture-${++requestId}`,
              type: "function",
              function: {
                name,
                arguments: typeof raw === "string" ? raw : JSON.stringify(input),
              },
            };
          }),
        }
      : { content: report };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `${[
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: requested.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}`,
        "data: [DONE]",
      ].join("\n\n")}\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const report = await runEvaluation(
      {
        ...suite,
        cases: [
          {
            ...task,
            timeoutMs: interrupted ? 90000 : 50000,
            ...(interrupted && {
              continuationReserveMs: 30000,
              agentInvocationTimeoutMs: 20000,
              agentPostReserveMs: 5000,
              agentProgressIntervalMs: 100,
            }),
          },
        ],
      },
      {
        suiteDirectory,
        env: {
          LLM_PROVIDER: "custom",
          LLM_MODEL: "fixture",
          LLM_API_KEY: "fixture-unused",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
        query: (input: Parameters<typeof query>[0]) =>
          query({
            ...input,
            options: {
              ...input.options,
              cliModule: entry,
              env: {
                ...input.options?.env,
                NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
              },
            },
          }),
      },
    );
    expect(
      report.passed,
      `${JSON.stringify(report.cases[0].assertions)} ${report.cases[0].error} ${JSON.stringify(report.cases[0].queries ?? [])} ${JSON.stringify(report.cases[0].tool_trace)}`,
    ).toBe(skippedWorker ? 0 : 1);
    expect(report.cases[0].patch_replay_verified).toBe(!skippedWorker);
    const launches = fs
      .readFileSync(launchLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    if (mode === "resume" || interrupted) {
      expect(
        resumedConflict
          ? restoredConflict
          : mode === "interrupted"
            ? restoredCatalog
            : restoredReview,
      ).toBe(true);
      expect(launches.map(({ resume }) => resume)).toEqual([false, true]);
      expect(launches[0].pid).not.toBe(launches[1].pid);
      if (interrupted) {
        expect(report.cases[0].queries[0]).toEqual(
          expect.objectContaining({ interrupted: true, is_error: true }),
        );
        expect(report.cases[0].queries[1]).toEqual(
          expect.objectContaining({ interrupted: false, is_error: false }),
        );
      }
      if (resumedConflict) {
        expect(workersAtBarrier).toEqual(new Set(["quantity", "currency"]));
        if (skippedWorker) {
          expect(report.cases[0].tool_trace).toContainEqual(
            expect.objectContaining({
              type: "tool_result",
              content: expect.stringContaining("WORKTREE_MERGED_TESTS_PASSED"),
            }),
          );
          expect(report.cases[0].assertions).toContainEqual(
            expect.objectContaining({
              passed: false,
              phase: "workspace",
              error: expect.stringContaining(
                "resume the currency worker before updating the primary checkout",
              ),
            }),
          );
        }
      }
      if (mode === "interrupted") {
        const workerProgress = report.cases[0].queries.flatMap(
          (query: any) => query.subagent_progress_events,
        );
        expect(
          workerProgress.some((event: any) => event.phase === "started" && event.resumed === false),
        ).toBe(true);
        expect(
          workerProgress.some((event: any) => event.phase === "started" && event.resumed === true),
        ).toBe(true);
        expect(workerProgress.some((event: any) => event.phase === "done")).toBe(true);
        expect(workerProgress.some((event: any) => event.isolation_enforced === true)).toBe(true);
        expect(workerProgress.some((event: any) => event.budget_ms > 0)).toBe(true);
        expect(JSON.stringify(workerProgress)).not.toContain("CATALOG_WORKER_DRAFT");
      }
    } else {
      expect(workersAtBarrier).toEqual(new Set(["quantity", "currency"]));
      expect(launches.map(({ resume }) => resume)).toEqual([false]);
    }
  } finally {
    releaseWorkers();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(harness, { recursive: true, force: true });
  }
}, 120000);
