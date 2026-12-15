import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadWorkspaceExtensions, reloadWorkspaceExtensions } from "../cli-tools.js";
import { getCustomCommand, resetCustomCommands } from "../commands/loadCommandsDir.js";
import { type CommandContext, getAvailableCommands, handleSlashCommand } from "../commands.js";
import { getSkill, resetSkills } from "../skills.js";
import { getSubagentType, removeCustomSubagentTypes, type SubagentType } from "../subagents.js";
import { SkillTool } from "../tools/breadth/orchestration.js";

let temp: string;
let workspaceA: string;
let workspaceB: string;
let plugin: string;
let originalArgv: string[];
let originalConfigDir: string | undefined;

function writeCommand(root: string, name: string, body = name): void {
  const dir = path.join(root, ".claude", "commands");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), body);
}

function writeSkill(root: string, name: string, frontmatter = ""): void {
  const dir = path.join(root, ".claude", "skills", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\ndescription: ${name}\n${frontmatter}---\n${name} body`,
  );
}

function writeAgent(root: string, name: string): void {
  const dir = path.join(root, ".claude", "agents");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), `${name} system prompt`);
}

function writeUserExtensions(configRoot: string): void {
  for (const [kind, name, file] of [
    ["commands", "UserCmd", "UserCmd.md"],
    ["agents", "UserAgent", "UserAgent.md"],
  ] as const) {
    const dir = path.join(configRoot, kind);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), `${name} body`);
  }
  const skillDir = path.join(configRoot, "skills", "UserSkill");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\ndescription: UserSkill\n---\nUserSkill body",
  );
}

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "ccr-workspace-ext-"));
  workspaceA = path.join(temp, "a");
  workspaceB = path.join(temp, "b");
  plugin = path.join(temp, "explicit plugin");
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });
  originalArgv = process.argv;
  originalConfigDir = process.env.CCR_USER_CONFIG_DIR;
  process.env.CCR_USER_CONFIG_DIR = path.join(temp, "user-config");
  writeUserExtensions(process.env.CCR_USER_CONFIG_DIR);
  for (const [root, name] of [
    [workspaceA, "Old"],
    [workspaceB, "New"],
  ] as const) {
    writeCommand(root, `${name}Cmd`);
    writeSkill(root, `${name}Skill`);
    writeAgent(root, `${name}Agent`);
  }
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(
    path.join(plugin, "plugin.json"),
    JSON.stringify({ name: "plug", version: "1.0.0" }),
  );
  writeCommand(plugin, "PlugCmd");
  writeSkill(plugin, "PlugSkill");
  writeAgent(plugin, "PlugAgent");
  process.argv = [...originalArgv, "--plugin-dir", plugin];
});

afterEach(() => {
  vi.restoreAllMocks();
  process.argv = originalArgv;
  if (originalConfigDir === undefined) delete process.env.CCR_USER_CONFIG_DIR;
  else process.env.CCR_USER_CONFIG_DIR = originalConfigDir;
  resetCustomCommands();
  resetSkills();
  removeCustomSubagentTypes();
  fs.rmSync(temp, { recursive: true, force: true });
});

describe("workspace extension reload", () => {
  it("reports conflicting slash entries once on interactive discovery and keeps model access independent", async () => {
    writeCommand(workspaceA, "ExIt", "wrong exit");
    writeCommand(workspaceA, "HELP", "wrong help");
    writeCommand(plugin, "ChEcK", "plugin command");
    writeSkill(plugin, "check", "disable-model-invocation: true\n");
    writeSkill(workspaceA, "spaced", "name: Code Review\n");
    writeSkill(workspaceA, "padded", 'name: "  Clean-Name  "\n');
    writeSkill(workspaceA, "model-only", "name: help\nuser-invocable: false\n");
    writeSkill(workspaceA, "exit");
    const ctx = {
      workspaceRoot: workspaceA,
      sessionId: "conflicts",
      permissionMode: "default",
    } as const;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    reloadWorkspaceExtensions(workspaceA, { announce: false });
    const catalog = getAvailableCommands().map(({ name }) => name);
    expect(catalog).toContain("plug:ChEcK");
    expect(catalog).not.toContain("plug:check");
    expect(catalog).not.toContain("ExIt");
    expect(catalog).not.toContain("exit");
    expect(catalog).not.toContain("Code Review");
    expect(catalog).toContain("Clean-Name");
    expect(warn).not.toHaveBeenCalled();

    getAvailableCommands({ reportConflicts: true });
    const warnings = warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toHaveLength(5);
    expect(warnings.find((w) => w.includes("plug:check"))).toContain(
      path.join("skills", "check", "SKILL.md"),
    );
    expect(warnings.find((w) => w.includes("plug:check"))).toContain(
      path.join("commands", "ChEcK.md"),
    );
    expect(warnings.find((w) => w.includes("Code Review"))).toContain("Available via Skill");
    expect(warnings.find((w) => w.includes("HELP.md"))).toContain("built-in command");
    expect(warnings.find((w) => w.includes("ExIt.md"))).toContain("session exit");
    expect(warnings.find((w) => w.includes("plug:check"))).not.toContain("Available via Skill");
    getAvailableCommands({ reportConflicts: true });
    expect(warn).toHaveBeenCalledTimes(warnings.length);
    expect(log).not.toHaveBeenCalled();

    expect(await handleSlashCommand("/EXIT", ctx as CommandContext)).toEqual({
      handled: true,
      exit: true,
    });
    expect(await handleSlashCommand("/exit extra", ctx as CommandContext)).toEqual({
      handled: true,
    });
    expect(await handleSlashCommand("/PLUG:CHECK", ctx as CommandContext)).toMatchObject({
      prompt: "plugin command",
    });
    for (const [name, body] of [
      ["exit", "exit body"],
      ["Code Review", "spaced body"],
      ["help", "model-only body"],
    ]) {
      const result = await SkillTool.call({ skill: name }, ctx);
      expect(result.error).toBeUndefined();
      expect(result.content).toContain(body);
    }
  });

  it("drops old project entries and restores user, explicit-plugin, and inline sources", () => {
    const inline: SubagentType = {
      name: "inline",
      description: "session inline",
      toolNames: [],
      systemPrompt: "inline prompt",
    };
    loadWorkspaceExtensions(workspaceA, { announce: false, preserveAgents: [inline] });
    expect(getCustomCommand("oldcmd")).toBeDefined();
    expect(getSkill("oldskill")).toBeDefined();
    expect(getSubagentType("OldAgent")).toBeDefined();

    reloadWorkspaceExtensions(workspaceB, { announce: false, preserveAgents: [inline] });

    expect(getCustomCommand("oldcmd")).toBeUndefined();
    expect(getSkill("oldskill")).toBeUndefined();
    expect(getSubagentType("OldAgent")).toBeUndefined();
    expect(getCustomCommand("NEWCMD")?.name).toBe("NewCmd");
    expect(getSkill("NEWSKILL")?.name).toBe("NewSkill");
    expect(getSubagentType("NewAgent")?.systemPrompt).toBe("NewAgent system prompt");

    expect(getCustomCommand("usercmd")).toBeDefined();
    expect(getSkill("userskill")).toBeDefined();
    expect(getSubagentType("UserAgent")).toBeDefined();
    expect(getCustomCommand("plug:plugcmd")).toBeDefined();
    expect(getSkill("plug:plugskill")).toBeDefined();
    expect(getSubagentType("plug:PlugAgent")).toBeDefined();
    expect(getSubagentType("inline")).toEqual(inline);
    expect(getSkill("deep-research")).toBeDefined();
    expect(getSubagentType("general")?.source).toBe("built-in");
  });
});
