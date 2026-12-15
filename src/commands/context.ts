import * as path from "node:path";
import chalk from "chalk";
import { countTokensAnthropic } from "../anthropic-adapter.js";
import { modelContextWindow } from "../model-metadata.js";
import { prepareMultimodalMessages } from "../multimodal.js";
import { listModelSkills, renderSkillCatalog } from "../skills.js";
import { DYNAMIC_BOUNDARY } from "../system-prompt.js";
import { estimateTokens } from "../token-estimator.js";
import { discoverTools } from "../tools/discovery.js";
import { sanitizeTerminalText, terminalColumns, visualWidth } from "../tui/terminal-width.js";
import { palette, terminalColors } from "../tui/theme.js";
import type { Message, Tool } from "../types.js";
import { activeWorkspace } from "../worktrees.js";
import type { CommandContext, SlashCommand } from "./types.js";

function textTokens(text: string): number {
  return estimateTokens([{ role: "system", content: text }]);
}

function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}m`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

function schemaSize(tool: Tool) {
  return textTokens(
    JSON.stringify({
      name: tool.name,
      description: tool.promptDescription,
      parameters: tool.inputSchema,
    }),
  );
}

/** A breakdown of already-counted tokens. Never print the attached text or tool arguments. */
function contextSources(messages: Message[], tools: Tool[]) {
  const totals = new Map<string, number>();
  const paths = new Map<string, string>();
  const add = (label: string, tokens: number) =>
    totals.set(label, (totals.get(label) ?? 0) + tokens);
  for (const tool of tools) {
    if (tool.name.startsWith("mcp__"))
      add(`MCP · ${tool.mcpServer ?? tool.name.split("__")[1]}`, schemaSize(tool));
  }
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        if (call.function.name.toLowerCase() !== "read") continue;
        try {
          const input = JSON.parse(call.function.arguments);
          const file = input?.file_path ?? input?.filePath ?? input?.path;
          if (typeof file === "string") paths.set(call.id, file);
        } catch {
          /* Incomplete historical arguments are not file paths. */
        }
      }
    } else if (message.role === "tool") {
      const file = paths.get(message.tool_call_id);
      if (file) add(`Read · ${file}`, estimateTokens([message]));
      else if (message.name?.startsWith("mcp__"))
        add(`MCP · ${message.name.split("__")[1]}`, estimateTokens([message]));
    } else if (message.role === "user") {
      let label = "";
      for (const block of message.content) {
        if (block.type === "text") {
          const file = /^<file path="([^"]+)" attached_by="@file">/.exec(block.text)?.[1];
          label = /^(?:Converted PDF attachment:|\[PDF pages )/.test(block.text)
            ? "PDF pages"
            : (/^Attachment ([^\r\n]+):$/.exec(block.text)?.[1] ?? "");
          if (file) add(`File · ${file}`, textTokens(block.text));
          else if (label) add(label, textTokens(block.text));
        } else {
          add(
            label || (block.type === "image" ? "Images" : "Audio"),
            estimateTokens([{ role: "user", content: [block] }]),
          );
        }
      }
    }
  }
  return [...totals.entries()].sort((a, b) => b[1] - a[1]);
}

function contextWindow(ctx: CommandContext): { tokens: number; estimated: boolean } {
  const configured = ctx.contextWindow ?? ctx.modelConfig.options?.contextWindow;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return { tokens: configured, estimated: false };
  }
  const suffix = ctx.modelConfig.model.match(/\[(\d+(?:\.\d+)?)([km])\]/i);
  if (suffix && Number(suffix[1]) > 0) {
    return {
      tokens: Number(suffix[1]) * (suffix[2].toLowerCase() === "m" ? 1e6 : 1e3),
      estimated: false,
    };
  }
  const known = modelContextWindow(ctx.modelConfig.model);
  return { tokens: known ?? 200_000, estimated: known === null };
}

export const contextCommand: SlashCommand = {
  name: "context",
  description: "Show context usage, category grid, memory files, and skills",
  run: async (args, ctx): Promise<undefined> => {
    try {
      const window = contextWindow(ctx);
      const modelWindow = modelContextWindow(ctx.modelConfig.model);
      const threshold = modelWindow !== null ? Math.floor(modelWindow * 0.85) : 150_000;
      const systemMessages = ctx.messages.filter((message) => message.role === "system");
      let prompt =
        ctx.systemPrompt ?? systemMessages.map((message) => message.content).join("\n\n");
      const originalPrompt = prompt;
      const memoryFiles = ctx.contextMemoryFiles ?? [];
      const loadedMemory: Array<{ path: string; tokens: number }> = [];
      for (const file of memoryFiles) {
        const section = `[PROJECT CONTEXT from CLAUDE.md]\n${file.content}`;
        if (file.content && prompt.includes(section)) {
          loadedMemory.push({ path: file.path, tokens: textTokens(section) });
          prompt = prompt.replace(section, "");
        }
      }
      if (memoryFiles.length === 0) {
        const section = prompt.match(
          /\[PROJECT CONTEXT from CLAUDE\.md\]\n[\s\S]*?(?=\n\n\[(?:GIT STATUS|LANGUAGE PREFERENCE|MCP SERVERS|SCRATCHPAD|SESSION GOAL)\]|$)/,
        )?.[0];
        if (section) {
          loadedMemory.push({
            path: path.join(ctx.workspaceRoot, "CLAUDE.md"),
            tokens: textTokens(section),
          });
          prompt = prompt.replace(section, "");
        }
      }
      const { advertised, visible, skillCatalog } = discoverTools(
        (ctx.tools ?? []).map(({ tool }) => tool),
        ctx.modelConfig,
        {
          permissionPolicy: ctx.permissionPolicy,
          workspaceRoot: activeWorkspace(ctx.sessionId, ctx.workspaceRoot),
        },
      );
      const catalog = skillCatalog.text ? skillCatalog : renderSkillCatalog();
      const skillTokens =
        catalog.text && prompt.includes(catalog.text) ? textTokens(catalog.text) : 0;
      if (skillTokens) prompt = prompt.replace(catalog.text, "");
      const toolStart = prompt.indexOf("AVAILABLE TOOLS:");
      const toolEnd = prompt.indexOf(DYNAMIC_BOUNDARY, toolStart);
      const toolSection =
        toolStart >= 0 && toolEnd > toolStart ? prompt.slice(toolStart, toolEnd) : "";
      const schemaTokens = advertised.reduce((sum, tool) => sum + schemaSize(tool), 0);
      const prepared = await prepareMultimodalMessages(ctx.messages, ctx.modelConfig);
      const memoryTokens = loadedMemory.reduce((sum, file) => sum + file.tokens, 0);
      const toolTokens = textTokens(toolSection) + schemaTokens;
      const messageTokens = estimateTokens(
        prepared.filter(
          (message) =>
            message.role !== "system" ||
            (ctx.systemPrompt !== undefined && message.content !== ctx.systemPrompt),
        ),
      );
      const systemTokens = Math.max(
        0,
        textTokens(originalPrompt) - memoryTokens - skillTokens - textTokens(toolSection),
      );
      const estimatedTotal = systemTokens + toolTokens + memoryTokens + skillTokens + messageTokens;
      const apiCount = await countTokensAnthropic(
        ctx.modelConfig,
        originalPrompt,
        prepared,
        advertised,
      );
      const total = apiCount ?? estimatedTotal;
      const primary = chalk.hex(palette.text);
      const secondary = chalk.hex(palette.secondary);
      const categories = [
        { label: "System prompt", tokens: systemTokens, color: secondary },
        { label: "System tools", tokens: toolTokens, color: secondary },
        { label: "Memory files", tokens: memoryTokens, color: chalk.hex("#cc785c") },
        { label: "Skills", tokens: skillTokens, color: chalk.hex(palette.syntax.string) },
        { label: "Messages", tokens: messageTokens, color: chalk.hex("#8b80c7") },
        { label: "Free space", tokens: Math.max(0, window.tokens - total), color: secondary },
      ];
      if (apiCount !== null && estimatedTotal > 0) {
        let estimatedCumulative = 0;
        let calibratedCumulative = 0;
        for (const category of categories.slice(0, -1)) {
          estimatedCumulative += category.tokens;
          const calibrated = Math.round((estimatedCumulative / estimatedTotal) * apiCount);
          category.tokens = calibrated - calibratedCumulative;
          calibratedCumulative = calibrated;
        }
      }
      const legend = [
        secondary(ctx.modelConfig.model),
        secondary(
          `${formatTokens(total)}/${formatTokens(window.tokens)} tokens (${Math.round((total / window.tokens) * 100)}%)`,
        ),
        "",
        secondary.italic("Estimated usage by category"),
        ...categories.map(
          (category) =>
            `${category.color(category.label === "Free space" ? "⛶" : "⛁")} ${primary(`${category.label}:`)} ${secondary(`${formatTokens(category.tokens)}${category.label === "Free space" ? "" : " tokens"} (${((category.tokens / window.tokens) * 100).toFixed(1)}%)`)}`,
        ),
      ];
      const columns = terminalColumns();
      const indent = "     ";
      const gridColumns = Math.max(1, Math.min(20, Math.floor((columns - 7) / 2)));
      const cellCount = gridColumns * 10;
      const cells: string[] = [];
      for (const category of categories.slice(0, -1)) {
        const count = Math.min(
          cellCount - cells.length,
          Math.ceil((category.tokens / window.tokens) * cellCount),
        );
        for (let index = 0; index < count; index++) cells.push(category.color("⛁"));
      }
      while (cells.length < cellCount) cells.push(secondary("⛶"));
      const grid = Array.from({ length: 10 }, (_, row) =>
        cells.slice(row * gridColumns, (row + 1) * gridColumns).join(" "),
      );
      const gridWidth = visualWidth(grid[0]);
      const sideBySide = gridWidth + 8 + Math.max(...legend.map(visualWidth)) <= columns;

      console.log("");
      console.log(chalk.bold("  └ Context Usage"));
      if (sideBySide) {
        for (let row = 0; row < Math.max(grid.length, legend.length); row++) {
          console.log(`${indent}${grid[row] ?? " ".repeat(gridWidth)}   ${legend[row] ?? ""}`);
        }
      } else {
        for (const line of legend) console.log(`${indent}${line}`);
        console.log("");
        for (const line of grid) console.log(`${indent}${line}`);
      }
      console.log("");
      console.log(`${indent}${primary("Memory files")} ${secondary("· /memory")}`);
      if (loadedMemory.length === 0) console.log(secondary(`${indent}└ No memory files loaded`));
      loadedMemory.forEach((file, index) => {
        // Path comes from memory-file discovery (project/user dirs) — sanitize
        // the display of the discovered path.
        console.log(
          `${indent}${secondary(index === loadedMemory.length - 1 ? "└" : "├")} ${primary(`${sanitizeTerminalText(file.path)}:`)} ${secondary(`${formatTokens(file.tokens)} tokens`)}`,
        );
      });
      console.log("");
      console.log(`${indent}${primary("Skills")} ${secondary("· /skills")}`);
      const skills = listModelSkills();
      for (const [label, source] of [
        ["User", "disk"],
        ["Built-in", "builtin"],
        ["MCP", "mcp"],
      ] as const) {
        const group = skills.filter((skill) => (skill.source ?? "builtin") === source);
        if (group.length === 0) continue;
        console.log("");
        console.log(secondary(`${indent}${label}`));
        group.forEach((skill, index) => {
          const line = `- ${skill.name}: ${skill.description.length > 100 ? `${skill.description.slice(0, 97)}...` : skill.description}${skill.whenToUse ? ` — use when: ${skill.whenToUse}` : ""}`;
          // name is SKILL.md frontmatter — project/user file content.
          console.log(
            `${indent}${secondary(index === group.length - 1 ? "└" : "├")} ${primary(`${sanitizeTerminalText(skill.name)}:`)} ${secondary(`~${formatTokens(textTokens(line))} tokens`)}`,
          );
        });
      }
      const showDetails = args.trim() === "--details";
      const sources = contextSources(prepared, advertised);
      if (sources.length || visible.length > advertised.length) {
        console.log("");
        console.log(
          `${indent}${primary("Largest sources")} ${secondary("· estimates included above")}`,
        );
        for (const [label, size] of sources.slice(0, showDetails ? 20 : 5)) {
          console.log(
            secondary(
              `${indent}  ${sanitizeTerminalText(label).slice(0, 140)} · ~${formatTokens(size)} tokens`,
            ),
          );
        }
        if (visible.length > advertised.length)
          console.log(
            secondary(
              `${indent}  MCP · ${visible.length - advertised.length} definitions deferred`,
            ),
          );
        if (sources.some(([label]) => label === "PDF pages"))
          console.log(secondary(`${indent}  Use a shorter PDF page range to reduce input.`));
      }
      if (showDetails || window.estimated || total > window.tokens) console.log("");
      if (window.estimated)
        console.log(
          chalk.gray("    Unknown model context window; using an estimated 200k capacity."),
        );
      if (total > window.tokens)
        console.log(
          terminalColors.warning("    Context capacity exceeded. Run /compact to free space."),
        );
      if (!showDetails) return;
      console.log(
        secondary(`${indent}Skill entries estimate discovery metadata, not unloaded skill bodies.`),
      );
      console.log(
        chalk.gray(
          apiCount !== null
            ? `    Total: ${formatTokens(total)} tokens (count_tokens API ground truth; category split estimated).`
            : `    Total: ~${formatTokens(total)} tokens (estimated, not provider-reported).`,
        ),
      );
      console.log(chalk.gray(`    Compaction window: ${threshold.toLocaleString()} tokens`));
      const conversationTokens = apiCount ?? estimateTokens(prepared);
      console.log(
        conversationTokens > threshold
          ? terminalColors.warning(
              "    Over the threshold — the next turn will auto-compact. Run /compact to preview.",
            )
          : chalk.gray(
              `    ${(threshold - conversationTokens).toLocaleString()} tokens of headroom before auto-compaction.`,
            ),
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.log(terminalColors.warning(`  Failed to estimate tokens: ${detail}`));
    }
  },
};

export default contextCommand;
