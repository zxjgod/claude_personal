import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../cli-config.js";
import { reloadWorkspaceExtensions, setupTools } from "../cli-tools.js";
import { getCustomCommand, resetCustomCommands } from "../commands/loadCommandsDir.js";
import { pluginCommand } from "../commands/plugin.js";
import type { CommandContext } from "../commands/types.js";
import {
  hooksConfigFingerprint,
  parseHooksConfig,
  trustHooksConfig,
  warnUnknownSettings,
} from "../hooks-config.js";
import { disposeLanguageServers, disposePluginLanguageServers } from "../language-servers.js";
import { discoverMCPConfigs } from "../mcp/index.js";
import { checkPluginDependencies, installPlugin } from "../plugins.js";
import { loadProjectInstructions, renderInstructions } from "../project-instructions.js";
import { readSettings, userConfigRoot } from "../settings.js";
import { getSkill, resetSkills, resolveSkillPrompt } from "../skills.js";
import { getSubagentType, removeCustomSubagentTypes } from "../subagents.js";
import { LspNavigationTool } from "../tools/extended/lsp-navigation.js";
import { processIsAlive } from "../utils/owned-process.js";

let root: string;
let workspace: string;
let user: string;
let argv: string[];

function write(relative: string, content: unknown): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

function args(...values: string[]) {
  process.argv = [...argv.slice(0, 2), ...values];
}

async function skillBody(name: string) {
  const skill = getSkill(name);
  if (!skill) throw new Error(`Missing fixture skill: ${name}`);
  return resolveSkillPrompt(skill);
}

async function commandBody(name: string, input = "") {
  const command = getCustomCommand(name);
  if (!command) throw new Error(`Missing fixture command: ${name}`);
  return command.run(input, {
    workspaceRoot: workspace,
    messages: [],
    sessionId: "ecosystem-command",
    modelConfig: { provider: "custom", model: "fixture", apiKey: "fixture-unused" },
    callModel: () => {
      throw new Error("fixture must not call a model");
    },
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-ecosystem-"));
  workspace = path.join(root, "project");
  user = path.join(root, "user");
  fs.mkdirSync(workspace);
  fs.mkdirSync(user);
  argv = process.argv;
  args();
  vi.stubEnv("WORKSPACE_ROOT", workspace);
  vi.stubEnv("CCR_USER_CONFIG_DIR", user);
  vi.stubEnv("CCR_COMPAT_CLAUDE", undefined);
  vi.stubEnv("CCR_SETTING_SOURCES", undefined);
  vi.stubEnv("CCR_MANAGED_SETTINGS", undefined);
  vi.stubEnv("CCR_ECOSYSTEM_NOTE", undefined);
  vi.stubEnv("CCR_USER_SKILLS_DIR", undefined);
  vi.stubEnv("CCR_USER_AGENTS_DIR", undefined);
  vi.stubEnv("CCR_USER_COMMANDS_DIR", undefined);
  vi.stubEnv("LLM_API_KEY", "fixture-unused");
  vi.stubEnv("LLM_PROVIDER", "custom");
  vi.stubEnv("LLM_MODEL", "fixture");
  vi.stubEnv("LLM_BASE_URL", "http://127.0.0.1:1/v1");
});

afterEach(async () => {
  await disposeLanguageServers();
  process.argv = argv;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetCustomCommands();
  resetSkills();
  removeCustomSubagentTypes();
  fs.rmSync(root, { recursive: true, force: true });
});

it("uses its independent user root by default and requires an explicit compatibility opt-in", () => {
  vi.stubEnv("CCR_USER_CONFIG_DIR", undefined);
  expect(userConfigRoot()).toBe(path.join(os.homedir(), ".claude-code-replica"));
  vi.stubEnv("CCR_COMPAT_CLAUDE", "1");
  expect(userConfigRoot()).toBe(path.join(os.homedir(), ".claude"));
  vi.stubEnv("CCR_USER_CONFIG_DIR", user);
  expect(userConfigRoot()).toBe(user);
});

it("merges enabled settings sources below explicit and managed settings", () => {
  write("user/settings.json", { model: "user", permissions: { deny: ["Read"] } });
  write("project/.claude/settings.json", { model: "project", permissions: { deny: ["Write"] } });
  write("project/.claude/settings.local.json", { model: "local", permissions: { deny: ["Edit"] } });
  const managed = write("managed.json", { model: "managed", permissions: { deny: ["Bash"] } });
  vi.stubEnv("CCR_MANAGED_SETTINGS", managed);
  args("--settings", JSON.stringify({ model: "explicit", permissions: { deny: ["Glob"] } }));
  expect(readSettings(workspace)).toMatchObject({
    model: "managed",
    permissions: { deny: ["Read", "Write", "Edit", "Glob", "Bash"] },
  });
  args("--setting-sources", "local,project");
  expect(readSettings(workspace).permissions).toEqual({ deny: ["Write", "Edit", "Bash"] });
});

it("does not apply a disabled user settings environment or a project environment", () => {
  write("user/settings.json", { env: { CCR_ECOSYSTEM_NOTE: "user" } });
  write("project/.claude/settings.json", { env: { CCR_ECOSYSTEM_NOTE: "project" } });
  args("--setting-sources", "project");
  loadConfig();
  expect(process.env.CCR_ECOSYSTEM_NOTE).toBeUndefined();
});

it.each(["inline", "file"])("applies the explicit %s settings environment", (kind) => {
  write("user/settings.json", { env: { CCR_ECOSYSTEM_NOTE: "user" } });
  const explicit = { env: { CCR_ECOSYSTEM_NOTE: "explicit" } };
  const file = write("explicit.json", explicit);
  args("--settings", kind === "inline" ? JSON.stringify(explicit) : file);
  loadConfig();
  expect(process.env.CCR_ECOSYSTEM_NOTE).toBe("explicit");
});

it("keeps managed settings above explicit env and keeps existing process env above both", () => {
  vi.stubEnv(
    "CCR_MANAGED_SETTINGS",
    write("managed.json", { env: { CCR_ECOSYSTEM_NOTE: "managed" } }),
  );
  args("--settings", JSON.stringify({ env: { CCR_ECOSYSTEM_NOTE: "explicit" } }));
  loadConfig();
  expect(process.env.CCR_ECOSYSTEM_NOTE).toBe("managed");
  vi.stubEnv("CCR_ECOSYSTEM_NOTE", "process");
  loadConfig();
  expect(process.env.CCR_ECOSYSTEM_NOTE).toBe("process");
});

it("can resolve a third-party provider from trusted settings credentials alone", () => {
  vi.stubEnv("LLM_API_KEY", undefined);
  args(
    "--setting-sources",
    "",
    "--settings",
    JSON.stringify({ env: { LLM_API_KEY: "explicit-fixture-key" } }),
  );
  expect(loadConfig().apiKey).toBe("explicit-fixture-key");
});

it("keeps project extension precedence, plugin namespaces and inline agents across workspace reload", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  write("user/skills/review/SKILL.md", "---\nname: review\n---\nuser skill");
  write("project/.claude/skills/review/SKILL.md", "---\nname: review\n---\nproject skill");
  write("user/commands/check.md", "user command");
  write("project/.claude/commands/check.md", "project command");
  write("user/agents/reviewer.md", "user agent");
  write("project/.claude/agents/reviewer.md", "project agent");
  write("project/.claude/plugins/demo/plugin.json", { name: "demo", version: "1.0.0" });
  write("project/.claude/plugins/demo/skills/review/SKILL.md", "plugin skill");
  write("project/.claude/plugins/demo/commands/check.md", "plugin command");
  write("project/.claude/plugins/demo/agents/reviewer.md", "plugin agent");
  reloadWorkspaceExtensions(workspace, { announce: false });
  expect(await skillBody("review")).toContain("project skill");
  expect(await skillBody("demo:review")).toContain("plugin skill");
  expect(await commandBody("check")).toMatchObject({ prompt: "project command" });
  expect(await commandBody("demo:check")).toMatchObject({ prompt: "plugin command" });
  expect(getSubagentType("reviewer")?.systemPrompt).toBe("project agent");
  expect(getSubagentType("demo:reviewer")?.systemPrompt).toBe("plugin agent");
  const next = path.join(root, "next");
  fs.mkdirSync(next);
  reloadWorkspaceExtensions(next, {
    announce: false,
    preserveAgents: [
      {
        name: "session-only",
        description: "inline",
        systemPrompt: "inline",
        toolNames: [],
        maxTurns: 2,
      },
    ],
  });
  expect(getSkill("demo:review")).toBeUndefined();
  expect(getSubagentType("demo:reviewer")).toBeUndefined();
  expect(getCustomCommand("demo:check")).toBeUndefined();
  expect(await skillBody("review")).toContain("user skill");
  expect(getSubagentType("session-only")?.systemPrompt).toBe("inline");
});

it.each([false, true])("starts and calls the selected MCP source, strict=%s", async (strict) => {
  const fixture = path.resolve("src/__tests__/fixtures/mock-mcp-envtool-stdio-server.mjs");
  const server = {
    command: process.execPath,
    args: [fixture],
    env: { MOCK_MCP_TAG: "selected", MOCK_MCP_TOOL: "probe" },
  };
  write("project/.claude/plugins/demo/plugin.json", {
    name: "demo",
    version: "1.0.0",
    mcpServers: { probe: server },
  });
  if (strict) {
    const explicit = write("explicit-mcp.json", { mcpServers: { chosen: server } });
    args("--strict-mcp-config", "--mcp-config", explicit);
  }
  const tools = await setupTools({ workspaceRoot: workspace, verbose: false });
  try {
    expect(tools.mcpManager.serverCount).toBe(1);
    const tool = tools.tools.find(
      (item) => item.name === (strict ? "mcp__chosen__probe" : "mcp__demo__probe__probe"),
    );
    if (!tool) throw new Error("Selected MCP fixture tool is missing");
    const result = await tool.call(
      { message: "ping" },
      { workspaceRoot: workspace, sessionId: "ecosystem-mcp", permissionMode: "bypassPermissions" },
    );
    expect(result.content).toBe("selected:ping");
    expect(result.error).toBeUndefined();
  } finally {
    await tools.mcpManager.disconnectAll();
  }
});

it.each([
  "project",
  "explicit",
  "disabled",
])("selects one complete plugin package across sources: %s", async (selected) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const fixture = pathToFileURL(
    path.resolve("src/__tests__/fixtures/mock-mcp-envtool-stdio-server.mjs"),
  ).href;
  const markers = new Map<string, string>();
  const server = (tag: string) => {
    const marker = path.join(root, `${tag}.started`);
    markers.set(tag, marker);
    return {
      command: process.execPath,
      args: [
        write(
          `${tag}-server.mjs`,
          `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)},'started');await import(${JSON.stringify(fixture)});`,
        ),
      ],
      env: { MOCK_MCP_TAG: tag },
    };
  };
  const personal = "user/plugins/demo";
  const project = "project/.claude/plugins/demo";
  write(`${personal}/plugin.json`, { name: "Demo", version: "1.0.0" });
  write(`${personal}/skills/review/SKILL.md`, "user review");
  write(`${personal}/agents/legacy.md`, "user-only agent");
  write(`${personal}/mcp.json`, { mcpServers: { probe: server("user") } });
  write("user/plugins/other/plugin.json", { name: "other", version: "1.0.0" });
  write("user/plugins/other/agents/helper.md", "unrelated agent");

  write(`${project}/plugin.json`, {
    name: "demo",
    version: "2.0.0",
    disabled: selected === "disabled",
    mcpServers: { probe: server("project") },
  });
  write(`${project}/skills/review/SKILL.md`, "project review");
  write(`${project}/commands/check.md`, "project-only command");
  if (selected === "explicit") {
    write("explicit/plugin.json", { name: "demo", version: "3.0.0", mcp: "mcp.json" });
    write("explicit/mcp.json", { mcpServers: { probe: server("explicit") } });
    write("explicit/skills/review/SKILL.md", "explicit review");
    args("--plugin-dir", path.join(root, "explicit"));
  }

  const { tools, mcpManager } = await setupTools({ workspaceRoot: workspace, verbose: false });
  try {
    expect(getSubagentType("Demo:legacy")).toBeUndefined();
    expect(getSubagentType("other:helper")?.systemPrompt).toBe("unrelated agent");
    expect(Boolean(getCustomCommand("demo:check"))).toBe(selected === "project");
    expect(mcpManager.serverCount).toBe(selected === "disabled" ? 0 : 1);
    const tool = tools.find((item) => item.name === "mcp__demo__probe__probe");
    if (selected === "disabled") {
      expect(getSkill("demo:review")).toBeUndefined();
      expect(tool).toBeUndefined();
    } else {
      expect(await skillBody("demo:review")).toContain(`${selected} review`);
      expect(
        await tool?.call(
          { message: "ping" },
          {
            workspaceRoot: workspace,
            sessionId: "ecosystem-plugin",
            permissionMode: "bypassPermissions",
          },
        ),
      ).toMatchObject({ content: `${selected}:ping` });
    }
    expect([...markers].filter(([, file]) => fs.existsSync(file)).map(([tag]) => tag)).toEqual(
      selected === "disabled" ? [] : [selected],
    );
  } finally {
    await mcpManager.disconnectAll();
  }
});

it("runs packaged LSP servers with independent names and stops the disabled plugin's process", async () => {
  const fixture = pathToFileURL(path.resolve("src/__tests__/fixtures/mock-lsp-server.mjs")).href;
  const serverSource = `import fs from 'node:fs';
fs.writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
await import(${JSON.stringify(fixture)});`;
  const config = (pluginRoot: string, marker: string, extension: string) => ({
    command: process.execPath,
    args: [`${pluginRoot}/server.mjs`, path.join(root, marker)],
    extensionToLanguage: { [extension]: "fixture" },
  });
  const alpha = { name: "alpha", version: "2.0.0", lspServers: "config/lsp.json" };
  write("explicit directory/plugin.json", alpha);
  write("explicit directory/config/lsp.json", {
    lspServers: { analyzer: config("${CCR_PLUGIN_ROOT}", "alpha.json", ".alpha") },
  });
  write("explicit directory/server.mjs", serverSource);
  write("user/plugins/alpha/plugin.json", {
    name: "Alpha",
    version: "1.0.0",
    lspServers: { analyzer: config("${CCR_PLUGIN_ROOT}", "shadowed.json", ".alpha") },
  });
  write("user/plugins/alpha/server.mjs", serverSource);
  write("beta source/plugin.json", {
    name: "beta",
    version: "1.0.0",
    lspServers: { analyzer: config("${CLAUDE_PLUGIN_ROOT}", "beta.json", ".beta") },
  });
  write("beta source/server.mjs", serverSource);
  installPlugin(workspace, path.join(root, "beta source"));
  write("project/example.alpha", "alpha");
  write("project/example.beta", "beta");
  const dir = path.join(root, "explicit directory");
  const navigate = (filePath: string) =>
    LspNavigationTool.call(
      { operation: "definition", filePath, line: 1, column: 1 },
      { workspaceRoot: workspace, sessionId: "ecosystem-lsp", permissionMode: "default" },
    );
  const marker = (name: string) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
  args("--plugin-dir", dir, "--safe-mode");
  expect((await navigate("example.alpha")).error).toContain("No language server configured");
  expect(fs.existsSync(path.join(root, "alpha.json"))).toBe(false);

  args("--plugin-dir", dir);
  for (const file of ["example.alpha", "example.beta"]) {
    const result = await navigate(file);
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.content)[0].range.start.line).toBe(2);
  }
  const alphaProcess = marker("alpha.json");
  const betaProcess = marker("beta.json");
  expect(path.resolve(alphaProcess.cwd)).toBe(workspace);
  expect(path.resolve(betaProcess.cwd)).toBe(workspace);
  expect(processIsAlive(alphaProcess.pid)).toBe(true);
  expect(processIsAlive(betaProcess.pid)).toBe(true);

  write("explicit directory/plugin.json", { ...alpha, disabled: true });
  await disposePluginLanguageServers(workspace, "alpha");
  expect(processIsAlive(alphaProcess.pid)).toBe(false);
  expect(processIsAlive(betaProcess.pid)).toBe(true);
  expect((await navigate("example.alpha")).error).toContain("No language server configured");
  expect(fs.existsSync(path.join(root, "shadowed.json"))).toBe(false);
  expect((await navigate("example.beta")).error).toBeUndefined();
  expect(marker("beta.json").pid).toBe(betaProcess.pid);
});

it("ignores malformed LSP entries without losing working servers in the same configuration", async () => {
  write("project/example.fixture", "fixture");
  write("user/lsp.json", {
    lspServers: {
      empty: null,
      broken: {
        command: process.execPath,
        args: [123],
        extensionToLanguage: { ".fixture": "fixture" },
      },
      valid: {
        command: process.execPath,
        args: [path.resolve("src/__tests__/fixtures/mock-lsp-server.mjs")],
        extensionToLanguage: { ".fixture": "fixture" },
      },
    },
  });
  const result = await LspNavigationTool.call(
    { operation: "definition", filePath: "example.fixture", line: 1, column: 1 },
    { workspaceRoot: workspace, sessionId: "ecosystem-lsp", permissionMode: "default" },
  );
  expect(result.error).toBeUndefined();
  expect(JSON.parse(result.content)[0].range.start.line).toBe(2);
});

it("locates ignored fields in a nested plugin while loading its supported components", async () => {
  const plugin = "project/.claude/plugins/nested";
  write(`${plugin}/.claude-plugin/plugin.json`, {
    name: "nested",
    version: "1.0.0",
    agents: "components/deep/reviewers",
    agentsRoot: "diagnostic-private-value",
  });
  write(
    `${plugin}/components/deep/reviewers/code/check.md`,
    "---\ndescription: Review code\ntools: Read\npermissionMod: never\n---\nReview a change.",
  );
  write(
    `${plugin}/skills/check/SKILL.md`,
    "---\ndescription: Apply checks\ndisallow-tools: Bash\n---\nCheck code.",
  );
  write(
    `${plugin}/commands/quality/check.md`,
    "---\ndescription: Run check\nargument-hints: unused\n---\nCheck $ARGUMENTS",
  );
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    reloadWorkspaceExtensions(workspace, { announce: false });
    reloadWorkspaceExtensions(workspace, { announce: false });
    expect(getSubagentType("nested:check")).toMatchObject({ description: "Review code" });
    expect(getSkill("nested:check")).toMatchObject({ description: "Apply checks" });
    expect(await commandBody("nested:check", "fixture")).toMatchObject({ prompt: "Check fixture" });
    for (const [file, key] of [
      ["plugin.json", "agentsRoot"],
      ["code/check.md", "permissionMod"],
      ["SKILL.md", "disallow-tools"],
      ["quality/check.md", "argument-hints"],
    ]) {
      const suffix = file.replaceAll("/", path.sep);
      expect(
        warn.mock.calls.filter(([message]) => String(message).includes(`${suffix}: ${key}`)),
      ).toHaveLength(1);
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain("diagnostic-private-value");
  } finally {
    warn.mockRestore();
  }
});

it("installs and runs marketplace components while checking the active dependency", async () => {
  const requests: string[] = [];
  const manifest = {
    name: "code-tools",
    version: "1.0.0",
    dependencies: { Base: "^2.0.0" },
    mcpServers: "servers/mcp.json",
    lspServers: "servers/lsp.json",
  };
  const redirects: Record<string, string> = {
    "/catalog": "/registry/catalog.json",
    "/registry/plugins/code-tools.json": "/packages/code-tools/plugin.json",
  };
  const mcpConfig = {
    mcpServers: {
      probe: {
        command: process.execPath,
        args: [path.resolve("src/__tests__/fixtures/mock-mcp-envtool-stdio-server.mjs")],
        env: { MOCK_MCP_TAG: "marketplace" },
      },
    },
  };
  const routes: Record<string, unknown> = {
    "/registry/catalog.json": {
      plugins: [
        { name: manifest.name, version: manifest.version, source: "plugins/code-tools.json" },
      ],
    },
    "/packages/code-tools/plugin.json": manifest,
    "/packages/code-tools/servers/mcp.json": mcpConfig,
    "/packages/code-tools/servers/lsp.json": {
      lspServers: {
        analyzer: {
          command: process.execPath,
          args: [path.resolve("src/__tests__/fixtures/mock-lsp-server.mjs")],
          extensionToLanguage: { ".market": "market" },
        },
      },
    },
    "/invalid-catalog": { entries: [] },
  };
  const server = http.createServer((request, response) => {
    const resource = request.url ?? "/";
    requests.push(resource);
    if (redirects[resource]) {
      response.writeHead(302, { Location: redirects[resource] }).end();
    } else if (Object.hasOwn(routes, resource)) {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(routes[resource]));
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const context = { workspaceRoot: workspace } as CommandContext;
  try {
    write("user/plugins/base/plugin.json", { name: "base", version: "2.1.0" });
    write("project/example.market", "market");
    const { port } = server.address() as { port: number };
    await pluginCommand.run(`marketplace add http://127.0.0.1:${port}/catalog`, context);
    await pluginCommand.run(`marketplace add http://127.0.0.1:${port}/invalid-catalog`, context);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("Marketplace index must contain a plugins array"),
    );
    await pluginCommand.run("install code-tools", context);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Installed plugin code-tools@1.0.0"));
    expect(requests).toEqual(expect.arrayContaining(Object.keys(routes)));
    const mcpPath = path.join(workspace, ".claude", "plugins", "code-tools", "servers", "mcp.json");
    expect(discoverMCPConfigs(workspace)).toContainEqual({
      path: mcpPath,
      scope: "plugin",
      pluginDir: path.join(workspace, ".claude", "plugins", "code-tools"),
    });
    expect(JSON.parse(fs.readFileSync(mcpPath, "utf8"))).toEqual(mcpConfig);
    expect(checkPluginDependencies(workspace)).toEqual([]);
    const { tools, mcpManager } = await setupTools({ workspaceRoot: workspace, verbose: false });
    try {
      const probe = tools.find((tool) => tool.name === "mcp__code-tools__probe__probe");
      expect(mcpManager.serverCount).toBe(1);
      expect(
        await probe?.call(
          { message: "ping" },
          {
            workspaceRoot: workspace,
            sessionId: "ecosystem-marketplace",
            permissionMode: "default",
          },
        ),
      ).toMatchObject({ content: "marketplace:ping" });
    } finally {
      await mcpManager.disconnectAll();
    }
    const result = await LspNavigationTool.call(
      { operation: "definition", filePath: "example.market", line: 1, column: 1 },
      { workspaceRoot: workspace, sessionId: "ecosystem-marketplace", permissionMode: "default" },
    );
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.content)[0].range.start.line).toBe(2);

    write("project/.claude/plugins/base-copy/plugin.json", { name: "base", version: "1.9.0" });
    await pluginCommand.run("list", context);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("code-tools requires Base@^2.0.0, found 1.9.0"),
    );
    args(
      "--plugin-dir",
      path.dirname(write("override/plugin.json", { name: "Base", version: "2.2.0" })),
    );
    expect(checkPluginDependencies(workspace)).toEqual([]);
    write("override/plugin.json", { name: "Base", version: "2.2.0", disabled: true });
    expect(checkPluginDependencies(workspace)).toEqual(["code-tools requires Base@^2.0.0"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("checks exact and wildcard dependency ranges and skips disabled consumers", () => {
  write("user/plugins/versions/plugin.json", {
    name: "versions",
    version: "1.0.0",
    dependencies: { exact: "2.0.0", family: "1.x.x", malformed: "not a range" },
  });
  write("user/plugins/exact/plugin.json", { name: "exact", version: "2.0.1" });
  write("user/plugins/family/plugin.json", { name: "family", version: "1.8.2" });
  expect(checkPluginDependencies(workspace)).toEqual([
    "versions requires exact@2.0.0, found 2.0.1",
    "versions declares an invalid version range for malformed: not a range",
  ]);
  write("project/.claude/plugins/versions/plugin.json", {
    name: "Versions",
    version: "2.0.0",
    disabled: true,
    dependencies: { missing: "1.0.0" },
  });
  expect(checkPluginDependencies(workspace)).toEqual([]);
});

it("switches plugin commands and MCP connections in a single real REPL session", async () => {
  vi.stubEnv("CCR_TRUST_STORE", path.join(root, "trusted-hooks.json"));
  const fixture = pathToFileURL(
    path.resolve("src/__tests__/fixtures/mock-mcp-envtool-stdio-server.mjs"),
  ).href;
  const startup = write(
    "start-probe.mjs",
    `import fs from 'node:fs';
fs.writeFileSync(process.env.PROBE_PID_FILE, String(process.pid));
if (process.env.MOCK_MCP_TAG === 'target') {
  process.env.MOCK_MCP_TAG = fs.readFileSync('workspace-label.txt', 'utf8');
}
await import(${JSON.stringify(fixture)});`,
  );
  const definition = (tag: string) => ({
    command: process.execPath,
    args: [startup],
    env: { MOCK_MCP_TAG: tag, PROBE_PID_FILE: path.join(root, `${tag}.pid`) },
  });
  write("demo source/plugin.json", {
    name: "demo",
    version: "1.0.0",
    mcpServers: { probe: definition("plugin") },
  });
  write("demo source/commands/check.md", "PLUGIN_COMMAND_BODY");
  installPlugin(workspace, path.join(root, "demo source"));
  const hook = write(
    "hook.mjs",
    "import fs from 'node:fs'; fs.appendFileSync(process.argv[2], 'ran\\n');",
  );
  const hookSettings = (tag: string) => ({
    hooks: {
      UserPromptSubmit: [
        {
          hooks: [
            {
              type: "command",
              command: `"${process.execPath}" "${hook}" "${path.join(root, tag)}"`,
            },
          ],
        },
      ],
    },
  });
  const pluginSettings = hookSettings("plugin.hook");
  const projectSettings = hookSettings("project.hook");
  write("project/.claude/plugins/demo/hooks/hooks.json", pluginSettings);
  write("project/.claude/settings.json", projectSettings);
  trustHooksConfig(
    path.join(workspace, ".claude", "plugins", "demo"),
    hooksConfigFingerprint(parseHooksConfig(pluginSettings)),
  );
  trustHooksConfig(workspace, hooksConfigFingerprint(parseHooksConfig(projectSettings)));
  write("user/mcp.json", { mcpServers: { stable: definition("stable") } });
  write("other/README.md", "another workspace");
  write("project/workspace-label.txt", "original workspace");
  write("target/workspace-label.txt", "destination workspace");
  write("target/.claude/plugins/demo/plugin.json", { name: "demo", version: "2.0.0" });
  write("target/.claude/plugins/demo/mcp.json", { mcpServers: { probe: definition("target") } });

  const plugin = "mcp__demo__probe__probe";
  const stable = "mcp__stable__probe";
  const phases = [
    "PLUGIN_START",
    "PLUGIN_COMMAND_UPDATED",
    "PLUGIN_DISABLED",
    "PLUGIN_COMMAND_BODY",
    "PLUGIN_RELOADED",
    "PLUGIN_REMOVED",
    "PLUGIN_INSTALLED",
    "PLUGIN_AFTER_CD",
    "PLUGIN_DESTINATION",
  ];
  const observations: Record<
    string,
    {
      tools: string[];
      pluginPid: number;
      pluginAlive: boolean;
      stablePid: number;
      hookRuns: number;
    }
  > = {};
  const probeResults: Record<string, string> = {};
  const pid = (tag: string) => Number(fs.readFileSync(path.join(root, `${tag}.pid`), "utf8"));
  const hookRuns = (tag: string) => {
    const file = path.join(root, `${tag}.hook`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").length : 0;
  };
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { messages, tools } = JSON.parse(raw);
    const lastUser = messages.findLastIndex((message: { role: string }) => message.role === "user");
    const user = JSON.stringify(messages[lastUser]?.content);
    const phase = phases.find((name) => user.includes(name));
    const toolNames: string[] = (tools ?? []).map(
      (tool: { function: { name: string } }) => tool.function.name,
    );
    if (phase && !observations[phase]) {
      const pluginPid = pid(phase === "PLUGIN_DESTINATION" ? "target" : "plugin");
      observations[phase] = {
        tools: toolNames,
        pluginPid,
        pluginAlive: processIsAlive(pluginPid),
        stablePid: pid("stable"),
        hookRuns: hookRuns("plugin"),
      };
      if (phase === "PLUGIN_START") {
        write("project/.claude/plugins/demo/commands/check.md", "PLUGIN_COMMAND_UPDATED");
      } else if (phase === "PLUGIN_DISABLED") {
        write("project/.claude/plugins/demo/commands/check.md", "PLUGIN_COMMAND_BODY");
      }
    }
    const toolResult = messages
      .slice(lastUser + 1)
      .find((message: { role: string }) => message.role === "tool");
    if (phase && toolResult) probeResults[phase] = String(toolResult.content);
    const call =
      (phase === "PLUGIN_COMMAND_BODY" || phase === "PLUGIN_DESTINATION") &&
      !toolResult &&
      toolNames.includes(plugin);
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: phase === "PLUGIN_DESTINATION" ? "destination-probe" : "reload-probe",
              type: "function",
              function: {
                name: plugin,
                arguments: JSON.stringify({ message: "ping" }),
              },
            },
          ],
        }
      : { content: "probe finished" };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as { port: number };
    const run = promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
        path.resolve("src/cli.ts"),
        "--no-tui",
        "--tools",
        `${plugin},${stable}`,
      ],
      {
        cwd: workspace,
        env: {
          ...process.env,
          LLM_BASE_URL: `http://127.0.0.1:${port}/v1`,
          CCR_AUTO_MEMORY_EXTRACT: "0",
          PERMISSION_MODE: "bypassPermissions",
        },
        encoding: "utf8",
        timeout: 30000,
        windowsHide: true,
      },
    );
    run.child.stdin?.end(
      [
        "PLUGIN_START",
        "/demo:check",
        "/plugin disable demo",
        "PLUGIN_DISABLED",
        "/plugin enable demo",
        "/demo:check",
        "/plugin reload",
        "PLUGIN_RELOADED",
        "/plugin remove demo",
        "PLUGIN_REMOVED",
        '/plugin install "../demo source"',
        "PLUGIN_INSTALLED",
        "/cd ../other",
        "PLUGIN_AFTER_CD",
        "/cd ../target",
        "PLUGIN_DESTINATION",
        "exit",
        "",
      ].join("\n"),
    );
    await run;
    const live = { tools: expect.arrayContaining([plugin, stable]), pluginAlive: true };
    const absent = { tools: [stable], pluginAlive: false };
    expect(observations.PLUGIN_START).toMatchObject({ ...live, hookRuns: 1 });
    expect(observations.PLUGIN_COMMAND_UPDATED).toMatchObject({
      ...live,
      hookRuns: 2,
      pluginPid: observations.PLUGIN_START.pluginPid,
    });
    expect(observations.PLUGIN_DISABLED).toMatchObject({ ...absent, hookRuns: 2 });
    expect(observations.PLUGIN_COMMAND_BODY).toMatchObject({ ...live, hookRuns: 3 });
    expect(observations.PLUGIN_RELOADED).toMatchObject({ ...live, hookRuns: 4 });
    expect(observations.PLUGIN_REMOVED).toMatchObject({ ...absent, hookRuns: 4 });
    expect(observations.PLUGIN_INSTALLED).toMatchObject({ ...live, hookRuns: 4 });
    expect(observations.PLUGIN_AFTER_CD).toMatchObject({ ...absent, hookRuns: 4 });
    expect(observations.PLUGIN_DESTINATION).toMatchObject({ ...live, hookRuns: 4 });
    const connectionPids = [
      observations.PLUGIN_START.pluginPid,
      observations.PLUGIN_COMMAND_BODY.pluginPid,
      observations.PLUGIN_RELOADED.pluginPid,
      observations.PLUGIN_INSTALLED.pluginPid,
    ];
    expect(new Set(connectionPids).size).toBe(connectionPids.length);
    expect(
      new Set(Object.values(observations).map((observation) => observation.stablePid)).size,
    ).toBe(1);
    expect(hookRuns("project")).toBeGreaterThanOrEqual(6);
    expect(probeResults.PLUGIN_COMMAND_BODY).toContain("plugin:ping");
    expect(probeResults.PLUGIN_DESTINATION).toContain("destination workspace:ping");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 40000);

it("switches trusted project hooks on /cd and keeps the user hook active once per turn", async () => {
  const other = path.join(root, "other");
  vi.stubEnv("CCR_TRUST_STORE", path.join(root, "hooks-trust.json"));
  const output = path.join(root, "hook-runs.jsonl");
  const hook = write(
    "scope-hook.mjs",
    `import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(process.argv[2], JSON.stringify([
  process.argv[3], input.prompt, realpathSync.native(process.cwd()), realpathSync.native(input.cwd),
]) + '\\n');`,
  );
  const hookSettings = (source: string) => ({
    hooks: {
      UserPromptSubmit: [
        {
          hooks: [
            { type: "command", command: `"${process.execPath}" "${hook}" "${output}" ${source}` },
          ],
        },
      ],
    },
  });
  write("user/settings.json", hookSettings("user"));
  for (const directory of [workspace, other]) {
    const label = path.basename(directory);
    const settings = hookSettings(label);
    write(path.join(label, ".claude", "settings.json"), settings);
    trustHooksConfig(directory, hooksConfigFingerprint(parseHooksConfig(settings)));
  }
  const untrusted = path.join(root, "untrusted");
  write("untrusted/.claude/settings.json", hookSettings("untrusted"));
  let queries = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    queries++;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const run = promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
        path.resolve("src/cli.ts"),
        "--no-tui",
      ],
      {
        cwd: workspace,
        env: {
          ...process.env,
          LLM_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          CCR_AUTO_MEMORY_EXTRACT: "0",
        },
        encoding: "utf8",
        timeout: 25_000,
        windowsHide: true,
      },
    );
    run.child.stdin?.end(
      "first\n/cd ../other\nsecond\n/cd ../untrusted\nthird\n/cd ../project\nfourth\nexit\n",
    );
    const { stderr } = await run;
    expect(stderr).toContain("project hooks were NOT loaded (untrusted)");
    expect(queries).toBe(4);
    const runs = fs
      .readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const projectCwd = fs.realpathSync.native(workspace);
    const otherCwd = fs.realpathSync.native(other);
    const untrustedCwd = fs.realpathSync.native(untrusted);
    // User hook commands stay anchored to the startup cwd while stdin follows /cd.
    expect(runs).toEqual([
      ["user", "first", projectCwd, projectCwd],
      ["project", "first", projectCwd, projectCwd],
      ["user", "second", projectCwd, otherCwd],
      ["other", "second", otherCwd, otherCwd],
      ["user", "third", projectCwd, untrustedCwd],
      ["user", "fourth", projectCwd, projectCwd],
      ["project", "fourth", projectCwd, projectCwd],
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 40_000);

it("loads its configured user instructions and reports unsupported settings without dropping known fields", () => {
  write("user/CLAUDE.md", "independent user instructions");
  write("project/AGENTS.md", "project instructions");
  const rendered = renderInstructions(loadProjectInstructions(workspace));
  expect(rendered).toContain("independent user instructions");
  expect(rendered).toContain("project instructions");
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(
    warnUnknownSettings({ model: "fixture", env: {}, subagents: {}, misspelledModel: true }),
  ).toEqual(["misspelledModel"]);
  expect(warning).toHaveBeenCalledWith(expect.stringContaining("misspelledModel"));
});

it("discovers only explicit MCP configs under strict mode, and ignores project .mcp.json by default", () => {
  const explicit = write("explicit-mcp.json", { mcpServers: {} });
  const personal = write("user/mcp.json", { mcpServers: {} });
  const project = write("project/.claude/mcp.json", { mcpServers: {} });
  const official = write("project/.mcp.json", { mcpServers: {} });
  args("--mcp-config", explicit);
  expect(discoverMCPConfigs(workspace)).toEqual([
    { path: explicit, scope: "explicit" },
    { path: personal, scope: "user" },
    { path: project, scope: "project" },
  ]);
  args("--strict-mcp-config", "--mcp-config", explicit);
  expect(discoverMCPConfigs(workspace)).toEqual([{ path: explicit, scope: "explicit" }]);
  args();
  vi.stubEnv("CCR_COMPAT_CLAUDE", "1");
  expect(discoverMCPConfigs(workspace)).toContainEqual({ path: official, scope: "project" });
});

it.each([
  "strict",
  "disabled",
  "disabled-name",
  "invalid",
])("does not start a plugin inline MCP server excluded by %s", async (mode) => {
  const marker = path.join(root, "server-started");
  const fixture = pathToFileURL(
    path.resolve("src/__tests__/fixtures/mock-mcp-envtool-stdio-server.mjs"),
  ).href;
  const entry = write(
    "inline-server.mjs",
    `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)},'started');await import(${JSON.stringify(fixture)});`,
  );
  const server = {
    type: "stdio",
    command: process.execPath,
    args: [entry],
    ...(mode === "disabled" ? { disabled: true } : {}),
  };
  write("project/.claude/plugins/demo/plugin.json", {
    name: "demo",
    version: "1.0.0",
    mcpServers: { probe: mode === "invalid" ? null : server },
  });
  if (mode === "strict") args("--strict-mcp-config");
  if (mode === "disabled-name")
    write("project/.claude/settings.json", { disabledMcpjsonServers: ["probe"] });
  const tools = await setupTools({ workspaceRoot: workspace, verbose: false });
  try {
    expect(fs.existsSync(marker)).toBe(false);
    expect(tools.mcpManager.serverCount).toBe(0);
  } finally {
    await tools.mcpManager.disconnectAll();
  }
});
