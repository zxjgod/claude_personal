# 回合上限、原生沙箱与发布包复验

> 日期　2026-12-17
> 类型　fix / test / evaluation
> 模块　CLI、主循环、Windows Shell、SDK、构建与文档
> 基线　v1.6.1，`2d5bed4`。变更保留在工作区，未更改版本号。

## 使用影响

三个 CLI 入口都按 `--max-turns`、`CCR_MAX_TURNS`、不限轮数的顺序解析上限。无效或重复的参数会在请求模型之前报错。最后一轮可以完成文件操作，但不一定还有额度解释结果。成功回答计入 `num_turns`，失败后重新发起的网络请求沿用当前回合。

Windows 原生模式仅在受限令牌和进程作业对象都就绪时才执行命令。策略缺失时沿用默认行为。已有策略不可读、配置错误或原生启动失败时拒绝执行。请结合[局限性说明](../局限性说明.md)理解目录检查与系统隔离的区别。

## 上限复验

用本地接口模拟第一轮调用 Read，第二轮回答。下表按主模型实际收到的请求数统计。前两行从全新安装的压缩包启动，TUI 调用源码中的 `runTurn`，另有 Ink 组件回归测试。

| 入口 | 仅环境变量 1 | 环境变量 1、命令行 1 | 环境变量 1、命令行 2 |
|---|---:|---:|---:|
| `-p` | 1 | 1 | 2 |
| `--no-tui` | 1 | 1 | 2 |
| TUI | 1 | 1 | 2 |

`-p` 在限额截断时返回 `error_max_turns` 和退出码 1。在两轮内正常完成则返回 `success`，`num_turns` 为 2。误填 `--output-format jsno`、`--input-format jsonl`、缺少格式值、负数回合限制，均退出且模型请求数为零。版本查询与详细横幅均为 1.6.1。

## 根因与调整

| 基线位置 | 原因 | 处理 |
|---|---|---|
| `src/cli-config.ts:357`、`src/headless.ts:873`、`src/tui/run.tsx:298` | 三个入口分别解析或遗漏上限 | [统一解析参数](../../src/cli-args.ts)，使用共享的交互配置，保留命令行优先级 |
| `src/agent-loop.ts:202` | 仅在需要新一轮时累计轮数，正常回答少计一次 | [状态推进](../../src/query/loop-state.ts)在模型响应被接受时发生一次，[重试恢复](../../src/query/model-recovery.ts)在此之前处理 |
| `src/cli-args.ts:60`、`src/cli-args.ts:88`、`src/cli-main.ts:185` | 未知格式回退到文本，横幅写死旧版本 | 校验枚举值，复用包版本读取逻辑 |
| `src/native-sandbox.ts:189`、`src/sandbox-policy.ts:15` | 受限启动失败后可回到普通进程，解析出错按未启用处理 | 删除普通进程回退，校验配置和实际启动目录，未成功限制进程时停止 |
| `scripts/build.mjs:98`、`package.json` | 声明编译范围包含测试，文档引用未发布内容 | 采用[生产编译配置](../../tsconfig.build.json)，检查实际归档中的声明和链接 |
| `src/project-instructions.ts:103` | 清空设置来源后仍可能自动发现父目录说明 | 真实请求前用模拟接口发现，SDK 复测启用 `bare: true` 并隔离工作区和用户配置 |

按 TypeScript 语法树中的函数起止位置统计，含注释与空行。`agentLoop` 从 1,571 行缩至 325 行，`main` 从 1,280 行缩至 736 行。见[模块导航](../项目架构.md)。模型调用、重试恢复、批次、终止判断、钩子和交互输入均有独立入口。

## 验证

本机 Windows，Node.js 24.16.0，测试使用未复制项目私有配置的独立副本。

- `npm run typecheck`、`npm run check`、`npm run docs:sync -- --check`、`npm run smoke` 和 `npm run smoke:package` 均通过。原有 781 条源码及测试警告已清零，后续警告会使检查失败。CI 加入覆盖率阈值和文档校验。
- `npm run test:evaluation` 通过 56 项离线对照。两个新增对照验证意外文件会阻止启动、样例工作区隔离和六次补丁重放。
- `npm run test:coverage -- --maxWorkers=2` 在临时 FFmpeg 7.1 环境下运行。共 3,911 项通过，3 项按平台跳过，0 项失败。行 82.83%，分支 73.58%，函数 84.55%，语句 80.61%。修复前同机有 3,894 项通过及 4 项跳过，当时未配置 FFmpeg。
- [主循环测试](../../src/__tests__/agent-loop.test.ts)覆盖最终回答计数和失败流清理。[恢复测试](../../src/__tests__/query-recovery.test.ts)覆盖续答、溢出计数、无变化压缩和模型切换。[沙箱测试](../../src/__tests__/sandbox-policy.test.ts)覆盖无效策略、目录联接和原生启动失败。
- 原包 696 个文件，含 277 个测试声明。新包 432 个文件，测试声明为零。包内 21 个相对文件链接均可解析，35 个仓库链接与本地文件路径一致，未在线验证远端可见性。
- 全新目录离线安装 npm 包，跳过安装脚本和开发依赖。公开的根入口、SDK、模型适配器均可导入。严格 TypeScript 使用方编译通过。实际测试了中文路径、批准编辑、拒绝写入和 Python 恢复 TypeScript 会话。安装后逐个比对 432 个文件，字节与当前工作区构建一致。
- 使用校验过发布摘要的 Node.js 22.22.1 补测了三个公开入口、SDK 读写审批及跨进程恢复、六组发布包限额和基础评估器离线对照。
- 真实模型基础样例 7/9 通过，共 29 个真实请求，每次最多 5 个。一次本地转发中断、一次跨文件验收失败，均计入分母。通过的 5 份修复均在新副本重放成功。[运行口径](../core-evaluation.md)与[逐次统计](20261217-core-baseline.json)记录了范围、数据与未复测的后续改动。
- 未在 Linux 或远端 CI 执行。原生进程降权仍不能提供完整文件系统或网络隔离。接口未返回金额，实际费用以供应商账单为准。

## 文件清单

下列路径相对于仓库根目录。未删除源文件，测试和生产代码中另有非空断言、类型收窄和字符串格式清理。

<details>
<summary>新增（21 个文件）</summary>

```text
docs/更新日志/20261217-core-baseline.json
docs/更新日志/20261217-runtime-and-release.md
scripts/core-baseline.mjs
scripts/core-baseline.test.mjs
scripts/package-turn-limits.mjs
src/__tests__/fixtures/required.ts
src/__tests__/query-recovery.test.ts
src/cli-hooks.ts
src/cli-interaction.ts
src/cli-model.ts
src/cli-startup.ts
src/query/loop-state.ts
src/query/model-attempt.ts
src/query/model-recovery.ts
src/query/tool-batch.ts
src/query/tool-context.ts
src/query/turn-completion.ts
src/query/turn-context.ts
src/query/turn-prompt.ts
src/query/user-input.ts
tsconfig.build.json
```

</details>

<details>
<summary>修改（210 个文件）</summary>

```text
.env.example
.github/workflows/ci.yml
CLAUDE.md
README.md
biome.jsonc
docs/CHANGELOG.md
docs/core-evaluation.md
docs/independent-ecosystem.md
docs/局限性说明.md
docs/快速开始.md
docs/更新日志/README.md
docs/模块维护方案.md
docs/深度使用指南.md
docs/项目总览.md
docs/项目架构.md
package.json
scripts/build.mjs
scripts/evaluation.mjs
scripts/package-smoke.mjs
src/__tests__/agent-loop.test.ts
src/__tests__/checkpoint-persist.test.ts
src/__tests__/ci-smoke.test.ts
src/__tests__/cli-args.test.ts
src/__tests__/cli-renderer.test.ts
src/__tests__/cli-repl-commands.test.ts
src/__tests__/cli-session-flags.test.ts
src/__tests__/command-menu.test.tsx
src/__tests__/commands.test.ts
src/__tests__/compaction.test.ts
src/__tests__/context-continuity.test.ts
src/__tests__/context-pipeline.test.ts
src/__tests__/cron-shared.test.ts
src/__tests__/diff-lines.test.ts
src/__tests__/disk-template-policy.test.ts
src/__tests__/effort-fx.test.ts
src/__tests__/elicitation.test.ts
src/__tests__/error-recovery.test.ts
src/__tests__/extension-compatibility.test.ts
src/__tests__/fork-mode.test.ts
src/__tests__/git-context.test.ts
src/__tests__/headless-control.test.ts
src/__tests__/headless-crash-recovery.test.ts
src/__tests__/headless-protocol.test.ts
src/__tests__/help-panel.test.tsx
src/__tests__/hook-events.test.ts
src/__tests__/hooks-config.test.ts
src/__tests__/hooks.test.ts
src/__tests__/input-behaviors.test.tsx
src/__tests__/input-box.test.tsx
src/__tests__/input-validator.test.ts
src/__tests__/integration-mcp.test.ts
src/__tests__/integration-permissions.test.ts
src/__tests__/integration-persistence.test.ts
src/__tests__/integration-tools.test.ts
src/__tests__/integration-tui.test.tsx
src/__tests__/keybindings.test.ts
src/__tests__/live-window.test.ts
src/__tests__/loadAgentsDir.test.ts
src/__tests__/loadCommandsDir.test.ts
src/__tests__/loadSkillsDir.test.ts
src/__tests__/loop-menu.test.tsx
src/__tests__/loop-runtime.test.ts
src/__tests__/lsp.test.ts
src/__tests__/mcp-dynamic-tools.test.ts
src/__tests__/medium-fixes.test.ts
src/__tests__/memory-approval.test.ts
src/__tests__/memory-extract.test.ts
src/__tests__/memory-save.test.ts
src/__tests__/multimodal-input.test.ts
src/__tests__/official-alignment.test.tsx
src/__tests__/p0-tui-features.test.tsx
src/__tests__/permissions.test.ts
src/__tests__/persistence.test.ts
src/__tests__/plugins.test.ts
src/__tests__/polish-features.test.tsx
src/__tests__/prefetch.test.ts
src/__tests__/prompt-cache-break.test.ts
src/__tests__/provider-profiles.test.ts
src/__tests__/retry-continue.test.ts
src/__tests__/review-regressions.test.ts
src/__tests__/review-state-details.test.ts
src/__tests__/rewind-flow.test.ts
src/__tests__/rewind-picker.test.tsx
src/__tests__/runtime-process.test.ts
src/__tests__/sandbox-policy.test.ts
src/__tests__/schedule-wakeup.test.ts
src/__tests__/scroll-view.test.tsx
src/__tests__/sdk-session-continuity.test.ts
src/__tests__/sdk.test.ts
src/__tests__/security-regressions.test.ts
src/__tests__/session-lifecycle.test.ts
src/__tests__/session-memory.test.ts
src/__tests__/skills.test.ts
src/__tests__/state-flows.test.tsx
src/__tests__/status-line.test.tsx
src/__tests__/streaming-markdown.test.tsx
src/__tests__/sub-context.test.ts
src/__tests__/subagent-resume.test.ts
src/__tests__/subagents.test.ts
src/__tests__/system-prompt.test.ts
src/__tests__/team.test.ts
src/__tests__/thinking-passthrough.test.ts
src/__tests__/tool-output-colors.test.ts
src/__tests__/tool-summary.test.ts
src/__tests__/tools-breadth.test.ts
src/__tests__/tools-m5.test.ts
src/__tests__/tools-orchestration.test.ts
src/__tests__/tools.test.ts
src/__tests__/transcript-lines-cache.test.ts
src/__tests__/transcript-review.test.tsx
src/__tests__/truncation.test.ts
src/__tests__/tui-components.test.tsx
src/__tests__/tui-store.test.ts
src/__tests__/tui-submission.test.tsx
src/__tests__/worktree-safety.test.ts
src/agent-loop.ts
src/audit-log.ts
src/checkpoint.ts
src/classifier-rules.ts
src/cli-args.ts
src/cli-config.ts
src/cli-env.ts
src/cli-input.ts
src/cli-main.ts
src/cli-prompts.ts
src/cli-repl.ts
src/cli-session-flags.ts
src/cli-session.ts
src/commands/branch.ts
src/commands/copy.ts
src/commands/mcp.ts
src/commands/rewind.ts
src/commands/sessions.ts
src/commands/status.ts
src/git-context.ts
src/headless.ts
src/hooks-config.ts
src/language-servers.ts
src/llm-adapter.ts
src/loop-runtime.ts
src/lsp.ts
src/mcp/index.ts
src/native-sandbox.ts
src/permission-policy.ts
src/permissions.ts
src/prefetch.ts
src/project-instructions.ts
src/project-memory.ts
src/read-tracker.ts
src/sandbox-policy.ts
src/sdk.ts
src/session-runtime.ts
src/speculation.ts
src/structured-tasks.ts
src/team.ts
src/telemetry.ts
src/token-estimator.ts
src/tools/breadth/index.ts
src/tools/breadth/team.ts
src/tools/core/edit.ts
src/tools/core/grep.ts
src/tools/core/powershell.ts
src/tools/core/write.ts
src/tools/extended/agent.ts
src/tools/extended/cron-shared.ts
src/tools/extended/repl.ts
src/tools/extended/report-findings.ts
src/tools/extended/schedule-scope.ts
src/tools/extended/web-search.ts
src/tools/job-store.ts
src/tools/session-cwd.ts
src/tools/truncation.ts
src/tools/utils/diff.ts
src/tools/utils/grep-positions.ts
src/tui/EffortPrompt.tsx
src/tui/FullScreenApp.tsx
src/tui/HelpPanel.tsx
src/tui/InputBox.tsx
src/tui/ModelPicker.tsx
src/tui/PlanApproval.tsx
src/tui/Prompts.tsx
src/tui/SessionPicker.tsx
src/tui/StreamingMarkdown.tsx
src/tui/TogglePicker.tsx
src/tui/ToolCard.tsx
src/tui/TranscriptReview.tsx
src/tui/banner.ts
src/tui/cli-interactive.ts
src/tui/cli-renderer.ts
src/tui/cli-spinner.ts
src/tui/effort-fx.ts
src/tui/input-history.ts
src/tui/input-queue.ts
src/tui/live-window.ts
src/tui/markdown.ts
src/tui/permission-presentation.ts
src/tui/run.tsx
src/tui/session-transcript.ts
src/tui/spinner-core.ts
src/tui/terminal-width.ts
src/tui/transcript-lines.ts
src/tui/vim/cursor.ts
src/tui/vim/engine.ts
src/tui/vim/operators.ts
src/tui/vim/textObjects.ts
src/utils/frontmatter.ts
src/utils/generators.ts
src/utils/input-validator.ts
src/utils/semaphore.ts
src/workflow-dsl.ts
```

</details>
