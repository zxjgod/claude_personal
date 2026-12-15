// /rewind — rewind the conversation to before a given turn (M18.6 · P0-3)
// ============================================================
// Drops messages from the end of the transcript back to (and including) a
// target turn, AND restores on-disk files from the session checkpoints
// (src/checkpoint.ts — Write/Edit/MultiEdit/Notebook are shadowed; Bash-side
// edits are not). The target user message carries its checkpoint turn via
// turnOfMessage() — no ordinal arithmetic that synthetic injections, /clear,
// auto-compaction or /resume could desynchronize.
// Turns are counted by user messages: `/rewind 2` removes the last 2 user
// turns (and the assistant/tool messages after each). With no arg, rewinds
// one turn.
// ============================================================
import chalk from "chalk";
import { latestCheckpointTurn, restoreToTurn, turnOfMessage } from "../checkpoint.js";
import { isSyntheticUserMessage } from "../tui/history-replay.js";
import { terminalColors } from "../tui/theme.js";
import type { Message } from "../types.js";
import type { CommandResult, SlashCommand } from "./types.js";

function findUserTurnBoundaries(messages: Message[]): number[] {
  const idx: number[] = [];
  messages.forEach((m, i) => {
    if (m.role === "user" && !isSyntheticUserMessage(m)) idx.push(i);
  });
  return idx;
}

export const rewindCommand: SlashCommand = {
  name: "rewind",
  description: "Rewind the conversation by N turns and restore files (/rewind [n], default 1)",
  run: async (args, ctx): Promise<Partial<CommandResult> | undefined> => {
    const raw = args.trim();
    if (raw && !/^[1-9]\d*$/.test(raw)) {
      console.log(terminalColors.warning("  Usage: /rewind [positive integer]"));
      return;
    }
    const n = raw ? Number(raw) : 1;
    if (!Number.isSafeInteger(n)) {
      console.log(terminalColors.warning("  Rewind count is too large."));
      return;
    }
    const messages = ctx.messages;
    const userIdx = findUserTurnBoundaries(messages);

    if (userIdx.length === 0) {
      console.log(terminalColors.warning("  Nothing to rewind — no user turns yet."));
      return;
    }

    // P0-3: the FIRST message this rewind removes is the (length - n + 1)-th
    // user turn (1-based). Its checkpoint tag — read straight off the message
    // object — identifies the boundary to restore, including resumed turns.
    // Untagged legacy messages can only rewind the conversation.
    const cutAt = userIdx[Math.max(0, userIdx.length - n)]!;
    const cpTurn = turnOfMessage(messages[cutAt] as Message, ctx.sessionId);
    let restored = 0;
    let deleted = 0;
    const target =
      cpTurn === null
        ? undefined
        : { turn: cpTurn, visibleThrough: latestCheckpointTurn(messages, ctx.sessionId) };

    // Validate the visible transcript before restoring files. The truncated
    // transcript and its new revision are published together under the session lock.
    try {
      const result = ctx.persistence
        ? await ctx.persistence.rewriteHistory(
            ctx.sessionId,
            messages,
            messages.slice(0, cutAt),
            target,
          )
        : target && restoreToTurn(ctx.sessionId, target.turn, target.visibleThrough);
      if (result?.failures?.length)
        throw new Error(result.failures.map(({ path, error }) => `${path}: ${error}`).join("; "));
      if (result) {
        restored = result.restored.length;
        deleted = result.deleted.length;
      }
    } catch (error) {
      console.log(
        chalk.red(`  Rewind incomplete: ${error instanceof Error ? error.message : String(error)}`),
      );
      return;
    }
    const before = messages.length;
    messages.length = cutAt;
    const label = n >= userIdx.length ? `all ${userIdx.length}` : String(n);
    console.log(
      chalk.gray(`  Rewound ${label} turn(s) (${before} → ${messages.length} messages).`),
    );

    if (cpTurn === null) {
      console.log(chalk.gray("  (This turn has no file checkpoint to restore.)"));
    } else if (restored > 0 || deleted > 0) {
      console.log(
        chalk.gray(
          `  Files restored: ${restored} rewritten · ${deleted} deleted (Bash-side edits are not checkpointed).`,
        ),
      );
    } else {
      console.log(chalk.gray("  (No checkpointed file changes to restore for this range.)"));
    }
    return { historyChanged: true };
  },
};

export default rewindCommand;
