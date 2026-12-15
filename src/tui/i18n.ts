// ============================================================
// i18n — Internationalization for error messages and UI strings
// ============================================================
// Provides consistent language for all user-facing messages.
// Currently supports English only, but structured for easy extension.
// ============================================================

import { sanitizeTerminalText } from "./terminal-width.js";

export type Language = "en" | "zh-CN";

export interface I18nOptions {
  language: Language;
}

// Detect language from environment or CLI flag.
// Official-alignment decision (2026-09-06): English is the DEFAULT — the
// official client ships English chrome, and an ambient LANG=zh no longer
// silently flips the UI. Chinese is opt-in via CCR_LANGUAGE=zh-CN only.
export function detectLanguage(): Language {
  const envLang = process.env.CCR_LANGUAGE;
  if (envLang === "zh-CN" || envLang === "zh") return "zh-CN";
  return "en";
}

// Translation maps
const translations: Record<Language, Record<string, string>> = {
  en: {
    // Permission errors
    "permission.denied": "Permission denied",
    "permission.requiresApproval": "This action requires your approval",
    "permission.planModeBlocked": "This action is not available in plan mode",

    // Tool errors
    "tool.notFound": "Tool not found: {name}",
    "tool.executionFailed": "Tool execution failed: {error}",
    "tool.timeout": "Tool timed out after {seconds} seconds",

    // File errors
    "file.notFound": "File not found: {path}",
    "file.accessDenied": "Access denied: {path}",
    "file.outsideWorkspace": "Access denied: {path} resolves outside workspace",
    "file.writeError": "Error writing file: {path}",
    "file.readError": "Error reading file: {path}",

    // Model errors
    "model.error": "Model error: {message}",
    "model.contextTooLong": "Context too long, compressing...",
    "model.rateLimit": "Rate limit hit, waiting {seconds}s...",
    "model.authError": "Authentication error. Please check your API key.",

    // Session errors
    "session.saveError": "Failed to save session",
    "session.loadError": "Failed to load session",

    // General
    "error.unknown": "An unknown error occurred",
    "error.aborted": "Operation aborted",
    "error.cancelled": "Operation cancelled",

    // --- UI chrome (P3-13: one source for the mixed-language TUI strings) ---
    // Permission menus (Ink Prompts.tsx + raw-mode cli-interactive.ts) —
    // official option wording.
    "ui.permission.yes": "Yes",
    "ui.permission.always": "Yes, and don't ask again this session",
    "ui.permission.no": "No, and tell Claude what to do differently (esc)",
    "ui.permission.alwaysBash": "Yes, and don't ask again for commands in {dir}",
    "ui.permission.alwaysEdits": "Yes, and allow all edits this session",
    "ui.permission.yes.desc": "Allow once",
    "ui.permission.always.desc": "Don't ask again this session",
    "ui.permission.no.desc": "Cancel the operation",
    "ui.permission.proceed": "Do you want to proceed?",
    "ui.permission.chooseAction": "Choose an action:",
    "ui.permission.hint": "↑↓ choose · Enter confirm · Esc cancel",
    "ui.permission.title": "Permission request",
    "ui.permission.textHint": "type y allow / a always / n deny (Esc cancels)",
    "ui.prompt.no": "No",
    "ui.prompt.hint": "Esc to cancel · Tab to amend",
    "ui.prompt.cancelHint": "Esc to cancel · ↑↓ select · Enter confirm",
    "ui.prompt.editHint": "Enter to submit · Esc to go back",
    "ui.prompt.submitHint": "Enter to submit · Esc to cancel",
    "ui.prompt.feedback": "Tell Claude what to do differently:",
    "ui.prompt.answer": "Type your answer:",
    "ui.prompt.multiHint": "Space to toggle · Enter to confirm · Esc to cancel · Tab to amend",
    "ui.prompt.commandTitle": "Run this command?",
    "ui.prompt.commandSubtitle": "Claude wants to run this command.",
    "ui.prompt.skillTitle": 'Use skill "{skill}"?',
    "ui.prompt.skillSubtitle": "Claude may use instructions, code, or files from this Skill.",
    "ui.prompt.feedbackMessage":
      "The user declined the {tool} request and provided instructions:\n{feedback}",

    // Permission prompt tool labels (line-CLI text fallback)
    "ui.tool.bash": "Shell command",
    "ui.tool.write": "Write file",
    "ui.tool.edit": "Edit file",
    "ui.tool.read": "Read file",
    "ui.tool.glob": "Find files",
    "ui.tool.grep": "Search content",
    "ui.tool.task": "Sub-agent task",
    "ui.tool.fallback": "{name} operation",

    // Prompt footer (official PromptInputFooterLeftSide hints)
    "ui.footer.shortcuts": "? for shortcuts",
    "ui.help.shortcut.subagents": "Open subagent activity",
    "ui.subagents.title": "Subagent activity",
    "ui.subagents.detailsHint": "Alt+A for details",
    "ui.subagents.activityHint": "+{n} more subagents",
    "ui.subagents.tokens": "{n} total tokens",
    "ui.subagents.usageCalls": "Model calls this run: {n}",
    "ui.subagents.usageTokens": "Reported tokens: {input} input · {output} output",
    "ui.subagents.usageCache": "Included in input: {read} cache read · {write} cache write",
    "ui.subagents.usageMissing": "Calls without usage data: {n}",
    "ui.subagents.usageFresh": "Uncached input: {n} · summaries attempted: {summaries}",
    "ui.subagents.usageCost": "Estimated cost: {cost}",
    "ui.subagents.sharedRemaining":
      "Worker pool at last call: {calls} calls · {tokens} tokens left",
    "ui.subagents.repeatedRead": "Repeated Read · {file} ×{n}",
    "ui.subagents.completedHint": "Subagent finished · /agents for details",
    "ui.subagents.empty": "No subagent runs in this session.",
    "ui.subagents.starting": "starting",
    "ui.subagents.running": "running",
    "ui.subagents.approval": "waiting for approval",
    "ui.subagents.stopping": "stopping",
    "ui.subagents.completed": "completed",
    "ui.subagents.failed": "failed",
    "ui.subagents.stopped": "stopped",
    "ui.subagents.report": "Report",
    "ui.subagents.agentId": "Agent ID",
    "ui.subagents.listKeys": "↑↓ select · Enter details · x stop or dismiss · Esc close",
    "ui.subagents.detailKeys": "↑↓ scroll · x stop or dismiss · Esc back",
    "ui.footer.interrupt": "esc to interrupt",
    "ui.footer.modeCycle": "(shift+tab to cycle)",
    "ui.footer.untilAutoCompact": "{pct}% until auto-compact",

    // Status line phases (statusLabel)
    "ui.phase.thinking": "Thinking",
    "ui.phase.responding": "Responding",
    "ui.phase.runningTools": "Running {n} tools",

    // Live-region elision hints
    "ui.elide.above": "… {n} lines above elided",
    "ui.elide.thinking": "… {n} earlier thinking lines elided",

    // Input box
    "ui.paste.note": "Pasted {n} lines — review, then Enter to send",
    "ui.paste.folded":
      "pasted {n} lines folded into the attached chip — full text still reaches the model",
    "ui.file.hint": "Tab insert · Esc close",
    "ui.suggest.moreAbove": "↑ {n} more",
    "ui.suggest.moreBelow": "↓ {n} more",
    "ui.input.queuedHint": "⏎ queues your next message (runs after the current turn)",

    // Tool cards
    "ui.tool.expandHint": "(ctrl+o to expand)",
    "ui.tool.expandMore": "… +{n} lines (ctrl+o to expand)",
    "ui.tool.expandMoreShort": "… +{n} lines",
    "ui.tools.moreRunning": "… +{n} more running",

    // Turn events
    "ui.abort.user": "user interrupt",
    "ui.queue.queued": "⏎ queued — will run after the current turn",
    "ui.queue.limitDropped": "⎿ Queued-turn limit reached ({max}); dropped {n} queued messages",
    "ui.schedule.parked": "⏰ {label} — will be delivered after the current turn",
    "ui.compact.started": "Compacting context…",
    "ui.interrupted.hint": "Interrupted · What should Claude do instead?",

    // Context-gauge toasts
    "ui.ctx.warn": "Context at {pct}% — nearing auto-compact",
    "ui.ctx.critical": "Context at {pct}% — auto-compact imminent",

    // Full-screen scrolled hint
    "ui.fs.scrolled": "↑ viewing history — Ctrl+End or G to jump to latest",

    // Collapsed thinking (P0-2)
    "ui.thinking.collapsed": "Thought for {s}s (ctrl+o to expand)",
    "ui.thinking.thoughtFor": "Thought for {s}s",
    // No duration recorded (e.g. /resume replayed history)
    "ui.thinking.noSecs": "✻ Thinking · {n} lines (Ctrl+O to expand)",

    // Model retry countdown (P0-4)
    "ui.retry.status": "{reason} — retrying in {s}s (attempt {a}/{m})",
    "ui.retry.now": "{reason} — retrying now… (attempt {a}/{m})",
    "ui.retry.rateLimit": "API 429 rate limit",
    "ui.retry.transient": "connection error",

    // Transcript viewer (P0-1)
    "ui.viewer.title": "Transcript — {n} lines (verbose)",
    "ui.viewer.titleStreaming": "Transcript — {n} lines (verbose) · still streaming",
    "ui.viewer.hint": "/ search · n/N matches · { } prompts · v editor · q/Esc close",
    "ui.viewer.footer":
      "Showing detailed transcript · ctrl+o to toggle · ↑↓ scroll · home/end top/bottom · {action} · / search · v editor",
    "ui.viewer.collapse": "ctrl+e to collapse",
    "ui.viewer.expand": "ctrl+e to expand",
    "ui.viewer.searchPrompt": "search: {q}",
    "ui.viewer.matches": "{n} matches",
    "ui.viewer.editorFailed": "could not open the transcript in $VISUAL/$EDITOR — kept at {path}",

    // Rewind menu (P0-3 · C3 second-stage actions)
    "ui.rewind.title": "Rewind",
    "ui.rewind.hint": "Enter to continue · Esc to cancel",
    "ui.rewind.description": "Restore the code and/or conversation to the point before…",
    "ui.rewind.confirm": "Confirm you want to restore to the point before you sent this message:",
    "ui.rewind.current": "(current)",
    "ui.rewind.noChanges": "No code changes",
    "ui.rewind.noRestore": "No code restore",
    "ui.rewind.filesChanged": "{n} files changed",
    "ui.rewind.forked": "The conversation will be forked.",
    "ui.rewind.conversationUnchanged": "The conversation will be unchanged.",
    "ui.rewind.codeUnchanged": "The code will be unchanged.",
    "ui.rewind.codeRestored":
      "The code will be restored in {n} files. Files edited manually or via bash are not restored.",
    "ui.rewind.afterSummarized": "Messages after this point will be summarized.",
    "ui.rewind.beforeSummarized":
      "Preceding messages will be summarized. This and subsequent messages will remain unchanged; you will stay at the end of the conversation.",
    "ui.rewind.summarize": "Summarize from here",
    "ui.rewind.summarizeUpTo": "Summarize up to here",
    "ui.rewind.context": "add context (optional)",
    "ui.rewind.summarizing": "Summarizing conversation…",
    "ui.rewind.restoring": "Restoring…",
    "ui.rewind.secondsAgo": "{n}s ago",
    "ui.rewind.minutesAgo": "{n}m ago",
    "ui.rewind.hoursAgo": "{n}h ago",
    "ui.rewind.armHint": "Esc again to open the rewind menu",
    "ui.rewind.draftCleared": "draft cleared — Esc again to rewind",
    "ui.rewind.both": "Restore code and conversation",
    "ui.rewind.conversation": "Restore conversation",
    "ui.rewind.code": "Restore code",
    "ui.rewind.nevermind": "Never mind",
    "ui.rewind.actionHint": "↑↓ choose · Enter restore · Esc back to the turn list",

    // Image paste (P0-5)
    "ui.image.pasted": "attached {chip} — will be sent with your next message",
    "ui.image.none": "no image found in the clipboard",
    "ui.image.stale": "clipboard image arrived after the draft was sent — paste again to attach it",

    // Batch B — input behaviors
    "ui.input.stashed": "stashed — ctrl+s again to restore",
    "ui.input.restored": "draft restored",
    "ui.input.editorWaiting": "Save and close the editor to continue…",
    "ui.input.editorFailed": "editor failed — draft kept (saved at {path})",
    "ui.input.searchLabel": "reverse-i-search",
    "ui.input.searchEmpty": "no history yet",
    "ui.input.noHistory": "nothing to search — history is empty",
    "ui.footer.exitHint": "Press ctrl+c again to exit",
    "ui.picker.models": "↑↓ move · Enter switch · Esc cancel",
    "ui.memory.added": "⎿ added to CLAUDE.md",
    "ui.bash.running": "⎿ running…",
    "ui.todos.next": "Next: {task}",
    "ui.thinking.on": "Extended thinking on",
    "ui.thinking.off": "Extended thinking off",
    "ui.queue.recalled": "queued message recalled for editing",
    "ui.queue.moreQueued": "queued",

    // Plan approval (C2)
    "ui.plan.title": "Ready to code?",
    "ui.plan.proceed":
      "Claude has written up a plan and is ready to execute. Would you like to proceed?",
    "ui.plan.yes": "Yes, and switch to accept-edits mode",
    "ui.plan.edit": "Edit the plan in $VISUAL/$EDITOR (ctrl+g)",
    "ui.plan.no": "No — stay in plan mode",
    "ui.plan.hint": "↑↓ choose · Enter confirm · Esc stay in plan mode",

    // Compact summary (C4)
    "ui.compact.title": "Summarized conversation",
    "ui.compact.messages": "Summarized {n} messages",
    "ui.compact.context": 'Context: "{snippet}"',
    "ui.compact.low": "Context low ({pct}% remaining) · Run /compact to compact & continue",

    // Spinner tips (D1) — shown under the spinner after ~8s of running
    "ui.tip.queue": "Hit Enter while Claude is working to queue a follow-up message.",
    "ui.tip.rewind": "Press Esc twice to rewind to an earlier point — code and conversation.",
    "ui.tip.bash": "Type ! to run a shell command — its output joins the conversation.",
    "ui.tip.memory": "Type # to save a note to CLAUDE.md for future sessions.",
    "ui.tip.historySearch": "Press ctrl+r to search everything you've typed before.",
    "ui.tip.editor": "Press ctrl+g to edit your prompt in $VISUAL/$EDITOR.",
    "ui.tip.todos": "Press ctrl+t to collapse the todo list into a single Next: line.",
    "ui.tip.transcript": "Press ctrl+o for the full transcript — tool outputs and thinking.",
    "ui.tip.atFiles": "Type @ to attach a file path with autocomplete.",
    "ui.tip.stash": "Press ctrl+s to stash your draft and restore it later.",
    "ui.tip.help": "Type / for commands. Press ? for keyboard shortcuts.",
    "ui.tip.modelPicker": "Press alt+p to switch models without spending tokens.",
    "ui.tip.compact": "Run /compact when the context runs low to summarize and continue.",
    "ui.tip.todoList": "Ask Claude to create a todo list for complex, multi-step tasks.",

    // Pickers
    "ui.picker.commands": "↑↓ move · Enter run · Esc cancel · Shift+Tab mode",
    "ui.picker.sessions": "↑↓ move · Enter resume · Esc cancel · Shift+Tab mode",

    // Todos
    "ui.todo.moreAbove": "↑ {n} more",
    "ui.todo.moreBelow": "↓ {n} more",

    // Help panel (D3). Key-column labels stay literal — they are key names, not
    // copy — so only the descriptions are translated.
    "ui.help.title": "Keyboard shortcuts",
    "ui.help.section.shortcuts": "Global shortcuts",
    "ui.help.section.custom": "Custom shortcuts (.claude/keybindings.json)",
    "ui.help.unbound": "disabled",
    "ui.help.shortcut.submit": "Submit the input",
    "ui.help.shortcut.newline": "Insert a newline",
    "ui.help.shortcut.complete": "Accept the selected command or file suggestion",
    "ui.help.shortcut.cursor": "Move the cursor within the line",
    "ui.help.shortcut.lineEnds": "Move to the start or end of the line",
    "ui.help.section.modes": "Permission modes (Shift+Tab to cycle)",
    "ui.help.close": "Esc or Enter to close",
    "ui.help.shortcut.modeCycle":
      "Cycle permission mode (default → acceptEdits → plan → bypassPermissions)",
    "ui.help.shortcut.interrupt":
      "Interrupt the running turn · idle: Ctrl+C clears input, twice exits",
    "ui.help.shortcut.exit": "Exit (double press within {ms}ms)",
    "ui.help.shortcut.rewind": "Rewind to an earlier message and restore files (idle, empty input)",
    "ui.help.shortcut.verbose":
      "Toggle the verbose transcript viewer (full tool output + thinking)",
    "ui.help.shortcut.history":
      "Search the input history (reverse-i-search · Enter runs the match)",
    "ui.help.shortcut.stash": "Stash the draft · press again on an empty prompt to restore it",
    "ui.help.shortcut.editor": "Edit the draft in $VISUAL/$EDITOR",
    "ui.help.shortcut.todos":
      "Collapse / expand the todo list (collapsed shows 'Next:' under the spinner)",
    "ui.help.shortcut.clear": "Clear the screen and repaint",
    "ui.help.shortcut.model": "Switch model (picker) · toggle extended thinking",
    "ui.help.shortcut.bash": "Bash mode — run a shell command, output joins the conversation",
    "ui.help.shortcut.memory": "Memory mode — append a note to CLAUDE.md",
    "ui.help.shortcut.image": "Paste a clipboard image as an [Image #N] attachment",
    "ui.help.shortcut.help": "Show this help panel",
    "ui.help.shortcut.slash": "Slash commands (↑↓ select, Enter opens or runs)",
    "ui.help.shortcut.at": "File-path completion at the cursor (Tab inserts · Esc closes)",
    "ui.help.shortcut.arrows":
      "Palette selection · history · recall a queued message (empty prompt, while busy)",
    "ui.help.shortcut.word": "Jump to the previous / next word in the input",
    "ui.help.shortcut.pgup": "Open the transcript viewer (scroll while the model streams)",
    "ui.help.shortcut.viewerKeys":
      "Search / next / previous match · jump between prompts (in viewer)",
    "ui.help.shortcut.viewerEditor": "Open the transcript in $VISUAL/$EDITOR (in viewer)",
    "ui.help.shortcut.fsScroll": "Scroll the transcript (full-screen mode)",
    "ui.help.shortcut.fsBottom": "Jump to the bottom (full-screen mode)",
    "ui.help.mode.default": "Ask before running tools that modify files or execute commands",
    "ui.help.mode.acceptEdits": "Auto-approve Read/Edit/Write tools without prompting",
    "ui.help.mode.plan":
      "Plan only — describe what would happen without executing destructive tools",
    "ui.help.mode.bypassPermissions":
      "Auto-approve all tools except dangerous patterns (rm -rf, sudo, pipe-to-shell)",
  },
  "zh-CN": {
    // Permission errors
    "permission.denied": "权限被拒绝",
    "permission.requiresApproval": "此操作需要您的批准",
    "permission.planModeBlocked": "此操作在计划模式下不可用",

    // Tool errors
    "tool.notFound": "未找到工具：{name}",
    "tool.executionFailed": "工具执行失败：{error}",
    "tool.timeout": "工具超时，{seconds} 秒后",

    // File errors
    "file.notFound": "文件未找到：{path}",
    "file.accessDenied": "访问被拒绝：{path}",
    "file.outsideWorkspace": "访问被拒绝：{path} 超出工作区范围",
    "file.writeError": "写入文件错误：{path}",
    "file.readError": "读取文件错误：{path}",

    // Model errors
    "model.error": "模型错误：{message}",
    "model.contextTooLong": "上下文过长，正在压缩...",
    "model.rateLimit": "触发速率限制，等待 {seconds} 秒...",
    "model.authError": "认证错误，请检查您的 API 密钥。",

    // Session errors
    "session.saveError": "保存会话失败",
    "session.loadError": "加载会话失败",

    // General
    "error.unknown": "发生未知错误",
    "error.aborted": "操作已中止",
    "error.cancelled": "操作已取消",

    // --- UI chrome（P3-13：TUI 混杂文案的单一来源；英文对齐官方措辞） ---
    "ui.permission.yes": "允许",
    "ui.permission.always": "允许，本会话内不再询问",
    "ui.permission.no": "拒绝，并告诉 Claude 换个做法 (esc)",
    "ui.permission.alwaysBash": "允许，且此目录下的命令不再询问：{dir}",
    "ui.permission.alwaysEdits": "允许，本会话内的全部编辑不再询问",
    "ui.permission.yes.desc": "仅本次允许",
    "ui.permission.always.desc": "本会话内不再询问",
    "ui.permission.no.desc": "取消操作",
    "ui.permission.proceed": "是否执行此操作？",
    "ui.permission.chooseAction": "选择操作：",
    "ui.permission.hint": "↑↓ 选择 · Enter 确认 · Esc 取消",
    "ui.permission.title": "权限请求",
    "ui.permission.textHint": "输入 y 允许 / a 始终允许 / n 拒绝 (Esc 取消)",
    "ui.prompt.no": "拒绝",
    "ui.prompt.hint": "Esc 取消 · Tab 补充或修改",
    "ui.prompt.cancelHint": "Esc 取消 · ↑↓ 选择 · Enter 确认",
    "ui.prompt.editHint": "Enter 提交 · Esc 返回选项",
    "ui.prompt.submitHint": "Enter 提交 · Esc 取消",
    "ui.prompt.feedback": "告诉 Claude 接下来应该怎么做：",
    "ui.prompt.answer": "输入你的回答：",
    "ui.prompt.multiHint": "Space 切换选中 · Enter 确认 · Esc 取消 · Tab 补充或修改",
    "ui.prompt.commandTitle": "是否运行此命令？",
    "ui.prompt.commandSubtitle": "Claude 希望运行以下命令。",
    "ui.prompt.skillTitle": "是否使用技能“{skill}”？",
    "ui.prompt.skillSubtitle": "Claude 可以使用此技能中的说明、代码或文件。",
    "ui.prompt.feedbackMessage": "用户拒绝了 {tool} 请求，并补充了说明：\n{feedback}",

    // 权限提示工具标签（行式文本回退路径）
    "ui.tool.bash": "Shell 命令",
    "ui.tool.write": "写入文件",
    "ui.tool.edit": "编辑文件",
    "ui.tool.read": "读取文件",
    "ui.tool.glob": "搜索文件",
    "ui.tool.grep": "搜索内容",
    "ui.tool.task": "子代理任务",
    "ui.tool.fallback": "{name} 操作",

    // 输入框底部提示行（对齐官方 PromptInputFooterLeftSide）
    "ui.footer.shortcuts": "? 查看快捷键",
    "ui.help.shortcut.subagents": "打开子 Agent 运行状态",
    "ui.subagents.title": "子 Agent 运行状态",
    "ui.subagents.detailsHint": "Alt+A 查看详情",
    "ui.subagents.activityHint": "另有 {n} 个子 Agent",
    "ui.subagents.tokens": "累计 {n} tokens",
    "ui.subagents.usageCalls": "本次模型调用 {n} 次",
    "ui.subagents.usageTokens": "已回报 token：输入 {input} · 输出 {output}",
    "ui.subagents.usageCache": "输入中含缓存读取 {read} · 缓存写入 {write}",
    "ui.subagents.usageMissing": "另有 {n} 次调用未回报用量",
    "ui.subagents.usageFresh": "普通输入 {n} · 尝试摘要 {summaries} 次",
    "ui.subagents.usageCost": "预计费用 {cost}",
    "ui.subagents.sharedRemaining": "上次调用时子代理共享剩余 {calls} 次 · {tokens} tokens",
    "ui.subagents.repeatedRead": "重复读取 · {file} ×{n}",
    "ui.subagents.completedHint": "子 Agent 已完成 · /agents 查看详情",
    "ui.subagents.empty": "本会话暂无子 Agent 运行记录。",
    "ui.subagents.starting": "启动中",
    "ui.subagents.running": "运行中",
    "ui.subagents.approval": "等待审批",
    "ui.subagents.stopping": "正在停止",
    "ui.subagents.completed": "已完成",
    "ui.subagents.failed": "失败",
    "ui.subagents.stopped": "已停止",
    "ui.subagents.report": "结果",
    "ui.subagents.agentId": "Agent ID",
    "ui.subagents.listKeys": "↑↓ 选择 · Enter 详情 · x 停止或收起 · Esc 关闭",
    "ui.subagents.detailKeys": "↑↓ 滚动 · x 停止或收起 · Esc 返回",
    "ui.footer.interrupt": "esc 中断",
    "ui.footer.modeCycle": "（shift+tab 切换）",
    "ui.footer.untilAutoCompact": "距自动压缩还有 {pct}%",

    // 状态行动作词（statusLabel）
    "ui.phase.thinking": "思考中",
    "ui.phase.responding": "回复中",
    "ui.phase.runningTools": "正在运行 {n} 个工具",

    "ui.elide.above": "… 上文约 {n} 行已省略",
    "ui.elide.thinking": "… 思考前文约 {n} 行已省略",

    "ui.paste.note": "已粘贴 {n} 行 — 检查后 Enter 发送",
    "ui.paste.folded": "已粘贴 {n} 行，折叠为附件引用 — 全文仍会完整发给模型",
    "ui.file.hint": "Tab 插入 · Esc 关闭",
    "ui.suggest.moreAbove": "↑ 还有 {n} 条",
    "ui.suggest.moreBelow": "↓ 还有 {n} 条",
    "ui.input.queuedHint": "⏎ 排队下一条消息（当前回合结束后执行）",

    // 工具卡
    "ui.tool.expandHint": "（ctrl+o 展开）",
    "ui.tool.expandMore": "… +{n} 行（ctrl+o 展开）",
    "ui.tool.expandMoreShort": "… 还有 {n} 行",
    "ui.tools.moreRunning": "… 还有 {n} 个工具运行中",

    // 批次 B —— 输入行为
    "ui.input.stashed": "已暂存 — 再按 ctrl+s 恢复",
    "ui.input.restored": "草稿已恢复",
    "ui.input.editorWaiting": "保存并关闭编辑器后继续…",
    "ui.input.editorFailed": "编辑器启动失败 — 草稿保留（存于 {path}）",
    "ui.input.searchLabel": "历史搜索",
    "ui.input.searchEmpty": "暂无历史",
    "ui.input.noHistory": "历史为空，无法搜索",
    "ui.footer.exitHint": "再按一次 ctrl+c 退出",
    "ui.picker.models": "↑↓ 移动 · Enter 切换 · Esc 取消",
    "ui.memory.added": "⎿ 已写入 CLAUDE.md",
    "ui.bash.running": "⎿ 运行中…",
    "ui.todos.next": "下一个：{task}",
    "ui.thinking.on": "深度思考已开启",
    "ui.thinking.off": "深度思考已关闭",
    "ui.queue.recalled": "已取回排队消息进行编辑",
    "ui.queue.moreQueued": "条排队中",

    // 计划审批（C2）
    "ui.plan.title": "可以开始写代码了吗？",
    "ui.plan.proceed": "Claude 已写好计划并准备执行。是否继续？",
    "ui.plan.yes": "是，并切换到自动接受编辑模式",
    "ui.plan.edit": "在 $VISUAL/$EDITOR 中编辑计划（ctrl+g）",
    "ui.plan.no": "否 —— 留在计划模式",
    "ui.plan.hint": "↑↓ 选择 · Enter 确认 · Esc 留在计划模式",

    // 压缩摘要（C4）
    "ui.compact.title": "会话已摘要",
    "ui.compact.messages": "已摘要 {n} 条消息",
    "ui.compact.context": '上下文："{snippet}"',
    "ui.compact.low": "上下文不足（剩余 {pct}%）· 运行 /compact 压缩后继续",

    // Spinner 提示（D1）——运行约 8 秒后在转轮下方显示
    "ui.tip.queue": "Claude 工作时按 Enter 可排队下一条消息。",
    "ui.tip.rewind": "连按两次 Esc 可回退到之前的节点——代码和对话一起还原。",
    "ui.tip.bash": "输入 ! 直接运行 shell 命令——输出会进入对话上下文。",
    "ui.tip.memory": "输入 # 把一条笔记存入 CLAUDE.md，供以后的会话使用。",
    "ui.tip.historySearch": "按 ctrl+r 搜索你输入过的所有内容。",
    "ui.tip.editor": "按 ctrl+g 在 $VISUAL/$EDITOR 中编辑当前草稿。",
    "ui.tip.todos": "按 ctrl+t 把待办列表折叠成一行“下一个：”。",
    "ui.tip.transcript": "按 ctrl+o 查看完整记录——工具输出与思考全文。",
    "ui.tip.atFiles": "输入 @ 附带文件路径，带自动补全。",
    "ui.tip.stash": "按 ctrl+s 暂存草稿，稍后再按一次恢复。",
    "ui.tip.help": "输入 / 查看命令，按 ? 查看键盘快捷键。",
    "ui.tip.modelPicker": "按 alt+p 切换模型，不消耗 token。",
    "ui.tip.compact": "上下文吃紧时运行 /compact，摘要后继续。",
    "ui.tip.todoList": "复杂多步任务可以让 Claude 建一个待办清单。",

    // 选择器
    "ui.picker.commands": "↑↓ 移动 · Enter 运行 · Esc 取消 · Shift+Tab 切换模式",
    "ui.picker.sessions": "↑↓ 移动 · Enter 恢复 · Esc 取消 · Shift+Tab 切换模式",

    // 待办
    "ui.todo.moreAbove": "↑ 还有 {n} 项",
    "ui.todo.moreBelow": "↓ 还有 {n} 项",

    // 回合事件
    "ui.abort.user": "用户中断",
    "ui.queue.queued": "⏎ 已排队 — 当前回合结束后执行",
    "ui.queue.limitDropped": "⎿ 连续排队回合已达上限（{max}），丢弃 {n} 条排队输入",
    "ui.schedule.parked": "⏰ {label} —— 当前回合结束后送达",
    "ui.compact.started": "正在压缩上下文…",
    "ui.interrupted.hint": "已中断 · 接下来让 Claude 做什么？",

    "ui.ctx.warn": "上下文已用 {pct}% — 接近自动压缩阈值",
    "ui.ctx.critical": "上下文已用 {pct}% — 即将自动压缩",

    "ui.fs.scrolled": "↑ 正在查看历史 — Ctrl+End 或按 G 返回最新",

    // 折叠的思维块（P0-2）
    "ui.thinking.collapsed": "已思考 {s} 秒（ctrl+o 展开）",
    "ui.thinking.thoughtFor": "已思考 {s} 秒",
    // 无时长记录（如 /resume 回放的历史）
    "ui.thinking.noSecs": "✻ 思考内容 · 共 {n} 行（Ctrl+O 展开）",

    // 模型重试倒计时（P0-4）
    "ui.retry.status": "{reason} — {s} 秒后重试（第 {a}/{m} 次）",
    "ui.retry.now": "{reason} — 正在重试…（第 {a}/{m} 次）",
    "ui.retry.rateLimit": "API 429 限流",
    "ui.retry.transient": "连接错误",

    // 会话查看器（P0-1）
    "ui.viewer.title": "会话记录 — 共 {n} 行（完整模式）",
    "ui.viewer.titleStreaming": "会话记录 — 共 {n} 行（完整模式）· 仍在输出",
    "ui.viewer.hint": "/ 搜索 · n/N 匹配项 · { } 跳转提问 · v 编辑器 · q/Esc 关闭",
    "ui.viewer.footer":
      "详细会话记录 · ctrl+o 切换 · ↑↓ 滚动 · home/end 顶/底 · {action} · / 搜索 · v 编辑器",
    "ui.viewer.collapse": "ctrl+e 折叠",
    "ui.viewer.expand": "ctrl+e 展开",
    "ui.viewer.searchPrompt": "搜索：{q}",
    "ui.viewer.matches": "{n} 处匹配",
    "ui.viewer.editorFailed": "无法在 $VISUAL/$EDITOR 中打开会话记录 — 已保留在 {path}",

    // 回退菜单（P0-3）
    "ui.rewind.title": "回退",
    "ui.rewind.hint": "Enter 继续 · Esc 取消",
    "ui.rewind.description": "将代码和／或对话还原到以下消息发送之前…",
    "ui.rewind.confirm": "确认还原到发送以下消息之前的状态：",
    "ui.rewind.current": "（当前）",
    "ui.rewind.noChanges": "没有代码变更",
    "ui.rewind.noRestore": "没有可用的代码检查点",
    "ui.rewind.filesChanged": "{n} 个文件有变更",
    "ui.rewind.forked": "对话将创建一个新分支。",
    "ui.rewind.conversationUnchanged": "对话保持不变。",
    "ui.rewind.codeUnchanged": "代码保持不变。",
    "ui.rewind.codeRestored":
      "将还原 {n} 个文件中的代码。手动或通过 Bash 修改的文件不在还原范围内。",
    "ui.rewind.afterSummarized": "将总结从此处开始的消息。",
    "ui.rewind.beforeSummarized": "将总结之前的消息。此消息及后续消息保持不变，仍停留在对话末尾。",
    "ui.rewind.summarize": "从此处开始总结",
    "ui.rewind.summarizeUpTo": "总结到此处之前",
    "ui.rewind.context": "补充上下文（可选）",
    "ui.rewind.summarizing": "正在总结对话…",
    "ui.rewind.restoring": "正在还原…",
    "ui.rewind.secondsAgo": "{n} 秒前",
    "ui.rewind.minutesAgo": "{n} 分钟前",
    "ui.rewind.hoursAgo": "{n} 小时前",
    "ui.rewind.armHint": "再按一次 Esc 打开回退菜单",
    "ui.rewind.draftCleared": "已清空输入 — 再按 Esc 回退",
    "ui.rewind.both": "还原代码和对话",
    "ui.rewind.conversation": "仅还原对话",
    "ui.rewind.code": "仅还原代码",
    "ui.rewind.nevermind": "算了",
    "ui.rewind.actionHint": "↑↓ 选择 · Enter 还原 · Esc 返回消息列表",

    // 图片粘贴（P0-5）
    "ui.image.pasted": "已附加 {chip} — 将随下一条消息发送",
    "ui.image.none": "剪贴板中没有图片",
    "ui.image.stale": "剪贴板图片在草稿发送后才读取完成 — 请重新粘贴",

    // 帮助面板（D3）——键名列保持原样（键名不是文案），只翻译说明
    "ui.help.title": "键盘快捷键",
    "ui.help.section.shortcuts": "全局快捷键",
    "ui.help.section.custom": "自定义快捷键（.claude/keybindings.json）",
    "ui.help.unbound": "已禁用",
    "ui.help.shortcut.submit": "提交输入",
    "ui.help.shortcut.newline": "插入换行",
    "ui.help.shortcut.complete": "接受选中的命令或文件补全",
    "ui.help.shortcut.cursor": "在当前行内移动光标",
    "ui.help.shortcut.lineEnds": "移到行首或行尾",
    "ui.help.section.modes": "权限模式（Shift+Tab 循环）",
    "ui.help.close": "Esc 或 Enter 关闭",
    "ui.help.shortcut.modeCycle":
      "循环切换权限模式（default → acceptEdits → plan → bypassPermissions）",
    "ui.help.shortcut.interrupt": "中断当前回合 · 空闲时：Ctrl+C 清空输入，连按两次退出",
    "ui.help.shortcut.exit": "退出（{ms}ms 内连按两次）",
    "ui.help.shortcut.rewind": "回退到之前的消息并还原文件（空闲且输入为空时）",
    "ui.help.shortcut.verbose": "切换完整会话记录查看器（工具输出全文 + 思考）",
    "ui.help.shortcut.history": "搜索输入历史（反向搜索 · Enter 直接执行匹配项）",
    "ui.help.shortcut.stash": "暂存草稿 · 在空提示符下再按一次恢复",
    "ui.help.shortcut.editor": "在 $VISUAL/$EDITOR 中编辑草稿",
    "ui.help.shortcut.todos": "折叠 / 展开待办列表（折叠后转轮下方显示“Next:”）",
    "ui.help.shortcut.clear": "清屏并重绘",
    "ui.help.shortcut.model": "切换模型（选择器）· 开关深度思考",
    "ui.help.shortcut.bash": "bash 模式 — 直接运行 shell 命令，输出并入对话",
    "ui.help.shortcut.memory": "记忆模式 — 追加一条笔记到 CLAUDE.md",
    "ui.help.shortcut.image": "粘贴剪贴板图片为 [Image #N] 附件",
    "ui.help.shortcut.help": "显示本帮助面板",
    "ui.help.shortcut.slash": "斜杠命令（↑↓ 选择，Enter 打开或运行）",
    "ui.help.shortcut.at": "光标处补全文件路径（Tab 插入 · Esc 关闭）",
    "ui.help.shortcut.arrows": "面板选择 · 历史 · 取回排队消息（空闲且输入为空、模型忙时）",
    "ui.help.shortcut.word": "在输入中跳到上/下一个词",
    "ui.help.shortcut.pgup": "打开会话记录查看器（模型输出时可滚动）",
    "ui.help.shortcut.viewerKeys": "搜索 / 下一个 / 上一个匹配 · 在提问间跳转（查看器内）",
    "ui.help.shortcut.viewerEditor": "在 $VISUAL/$EDITOR 中打开会话记录（查看器内）",
    "ui.help.shortcut.fsScroll": "滚动会话记录（全屏模式）",
    "ui.help.shortcut.fsBottom": "跳到最底部（全屏模式）",
    "ui.help.mode.default": "执行会修改文件或运行命令的工具前先询问",
    "ui.help.mode.acceptEdits": "自动批准 Read/Edit/Write 工具，不再询问",
    "ui.help.mode.plan": "只做计划 — 描述将要发生什么，不执行破坏性工具",
    "ui.help.mode.bypassPermissions":
      "自动批准全部工具，危险模式除外（rm -rf、sudo、管道到 shell）",
  },
};

/**
 * Get a translated message by key.
 * Replaces {placeholder} with provided values.
 *
 * String values are sanitized before interpolation: several placeholders carry
 * untrusted text (a compaction-summary snippet, an unknown tool's name, a
 * session label) and the composed label is printed verbatim by both renderers.
 * No caller passes chalk-styled values here, so nothing legitimate is lost.
 *
 * Reads the `currentLanguage` singleton (seeded from detectLanguage at import
 * time) — NOT the environment on every call. Otherwise setLanguage()/a /lang
 * command could never take effect, and a mid-process env change would silently
 * flip the UI language.
 */
export function t(key: string, values?: Record<string, string | number>): string {
  const lang = currentLanguage;
  let message = translations[lang][key] || translations.en[key] || key;

  if (values) {
    for (const [k, v] of Object.entries(values)) {
      message = message.replace(
        new RegExp(`\\{${k}\\}`, "g"),
        typeof v === "string" ? sanitizeTerminalText(v) : String(v),
      );
    }
  }

  return message;
}

/**
 * Format an error for user display.
 * Ensures all user-facing errors use consistent language.
 */
export function formatError(error: unknown): string {
  if (error instanceof Error) {
    // Translate known error patterns
    const msg = error.message.toLowerCase();

    if (msg.includes("permission") || msg.includes("denied")) {
      return t("permission.denied");
    }

    if (msg.includes("not found")) {
      return t("error.unknown");
    }

    if (msg.includes("context_length") || msg.includes("too long")) {
      return t("model.contextTooLong");
    }

    if (msg.includes("429") || msg.includes("rate limit")) {
      return t("model.rateLimit", { seconds: 5 });
    }

    if (msg.includes("401") || msg.includes("403") || msg.includes("auth")) {
      return t("model.authError");
    }

    if (msg.includes("aborted") || msg.includes("cancel")) {
      return t("error.aborted");
    }

    // Generic error: show message but not technical details
    return t("model.error", { message: error.message.slice(0, 100) });
  }

  return t("error.unknown");
}

// Singleton for consistent language across the app
let currentLanguage: Language = detectLanguage();

export function setLanguage(lang: Language): void {
  currentLanguage = lang;
}

export function getLanguage(): Language {
  return currentLanguage;
}
