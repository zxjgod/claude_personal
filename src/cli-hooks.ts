import * as path from "node:path";
import chalk from "chalk";
import { agentLoop } from "./agent-loop.js";
import type { ToolSetup } from "./cli-tools.js";
import { HookRegistry } from "./hooks.js";
import {
  configureHookServices,
  loadHooksConfigTrusted,
  loadHooksFromSettingsTrusted,
  parseHooksConfig,
  readSettings,
  registerHooksFromConfig,
} from "./hooks-config.js";
import type { PermissionPolicy } from "./permission-policy.js";
import { pluginDirs, pluginHookSettings } from "./plugins.js";
import { settingSources } from "./settings.js";
import { registerNotificationHook } from "./tools/notifications.js";
import { terminalColors } from "./tui/theme.js";
import type { Message, ModelCaller, ModelConfig, PermissionMode } from "./types.js";

interface SessionHooks extends Pick<ToolSetup, "tools" | "mcpManager"> {
  modelConfig: ModelConfig;
  callModel: ModelCaller;
  getFastModel: () => { modelConfig: ModelConfig } | null;
  session: { id: string };
  liveWorkspace: () => string;
  sessionStorageRoot: string;
  messages: Message[];
  verbose: boolean;
  current: () => {
    workspaceRoot: string;
    permissionMode: PermissionMode;
    permissionPolicy: PermissionPolicy;
  };
}

/** Only load trusted project and plugin hooks. Long-lived callbacks must
 * re-read workspace and permissions after /cd, mode changes or resume. */
export async function setupSessionHooks({
  tools,
  mcpManager,
  modelConfig,
  callModel,
  getFastModel,
  session,
  liveWorkspace,
  sessionStorageRoot,
  messages,
  verbose,
  current,
}: SessionHooks) {
  const { workspaceRoot } = current();
  const hooks = new HookRegistry();
  const customizations = !process.argv.includes("--safe-mode") && !process.argv.includes("--bare");
  configureHookServices({
    async evaluate(prompt, payload, useAgent, abortSignal) {
      const input = prompt.replaceAll("$ARGUMENTS", JSON.stringify(payload));
      const hookMessages: Message[] = [{ role: "user", content: [{ type: "text", text: input }] }];
      const config = getFastModel()?.modelConfig ?? modelConfig;
      let response = "";
      if (useAgent) {
        const readonly = tools.filter((tool) => ["read", "glob", "grep"].includes(tool.name));
        for await (const event of agentLoop(hookMessages, readonly, callModel, config, {
          systemPrompt:
            'Evaluate the hook condition. Return only JSON {"ok":true} or {"ok":false,"reason":"..."}.',
          maxTurns: 8,
          askUser: async () => false,
          abortSignal,
          toolContext: {
            workspaceRoot: current().workspaceRoot,
            sessionId: `${session.id}-hook`,
            permissionMode: "plan",
            permissionPolicy: current().permissionPolicy,
          },
        }))
          if (event.type === "text_delta") response += event.delta;
      } else
        for await (const event of callModel(
          hookMessages,
          [],
          'Return only JSON {"ok":true} or {"ok":false,"reason":"..."}.',
          config,
          abortSignal,
        ))
          if (event.type === "text_delta") response += event.delta;
      return JSON.parse(response.replace(/^```(?:json)?\s*|\s*```$/g, "")) as Record<
        string,
        unknown
      >;
    },
    async callMcpTool(name, input, abortSignal) {
      const tool = mcpManager.getAllTools().find((candidate) => candidate.name === name);
      if (!tool) throw new Error(`Unknown hook MCP tool: ${name}`);
      const result = await tool.call(input, {
        ...current(),
        sessionId: session.id,
        abortSignal,
      });
      if (result.error) throw new Error(result.error);
      return JSON.parse(result.content) as Record<string, unknown>;
    },
  });
  const unregisterNotificationHook = registerNotificationHook(async (payload) => {
    await hooks.runEvent("Notification", payload);
  });
  // Session context for the official hook stdin envelope (session_id /
  // transcript_path / cwd) and the directory hook commands run in.
  const hookContext = (root?: string) => ({
    get sessionId() {
      return session.id;
    },
    get workspaceRoot() {
      return root ?? liveWorkspace();
    },
    transcriptRoot: sessionStorageRoot,
  });
  if (customizations)
    registerHooksFromConfig(
      hooks,
      parseHooksConfig(
        readSettings(workspaceRoot, settingSources().includes("user") ? ["user"] : []),
      ),
      hookContext(),
    );
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const confirmHooks = (label: string) => {
    const ask = async (descriptions: string[]): Promise<boolean> => {
      console.log(
        terminalColors.warning(`\n${label} defines hooks that execute shell commands on tool use:`),
      );
      for (const d of descriptions) console.log(chalk.gray(`   ${d}`));
      return (await import("./cli-prompts.js")).askYesNo("Trust and enable these hooks? [y/N] ");
    };
    return ask;
  };
  const loadProjectHooks = async (root: string, canPrompt: boolean): Promise<HookRegistry> => {
    const registry = new HookRegistry();
    if (!customizations) return registry;
    try {
      const hookResult = await loadHooksFromSettingsTrusted(
        root,
        registry,
        canPrompt ? confirmHooks("This project") : null,
        hookContext(root),
      );
      if (hookResult.loaded > 0 && verbose) {
        console.log(`Hooks loaded: ${hookResult.loaded} from .claude/settings.json`);
      }
      if (hookResult.skippedUntrusted) {
        console.error(
          "Warning: project hooks were NOT loaded (untrusted). Run interactively to review " +
            "and trust them, or remove the hooks block from .claude/settings.json.",
        );
      }
    } catch {
      // Hooks are optional; a malformed settings.json never blocks startup.
    }
    return registry;
  };
  const loadPluginHooks = async (root: string, canPrompt: boolean): Promise<HookRegistry> => {
    const pluginHooks = new HookRegistry();
    const context = hookContext(root);
    for (const pluginDir of customizations ? pluginDirs(root) : []) {
      try {
        // Plugin hooks get the SAME trust gate as project hooks. The confirm
        // callback used to be null, so a plugin shipping hooks could never be
        // trusted — silently dead config (same failure class as the inert
        // remote-plugin manifest fixed in a9e50bc).
        const name = path.basename(pluginDir);
        const result = await loadHooksFromSettingsTrusted(
          pluginDir,
          pluginHooks,
          canPrompt ? confirmHooks(`Plugin ${name}`) : null,
          context,
        );
        const standard = await loadHooksConfigTrusted(
          pluginDir,
          parseHooksConfig(pluginHookSettings(pluginDir)),
          pluginHooks,
          canPrompt ? confirmHooks(`Plugin ${name}`) : null,
          context,
        );
        if (result.skippedUntrusted || standard.skippedUntrusted) {
          console.error(
            `Warning: hooks from plugin ${name} were NOT loaded (untrusted). ` +
              "Run interactively to review and trust them.",
          );
        }
      } catch {
        /* isolated plugin */
      }
    }
    return pluginHooks;
  };
  hooks.replaceProjectHooks(await loadProjectHooks(workspaceRoot, interactive));
  hooks.replacePluginHooks(await loadPluginHooks(workspaceRoot, interactive));
  const startupHook = await hooks.runEvent("SessionStart", {
    session_id: session.id,
    workspace_root: workspaceRoot,
    source: "startup",
  });
  if (startupHook?.additionalContext)
    messages.push({ role: "system", content: startupHook.additionalContext });
  return { hooks, unregisterNotificationHook, loadProjectHooks, loadPluginHooks };
}
