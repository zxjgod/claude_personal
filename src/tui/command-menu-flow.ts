// ============================================================
// Command option menus — bare /agents and /memory-approval open a档位式
// TogglePicker overlay (each row = one setting, ←/→ flips it in place,
// every flip persists IMMEDIATELY, Enter/Esc closes). history/list remain
// text subcommands (/agents history, /agents list). Toggles persist to the
// resolved settings target (settings-target.ts): user level for a global
// install, project level for a local run.
// ============================================================

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CommandContext } from "../commands/types.js";
import { isMemoryApprovalRequired, persistMemoryApproval } from "../memory-approval.js";
import { listOutputStyles } from "../output-style.js";
import { listPlugins } from "../plugins.js";
import { settingsWriteTarget } from "../settings-target.js";
import type { SidechainMode } from "../subagent-settings.js";
import {
  getSubagentSettings,
  persistSubagentSettings,
  subagentSettingsWriteLabel,
} from "../subagent-settings.js";
import { ensureDurableJobsLoaded, listScheduledJobs } from "../tools/extended/cron-shared.js";
import { getLanguage } from "./i18n.js";
import { runModelPicker } from "./model-picker-flow.js";
import { PERMISSION_MODE_CYCLE, type TuiStore } from "./store.js";
import { sanitizeTerminalText } from "./terminal-width.js";

type CommandOption = [label: string, args: string, prompt?: string];

/** Collect options for a bare TUI command before dispatching its existing handler. */
export async function chooseCommandArgs(
  store: TuiStore,
  command: string,
  ctx: CommandContext,
  argumentHint?: string,
  pickSession?: (title?: string) => Promise<string | null>,
): Promise<string | null> {
  const tr = (en: string, zh: string) => (getLanguage() === "zh-CN" ? zh : en);
  const title = `/${command}`;
  const ask = async (question: string, labels: string[] = []) =>
    (
      await store.askQuestion(
        title,
        question,
        labels.map((label) => ({ label })),
        false,
        false,
      )
    )?.[0] ?? null;
  const select = async (options: CommandOption[]): Promise<CommandOption | undefined> => {
    const labels = options.map(([label]) => sanitizeTerminalText(label));
    const answer = await ask(tr("Choose an option", "请选择一项"), labels);
    return answer === null ? undefined : options[labels.indexOf(answer)];
  };
  const choose = async (options: CommandOption[]): Promise<string | null> => {
    const option = await select(options);
    if (!option) return null;
    const [, args, prompt] = option;
    if (!prompt) return args;
    const text = await ask(prompt);
    return text === null ? null : [args, text].filter(Boolean).join(" ");
  };
  const view = tr("View current", "查看当前");
  const list = tr("List", "查看列表");
  const close = tr("Cancel", "取消");
  const on = tr("On", "开启");
  const off = tr("Off", "关闭");
  const filePath = tr("File path", "文件路径");

  switch (command) {
    case "cd":
      return ask(tr("Workspace path", "工作区路径"));
    case "model": {
      const options: CommandOption[] = [
        [tr("Choose a saved API profile", "选择已保存的 API 配置"), "saved"],
        [view, ""],
        [tr("Enter a model ID", "输入模型 ID"), "", tr("Model ID", "模型 ID")],
      ];
      // Select the action before asking for an ID, since an ID can be any string.
      const option = await select(options);
      if (!option) return null;
      if (option[1] === "saved") {
        await runModelPicker(store, ctx.modelConfig, ctx.workspaceRoot);
        return null;
      }
      return option[2] ? ask(option[2]) : "";
    }
    case "mode": {
      const current = store.getPermissionMode();
      const selected = await choose([
        [`${current} ${tr("(current)", "（当前）")}`, current],
        ...PERMISSION_MODE_CYCLE.filter((mode) => mode !== current).map(
          (mode): CommandOption => [mode, mode],
        ),
      ]);
      // Startup modes such as auto and dontAsk aren't interactive switch targets.
      return selected === current ? null : selected;
    }
    case "output-style":
      return choose(listOutputStyles().map((style) => [style.name, style.name]));
    case "theme":
      return choose([
        [view, ""],
        [tr("Dark", "深色"), "dark"],
        [tr("Light", "浅色"), "light"],
      ]);
    case "cost":
      return choose([
        [tr("View usage and cost", "查看用量和费用"), ""],
        [tr("Show tokens after each turn", "每轮结束后显示 token"), "tokens on"],
        [tr("Hide tokens after each turn", "每轮结束后隐藏 token"), "tokens off"],
      ]);
    case "vim":
      return choose([
        [on, "on"],
        [off, "off"],
      ]);
    case "context":
      return choose([
        [tr("Overview", "概览"), ""],
        [tr("Show details", "查看详情"), "--details"],
      ]);
    case "compact":
      return choose([
        [tr("Summarize the conversation", "总结对话"), ""],
        [tr("Specify a focus", "指定摘要重点"), "", tr("Summary focus", "摘要重点")],
      ]);
    case "goal":
      return choose([
        [view, ""],
        [tr("Set goal", "设置目标"), "", tr("Session goal", "会话目标")],
        [tr("Clear goal", "清除目标"), "clear"],
      ]);
    case "pr":
      return choose([
        [tr("Use the default base", "使用默认基准"), ""],
        [
          tr("Choose a base ref", "指定基准引用"),
          "--base",
          tr("Base branch or ref", "基准分支或引用"),
        ],
      ]);
    case "export": {
      const format = await choose([
        [tr("Full transcript", "完整记录"), ""],
        [tr("Brief conversation", "精简对话"), "--brief"],
      ]);
      if (format === null) return null;
      return choose([
        [tr("Save to the default file", "保存到默认文件"), format],
        [tr("Print in terminal", "在终端显示"), `${format} --print`.trim()],
        [tr("Save to a custom path", "保存到指定路径"), `${format} --`.trim(), filePath],
        [tr("Overwrite a file", "覆盖指定文件"), `${format} --force --`.trim(), filePath],
      ]);
    }
    case "init":
      if (!existsSync(join(ctx.workspaceRoot, "CLAUDE.md"))) return "";
      return (await ask(tr("CLAUDE.md already exists", "CLAUDE.md 已存在"), [
        close,
        tr("Overwrite", "覆盖"),
      ])) === tr("Overwrite", "覆盖")
        ? "force"
        : null;
    case "permissions":
      return choose([
        [list, ""],
        [tr("Clear remembered approvals", "清除已记住的审批"), "clear"],
      ]);
    case "agents": {
      const settings = tr("Settings", "设置");
      const roles = tr("List roles", "查看角色");
      const history = tr("Run history", "运行记录");
      const runs = tr("Subagent activity", "运行状态");
      const action = await ask(tr("Manage sub-agents", "管理子代理"), [
        runs,
        settings,
        roles,
        history,
      ]);
      if (action === runs) {
        store.setSubagentSession(ctx.sessionId, ctx.workspaceRoot);
        await store.openSubagentPanel();
      }
      if (action === settings) await runAgentsMenu(store, ctx.workspaceRoot);
      if (action === roles) return "list";
      if (action === history) return "history";
      return null;
    }
    case "memory": {
      const text = tr("Memory text", "记忆内容");
      return choose([
        [view, ""],
        [tr("Append to CLAUDE.md", "追加到 CLAUDE.md"), "add", text],
        [tr("Save a durable memory", "保存长期记忆"), "save", text],
        [tr("Extract from this session", "提取本次会话的记忆"), "extract"],
        [tr("Extract with the model", "用模型提取记忆"), "extract --model"],
      ]);
    }
    case "resume": {
      if (!ctx.persistence || !ctx.resumeSession || !pickSession) {
        store.addNotice(tr("Session persistence is not available.", "会话存储不可用。"));
        return null;
      }
      return pickSession();
    }
    case "sessions": {
      if (!ctx.persistence || !pickSession) return "";
      const action = await choose([
        [list, ""],
        [tr("Search", "搜索"), "search", tr("Search term", "搜索词")],
        [tr("Pin a session", "置顶会话"), "pin"],
        [tr("Unpin a session", "取消会话置顶"), "unpin"],
        [tr("Delete a session", "删除会话"), "delete"],
      ]);
      if (action === null || !/^(pin|unpin|delete)$/.test(action)) return action;
      const session = await pickSession(tr("Choose a saved session", "选择已保存的会话"));
      return session ? `${action} ${session}` : null;
    }
    case "mcp": {
      const servers = ctx.mcpManager?.getServerSummaries() ?? [];
      if (servers.length === 0) return "";
      const action = await choose([
        [list, ""],
        [tr("Refresh a server", "刷新服务器"), "refresh"],
      ]);
      if (action !== "refresh") return action;
      return choose(servers.map(({ name }) => [name, `refresh ${name}`]));
    }
    case "schedule": {
      ensureDurableJobsLoaded(ctx.workspaceRoot);
      const jobs = listScheduledJobs(ctx);
      const options: CommandOption[] = [
        [list, ""],
        [tr("Cancel all jobs in scope", "取消当前范围内的所有任务"), "clear"],
      ];
      if (jobs.length) options.splice(1, 0, [tr("Cancel a job", "取消一项任务"), "cancel"]);
      const action = await choose(options);
      if (action !== "cancel") return action;
      return choose(
        jobs.map(({ id, prompt }) => [`${id} · ${prompt.slice(0, 48)}`, `cancel ${id}`]),
      );
    }
    case "plugin": {
      const action = await choose([
        [list, "list"],
        [tr("Install", "安装"), "install", tr("Plugin name, path, or URL", "插件名称、路径或 URL")],
        [tr("Enable", "启用"), "enable"],
        [tr("Disable", "禁用"), "disable"],
        [tr("Remove", "移除"), "remove"],
        [tr("Reload", "重新加载"), "reload"],
        [tr("List marketplace plugins", "查看插件市场"), "marketplace"],
        [
          tr("Add a marketplace", "添加插件市场"),
          "marketplace add",
          tr("Marketplace URL", "插件市场 URL"),
        ],
        [tr("Remove marketplace index", "移除插件市场索引"), "marketplace remove"],
      ]);
      if (action === null || !/^(enable|disable|remove)$/.test(action)) return action;
      const plugins = listPlugins(ctx.workspaceRoot);
      if (!plugins.length) return "list";
      return choose(plugins.map(({ name }) => [name, `${action} ${name}`]));
    }
    default:
      return argumentHint
        ? choose([
            [tr("Run without arguments", "直接运行"), ""],
            [tr("Add input", "补充输入"), "", argumentHint],
          ])
        : "";
  }
}

/** Settings for sub-agent thinking and sidechain history. */
export async function runAgentsMenu(store: TuiStore, workspaceRoot: string): Promise<void> {
  const s = getSubagentSettings();
  await store.openTogglePicker(
    "子代理设置 (subagents)",
    `持久化到 ${subagentSettingsWriteLabel(workspaceRoot)}`,
    [
      {
        id: "thinking",
        label: "thinking",
        values: ["off", "on"],
        current: s.thinking ? "on" : "off",
        detail: "子代理 extended thinking（可被 frontmatter thinking: 覆盖）",
      },
      {
        id: "sidechain",
        label: "sidechain",
        values: ["audit", "report"],
        current: s.sidechainMode,
        detail: "audit=全量审计+Resume 数据源 / report=仅最终报告回流",
      },
    ],
    (rowId, value) => {
      // 即刻生效 — persist on every flip, not on close. A refused write (e.g. a
      // corrupt settings.json) must not take the TUI down with it.
      try {
        if (rowId === "thinking")
          persistSubagentSettings(workspaceRoot, { thinking: value === "on" });
        else persistSubagentSettings(workspaceRoot, { sidechainMode: value as SidechainMode });
        return true;
      } catch (error) {
        console.error(`设置未保存: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
  );
}

/** Bare /memory-approval → on/off toggle row. */
export async function runMemoryApprovalMenu(store: TuiStore, workspaceRoot: string): Promise<void> {
  await store.openTogglePicker(
    "记忆写入审批门 (memory-approval)",
    `持久化到 ${settingsWriteTarget(workspaceRoot, "memory").label} · managed 设置可强制 ON`,
    [
      {
        id: "gate",
        label: "requireApproval",
        // 默认档位一律排左边（off 是默认）— 与 thinking/sidechain 行一致。
        values: ["off", "on"],
        current: isMemoryApprovalRequired() ? "on" : "off",
        detail: "off=免审批（默认；deny 与 plan 仍生效） / on=每次写入需批准（T2 严格姿态）",
      },
    ],
    (_rowId, value) => {
      try {
        const { effective, pinnedBy } = persistMemoryApproval(value === "on", workspaceRoot);
        // An off-toggle can still lose to a higher-precedence true (project/
        // local/managed layer). Returning false keeps the picker's previous
        // value visible; explain why the gate itself did not change.
        if (pinnedBy) console.error(`审批门仍被 ${pinnedBy} 强制开启（off 已写入但未生效）`);
        return effective === (value === "on");
      } catch (error) {
        console.error(`设置未保存: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
  );
}
