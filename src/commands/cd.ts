// ============================================================
// /cd — change the session's working directory mid-conversation
// ============================================================

import * as fs from "node:fs";
import * as path from "node:path";
import chalk from "chalk";
import { clearCwd } from "../tools/session-cwd.js";
import { sanitizeTerminalText } from "../tui/terminal-width.js";
import { activeWorkspace, canChangeWorkspace, rememberWorkspace } from "../worktrees.js";
import type { SlashCommand } from "./types.js";

export const cdCommand: SlashCommand = {
  name: "cd",
  description: "Change the working directory for this session",
  run: async (args, ctx): Promise<undefined> => {
    const prev = activeWorkspace(ctx.sessionId, ctx.workspaceRoot);
    if (!args.trim()) {
      console.log(chalk.dim(`  Current workspace: ${sanitizeTerminalText(prev)}`));
      console.log(chalk.dim("  Usage: /cd <path>"));
      return;
    }

    if (!ctx.setWorkspaceRoot) {
      console.log(chalk.red("  /cd is not available in this session."));
      return;
    }

    // Resolve relative to the CURRENT root (matching `cd` semantics), so a
    // chain of `/cd a` then `/cd b` composes like the shell.
    const target = path.resolve(prev, args.trim());
    let isDir = false;
    try {
      isDir = fs.statSync(target).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      console.log(chalk.red(`  Not a directory: ${sanitizeTerminalText(args.trim())}`));
      return;
    }

    if (!canChangeWorkspace(ctx.sessionId, target)) {
      console.log(
        chalk.red("  Outside the active worktree. Use ExitWorktree (action: keep) before /cd."),
      );
      return;
    }
    const ok = await ctx.setWorkspaceRoot(target);
    if (ok) {
      rememberWorkspace(ctx.sessionId, target);
      clearCwd(ctx.sessionId);
      console.log(
        chalk.green(`  Workspace: ${sanitizeTerminalText(prev)} → ${sanitizeTerminalText(target)}`),
      );
    } else {
      console.log(chalk.red(`  Could not change workspace to: ${sanitizeTerminalText(target)}`));
    }
  },
};

export default cdCommand;
