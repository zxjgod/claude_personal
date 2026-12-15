// /commit — draft a commit message from the current git changes
import chalk from "chalk";
import { gatherDiffSummary, suggestCommitSubject } from "../git-context.js";
import { sanitizeTerminalText } from "../tui/terminal-width.js";
import { terminalColors } from "../tui/theme.js";
import type { SlashCommand } from "./types.js";

export const commitCommand: SlashCommand = {
  name: "commit",
  description: "Draft a commit message from the current git changes",
  run: async (_args, ctx): Promise<undefined> => {
    const summary = await gatherDiffSummary(ctx.workspaceRoot);
    if (!summary) {
      console.log(terminalColors.warning("  Not a git repository (or git unavailable)."));
      return;
    }
    if (summary.errors?.length) {
      console.log(
        chalk.red(`  Git read failed (${summary.errors.join(", ")}); no draft generated.`),
      );
      return;
    }
    if (summary.files.length === 0) {
      console.log(chalk.gray("  No changes to commit (working tree clean vs HEAD)."));
      return;
    }
    console.log("");
    // Branch name, commit-subject suggestion and file paths all come from the git
    // repo — author-controlled on a freshly cloned repository — and this
    // command writes them straight to the parent terminal.
    console.log(chalk.bold(`  Commit draft (${sanitizeTerminalText(summary.branch)}):`));
    console.log("");
    console.log(`    ${chalk.green(sanitizeTerminalText(suggestCommitSubject(summary)))}`);
    console.log("");
    console.log(chalk.bold("  Files:"));
    for (const f of summary.files) {
      const tag = f.status.includes("D")
        ? chalk.red("deleted ")
        : f.status.includes("A") || f.status === "??"
          ? chalk.green("added   ")
          : terminalColors.warning("modified");
      const stat =
        f.insertions !== undefined && f.deletions !== undefined
          ? chalk.gray(` +${f.insertions}/-${f.deletions}`)
          : "";
      console.log(`    ${tag} ${terminalColors.highlight(sanitizeTerminalText(f.path))}${stat}`);
    }
    if (summary.headTruncated ?? summary.truncated)
      console.log(chalk.gray("    … (HEAD file list truncated)"));
    console.log("");
    console.log(chalk.gray("  Review, then run:  git add -A && git commit -e"));
    console.log(chalk.gray("  (This is a draft — edit before committing.)"));
  },
};

export default commitCommand;
