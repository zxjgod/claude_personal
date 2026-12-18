// /sessions — list, search, pin, and delete saved sessions
import chalk from "chalk";
import type { SessionCatalogEntry, SessionMeta } from "../persistence.js";
import { sanitizeTerminalText } from "../tui/terminal-width.js";
import { terminalColors } from "../tui/theme.js";
import type { CommandContext, SlashCommand } from "./types.js";

type SessionRow = SessionMeta | SessionCatalogEntry;

function isCatalogEntry(s: SessionRow): s is SessionCatalogEntry {
  return "pinned" in s || "preview" in s;
}

function formatSession(s: SessionRow, currentId: string): string {
  const marker = s.sessionId === currentId ? chalk.green("*") : " ";
  const pin = isCatalogEntry(s) && s.pinned ? terminalColors.warning("📌 ") : "   ";
  const state = sanitizeTerminalText(s.taskState);
  // A `-n, --name` label replaces the truncated id; unnamed sessions keep
  // the id, which is what /resume takes. Both the label and the preview are
  // read back from the session file on disk, so they are sanitized like any
  // other untrusted text before the row is printed.
  const label = s.name
    ? terminalColors.highlight(sanitizeTerminalText(s.name))
    : `${s.sessionId.slice(0, 8)}...`;
  const preview =
    isCatalogEntry(s) && s.preview ? chalk.gray(` — ${sanitizeTerminalText(s.preview)}`) : "";
  return `  ${marker} ${pin}${label} — ${s.messageCount} msgs — ${new Date(s.updatedAt).toLocaleString()} — ${state}${preview}`;
}

function findSessionByPrefix(sessions: SessionMeta[], idOrPrefix: string): SessionMeta[] {
  return sessions.filter((s) => s.sessionId === idOrPrefix || s.sessionId.startsWith(idOrPrefix));
}

type SessionContext = CommandContext & Required<Pick<CommandContext, "persistence">>;
function hasPersistence(ctx: CommandContext): ctx is SessionContext {
  return !!ctx.persistence;
}

async function resolveSession(
  ctx: SessionContext,
  idOrPrefix: string,
): Promise<SessionMeta | null> {
  const sessions = await ctx.persistence.listSessions();
  const matches = findSessionByPrefix(sessions, idOrPrefix);
  if (matches.length === 0) {
    console.log(terminalColors.warning(`  Session not found: ${sanitizeTerminalText(idOrPrefix)}`));
    return null;
  }
  if (matches.length > 1) {
    console.log(
      terminalColors.warning(`  Ambiguous session prefix: ${sanitizeTerminalText(idOrPrefix)}`),
    );
    for (const s of matches.slice(0, 10)) console.log(formatSession(s, ctx.sessionId));
    return null;
  }
  return matches[0];
}

async function deleteSession(args: string, force: boolean, ctx: SessionContext): Promise<void> {
  const idOrPrefix = args.trim();
  if (!idOrPrefix) {
    console.log(terminalColors.warning("  Usage: /sessions delete <session-prefix-or-id>"));
    return;
  }

  const match = await resolveSession(ctx, idOrPrefix);
  if (!match) return;

  if (!force && match.sessionId === ctx.sessionId) {
    console.log(
      terminalColors.warning(
        "  Refusing to delete the current session. Use /sessions delete <id> --force if you really want to.",
      ),
    );
    return;
  }

  if (!force) {
    if (!ctx.input) {
      console.log(
        terminalColors.warning(
          "  Refusing to delete a session without interactive confirmation. Re-run with --force to delete it.",
        ),
      );
      return;
    }
    const confirmed = await ctx.input.askConfirmation(
      `Delete session ${match.sessionId}? This cannot be undone.`,
    );
    if (!confirmed) {
      console.log(chalk.gray("  Session deletion cancelled; nothing was deleted."));
      return;
    }
  }

  await ctx.persistence.deleteSession(match.sessionId);
  if (match.sessionId === ctx.sessionId && ctx.rotateSessionId) {
    // Review fix ("强制删除当前会话被自动保存复活"): deleting the CURRENT
    // session's file is not enough — the live id is still the save target and
    // the next auto-save recreates it. Rotate to a fresh id so "Deleted"
    // stays true.
    const rotated = ctx.rotateSessionId();
    console.log(
      chalk.gray(
        `  Deleted session ${match.sessionId.slice(0, 8)}... (current session rotated to ${rotated.slice(0, 8)}...)`,
      ),
    );
    return;
  }
  console.log(chalk.gray(`  Deleted session ${match.sessionId.slice(0, 8)}...`));
}

async function pinSession(args: string, pinned: boolean, ctx: SessionContext): Promise<void> {
  const idOrPrefix = args.trim();
  if (!idOrPrefix) {
    console.log(
      terminalColors.warning(
        `  Usage: /sessions ${pinned ? "pin" : "unpin"} <session-prefix-or-id>`,
      ),
    );
    return;
  }
  const match = await resolveSession(ctx, idOrPrefix);
  if (!match) return;
  await ctx.persistence.setPinned(match.sessionId, pinned);
  console.log(
    chalk.gray(`  ${pinned ? "Pinned" : "Unpinned"} session ${match.sessionId.slice(0, 8)}...`),
  );
}

async function searchSessions(query: string, ctx: SessionContext): Promise<void> {
  if (!query.trim()) {
    console.log(terminalColors.warning("  Usage: /sessions search <keyword>"));
    return;
  }
  const matches = await ctx.persistence.searchSessions(query);
  if (matches.length === 0) {
    console.log(chalk.gray(`  No sessions matched: ${sanitizeTerminalText(query)}`));
    return;
  }
  console.log("");
  console.log(chalk.bold(`  Sessions matching "${sanitizeTerminalText(query)}":`));
  for (const s of matches.slice(0, 20)) console.log(formatSession(s, ctx.sessionId));
  if (matches.length > 20) console.log(chalk.gray(`  … ${matches.length - 20} more`));
}

export const sessionsCommand: SlashCommand = {
  name: "sessions",
  description: "List, search, pin, or delete saved sessions",
  run: async (args, ctx): Promise<undefined> => {
    if (!hasPersistence(ctx)) {
      console.log(terminalColors.warning("  Session persistence is not available."));
      return;
    }

    const trimmed = args.trim();
    const deleteMatch = trimmed.match(/^(delete|rm|remove)\s+(.+)$/i);
    if (deleteMatch) {
      const rawArgs = deleteMatch[2];
      const force = /(?:^|\s)--force(?=\s|$)/i.test(rawArgs);
      const sessionIdArg = rawArgs.replace(/(?:^|\s*)--force(?=\s|$)/gi, "").trim();
      await deleteSession(sessionIdArg, force, ctx);
      return;
    }
    if (/^(delete|rm|remove)$/i.test(trimmed)) {
      console.log(terminalColors.warning("  Usage: /sessions delete <session-prefix-or-id>"));
      return;
    }

    const pinMatch = trimmed.match(/^(pin|unpin)\s+(.+)$/i);
    if (pinMatch) {
      await pinSession(pinMatch[2], pinMatch[1].toLowerCase() === "pin", ctx);
      return;
    }
    if (/^(pin|unpin)$/i.test(trimmed)) {
      console.log(
        terminalColors.warning(
          `  Usage: /sessions ${trimmed.toLowerCase()} <session-prefix-or-id>`,
        ),
      );
      return;
    }

    const searchMatch = trimmed.match(/^(search|find)\s+(.+)$/i);
    if (searchMatch) {
      await searchSessions(searchMatch[2], ctx);
      return;
    }
    if (/^(search|find)$/i.test(trimmed)) {
      console.log(terminalColors.warning("  Usage: /sessions search <keyword>"));
      return;
    }

    const sessions = await ctx.persistence.searchSessions("");
    if (sessions.length === 0) {
      console.log(chalk.gray("  No saved sessions."));
      return;
    }
    console.log("");
    console.log(chalk.bold("  Sessions:"));
    for (const s of sessions.slice(0, 10)) console.log(formatSession(s, ctx.sessionId));
    console.log(chalk.gray("  Use /resume <session-prefix-or-id> to switch."));
    console.log(chalk.gray("  Use /sessions search <keyword> to find by id/date/preview."));
    console.log(
      chalk.gray("  Use /sessions pin|unpin <session-prefix-or-id> to keep sessions on top."),
    );
    console.log(chalk.gray("  Use /sessions delete <session-prefix-or-id> to delete history."));
  },
};

export default sessionsCommand;
