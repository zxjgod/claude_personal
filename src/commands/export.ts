// /export — export the current session to a markdown file
import * as fs from "node:fs";
import * as path from "node:path";
import chalk from "chalk";
import { resolveAllowedWorkspaceFile } from "../tools/utils/path.js";
import { sanitizeTerminalText } from "../tui/terminal-width.js";
import { terminalColors } from "../tui/theme.js";
import type { CommandContext, SlashCommand } from "./types.js";

/**
 * Render the current session's messages as a readable markdown transcript
 * including tool calls and outputs.
 */
export function renderSessionMarkdown(ctx: CommandContext): string {
  const lines: string[] = [
    `# Session ${ctx.sessionId}`,
    "",
    `Workspace: \`${ctx.workspaceRoot}\``,
    `Model: ${ctx.modelConfig.model} (${ctx.modelConfig.provider})`,
    `Exported: ${new Date().toISOString()}`,
    `Messages: ${ctx.messages.length}`,
    "",
    "---",
    "",
  ];
  for (const m of ctx.messages) {
    if (m.role === "user") {
      lines.push("## 👤 user", "");
      for (const block of m.content) {
        if (block.type === "text") lines.push(block.text);
      }
      lines.push("");
    } else if (m.role === "assistant") {
      lines.push("## ● assistant", "");
      if (typeof m.content === "string" && m.content) lines.push(m.content);
      if (m.tool_calls) {
        for (const tc of m.tool_calls) {
          lines.push(`\`\`\`tool:${tc.function.name}`);
          lines.push(tc.function.arguments);
          lines.push("```");
          lines.push("");
        }
      }
      lines.push("");
    } else if (m.role === "tool") {
      lines.push(`<details><summary>tool: ${m.name}</summary>`, "");
      lines.push("```");
      lines.push(m.content);
      lines.push("```");
      lines.push("</details>", "");
    } else if (m.role === "system") {
      lines.push("<details><summary>system</summary>", "");
      lines.push(m.content);
      lines.push("</details>", "");
    }
  }
  return lines.join("\n");
}

/** Render the conversation with tool names but without tool arguments or outputs. */
export function renderShareableTranscript(ctx: CommandContext): string {
  const lines = [
    `# Conversation with ${ctx.modelConfig.model} (${ctx.modelConfig.provider})`,
    "",
    `_Workspace: \`${ctx.workspaceRoot}\` · ${new Date().toISOString()}_`,
    "",
    "---",
    "",
  ];
  for (const m of ctx.messages) {
    if (m.role === "user") {
      const text = m.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text) lines.push("**User:**", "", text, "", "---", "");
    } else if (m.role === "assistant") {
      const text = typeof m.content === "string" ? m.content : "";
      const calls = (m.tool_calls ?? []).map((tc) => `\`${tc.function.name}\``).join(", ");
      if (text) lines.push("**Assistant:**", "", text);
      else if (calls) lines.push(`**Assistant:** _(used tools: ${calls})_`);
      if (text || calls) lines.push("", "---", "");
    }
  }
  return lines.join("\n");
}

function parseTranscriptOutputArgs(args: string) {
  const flags = new Set<string>();
  let remaining = args.trim();
  for (
    let option = /^--(brief|print|force)(?:\s+|$)/i.exec(remaining);
    option;
    option = /^--(brief|print|force)(?:\s+|$)/i.exec(remaining)
  ) {
    flags.add(option[1].toLowerCase());
    remaining = remaining.slice(option[0].length);
  }
  const literal = /^--(?:\s+|$)/.exec(remaining);
  // Retain the established trailing --force syntax. A path after -- is literal.
  const forceFlag = /(?:^|\s)--force(?=\s|$)/gi;
  const path = literal ? remaining.slice(literal[0].length) : remaining.replace(forceFlag, "");
  return {
    path: path.trim(),
    force: flags.has("force") || (!literal && path !== remaining),
    brief: flags.has("brief"),
    print: flags.has("print"),
  };
}

function writeTranscript(
  ctx: CommandContext,
  requested: string,
  markdown: string,
  force: boolean,
): string | undefined {
  const resolution = resolveAllowedWorkspaceFile(requested, ctx.workspaceRoot);
  if (!resolution.ok) {
    console.log(chalk.red(`  Could not export: ${sanitizeTerminalText(resolution.error)}`));
    return;
  }
  const target = resolution.path;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, markdown, { encoding: "utf8", flag: force ? "w" : "wx" });
    return sanitizeTerminalText(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      console.log(
        terminalColors.warning(
          `  Could not export: ${sanitizeTerminalText(target)} already exists. Use --force to overwrite.`,
        ),
      );
      return;
    }
    const detail = sanitizeTerminalText(error instanceof Error ? error.message : String(error));
    console.log(chalk.red(`  Could not write ${sanitizeTerminalText(target)}: ${detail}`));
    return undefined;
  }
}

export const exportCommand: SlashCommand = {
  name: "export",
  description: "Export or display a full or brief session transcript",
  run: (args, ctx): undefined => {
    const options = parseTranscriptOutputArgs(args);
    if (options.print && options.path) {
      console.log(
        terminalColors.warning("  Use /export --print to display, or /export [path] to save."),
      );
      return;
    }
    const markdown = options.brief ? renderShareableTranscript(ctx) : renderSessionMarkdown(ctx);
    if (options.print) {
      for (const line of sanitizeTerminalText(markdown).split("\n")) console.log(line);
      return;
    }
    const suffix = options.brief ? "-brief" : "";
    const requested = options.path || `session-${ctx.sessionId.slice(0, 8)}${suffix}.md`;
    const target = writeTranscript(ctx, requested, markdown, options.force);
    if (target) {
      console.log(
        chalk.gray(
          options.brief
            ? `  Shared transcript written → ${target}`
            : `  Exported ${ctx.messages.length} messages → ${target}`,
        ),
      );
    }
  },
};

export default exportCommand;
