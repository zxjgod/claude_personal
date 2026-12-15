// /review — review the current git diff (M18.3)
// ============================================================
// Interactive and headless review pass the same prompt through the agent loop.
// ============================================================
import chalk from "chalk";
import { activeWorkspace } from "../worktrees.js";
import type { CommandResult, SlashCommand } from "./types.js";

export function buildReviewPrompt(workspaceRoot: string): string {
  return [
    `You are an expert code reviewer. Review the current uncommitted changes in ${JSON.stringify(workspaceRoot)}. Respect the active tool permissions and leave the working tree and index unchanged.`,
    "",
    `When read-only Git commands are permitted, run \`git status --short\` for the worktree and index status and \`git ls-files --others --exclude-standard\` to list individual untracked files. Run \`git diff HEAD --\` to inspect the combined tracked diff. If there is no HEAD, inspect \`git diff --cached --\` and \`git diff --\` separately.`,
    "If Git access is restricted, review the supplied patch and paths with permitted tools. State which changes you could inspect and which remain outside the review.",
    "Open relevant untracked files with the file-reading tools, especially new tests and fixtures outside the tracked diff. Read surrounding code and affected call sites as needed.",
    "Handle small changes directly. For independent areas, collect the change list once and share only the relevant hunks, paths and a specific question with each reviewer. Verify shared checks once. Resolve contradictory findings against the code before reporting, and mark unverified scope.",
    "For each behavior change, compare the contract at the call site with all observable effects. Check returned values, mutations to caller-owned objects, and any persisted state or other side effects. Read what the tests actually assert. A passing test can miss an unintended change in state if it only checks the return value.",
    "",
    "Lead with actionable findings in severity order. Cite file:line and explain which caller or scenario is affected. Include performance or security effects where the changes affect them, and follow relevant repository conventions. If there are no substantive findings or no changes, say so and mention any meaningful verification gaps. End with a short verdict.",
  ].join("\n");
}

export const reviewCommand: SlashCommand = {
  name: "review",
  description: "Review the current git changes (working-tree diff)",
  run: (_args, ctx): CommandResult | undefined => {
    console.log(chalk.gray("  Reviewing current changes…"));
    return {
      handled: true,
      prompt: buildReviewPrompt(activeWorkspace(ctx.sessionId, ctx.workspaceRoot)),
      readOnly: true,
    };
  },
};

export default reviewCommand;
