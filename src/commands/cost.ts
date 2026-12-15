// /cost — show token usage and estimated cost this session
import chalk from "chalk";
import { formatUsd } from "../tui/session-stats.js";
import { sanitizeTerminalText } from "../tui/terminal-width.js";
import { terminalColors } from "../tui/theme.js";
import type { SlashCommand } from "./types.js";

export const costCommand: SlashCommand = {
  name: "cost",
  description: "Show session usage and estimated cost, or toggle per-turn token display",
  run: (args, ctx): undefined => {
    const [action, setting, extra] = args.trim().toLowerCase().split(/\s+/);
    if (action === "tokens") {
      if (extra || (setting !== undefined && setting !== "on" && setting !== "off")) {
        console.log(terminalColors.warning("  Usage: /cost tokens [on|off]"));
        return;
      }
      if (!ctx.ui) {
        console.log(chalk.gray("  Token display is unavailable in this session."));
        return;
      }
      if (setting !== undefined) ctx.ui.showTokens = setting === "on";
      console.log(chalk.gray(`  Token usage display: ${ctx.ui.showTokens ? "on" : "off"}`));
      return;
    }
    if (!ctx.stats) {
      console.log(chalk.gray("  No usage recorded yet this session."));
      return;
    }
    const s = ctx.stats;
    const cost = s.cost(ctx.modelConfig.model);
    console.log("");
    console.log(chalk.bold("  Cost:"));
    console.log(`    API calls:    ${terminalColors.highlight(s.apiCalls)}`);
    console.log(`    Tool calls:   ${terminalColors.highlight(s.toolCalls)}`);
    console.log(
      `    Input tokens: ${terminalColors.highlight(s.promptTokens.toLocaleString())} (including cache)`,
    );
    console.log(`    Output tokens: ${terminalColors.highlight(s.outputTokens.toLocaleString())}`);
    console.log(
      `    Total tokens: ${terminalColors.highlight(s.totalTokens.toLocaleString())} (cumulative traffic)`,
    );
    if (ctx.ui) {
      console.log(
        `    Token display: ${terminalColors.highlight(ctx.ui.showTokens ? "on" : "off")}`,
      );
    }
    // 12.3: prompt-cache observability.
    const hit = s.cacheHitRate;
    if (hit !== null && (s.cacheReadTokens > 0 || s.cacheCreationTokens > 0)) {
      const plain = s.promptTokens - s.cacheReadTokens - s.cacheCreationTokens;
      console.log(
        `    Uncached:     ${terminalColors.highlight(plain.toLocaleString())} input tokens`,
      );
      console.log(
        `    Cache:        ${terminalColors.highlight(`${(hit * 100).toFixed(1)}%`)} hit ` +
          chalk.gray(
            `(${s.cacheReadTokens.toLocaleString()} read / ${s.cacheCreationTokens.toLocaleString()} written)`,
          ),
      );
      if (s.cacheCreationTokens > 0) {
        console.log(
          chalk.gray(
            `    Cache writes: ${(s.cacheCreationTokens - s.cacheWrite1h).toLocaleString()} at 5m / ${s.cacheWrite1h.toLocaleString()} at 1h (requested TTL if unreported)`,
          ),
        );
      }
      if (s.regularCacheRate)
        console.log(
          chalk.gray(
            "    Cache rates unavailable for some calls. Estimated at regular input rates.",
          ),
        );
    }
    if (cost === null) {
      const reason = s.incomplete
        ? "missing or invalid usage"
        : `no pricing for ${sanitizeTerminalText(s.unpricedModel ?? ctx.modelConfig.model)}`;
      console.log(chalk.gray(`    Est. cost:    unknown (${reason})`));
    } else {
      console.log(
        `    Est. cost:    ${chalk.green(formatUsd(cost))} ${chalk.gray("(approximate)")}`,
      );
    }
  },
};

export default costCommand;
