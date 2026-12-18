// /status — show session status
import chalk from "chalk";
import { listChanges } from "../change-tracker.js";
import { getEffort } from "../effort.js";
import { inputCapabilitySource, supportsAudioInput, supportsImageInput } from "../multimodal.js";
import { loadSandboxPolicy, requiresNativeSandbox } from "../sandbox-policy.js";
import { backgroundTasksDisabled } from "../subagent-scheduler.js";
import { getCwd } from "../tools/session-cwd.js";
import { formatDuration } from "../tui/session-stats.js";
import { sanitizeTerminalText } from "../tui/terminal-width.js";
import { terminalColors } from "../tui/theme.js";
import { findVideoExecutable } from "../video-executable.js";
import { activeWorkspace } from "../worktrees.js";
import type { SlashCommand } from "./types.js";

export const statusCommand: SlashCommand = {
  name: "status",
  description: "Show session status and active runtime configuration",
  run: async (_args, ctx): Promise<undefined> => {
    const valueColor = terminalColors.highlight;
    const { baseURL, maxTokens, temperature } = ctx.modelConfig;
    console.log("");
    console.log(chalk.bold("  Status:"));
    console.log(`    Session:     ${valueColor(`${ctx.sessionId.slice(0, 8)}...`)}`);
    console.log(`    Provider:    ${valueColor(sanitizeTerminalText(ctx.modelConfig.provider))}`);
    console.log(`    Model:       ${valueColor(sanitizeTerminalText(ctx.modelConfig.model))}`);
    const vision = supportsImageInput(ctx.modelConfig);
    const audio = supportsAudioInput(ctx.modelConfig);
    const ffmpeg = await findVideoExecutable().catch(() => undefined);
    const inputs = ["text", "PDF text"];
    if (vision) inputs.push("images", "PDF pages");
    if (vision && ffmpeg) inputs.push("video frames");
    if (audio) inputs.push("WAV/MP3");
    console.log(`    Input modes: ${valueColor(inputs.join(", "))}`);
    console.log(
      `    Capability:  ${valueColor(`images ${vision ? "on" : "off"} (${inputCapabilitySource(ctx.modelConfig, "Images")}) · audio ${audio ? "on" : "off"} (${inputCapabilitySource(ctx.modelConfig, "Audio")})`)}`,
    );
    console.log(`    FFmpeg:      ${valueColor(ffmpeg ? "executable found" : "not found")}`);
    console.log(`    Effort:      ${valueColor(getEffort(ctx.modelConfig.options))}`);
    console.log(
      `    Base URL:    ${valueColor(sanitizeTerminalText(baseURL ?? "(provider default)"))}`,
    );
    console.log(`    Max tokens:  ${valueColor(maxTokens ?? "(default)")}`);
    console.log(`    Temperature: ${valueColor(temperature ?? "(default)")}`);
    const root = activeWorkspace(ctx.sessionId, ctx.workspaceRoot);
    const shell = process.platform === "win32" ? "cmd.exe" : "/bin/bash";
    const policy = loadSandboxPolicy(root);
    const native = requiresNativeSandbox(policy);
    const mode = policy.error
      ? ` · ${policy.error}`
      : native
        ? " · native sandbox, foreground only · restricted token required"
        : backgroundTasksDisabled()
          ? " · foreground only"
          : "";
    console.log(`    Workspace:   ${valueColor(sanitizeTerminalText(root))}`);
    console.log(`    Shell:       ${valueColor(shell + mode)}`);
    console.log(
      `    Shell cwd:   ${valueColor(sanitizeTerminalText(getCwd(ctx.sessionId) ?? root))}`,
    );
    for (const directory of ctx.allowedDirectories ?? []) {
      console.log(`    Additional directory: ${valueColor(sanitizeTerminalText(directory))}`);
    }
    const permissionMode = ctx.getPermissionMode?.() ?? ctx.permissionMode;
    if (permissionMode) {
      console.log(`    Permissions: ${valueColor(permissionMode)}`);
    }
    console.log(`    Messages:    ${valueColor(ctx.messages.length)}`);
    if (ctx.tools) {
      console.log(`    Tools:       ${valueColor(ctx.tools.length)}`);
    }
    if (typeof ctx.mcpServerCount === "number") {
      console.log(`    MCP servers: ${valueColor(ctx.mcpServerCount)}`);
    }
    if (ctx.stats) {
      console.log(
        `    Tokens:      ${valueColor(ctx.stats.promptTokens)} in / ${valueColor(ctx.stats.outputTokens)} out (including cache)`,
      );
      console.log(`    Uptime:      ${valueColor(formatDuration(ctx.stats.elapsedMs))}`);
    }
    const changes = listChanges(ctx.sessionId);
    console.log(`    Files changed: ${valueColor(changes.length)}`);
  },
};

export default statusCommand;
