// /tools — list loaded tools and their source (core / MCP)
import chalk from "chalk";
import { sanitizeTerminalText } from "../tui/terminal-width.js";
import { palette, terminalColors } from "../tui/theme.js";
import type { Tool } from "../types.js";
import type { SlashCommand } from "./types.js";

export const toolsCommand: SlashCommand = {
  name: "tools",
  description: "List loaded tools and their source (core / MCP)",
  run: (_args, ctx): undefined => {
    if (!ctx.tools || ctx.tools.length === 0) {
      console.log(chalk.gray("  Tool list is not available."));
      return;
    }
    const core = ctx.tools.filter((t) => t.source === "core");
    const mcp = ctx.tools.filter((t) => t.source === "mcp");
    const nameColor = terminalColors.highlight;
    const descriptionColor = chalk.hex(palette.secondary);
    console.log("");
    console.log(chalk.bold(`  Tools (${ctx.tools.length}):`));
    const printOne = (tool: Tool) => {
      // MCP tools carry a server-declared name and description, so both are
      // sanitized here rather than assuming the list is all core tools.
      const access = tool.isReadOnly()
        ? chalk.hex(palette.success)("read-only")
        : chalk.hex(palette.toolMutating)("mutating ");
      console.log(
        `    ${nameColor(sanitizeTerminalText(tool.name).padEnd(16))} ${access}  ${descriptionColor(sanitizeTerminalText(tool.description))}`,
      );
    };
    console.log(chalk.dim("  core:"));
    for (const t of core) printOne(t.tool);
    if (mcp.length > 0) {
      console.log(chalk.dim("  mcp:"));
      for (const t of mcp) printOne(t.tool);
    }
  },
};

export default toolsCommand;
