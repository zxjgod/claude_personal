import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { formatToolsForAnthropic } from "../anthropic-adapter.js";
import { parseCliArgs } from "../cli-args.js";
import type { CommandContext } from "../commands/types.js";
import { getAvailableCommands, handleSlashCommand } from "../commands.js";
import { runHeadless } from "../headless.js";
import { rankSkills } from "../prefetch.js";
import { listSkills, registerSkill, resetSkills } from "../skills.js";
import { buildSystemPrompt, renderSystemPrompt, renderToolDiscovery } from "../system-prompt.js";
import { createToolSearchTool } from "../tools/breadth/index.js";
import { SkillTool } from "../tools/breadth/orchestration.js";
import { discoverTools } from "../tools/discovery.js";
import { createTool } from "../tools/registry.js";
import type { ModelCaller, ModelConfig, Tool } from "../types.js";

const config: ModelConfig = { provider: "anthropic", model: "claude-sonnet-4-6", apiKey: "unused" };
const context = {
  sessionId: "discovery-test",
  workspaceRoot: process.cwd(),
  permissionMode: "default" as const,
  permissionPolicy: { deny: ["mcp__private__*"], ask: [], allow: [] },
};
const template = () =>
  renderSystemPrompt(
    buildSystemPrompt({
      workspaceRoot: context.workspaceRoot,
      tools: [],
      deferToolIndex: true,
    }),
  );

beforeEach(() => {
  vi.stubEnv("CCR_MCP_TOOL_SEARCH", "auto");
  vi.stubEnv("CLAUDE_CODE_SIMPLE", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetSkills();
  process.exitCode = 0;
});

function remote(name: string, description: string) {
  return createTool({
    name,
    description,
    promptDescription: description,
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: [] },
    isReadOnly: true,
    call: async () => ({ content: "status ok" }),
  });
}

function catalog(size: number) {
  const tools: Tool[] = [
    SkillTool,
    remote("mcp__private__lookup", "alpha status"),
    { ...remote("mcp__offline__lookup", "alpha status"), isEnabled: () => false },
    ...Array.from({ length: size }, (_, i) =>
      remote(`mcp__catalog__item_${i}`, i === size - 1 ? "alpha status" : `lookup record ${i}`),
    ),
  ];
  tools.push(createToolSearchTool(() => tools));
  return tools;
}

async function headless(tools: Tool[], callModel: ModelCaller, model = config) {
  const emitted: string[] = [];
  await runHeadless({
    args: parseCliArgs([
      "-p",
      "Inspect alpha status",
      "--output-format",
      "stream-json",
      "--max-turns",
      "5",
    ]),
    input: Readable.from([]),
    emit: (line) => emitted.push(line),
    messages: [],
    tools,
    callModel,
    config: model,
    context: { ...context },
    systemPrompt: template,
    save: async () => {},
  });
  expect(JSON.parse(emitted.at(-1) ?? "{}")).toMatchObject({ type: "result", is_error: false });
}

const done = (finish_reason: string) => ({
  type: "done" as const,
  usage: { input_tokens: 1, output_tokens: 1 },
  finish_reason,
});

it("filters manual and model skill catalogs, prefetch and unknown-skill help independently", async () => {
  const body = vi.fn(async () => "secret body");
  registerSkill({
    name: "manual-only",
    description: "alpha status",
    disableModelInvocation: true,
    prompt: "manual instructions",
  });
  registerSkill({
    name: "model-only",
    description: "alpha status",
    userInvocable: false,
    getPromptForCommand: body,
  });
  const names = getAvailableCommands().map((skill) => skill.name);
  expect(names).toContain("manual-only");
  expect(names).not.toContain("model-only");
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  const user: CommandContext = {
    ...context,
    modelConfig: config,
    messages: [],
    callModel: async function* () {},
  };
  await handleSlashCommand("/skills", user);
  expect(logs.mock.calls.flat().join(" ")).toContain("manual-only");
  expect(logs.mock.calls.flat().join(" ")).not.toContain("model-only");
  expect((await handleSlashCommand("/manual-only", user)).prompt).toContain("manual instructions");
  const ranked = rankSkills("alpha status", listSkills()).map(({ skill }) => skill.name);
  expect(ranked).toContain("model-only");
  expect(ranked).not.toContain("manual-only");
  const hint = await SkillTool.call({ skill: "unknown" }, context);
  expect(hint.error).toContain("model-only");
  expect(hint.error).not.toContain("manual-only");
  expect((await SkillTool.call({ skill: "manual-only" }, context)).error).toContain("explicitly");
  const hidden = discoverTools([SkillTool], config, {
    permissionPolicy: { deny: ["Skill"], allow: [], ask: [] },
  });
  expect(renderToolDiscovery(template(), hidden)).not.toContain("model-only");
  expect(body).not.toHaveBeenCalled();
});

it("ranks an overflow match within the model's skill budget and does not expand its body", async () => {
  const body = vi.fn(async () => "secret body");
  registerSkill({
    name: "manual-only",
    description: "alpha status",
    prompt: "manual",
    disableModelInvocation: true,
  });
  registerSkill({ name: "sample:review", description: "alpha status", getPromptForCommand: body });
  let seen = "";
  await headless(
    [SkillTool],
    async function* (_messages, _tools, prompt) {
      seen = prompt;
      yield { type: "text_delta", delta: "done" };
      yield done("stop");
    },
    { ...config, options: { contextWindow: 2_000 } },
  );
  expect(seen).toContain("sample:review: alpha status");
  expect(seen).toContain("…and 4 more");
  expect(seen).not.toMatch(/manual-only|secret body/);
  expect(body).not.toHaveBeenCalled();
});

it("allows exact MCP selection and hides mutating definitions during read-only review", async () => {
  const tools = catalog(100);
  const write = { ...remote("mcp__editor__write", "write item"), isReadOnly: () => false };
  const scoped = discoverTools([...tools, write], config, { ...context, readOnly: true });
  expect(scoped.mcpInstructions).not.toContain("editor");
  const search = createToolSearchTool(() => [write]);
  const scope = { ...context, getParentTools: () => scoped.visible };
  const result = await search.call({ query: "select:mcp__catalog__item_1" }, scope);
  expect(result.metadata?.matchedMcpTools).toEqual(["mcp__catalog__item_1"]);
  const blocked = await search.call({ query: "select:mcp__editor__write" }, scope);
  expect(blocked.metadata?.matchedMcpTools).toBeUndefined();
});

it.each([
  0, 10, 100,
])("discovers the target from only the headless request with %i MCP tools", async (size) => {
  const tools = catalog(size);
  const requests: { names: string[]; prompt: string; bytes: number }[] = [];
  const selected: string[] = [];
  const searchResults: string[] = [];
  const started = performance.now();
  await headless(tools, async function* (messages, available, prompt) {
    const names = available.map((tool) => tool.name);
    requests.push({
      names,
      prompt,
      bytes: Buffer.byteLength(JSON.stringify(formatToolsForAnthropic(available))),
    });
    const last = messages.at(-1);
    if (last?.role === "tool" && last.name === "tool_search") searchResults.push(last.content);
    const target = available.find((tool) => tool.promptDescription === "alpha status");
    if (last?.role === "tool" && last.content.includes("status ok")) {
      yield { type: "text_delta", delta: "ok" };
    } else if (target) {
      selected.push(target.name);
      yield { type: "tool_use", id: "lookup", name: target.name, input: {} };
      yield done("tool_use");
      return;
    } else if (prompt.includes("searchable tools") && names.includes("tool_search")) {
      yield {
        type: "tool_use",
        id: "search",
        name: "tool_search",
        input: { query: "alpha status" },
      };
      yield done("tool_use");
      return;
    } else {
      yield { type: "text_delta", delta: "no match" };
    }
    yield done("stop");
  });
  const elapsed = performance.now() - started;
  const direct = discoverTools(tools, { ...config, provider: "custom" }, context);
  const directBytes = Buffer.byteLength(JSON.stringify(formatToolsForAnthropic(direct.advertised)));
  if (process.env.CCR_DISCOVERY_BENCHMARK === "1")
    console.log({
      size,
      firstBytes: requests[0]?.bytes,
      directBytes,
      selected,
      rounds: requests.length,
      elapsed,
    });
  expect(JSON.stringify([requests, searchResults])).not.toMatch(/private|offline|ccr:tool-index/);
  expect(selected).toEqual(size ? [`mcp__catalog__item_${size - 1}`] : []);
  expect(requests).toHaveLength(size === 100 ? 3 : size ? 2 : 1);
  if (size === 100) {
    expect(requests[0].bytes).toBeLessThan(directBytes / 5);
    expect(requests[0].prompt).toContain("catalog: 100 searchable tools");
    expect(requests[0].prompt).not.toContain("mcp__catalog");
    expect(requests[1].names.filter((name) => name.startsWith("mcp__"))).toEqual(selected);
    expect(searchResults.join("")).toContain(selected[0]);
  } else {
    expect(requests[0].bytes).toBe(directBytes);
    expect(searchResults).toEqual([]);
    if (size) expect(requests[0].prompt).toContain(selected[0]);
  }
});

it("searches a frozen snapshot and cannot resurrect an MCP tool removed during the request", async () => {
  const tools = catalog(100);
  const prompts: string[] = [];
  let result = "";
  await headless(tools, async function* (messages, _available, prompt) {
    prompts.push(prompt);
    if (prompts.length === 1) {
      tools.splice(
        tools.findIndex((tool) => tool.name.endsWith("_99")),
        1,
        remote("mcp__new__replacement", "alpha status"),
      );
      yield { type: "tool_use", name: "tool_search", id: "search", input: { query: "alpha" } };
      yield done("tool_use");
      return;
    }
    result = JSON.stringify(messages.at(-1));
    yield { type: "text_delta", delta: "done" };
    yield done("stop");
  });
  expect(result).toContain("mcp__catalog__item_99");
  expect(result).not.toMatch(/replacement|private|offline/);
  expect(prompts[1]).not.toContain("item_99");
  expect(prompts[1]).toContain("new: 1 searchable");
});

it("sends direct definitions with no search, denied search or a relay, and supports explicit overrides", () => {
  const tools = catalog(100);
  const count = (model: ModelConfig, deny: string[] = []) =>
    discoverTools(tools, model, {
      permissionPolicy: {
        ...context.permissionPolicy,
        deny: [...context.permissionPolicy.deny, ...deny],
      },
    }).advertised.filter((tool) => tool.name.startsWith("mcp__")).length;
  const relay = { ...config, baseURL: "https://proxy.invalid" };
  expect(count(config)).toBe(0);
  expect(count({ ...config, provider: "openai" })).toBe(0);
  expect(count(relay)).toBe(100);
  expect(count(config, ["ToolSearch"])).toBe(100);
  vi.stubEnv("CCR_MCP_TOOL_SEARCH", "0");
  expect(count(config)).toBe(100);
  vi.stubEnv("CCR_MCP_TOOL_SEARCH", "1");
  expect(count(relay)).toBe(0);
  tools.pop();
  expect(count(config)).toBe(100);
});
