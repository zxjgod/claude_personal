// ============================================================
// Slash Commands — registry (M18 directory split)
// ============================================================
// index.ts assembles every command from src/commands/<name>.ts here.
// commands.ts re-exports this so existing imports (`from "./commands.js"`)
// keep working unchanged.
// ============================================================

import { listUserSkills } from "../skills.js";
import { sanitizeTerminalText } from "../tui/terminal-width.js";
import { agentsCommand } from "./agents.js";
// M18 new commands
import { branchCommand } from "./branch.js";
import { cdCommand } from "./cd.js";
import { clearCommand } from "./clear.js";
import { commitCommand } from "./commit.js";
import { compactCommand } from "./compact.js";
import { contextCommand } from "./context.js";
import { copyCommand } from "./copy.js";
import { costCommand } from "./cost.js";
import { diffCommand } from "./diff.js";
import { doctorCommand } from "./doctor.js";
import { effortCommand } from "./effort.js";
import { exportCommand } from "./export.js";
import { goalCommand } from "./goal.js";
import helpCommand, { bindCommandList } from "./help.js";
import { hooksCommand } from "./hooks.js";
import { initCommand } from "./init.js";
import { getCustomCommands } from "./loadCommandsDir.js";
import { loopCommand } from "./loop.js";
import { mcpCommand } from "./mcp.js";
import { memoryCommand } from "./memory.js";
import { memoryApprovalCommand } from "./memory-approval.js";
import { modeCommand } from "./mode.js";
import { modelCommand } from "./model.js";
import { EXIT_COMMAND_NAME, isSlashCommandName } from "./names.js";
import { outputStyleCommand } from "./output-style.js";
import { permissionsCommand } from "./permissions.js";
import { pluginCommand } from "./plugin.js";
import { prCommand } from "./pr.js";
import { resumeCommand } from "./resume.js";
import { reviewCommand } from "./review.js";
import { rewindCommand } from "./rewind.js";
import { scheduleCommand } from "./schedule.js";
import { sessionsCommand } from "./sessions.js";
import { skillsCommand } from "./skills.js";
import { statusCommand } from "./status.js";
import { themeCommand } from "./theme.js";
import { todosCommand } from "./todos.js";
import { toolsCommand } from "./tools.js";
import type { CommandCatalogEntry, SlashCommand } from "./types.js";
import { vimCommand } from "./vim.js";
import { workflowsCommand } from "./workflows.js";

/** All built-in slash commands, in display order. */
export const COMMANDS: SlashCommand[] = [
  helpCommand,
  clearCommand,
  modelCommand,
  compactCommand,
  doctorCommand,
  sessionsCommand,
  resumeCommand,
  permissionsCommand,
  modeCommand,
  statusCommand,
  cdCommand,
  costCommand,
  toolsCommand,
  todosCommand,
  contextCommand,
  diffCommand,
  memoryCommand,
  memoryApprovalCommand,
  initCommand,
  effortCommand,
  commitCommand,
  prCommand,
  pluginCommand,
  agentsCommand,
  skillsCommand,
  exportCommand,
  mcpCommand,
  themeCommand,
  // M18
  branchCommand,
  reviewCommand,
  rewindCommand,
  hooksCommand,
  scheduleCommand,
  loopCommand,
  goalCommand,
  vimCommand,
  outputStyleCommand,
  workflowsCommand,
  copyCommand,
];

let previousConflicts = new Set<string>();

/**
 * Live slash catalog shared by help, completion, and pickers. Dispatch order is
 * mirrored here: built-ins win, then disk commands, then user-invocable skills.
 */
export function getAvailableCommands({ reportConflicts = false } = {}): CommandCatalogEntry[] {
  const catalog: CommandCatalogEntry[] = [];
  const owners = new Map<string, string>([[EXIT_COMMAND_NAME, "session exit"]]);
  const conflicts = new Set<string>();
  const append = (
    entry: CommandCatalogEntry & { sourcePath?: string; disableModelInvocation?: boolean },
    kind: "built-in command" | "custom command" | "skill",
  ): void => {
    const { name, description, argumentHint } = entry;
    const owner = entry.sourcePath ? `${kind} (${entry.sourcePath})` : kind;
    const key = name.toLowerCase();
    const winner = owners.get(key);
    if (winner || !isSlashCommandName(name)) {
      if (reportConflicts) {
        const reason = winner
          ? `/${name} is reserved by ${winner}.`
          : `${JSON.stringify(name)} must be a single printable word.`;
        const hint =
          kind === "skill" && !entry.disableModelInvocation ? " Available via Skill." : "";
        conflicts.add(
          `Hidden slash entry from ${owner}. ${reason} Rename the extension to expose it in the slash menu.${hint}`,
        );
      }
      return;
    }
    owners.set(key, owner);
    catalog.push({ name, description, ...(argumentHint ? { argumentHint } : {}) });
  };
  for (const command of COMMANDS) append(command, "built-in command");
  for (const command of getCustomCommands().values()) append(command, "custom command");
  for (const skill of listUserSkills()) append(skill, "skill");
  if (reportConflicts) {
    for (const warning of conflicts) {
      if (!previousConflicts.has(warning))
        console.warn(sanitizeTerminalText(warning).replace(/[\r\n]/g, " "));
    }
    previousConflicts = conflicts;
  }
  return catalog;
}

// /help resolves the same live catalog used by raw/Ink completion and pickers.
bindCommandList(getAvailableCommands);
