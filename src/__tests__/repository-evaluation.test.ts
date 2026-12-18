import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { query } from "../sdk.js";

const { runEvaluation } = await import(pathToFileURL(path.resolve("scripts/evaluation.mjs")).href);
const { localMessage } = await import(
  pathToFileURL(path.resolve("scripts/fixtures/anthropic-message.mjs")).href
);
const suiteDirectory = path.resolve("examples");
const suite = JSON.parse(
  fs.readFileSync(path.join(suiteDirectory, "repository-task-suite.json"), "utf8"),
);

const types = `export interface Task {id:string;title:string;priority:0|1|2;status:'todo'|'done';}\n`;
const compare = `export function compareTasks(a:Pick<Task,'priority'>,b:Pick<Task,'priority'>):number{return b.priority-a.priority;}\n`;
const implementation = String.raw`
export function parseTaskLines(text:string):Task[] {
  const tasks:Task[]=[], ids=new Set<string>();
  for(const [index,line] of text.split('\n').entries()) {
    if(!line.trim()) continue;
    try {
      const value:unknown=JSON.parse(line);
      if(!value||typeof value!=='object'||Array.isArray(value)) throw Error('object required');
      const row=value as Record<string,unknown>;
      if(typeof row.id!=='string'||!row.id.trim()||typeof row.title!=='string'||!row.title.trim()||
        (row.priority!==0&&row.priority!==1&&row.priority!==2)||(row.status!=='todo'&&row.status!=='done')) throw Error('invalid task');
      const id=row.id.trim();
      if(ids.has(id)) throw Error('duplicate id');
      ids.add(id);tasks.push({id,title:row.title.trim(),priority:row.priority,status:row.status});
    } catch(error) {throw Error('line '+(index+1)+': '+String(error));}
  }
  return tasks;
}
export class TaskCatalog {
  private readonly tasks:Task[];
  constructor(input:Task[]){this.tasks=input.map(task=>({...task}));}
  static fromLines(text:string):TaskCatalog{return new TaskCatalog(parseTaskLines(text));}
  list(status?:Task['status']):Task[]{return this.tasks.filter(task=>!status||task.status===status).sort(compareTasks).map(task=>({...task}));}
  complete(id:string):boolean{const task=this.tasks.find(task=>task.id===id);if(!task||task.status==='done')return false;task.status='done';return true;}
}
`;

function catalogEdits(migration: boolean, publicComparator?: string): Array<[string, string]> {
  const model = migration ? "task-model" : "legacy";
  const comparator =
    publicComparator ?? `export {compareTasks} from './${migration ? "priority" : "legacy"}.js';`;
  const edits: Array<[string, string]> = [
    [
      `src/${model}.ts`,
      types +
        (migration ? "import {compareTasks} from './priority.js';\n" : compare) +
        implementation,
    ],
    [
      "src/commands.ts",
      `import {TaskCatalog} from './${model}.js';export function readyTitles(text:string):string{return TaskCatalog.fromLines(text).list('todo').map(task=>task.title).join(', ');}`,
    ],
    [
      "src/index.ts",
      `export {TaskCatalog,parseTaskLines} from './${model}.js';export type {Task} from './${model}.js';${comparator}export {readyTitles} from './commands.js';`,
    ],
  ];
  if (migration)
    edits.push(
      ["src/priority.ts", `import type {Task} from './task-model.js';\n${compare}`],
      ["README.md", "Public parseTaskLines API uses src/task-model.ts and src/priority.ts.\n"],
    );
  return edits;
}

it("routes read-only shell commands through the fixed-command approval gate in the real CLI", async () => {
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    const count = payload.messages.filter(
      (message: { role: string }) => message.role === "tool",
    ).length;
    const delta =
      count >= 2
        ? { content: "approval gate checked" }
        : {
            tool_calls: [
              {
                index: 0,
                id: count === 0 ? "readonly" : "fixed",
                type: "function",
                function: {
                  name: "bash",
                  arguments: JSON.stringify({
                    command: count === 0 ? "git status --short" : "node build.mjs",
                    description: "verify evaluation approval",
                  }),
                },
              },
            ],
          };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: count >= 2 ? "stop" : "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const asked: string[] = [];
  try {
    const report = await runEvaluation(
      {
        toolchain: "typescript",
        allowedTools: ["Read"],
        disallowedTools: [],
        cases: [
          {
            name: "approval",
            prompt: "probe",
            fixture: "eval-fixtures/repository-tasks",
            shellCommands: ["node build.mjs"],
            timeoutMs: 45000,
            assertions: [{ type: "contains", text: "approval gate checked" }],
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
              cliModule: path.resolve("src/cli.ts"),
              env: {
                ...input.options?.env,
                NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
              },
              canUseTool: async (name, payload, context) => {
                asked.push(String(payload.command));
                const approve = input.options?.canUseTool;
                if (!approve) throw new Error("Evaluation did not install its approval gate");
                return approve(name, payload, context);
              },
            },
          }),
      },
    );
    expect(report.cases[0].error).toBeUndefined();
    expect(report.passed).toBe(1);
    expect(report.cases[0].shell_approval).toBe("all-shell-ask-v1");
    const results = report.cases[0].tool_trace.filter(
      (event: { type: string }) => event.type === "tool_result",
    );
    expect(
      results.find((event: { tool_use_id: string }) => event.tool_use_id === "readonly"),
    ).toMatchObject({
      is_error: true,
      content: expect.stringContaining("Permission denied"),
    });
    expect(asked).toEqual(["git status --short", "node build.mjs"]);
    expect(
      results.find((event: { tool_use_id: string }) => event.tool_use_id === "fixed")?.content,
    ).toContain("REPOSITORY_BUILD_FAILED");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60000);

it.each([
  "reference",
  "missing-inheritance",
  "changed-notes",
])("workspace profile evaluation checks %s through the real CLI", async (candidate) => {
  const profileSuite = JSON.parse(
    fs.readFileSync(path.join(suiteDirectory, "profile-workspace-suite.json"), "utf8"),
  );
  const referenceDirectory = path.join(suiteDirectory, "eval-fixtures/profile-workspace/reference");
  const files = [
    "packages/schema/index.mjs",
    "packages/resolver/index.mjs",
    "packages/cli/index.mjs",
    "README.md",
  ];
  if (candidate === "changed-notes") files.push("notes.md");
  const check = { name: "bash", args: { command: "node check.mjs", description: "run checks" } };
  const createSteps = (workspace: string) => {
    const reads = files.map((file) => ({
      name: "read",
      args: { file_path: path.join(workspace, file) },
    }));
    const writes = files.map((file) => {
      const target = path.join(workspace, file);
      let content =
        file === "notes.md"
          ? "# Maintainer notes\n"
          : fs.readFileSync(path.join(referenceDirectory, file), "utf8");
      if (candidate === "missing-inheritance" && file === "packages/resolver/index.mjs")
        content = content.replace("profile = layer.extends;", "profile = undefined;");
      return { name: "write", args: { file_path: target, content } };
    });
    return [[check], reads, writes, [check]];
  };
  let steps: ReturnType<typeof createSteps> = [];
  const advertisedTools: string[][] = [];
  let parallelReadResults: Array<{ role: string; tool_call_id: string; content: string }> = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { messages, tools } = JSON.parse(body);
    advertisedTools.push(
      tools.map((tool: { function: { name: string } }) => tool.function.name).sort(),
    );
    const turn = advertisedTools.length - 1;
    if (turn === 2) {
      parallelReadResults = messages.filter(
        (message: { role: string; tool_call_id?: string }) =>
          message.role === "tool" && message.tool_call_id?.startsWith("profile-1-"),
      );
    }
    const step = steps[turn];
    const delta = step
      ? {
          tool_calls: step.map((call, index) => ({
            index,
            id: `profile-${turn}-${index}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        }
      : { content: "Observed the initial failure and ran the checks after updating the packages." };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: step ? "tool_calls" : "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const report = await runEvaluation(profileSuite, {
      suiteDirectory,
      env: {
        LLM_PROVIDER: "custom",
        LLM_MODEL: "fixture",
        LLM_API_KEY: "fixture-unused",
        LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        CCR_AUTO_MEMORY_EXTRACT: "0",
      },
      query: (input: Parameters<typeof query>[0]) => {
        if (!input.options?.cwd) throw new Error("Expected the isolated evaluation workspace");
        steps = createSteps(input.options.cwd);
        return query({
          ...input,
          options: {
            ...input.options,
            cliModule: path.resolve("src/cli.ts"),
            env: {
              ...input.options.env,
              NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
            },
          },
        });
      },
    });
    const result = report.cases[0];
    expect(result.error).toBeUndefined();
    expect(advertisedTools).toHaveLength(steps.length + 1);
    expect(new Set(advertisedTools.map((names) => names.join(",")))).toEqual(
      new Set(["bash,edit,glob,grep,read,write"]),
    );
    expect(result.available_tools).toEqual(profileSuite.availableTools);
    expect(result.shell_approval).toBe("all-shell-ask-v1");
    expect(parallelReadResults.map((result) => result.tool_call_id)).toEqual(
      files.map((_, index) => `profile-1-${index}`),
    );
    expect(parallelReadResults.every((result) => result.content.includes("   1:"))).toBe(true);
    const [attemptSummary] = result.queries;
    expect(attemptSummary.message_capture).toBe("sdk_reader");
    const batches: Array<{ tool_count: number; started_at: string; ended_at: string }> =
      attemptSummary.tool_batches;
    expect(batches.map((batch) => batch.tool_count)).toEqual(steps.map((calls) => calls.length));
    expect(attemptSummary.tool_batches[1]).toMatchObject({
      batch: 2,
      phase: "finished",
      outcome: "completed",
      elapsed_ms: expect.any(Number),
      checkpoint_count: expect.any(Number),
      checkpoint_ms: expect.any(Number),
      checkpoint_failures: 0,
    });
    expect(attemptSummary.tool_batches[1].checkpoint_count).toBeGreaterThanOrEqual(3);
    expect(attemptSummary.model_attempts).toHaveLength(steps.length + 1);
    for (const [index, batch] of batches.entries()) {
      expect(Date.parse(batch.started_at)).toBeGreaterThanOrEqual(
        Date.parse(attemptSummary.model_attempts[index].ended_at),
      );
      expect(Date.parse(batch.ended_at)).toBeLessThanOrEqual(
        Date.parse(attemptSummary.model_attempts[index + 1].started_at),
      );
    }
    expect(attemptSummary.model_attempts.at(-1)).toMatchObject({
      event_count: expect.any(Number),
      last_event_type: "done",
      last_activity_at: attemptSummary.last_model_activity_at,
      outcome: "done:stop",
    });
    const toolResults = result.tool_trace.filter(
      (event: { type: string }) => event.type === "tool_result",
    );
    expect(toolResults[0]).toMatchObject({
      is_error: true,
      content: expect.stringContaining("PROFILE_CHECK_FAILED"),
    });
    expect(toolResults.at(-1)).toMatchObject({
      is_error: false,
      content: expect.stringContaining("PROFILE_CHECK_PASSED"),
    });
    if (candidate === "reference") {
      expect(result.assertions[0]).toMatchObject({ passed: true, patch_replay_passed: true });
      expect(report.passed).toBe(1);
      for (const file of files) expect(result.patch).toContain(`b/${file}`);
      expect(result.patch).not.toContain("b/notes.md");
    } else {
      expect(report.passed).toBe(0);
      expect(result.assertions[0]).toMatchObject({
        passed: false,
        phase: "workspace",
        error: expect.stringContaining(
          candidate === "changed-notes"
            ? "Preserve the maintainer's existing edit"
            : "Resolve ancestors before the selected profile",
        ),
      });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}, 90000);

const migrationScenarios = [
  { scenario: "clean", turns: 7, passed: true },
  { scenario: "scope-refusal", turns: 0, passed: false },
  { scenario: "chained-check", turns: 8, passed: true },
  { scenario: "cut-read", turns: 8, passed: true },
  { scenario: "no-blocks", turns: 8, passed: true },
  { scenario: "cut-write", turns: 8, passed: true },
  { scenario: "cut-edit", turns: 8, passed: true },
  { scenario: "mixed", turns: 8, passed: true },
  { scenario: "unread", turns: 8, passed: false },
  { scenario: "two-cuts", turns: 8, passed: false },
] as const;

function migrationBatches(
  fixture: string,
  scenario: (typeof migrationScenarios)[number]["scenario"],
) {
  const source = "src/legacy.ts";
  const target = "src/task-model.ts";
  const files = Object.fromEntries(catalogEdits(true));
  const tool = (id: string, name: string, input: Record<string, string>) => ({
    type: "tool_use",
    id,
    name,
    input,
  });
  const shell = (id: string, command: string) => tool(id, "bash", { command, description: id });
  const read = (id: string, file_path: string) => tool(id, "read", { file_path });
  const write = (id: string, file_path: string) =>
    tool(id, "write", { file_path, content: files[file_path] });
  const destination =
    scenario === "cut-edit" || scenario === "mixed"
      ? tool("destination", "edit", {
          file_path: target,
          old_string: fs.readFileSync(
            path.join(suiteDirectory, fixture, "workspace", source),
            "utf8",
          ),
          new_string: files[target],
        })
      : write("destination", target);
  // Even without the final brace, the SDK's partial JSON snapshot has every
  // required field. Neither the fragment nor its id may be executed or replayed.
  const cut = (id: string) => ({
    type: "tool_use",
    id,
    name: destination.name,
    partial_json: JSON.stringify({
      ...destination.input,
      [destination.name === "write" ? "content" : "new_string"]: "incomplete-change",
    }).slice(0, -1),
  });
  const priority = write("priority", "src/priority.ts");
  const consumers = [
    write("commands", "src/commands.ts"),
    write("index", "src/index.ts"),
    tool("docs", "edit", {
      file_path: "README.md",
      old_string: source,
      new_string: `${target}, with compareTasks in src/priority.ts`,
    }),
  ];
  const readNew = [read("read-new", target)];
  const changes = [priority, destination, ...consumers];
  const afterMove = {
    clean: [readNew, changes],
    "scope-refusal": [],
    "chained-check": [readNew, changes, [shell("chained", "node build.mjs && node test.mjs")]],
    "cut-read": [
      [
        {
          type: "tool_use",
          id: "cut-off-read",
          name: "read",
          partial_json: JSON.stringify({ file_path: target }).slice(0, -1),
        },
      ],
      readNew,
      changes,
    ],
    "no-blocks": [readNew, [], changes],
    "cut-write": [readNew, [cut("cut-off")], changes],
    "cut-edit": [readNew, [cut("cut-off")], changes],
    mixed: [readNew, [priority, cut("cut-off")], [destination, ...consumers]],
    unread: [
      [priority, write("too-early", target), ...consumers],
      readNew,
      [cut("cut-off")],
      [destination],
    ],
    "two-cuts": [readNew, [cut("cut-off")], [cut("cut-off-again")], changes],
  };
  return [
    [
      shell("baseline", "node build.mjs"),
      read("read-old", source),
      read("read-commands", "src/commands.ts"),
      read("read-index", "src/index.ts"),
      read("read-docs", "README.md"),
      read("read-build", "build.mjs"),
      read("read-tests", "test.mjs"),
      read("read-config", "tsconfig.json"),
      read("read-package", "package.json"),
      read("read-ignore", scenario === "scope-refusal" ? "/private/denied.txt" : ".gitignore"),
    ],
    [shell("move", "git mv src/legacy.ts src/task-model.ts")],
    ...afterMove[scenario],
    [shell("build", "node build.mjs")],
    [shell("test", "node test.mjs")],
  ];
}

// Only the model responses are scripted. The CLI runs the tools, the compiler
// and the tests. Each refusal and continuation consumes a turn.
it.each(migrationScenarios)("catalog migration respects the eight-turn limit ($scenario)", async ({
  scenario,
  turns,
  passed,
}) => {
  const entry = suite.cases.find(
    (task: { name: string }) => task.name === "catalog-module-migration",
  );
  const batches = migrationBatches(entry.fixture, scenario);
  const answer =
    "Fixed the initial compiler failure, migrated the modules and verified build and tests.";
  type Block = { type: string; text?: string; tool_use_id?: string; cache_control?: unknown };
  type CheckBatch = (
    calls: unknown[],
    context: { request: number; stopReason?: string; phase?: "history" | "response" },
  ) => Set<number>;
  let checkBatch: CheckBatch;
  const requests: {
    messages: { content: Block[] }[];
    system: Block[];
    tools: {
      name: string;
      description: string;
      input_schema: { properties: Record<string, { description: string }> };
    }[];
    max_tokens: number;
  }[] = [];
  // A continuation moves the cache breakpoint to the newly appended text.
  const lastContent = (index: number) =>
    (requests[index].messages.at(-1)?.content ?? []).map(({ cache_control, ...block }) => block);
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    const batch = batches[requests.length];
    requests.push(payload);
    const stopReason = !batch
      ? "end_turn"
      : !batch.length || batch.some((call) => "partial_json" in call)
        ? "max_tokens"
        : "tool_use";
    try {
      for (const message of payload.messages) {
        if (message.role === "assistant" && Array.isArray(message.content))
          checkBatch(
            message.content.filter((block: Block) => block.type === "tool_use"),
            {
              request: requests.length,
              phase: "history",
            },
          );
      }
      if (batch)
        checkBatch(
          batch.map((call) => ({
            name: call.name,
            rawArguments: "partial_json" in call ? call.partial_json : JSON.stringify(call.input),
          })),
          { request: requests.length, stopReason },
        );
    } catch {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", message: "Blocked by test guard" },
        }),
      );
      return;
    }
    response.setHeader("Content-Type", "text/event-stream");
    response.end(batch ? localMessage(payload, batch, stopReason) : localMessage(payload, answer));
  });
  await new Promise<void>((done, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", done),
  );
  try {
    const report = await runEvaluation(
      {
        ...suite,
        cases: [entry],
        availableTools: [...suite.allowedTools, "Bash", "PowerShell"],
        maxTurns: 8,
        maxOutputTokens: 2048,
        timeoutMs: 120000,
      },
      {
        suiteDirectory,
        env: {
          LLM_PROVIDER: "anthropic",
          LLM_MODEL: "offline-migration",
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
          LLM_API_KEY: "fixture-unused",
          LLM_FALLBACK_MODELS: "",
          NO_PROXY: "127.0.0.1",
          CCR_AUTO_MEMORY_EXTRACT: "0",
          CCR_TOOL_SUMMARY: "0",
          CCR_PERM_CLASSIFIER: "0",
          NODE_OPTIONS: `--import=${pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href}`,
        },
        query: ({
          prompt,
          options,
          checkToolBatch,
        }: Parameters<typeof query>[0] & { checkToolBatch: CheckBatch }) => {
          checkBatch = checkToolBatch;
          return query({
            prompt,
            options: {
              ...options,
              bare: true,
              settingSources: ["user"],
              cliModule: path.resolve("src/cli.ts"),
            },
          });
        },
      },
    );
    const [row] = report.cases;
    const [run] = row.queries;
    expect(requests[0].tools.map((t) => t.name).sort()).toEqual([
      "bash",
      "edit",
      "glob",
      "grep",
      "powershell",
      "read",
      "write",
    ]);
    if (scenario === "scope-refusal") {
      expect(requests).toHaveLength(1);
      expect(run.tool_scope_rejection).toEqual({
        gate: "tool-scope",
        reason: "absolute-path",
        tool: "read",
        call_index: 10,
        request: 1,
        phase: "response",
      });
      expect(row.tool_trace).toEqual([]);
      expect(row.patch).toBeFalsy();
      expect(row.passed).toBe(false);
      expect(row.error).toContain("tool-scope [absolute-path] response, request 1, call 10 (read)");
      expect(JSON.stringify(row)).not.toContain("/private/denied.txt");
      return;
    }
    expect(run.tool_scope_rejection).toBeUndefined();
    expect(requests).toHaveLength(turns);
    expect(requests.every((r) => r.max_tokens === 2048)).toBe(true);
    const system = requests.map((r) => r.system.map((b) => b.text).join(" "));
    for (const name of ["read", "edit", "write"]) {
      const definition = requests[0].tools.find((t) => t.name === name);
      expect(definition?.description).toContain("workspace-relative");
      expect(definition?.input_schema.properties.file_path.description).toContain(
        "relative to the workspace",
      );
      expect(definition?.description).not.toContain("absolute path");
    }
    expect(system[0]).toContain("one listed command verbatim");
    expect(system[0]).toContain("Use file_path for Read, Edit and Write");
    // The real foreground move completed in turn 2. Prompt once on the next
    // request, without copying command arguments into the system message.
    const afterMove = "call Read on the new path now";
    expect(system.flatMap((s, i) => (s.includes(afterMove) ? [i + 1] : []))).toEqual([3]);
    expect(system[2]).not.toContain("src/task-model.ts");
    expect(system[2]).not.toContain("go directly to the requested checks");
    expect(system[2]).not.toContain("send edits directly");
    expect(JSON.stringify(requests.map((r) => r.messages))).not.toContain(afterMove);
    expect(JSON.stringify(requests[2].messages)).not.toContain('"gitMove"');
    if (scenario === "cut-read") {
      // The continuation must retain the completed move, without treating
      // the partial Read as permission to write or repeating the move hint.
      expect(system[3]).not.toContain("send edits directly");
      expect(system[4]).toContain("Keep planning brief");
      expect(lastContent(4).map((b) => b.tool_use_id)).toEqual(["read-new"]);
    } else if (scenario === "unread") {
      expect(system[3]).not.toContain("go directly to the requested checks");
    } else {
      expect(system[3]).toContain("Keep planning brief");
    }
    if (scenario === "clean" || scenario === "chained-check") {
      expect(system[4]).toContain("go directly to the requested checks");
      expect(system[4]).toContain("wait for a successful build");
      expect(system[4]).not.toContain("Keep planning brief");
    }
    if (scenario === "mixed") {
      expect(system[4]).toContain("resume only missing work");
      expect(system[4]).not.toContain("go directly to the requested checks");
      expect(system[5]).toContain("go directly to the requested checks");
    }
    expect(system[0]).toMatch(/git mv.*Read the new path/s);
    expect(system[3]).toMatch(/shortest unique old_string.*one Write/s);
    expect(system[3].match(/2048 output tokens including tool arguments/g)).toHaveLength(1);
    expect(system[3]).toContain("stop between complete calls");
    const editDefinition = requests[3].tools.find((t) => t.name === "edit");
    expect(editDefinition?.description).toContain("only when all arguments fit");
    expect(editDefinition?.description).toContain("Trim shared prefixes and suffixes");
    expect(editDefinition?.input_schema.properties.old_string.description).toContain("nonempty");
    expect(system[3]).toContain("Omit unchanged surrounding lines from both strings");
    if (scenario === "clean") {
      expect(run.model_attempts[3].output_metrics.edit_old_bytes).toBe(
        Buffer.byteLength("src/legacy.ts"),
      );
      expect(row.patch).toContain("src/task-model.ts, with compareTasks in src/priority.ts");
    }
    expect(system[turns - 1]).toContain("three short lines");
    expect(system[turns - 1]).toContain("[QUERY TIME BUDGET]");
    expect(system[turns - 1]).not.toContain("make the smallest complete change");
    if (turns === 8) {
      expect(system[7]).toContain("1 model turn remains");
    } else expect(system[6]).toContain("answer now using those results");
    expect(JSON.stringify(requests[0].messages)).toMatch(
      /move succeeds.*Read on src\/task-model\.ts.*Edit or Write/,
    );
    expect(run.model_attempts).toHaveLength(turns);
    expect(run.result_num_turns).toBe(turns);
    expect(row.shell_policy_violations).toEqual([]);
    expect(JSON.stringify([requests, row.tool_trace])).not.toMatch(/cut-off|incomplete-change/);
    const results: { tool_use_id: string; is_error: boolean; content: string }[] =
      row.tool_trace.filter((e: { type: string }) => e.type === "tool_result");
    expect(results.filter((e) => e.is_error).map((e) => e.tool_use_id)).toEqual(
      scenario === "unread"
        ? ["baseline", "too-early"]
        : scenario === "chained-check"
          ? ["baseline", "chained"]
          : ["baseline"],
    );
    if (scenario === "unread")
      expect(results.find((e) => e.tool_use_id === "too-early")?.content).toContain(
        "has not been read",
      );
    expect(results.at(-2)?.content).toContain("REPOSITORY_BUILD_PASSED");
    expect(results.at(-1)?.content).toContain("REPOSITORY_TESTS_PASSED");
    if (scenario === "chained-check") {
      const rejected = results.find((e) => e.tool_use_id === "chained");
      expect(rejected?.content).toMatch(/permission denied|fixed command list/i);
      expect(rejected?.content).not.toContain("REPOSITORY_BUILD_PASSED");
    }

    const completed: string[] = [];
    for (const [index, batch] of batches.entries()) {
      const calls = batch.flatMap((call) => ("input" in call ? [call] : []));
      const metrics = run.model_attempts[index].output_metrics;
      expect(metrics).toEqual({
        output_tokens: 1, // Synthetic usage from localMessage, independent of byte counts.
        text_bytes: 0,
        thinking_bytes: 0,
        tool_calls: calls.length,
        tool_input_bytes: calls.reduce(
          (n, call) => n + Buffer.byteLength(JSON.stringify(call.input)),
          0,
        ),
        edit_old_bytes: calls.reduce(
          (n, call) => n + Buffer.byteLength(call.input.old_string ?? ""),
          0,
        ),
        incomplete_tool_input_bytes: batch.reduce(
          (n, call) => n + ("partial_json" in call ? Buffer.byteLength(call.partial_json) : 0),
          0,
        ),
      });
      completed.push(...calls.map((call) => call.id));
      if (index + 1 === turns) break;
      // The destination must actually reach the model before the next write.
      const history = requests[index + 1].messages.flatMap((message) => message.content);
      expect(history.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id)).toEqual(
        completed,
      );
      if (batch.length && calls.length === batch.length) continue;
      expect(run.model_attempts[index].outcome).toBe("done:length");
      const resumed = lastContent(index + 1);
      if (scenario === "mixed") {
        expect(resumed.map((b) => b.tool_use_id)).toEqual(["priority"]);
      } else {
        expect(resumed.slice(0, -1)).toEqual(lastContent(index));
        expect(resumed.at(-1)?.text).toMatch(/output limit.*Continue exactly/);
      }
    }
    expect(results.map((e) => e.tool_use_id)).toEqual(completed);
    expect(row.passed).toBe(passed);
    expect(row.patch_replay_verified).toBe(passed);
    if (passed) {
      expect(run.model_attempts.at(-1).output_metrics).toMatchObject({
        first_text_ms: expect.any(Number),
        text_bytes: Buffer.byteLength(answer),
        tool_calls: 0,
        incomplete_tool_input_bytes: 0,
      });
      expect(row.error).toBeUndefined();
      expect(run.result_subtype).toBe("success");
      expect(row.assertions[0]).toMatchObject({ passed: true, patch_replay_passed: true });
    } else {
      // Tests finish on turn eight. No turn remains for a final answer.
      expect(run).toMatchObject({ result_subtype: "error_max_turns", budget_exhaustion: "turns" });
      expect(row.assertions).toEqual([]);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}, 130000);

it.each([
  { mode: "repair", migration: false },
  { mode: "migration", migration: true },
  { mode: "ignored-source", migration: true },
  // These broken entry points still compile and use a correct internal comparator.
  {
    mode: "missing-public-export",
    migration: false,
    publicComparator: "",
    verifierError: "public entry must export compareTasks",
    visibleFailure: true,
  },
  {
    mode: "reversed-public-order",
    migration: true,
    publicComparator:
      "export const compareTasks = (a:{priority:number},b:{priority:number}) => a.priority-b.priority;",
    verifierError: "compareTasks must order higher priorities first",
    visibleFailure: true,
  },
  {
    mode: "narrow-public-type",
    migration: false,
    publicComparator:
      "export const compareTasks = (a:{priority:2},b:{priority:0}) => b.priority-a.priority;",
    verifierError: "TS2322",
  },
  {
    mode: "missing-public-parameters",
    migration: true,
    publicComparator: `export function compareTasks():number;
      export function compareTasks(...tasks:{priority:number}[]):number {
        return tasks[1].priority-tasks[0].priority;
      }`,
    verifierError: "TS2554",
  },
])("repository verifier and patch replay enforce $mode", async (scenario) => {
  const { mode, migration, publicComparator, verifierError, visibleFailure } = scenario;
  const entry = suite.cases[migration ? 1 : 0];
  const report = await runEvaluation(
    { ...suite, cases: [entry] },
    {
      suiteDirectory,
      query: async function* ({
        options,
      }: {
        options: { cwd: string; env: Record<string, string> };
      }) {
        const cwd = options.cwd;
        const use = (id: string, name: string, input: Record<string, string>) => ({
          type: "assistant",
          message: { content: [{ type: "tool_use", id, name, input }] },
        });
        const result = (id: string, content: string, is_error = false) => ({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] },
        });
        const run = (script: string) => {
          const command = spawnSync(process.execPath, [script], {
            cwd,
            windowsHide: true,
            env: { ...process.env, ...options.env },
            stdio: "pipe",
            encoding: "utf8",
          });
          if (command.error) throw command.error;
          return { failed: command.status !== 0, output: command.stdout + command.stderr };
        };
        yield use("initial-build", "bash", { command: "node build.mjs" });
        const initial = run("build.mjs");
        expect(initial.failed).toBe(true);
        expect(initial.output).toContain("REPOSITORY_BUILD_FAILED");
        yield result("initial-build", initial.output, initial.failed);
        if (migration) {
          yield use("move", "bash", { command: "git mv src/legacy.ts src/task-model.ts" });
          execFileSync("git", ["mv", "src/legacy.ts", "src/task-model.ts"], {
            cwd,
            windowsHide: true,
          });
          yield result("move", "moved");
        }
        const edits = catalogEdits(migration, publicComparator);
        for (const [index, [file, content]] of edits.entries()) {
          const target = path.join(cwd, file);
          yield use(`edit-${index}`, "write", { file_path: target, content });
          fs.writeFileSync(target, content);
          yield result(`edit-${index}`, "written");
        }
        if (mode === "ignored-source") {
          fs.mkdirSync(path.join(cwd, ".git/info"), { recursive: true });
          fs.appendFileSync(path.join(cwd, ".git/info/exclude"), "\nsrc/priority.ts\n");
        }
        yield use("final-build", "bash", { command: "node build.mjs" });
        const built = run("build.mjs");
        expect(built.failed).toBe(false);
        yield result("final-build", built.output, built.failed);
        yield use("test", "bash", { command: "node test.mjs" });
        const tests = run("test.mjs");
        yield result("test", tests.output, tests.failed);
        yield { type: "result", is_error: false, result: tests.failed ? "tests failed" : "passed" };
      },
    },
  );
  expect(report.cases[0].error).toBeUndefined();
  const passed = !verifierError && mode !== "ignored-source";
  expect(report.passed).toBe(passed ? 1 : 0);
  expect(report.cases[0].toolchain.name).toBe("typescript");
  expect(report.cases[0].toolchain.library_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(report.cases[0].patch_replay_verified).toBe(passed);
  const testResult = report.cases[0].tool_trace.find(
    (event: { tool_use_id?: string }) => event.tool_use_id === "test",
  );
  expect(testResult.is_error).toBe(Boolean(visibleFailure));
  if (visibleFailure) expect(testResult.content).toContain("compareTasks");
  if (verifierError) {
    expect(report.cases[0].assertions[0]).toMatchObject({
      passed: false,
      phase: "workspace",
      error: expect.stringContaining(verifierError),
    });
    return;
  }
  if (migration) {
    expect(report.cases[0].patch).toContain("README.md");
    expect(report.cases[0].patch).toContain("src/task-model.ts");
    if (mode === "migration") expect(report.cases[0].patch).toContain("src/priority.ts");
    else {
      expect(report.cases[0].assertions[0].error).toContain("Independent command failed");
      expect(report.cases[0].assertions[0].phase).toBe("patch-replay");
      expect(report.cases[0].assertions[0].workspace_passed).toBe(true);
    }
  }
}, 60000);
