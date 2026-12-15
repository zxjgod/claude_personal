import type { PermissionPolicy } from "../permission-policy.js";
import { renderSkillCatalog, skillDiscoveryWindow } from "../skills.js";
import type { ModelConfig, Tool } from "../types.js";
import { advertisedShellTools } from "./core/bash.js";
import { visibleTools } from "./registry.js";
import { canonicalToolKey } from "./utils/official-names.js";

/** Keep small catalogs direct even on endpoints that can vary schemas mid-turn. */
const MCP_SEARCH_THRESHOLD = 20;

function supportsDeferredTools(config: ModelConfig): boolean {
  if (process.env.CLAUDE_CODE_SIMPLE === "1") return false;
  const mode = String(
    config.options?.mcpToolSearch ?? process.env.CCR_MCP_TOOL_SEARCH ?? "auto",
  ).toLowerCase();
  if (mode === "1" || mode === "true") return true;
  if (mode !== "auto" || config.options?.gateway) return false;
  // A relay may require the same tool list across the entire exchange. Opt it
  // in explicitly, even if its client speaks the Anthropic or OpenAI protocol.
  const direct =
    config.provider === "anthropic"
      ? "https://api.anthropic.com"
      : config.provider === "openai"
        ? "https://api.openai.com/v1"
        : undefined;
  return !!direct && (!config.baseURL || config.baseURL.replace(/\/+$/, "") === direct);
}

function describeMcpTools(tools: Tool[], deferred: boolean): string {
  const servers = new Map<string, string[]>();
  for (const tool of tools) {
    const name = tool.mcpServer ?? tool.name.split("__")[1];
    const names = servers.get(name) ?? [];
    names.push(tool.name);
    servers.set(name, names);
  }
  const lines = deferred
    ? [
        "Use tool_search with focused keywords or select:<exact name> to load matching MCP tools for the next request.",
      ]
    : [];
  for (const [server, names] of servers) {
    lines.push(`- ${server}: ${deferred ? `${names.length} searchable tools` : names.join(", ")}`);
  }
  return lines.join("\n");
}

export interface DiscoveryOptions {
  permissionPolicy?: PermissionPolicy;
  workspaceRoot?: string;
  readOnly?: boolean;
  loaded?: ReadonlySet<string>;
  query?: string;
}

/**
 * One snapshot per request. Dispatch retains the original tools and all
 * execution-time checks. Only allowed entries can be found or advertised.
 * Rebuild from the live array every time so a hit cannot restore a removed
 * tool, an obsolete definition or a newly denied capability.
 */
export function discoverTools(tools: Tool[], config: ModelConfig, options: DiscoveryOptions = {}) {
  const requestTools = options.readOnly
    ? tools.filter((tool) => {
        const name = canonicalToolKey(tool.name);
        if (name === "enter_plan_mode" || name === "exit_plan_mode") return false;
        return tool.isReadOnly() || name === "bash" || name === "powershell";
      })
    : [...tools];
  const visible = advertisedShellTools(
    visibleTools(requestTools, options.permissionPolicy),
    options.workspaceRoot,
  );
  const mcp = visible.filter((tool) => tool.name.startsWith("mcp__"));
  const deferred =
    mcp.length >= MCP_SEARCH_THRESHOLD &&
    visible.some((tool) => canonicalToolKey(tool.name) === "tool_search") &&
    supportsDeferredTools(config);
  const advertised = deferred
    ? visible.filter((tool) => !tool.name.startsWith("mcp__") || options.loaded?.has(tool.name))
    : visible;
  const skillCatalog = visible.some((tool) => canonicalToolKey(tool.name) === "skill")
    ? renderSkillCatalog(skillDiscoveryWindow(config), options.query)
    : { text: "", shown: 0, omitted: 0 };
  return {
    requestTools,
    visible,
    advertised,
    skillCatalog,
    mcpInstructions: describeMcpTools(mcp, deferred),
  };
}
