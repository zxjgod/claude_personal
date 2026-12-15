// /compact — summarize and compress the conversation now
import chalk from "chalk";
import { autoCompact } from "../auto-compact.js";
import { COMPACT_BOUNDARY_MARKER } from "../context-pipeline.js";
import { resetSystemPromptCache } from "../system-prompt.js";
import { terminalColors } from "../tui/theme.js";
import type { Message } from "../types.js";
import { activeWorkspace } from "../worktrees.js";
import type { CommandContext, SlashCommand } from "./types.js";

export async function prepareManualCompaction(
  ctx: Pick<
    CommandContext,
    "messages" | "callModel" | "modelConfig" | "abortSignal" | "workspaceRoot" | "sessionId"
  >,
  { archiveResults = true, instructions }: { archiveResults?: boolean; instructions?: string } = {},
): Promise<Message[] | undefined> {
  ctx.abortSignal?.throwIfAborted();
  const messages = await autoCompact(
    ctx.messages,
    ctx.callModel,
    ctx.modelConfig,
    ctx.abortSignal,
    undefined,
    archiveResults
      ? {
          workspaceRoot: activeWorkspace(ctx.sessionId, ctx.workspaceRoot),
          sessionId: ctx.sessionId,
        }
      : undefined,
    instructions,
  );
  ctx.abortSignal?.throwIfAborted();
  const first = messages[0];
  // autoCompact can return a shallow copy of an already-compacted short history.
  if (
    first !== ctx.messages[0] &&
    first?.role === "system" &&
    first.content.startsWith(COMPACT_BOUNDARY_MARKER)
  )
    return messages;
  return undefined;
}

export function applyManualCompaction(messages: Message[], compacted: Message[]): void {
  messages.length = 0;
  messages.push(...compacted);
  resetSystemPromptCache();
}

function progressBar(step: number, total: number): string {
  const width = 16;
  const filled = Math.max(0, Math.min(width, Math.round((step / total) * width)));
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}] ${step}/${total}`;
}

function printCompactProgress(step: number, total: number, label: string): void {
  console.log(chalk.gray(`  ${progressBar(step, total)} ${label}`));
}

export const compactCommand: SlashCommand = {
  name: "compact",
  description: "Summarize the conversation, optionally focusing on the supplied instructions",
  run: async (instructions, ctx): Promise<undefined> => {
    if (ctx.messages.length === 0) {
      console.log(chalk.gray("  Nothing to compact."));
      return;
    }

    const before = ctx.messages.length;
    const total = 4;
    printCompactProgress(1, total, `Scanning ${before} messages`);
    console.log(chalk.gray(`  Current window: ${before} messages.`));
    console.log(chalk.gray("  Running compaction summary…"));
    let compacted: Message[] | undefined;
    try {
      compacted = await prepareManualCompaction(ctx, {
        instructions,
        archiveResults: !ctx.noSessionPersistence,
      });
      if (compacted && ctx.persistence && !ctx.noSessionPersistence)
        compacted = await ctx.persistence.saveCompaction(ctx.sessionId, compacted, ctx.abortSignal);
    } catch (e) {
      // autoCompact throws (instead of committing an empty/partial summary)
      // when the summarization stream fails — the original messages are kept.
      printCompactProgress(total, total, "Compaction failed");
      console.log(
        terminalColors.warning(
          `  Compaction failed: ${e instanceof Error ? e.message : String(e)}. ` +
            `The conversation was left unchanged.`,
        ),
      );
      return;
    }
    if (!compacted) {
      console.log(chalk.gray("  Nothing to compact."));
      return;
    }
    printCompactProgress(3, total, "Replacing history with summary + tail");
    applyManualCompaction(ctx.messages, compacted);
    printCompactProgress(total, total, "Compaction complete");
    console.log(chalk.gray(`  Compacted ${before} → ${ctx.messages.length} messages.`));
  },
};

export default compactCommand;
