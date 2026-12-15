// /pr — draft a PR description from commits and changes against a base branch
import chalk from "chalk";
import { type GitDiffSummary, gatherDiffSummary, suggestCommitSubject } from "../git-context.js";
import { sanitizeTerminalText } from "../tui/terminal-width.js";
import { terminalColors } from "../tui/theme.js";
import { activeWorkspace } from "../worktrees.js";
import type { SlashCommand } from "./types.js";

export const prCommand: SlashCommand = {
  name: "pr",
  description: "Draft a PR description against a base branch (/pr [--base <ref>])",
  run: async (args, ctx): Promise<undefined> => {
    const base = /^--base\s+(\S+)$/i.exec(args)?.[1];
    if (args && !base) {
      console.log(terminalColors.warning("  Usage: /pr [--base <branch-or-ref>]"));
      return;
    }
    const summary = await gatherDiffSummary(activeWorkspace(ctx.sessionId, ctx.workspaceRoot), {
      prBase: base ?? "",
    });
    if (!summary) {
      console.log(terminalColors.warning("  Not a git repository (or git unavailable)."));
      return;
    }
    if (summary.errors?.includes("pr-base")) {
      console.log(
        terminalColors.warning(`  Could not resolve PR base ${sanitizeTerminalText(base ?? "")}.`),
      );
      return;
    }
    if (summary.errors?.length) {
      console.log(
        chalk.red(`  Git read failed (${summary.errors.join(", ")}); no draft generated.`),
      );
      return;
    }
    if (!summary.comparisonBase) {
      console.log(
        chalk.gray("  No default base branch found locally. Use /pr --base <branch-or-ref>."),
      );
      return;
    }
    const baseLabel = sanitizeTerminalText(summary.comparisonBase);
    if (summary.upstreamFiles.length === 0 && summary.branchCommits.length === 0) {
      console.log(chalk.gray(`  No changes on this branch compared with ${baseLabel}.`));
      return;
    }
    console.log("");
    // Branch name, commit subjects, file paths and status letters are all
    // repo-controlled on a freshly cloned repository — sanitize before print.
    console.log(chalk.bold(`  PR draft — ${sanitizeTerminalText(summary.branch)} → ${baseLabel}:`));
    console.log("");
    // Title: reuse the commit-subject heuristic on the upstream diff.
    const upstreamSummary: GitDiffSummary = { ...summary, files: summary.upstreamFiles };
    console.log(`    ${chalk.green(sanitizeTerminalText(suggestCommitSubject(upstreamSummary)))}`);
    console.log("");
    if (summary.branchCommits.length > 0) {
      console.log(chalk.bold("  Commits on this branch:"));
      for (const c of summary.branchCommits) console.log(`    - ${sanitizeTerminalText(c)}`);
      if (summary.branchCommitsTruncated)
        console.log(chalk.gray("    … (branch commit list truncated)"));
      console.log("");
    }
    console.log(chalk.bold(`  Files changed vs ${baseLabel}:`));
    for (const f of summary.upstreamFiles) {
      console.log(
        `    ${sanitizeTerminalText(f.status).padEnd(2)} ${terminalColors.highlight(sanitizeTerminalText(f.path))}`,
      );
    }
    if (summary.upstreamFilesTruncated) console.log(chalk.gray("    … (PR file list truncated)"));
    console.log("");
    console.log(chalk.gray("  Body suggestion: summarize what changed and why, then"));
    console.log(chalk.gray("  use gh pr create to submit the draft."));
    console.log(chalk.gray("  (This is a draft — refine before posting.)"));
  },
};

export default prCommand;
