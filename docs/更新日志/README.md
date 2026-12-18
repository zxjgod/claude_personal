# 更新日志

> `claude_personal` 的变更记录。**每次修复 bug 或更新功能后在此追加一条**，让某个子功能日后出问题时可以「查表回溯」——是哪次改动引入的、改了哪些文件、当时为什么这么做、对应哪次 commit。
> 配套：定位看 [`../项目架构.md`](../项目架构.md)，改动方法看 [`../模块维护方案.md`](../模块维护方案.md)。

> ⚠️ **诚实声明**：归档记录中的若干**里程碑总结**（如 `20260705-*-report.md`、`20260705-phase1-2-final-summary.md`、`20260705-phase2-final-report.md` 等）里出现的「⭐⭐⭐⭐⭐ 卓越 5/5」「生产就绪 (Production Ready)」「企业级」「90% 对齐官方」等结论，是**当天的自我评价，语气过满，不应作为客观结论采信**。它们记录"改了什么"是如实的，但"打几分 / 有多好"是自评。准确的边界见 **[`../局限性说明.md`](../局限性说明.md)**。

## 为什么要写

更新与排查是一对：更新时留下「改了什么、为什么」，排查时就能从现象反查到那次改动。没有这条记录，每次 bug 都要重新通读代码。所以约定：**任何用户可感知的改动都留一条日志**，并在下面两张索引里登记。

---

## 何时必须写

- 修复任何**用户可感知的 bug**（卡死、显示错乱、崩溃、退出码异常等）→ 写一篇 `fix`。
- 完成一个**里程碑或成体系的新特性**（如 `/effort`、TUI 重做、一批新工具）→ 写一篇 `feature`。
- 改动**跨多文件**或动了**核心机制**（agent-loop / 权限 / 进程管理 / provider 路由 / 持久化）→ 无论是否 bug 都记录受影响文件与设计决策。
- **复杂/难复现问题**：动手前先写一篇 `analysis`（结论先行 + 调用链 + 复现实验 + 修复建议），修完再写 `fix` 并互链。

可不单独写：纯本地实验、未落盘、纯文档/注释微调（可并入相关条目）。

---

## 怎么写

1. 复制 [`_模板.md`](./_模板.md)，按命名规则起名，填好头部元信息块与各章节。
2. 在本文件的**两张索引**各加一行/一项（按日期 + 按模块）。
3. 涉及计数变化（文件/命令/工具/测试数）时，顺手用《模块维护方案》末尾的核对命令更新《项目架构.md》的数字。

### 命名规则

`YYYYMMDD-<英文短横线主题>[-类型后缀].md`，全小写英文/拼音 kebab-case，日期前置便于排序：

- 修复类：`20260626-bash-deadlock-fix.md`
- 分析类：`20260626-bash-deadlock-analysis.md`（放 `analysis/` 子目录）
- 特性/里程碑类：`20260620-terminal-ui.md`（无 `-fix` 后缀）
- 同日多篇用主题区分；**同一问题当日二次修复不另起文件**，在原文件追加「七、二次修复（同日）」小节。
- 当前与归档日志共用规则；`README.md` 和 `_模板.md` 保持固定名称。日期以记录元信息为准，不使用引用文档或预期完成日期。
- 一般历史报告的日期精度和固定入口例外见 [文档命名](../README.md#文档命名)。

### 目录布局

```
docs/更新日志/
  README.md          ← 本文件：索引 + 约定（唯一入口）
  _模板.md           ← 复制用模板
  YYYYMMDD-*.md      ← 修复/特性日志（条目多了可按 2026/ 年份分目录）
  analysis/          ← 深度分析（*-analysis.md），与对应 fix 互链
```

> 6 至 9 月及早期 phase 日志已归档到 [历史更新记录](../archive/历史更新记录/README.md)，下方索引保留可追溯链接。阶段总结、旧计划和参考分析见 [归档索引](../archive/README.md)。

### 必记的可追溯字段

每篇头部元信息块至少含：**日期**、**类型**(fix/feature/analysis)、**模块/子系统名**、**主题一句话**、**受影响文件全路径清单**（按 新增/修改/删除 分组）、**根因定位到 文件:行号**、**关联 commit**、**相关测试**（新增用例名 + 通过数新旧对比）、**验证命令与实测结果**、**关联文档链接**。

---

## 索引 ①：按日期（倒序）

| 日期 | 类型 | 模块 | 主题 | commit | 关联 |
|---|---|---|---|---|---|
| 2026-12-17 | fix / test | 模型切换与会话路由 | [OpenCode Go 切换后提示 MissingSessionID](20261217-opencode-go-session.md) | 工作区改动 | [配置说明](../快速开始.md#opencode-go) |
| 2026-12-17 | fix / analysis / test | 核心评估、Git 与 SDK | [跨文件金额验收与重放诊断](20261217-cross-file-verification.md) | 工作区改动 | [离线排查](analysis/20261217-cross-file-verification-analysis.md) |
| 2026-12-17 | fix / test / evaluation | CLI、主循环、沙箱与 npm 包 | [回合限制与基础样例复测](20261217-runtime-and-release.md) | 工作区改动 | [逐次统计](20261217-core-baseline.json) |
| 2026-11-23 | feature / test / evaluation | 多模块 TypeScript / 中断恢复 / 官方对照 | [订阅计费完整编码、恢复与补丁重放](20261123-subscription-billing-evaluation.md) | 工作区改动 | [测量说明](../core-evaluation.md) |
| 2026-11-22 | feature / test / evaluation | TypeScript 工程 / SDK 中断 / 子代理恢复 | [中断草案审查后恢复原工作树并按新要求交付](20261122-interrupted-catalog-collaboration.md) | 工作区改动 | [测量说明](../core-evaluation.md) |
| 2026-11-14 | fix / test | 上下文压缩 | [保留近期需求和更正](20261114-context-correction.md) | 工作区改动 | [测量说明](../core-evaluation.md) |
| 2026-11-14 | fix / test | Bash / 后台进程 | [宿主强停后的后台进程监护](20261114-background-shell-supervisor.md) | 工作区改动 | [核心计划](../20261111-core-engine-plan.md) |
| 2026-11-14 | fix / test | Workflow / 跨进程恢复 | [恢复未确认的 workflow 步骤](20261114-workflow-unconfirmed-recovery.md) | 工作区改动 | [核心计划](../20261111-core-engine-plan.md) |
| 2026-11-14 | fix / test | Headless / 会话恢复 | [恢复被强停打断的工具批次](20261114-headless-partial-batch-recovery.md) | 工作区改动 | [核心计划](../20261111-core-engine-plan.md) |
| 2026-11-12 | fix / test | Headless / 会话恢复 | [强停后恢复完整工具批次](20261112-headless-crash-recovery.md) | 暂停时的历史记录 | [核心计划](../20261111-core-engine-plan.md) |
| 2026-11-12 | fix / test | CLI / SDK 自动化 | [结果帧对应输入标识](20261112-sdk-result-ownership.md) | 工作区改动 | [SDK 指南](../深度使用指南.md#五sdk-编程式使用) |
| 2026-11-12 | test / evaluation | 并发子代理 / Git 冲突 | [整合重叠工作树补丁](20261112-collaboration-conflict-evaluation.md) | 工作区改动 | [运行说明](../core-evaluation.md) |
| 2026-11-12 | test / evaluation | 主会话恢复 / 子代理协作 | [新 CLI 恢复审查并整合原工作树](20261112-collaboration-resume-evaluation.md) | 工作区改动 | [运行说明](../core-evaluation.md) |
| 2026-11-12 | test / evaluation | 主模型 / 子代理协作 | [真实委派、审查和补丁整合](20261112-collaboration-evaluation.md) | 工作区改动 | [运行说明](../core-evaluation.md) |
| 2026-11-12 | fix / test | Agent / Task / 工作树 | [恢复隔离子代理的原工作树](20261112-subagent-worktree-resume-fix.md) | 工作区改动 | [核心计划](../20261111-core-engine-plan.md) |
| 2026-11-12 | checkpoint / docs | 目标状态 / 子代理协作 | [阶段收尾与继续入口](20261112-collaboration-checkpoint.md) | 暂停时的历史记录 | [核心计划](../20261111-core-engine-plan.md) |
| 2026-11-12 | feature / fix / test / evaluation | 编码工程 / 评估器 / 补丁 | [TypeScript 工程修复、模块迁移与补丁复验](20261112-repository-task-evaluation.md) | 工作区改动 | [运行说明](../core-evaluation.md) |
| 2026-11-12 | fix / test | SDK / Python / 进程树 | [SDK 强制收尾与自有进程树](20261112-sdk-process-tree.md) | 工作区改动 | [核心计划](../20261111-core-engine-plan.md) |
| 2026-11-12 | fix / test | 后台归属 / 委派 / 会话切换 | [后台任务归属与退出清理](20261112-background-job-ownership.md) | 工作区改动 | [核心计划](../20261111-core-engine-plan.md) |
| 2026-11-12 | fix / test | 后台作业 / Agent / CLI | [真实进程树与后台生命周期](20261112-background-process-lifecycle.md) | 工作区改动 | [核心计划](../20261111-core-engine-plan.md) |
| 2026-11-12 | fix / test / docs | 独立生态 / Settings / MCP | [独立生态契约与来源规则修复](20261112-independent-ecosystem.md) | 工作区改动 | [格式与边界](../independent-ecosystem.md) |
| 2026-11-11 | fix / test | TS SDK / 输入与恢复 | [TypeScript 输入生命周期与连续会话](20261111-ts-sdk-continuity.md) | 工作区改动 | [SDK 使用](../深度使用指南.md) |
| 2026-11-11 | feature / test | Python SDK / 持续会话 | [Python 持续会话客户端](20261111-python-persistent-client.md) | 工作区改动 | [SDK 使用](../深度使用指南.md) |
| 2026-11-11 | fix / test | SDK / 委派审批 / 输出 | [委派审批与 SDK 生命周期契约](20261111-sdk-approval-contract.md) | 工作区改动 | [SDK 使用](../深度使用指南.md) |
| 2026-11-11 | fix / test / evaluation | 子代理 / Team / Workflow | [委派终止状态与成果交接](20261111-subagent-outcomes.md) | 工作区改动 | [推进计划](../20261111-core-engine-plan.md) |
| 2026-11-11 | fix / test / evaluation | 上下文压缩 / 取消 | [连续批次压缩与真实任务保留](20261111-context-continuity.md) | 工作区改动 | [推进计划](../20261111-core-engine-plan.md) |
| 2026-11-11 | feature / test | 编码闭环 / 测量证据 | [测试失败、修复与再次验证](20261111-coding-loop-evidence.md) | 工作区改动 | [测量说明](../core-evaluation.md) |
| 2026-11-11 | fix / test | 会话恢复 / 调度 / workflow | [跨进程恢复验收与延时、诊断保留修复](20261111-runtime-process-recovery.md) | 工作区改动 | [推进计划](../20261111-core-engine-plan.md) |
| 2026-11-11 | feature / fix / test | 核心测量 / SDK / 发布 | [固定编码任务测量与打包 SDK 入口修复](20261111-core-evaluation.md) | 工作区改动 | [测量说明](../core-evaluation.md) |
| 2026-11-11 | fix / test | 核心引擎 / 控制协议 | [核心验收入口与审批信封校验](20261111-core-control-validation.md) | 工作区改动 | [推进计划](../20261111-core-engine-plan.md) |
| 2026-10-25 | feature | 受控循环 | [/loop 进度锚定与交付物落盘](20261025-loop-progress-anchor.md) | 工作区改动 | [Loop management](../loop-management.md) |
| 2026-10-24 | fix / build / security | 全仓 | [全面代码审查修复](20261024-comprehensive-review-fixes.md) | 工作区改动 | [CHANGELOG v1.6.1](../CHANGELOG.md) |
| 2026-10-07 | refactor / chore | 内部接口 / 开发材料 | [第二轮冗余清理](20261007-project-cleanup-round-2.md) | 工作区改动 | [当前总览](../项目总览.md) |
| 2026-10-07 | docs | 文档 / 更新记录 | [文档日期与命名统一](20261007-document-naming.md) | 工作区改动 | [命名规则](../README.md#文档命名) |
| 2026-10-07 | refactor / build / docs | 仓库 / 发布包 | [项目收紧与发布包白名单](20261007-project-cleanup.md) | 工作区改动 | [归档索引](../archive/README.md) |
| 2026-10-02 | style | TUI / 启动横幅 | [启动横幅文字配色](./20261002-banner-text-colors.md) | 本次提交 | [当前架构](../项目架构.md) |
| 2026-10-02 | feature / fix | 核心执行 / 扩展 / 协议 / 恢复 | [v1.6.0 本地能力全面升级](./20261002-comprehensive-upgrade.md) | 工作区改动 | [升级实施](../archive/reports/20261002-升级实施.md) |
| 2026-10-02 | fix | 权限 / LSP / MCP / goal / 恢复 | [v1.6.1 审查问题修复](./20261002-review-remediation.md) | 工作区改动 | [核验报告](../archive/reports/20261002-问题清单核验.md) |
| 2026-10-02 | fix | 工具契约 / 参数名 / Hooks | [官方工具参数名对齐（snake_case）](./20261002-official-param-parity.md) | 工作区改动 | [差距评估](../20261002-claude-code差距评估.md) |
| 2026-10-02 | fix | 工具契约 / 工具名 / Grep / CI | [官方工具名对齐 + Grep context/offset](./20261002-official-name-parity.md) | 工作区改动 | [前一轮：参数名](./20261002-official-param-parity.md) |
| 2026-10-02 | fix | 工具契约 / Workflow / Agent / Notebook | [官方工具契约缺口收尾（第二批）](./20261002-official-contract-batch3.md) | 工作区改动 | [前一轮：工具名](./20261002-official-name-parity.md) |
| 2026-10-02 | fix | 持久化 / session / Windows | [修复 Windows 上 session 保存被瞬时共享冲突吞掉](./20261002-windows-rename-share-violation.md) | 工作区改动 | [前一批：工具契约](./20261002-official-contract-batch3.md) |
| 2026-10-02 | fix | checkpoint / 原子写 / Windows | [原子 rename 重试覆盖面补全（9 处 renameSync）](./20261002-atomic-rename-coverage.md) | 工作区改动 | [上一轮：session 保存](./20261002-windows-rename-share-violation.md) |
| 2026-10-02 | feature | TUI / 询问面板 | [开放询问布局与 Tab 补充回答](./20261002-open-asking-panel.md) | 本次提交 | [当前架构](../项目架构.md) |
| 2026-10-01 | fix | 权限 / 会话 / 调度 / MCP / 文档 | [执行约束与运行时归属修复](./20261001-runtime-ownership-fix.md) | 本次提交 | [当前设计决策](../architecture/decisions.md) |
| 2026-09-30 | feature / fix | TUI / EffortPrompt / 动画 | [/effort 灰紫布局与 Ultracode 紫色线性扩散波纹](../archive/历史更新记录/20260930-effort-layout-ultracode-ripple.md) | 待提交 | — |
| 2026-09-30 | fix | TUI / 命令菜单 / 主题 | [命令菜单灰色文字与淡紫色选中主题](../archive/历史更新记录/20260930-command-menu-colors.md) | 待提交 | — |
| 2026-09-30 | feature / fix | commands / CLI | [/context 彩色使用量网格、分类统计与内存/技能清单](../archive/历史更新记录/20260930-context-usage-display.md) | 待提交 | — |
| 2026-09-10 | fix / feature | TUI / commands / tools / 测试基建 | [修复第一批+第二批：`/release-notes` 死链、`/theme` 在 picker 失效、HelpPanel 模式顺序自相矛盾、diff 缺行号槽、CI 抖动；新增 `/copy` 与 `/release-notes`；订正 DesignSync 文档吹嘘](../archive/历史更新记录/20260910-tui-batch1-batch2-fixes.md) | 待提交 | [TUI官方对齐方案](../archive/reports/20260906-TUI官方对齐方案.md)（D2/D3）、[批次B](../archive/历史更新记录/20260906-tui-alignment-batch-b.md)（B5） |
| 2026-08-28 | feature | TUI / StatusBar / InputBox / ToolCard | [TUI 状态显示与交互升级（StatusBar v2 含 ctx 水位/成本/queued、ctrl+r 展开兑现、Esc 中断、@ 文件补全、usePaste 粘贴、按键冲突修复、reduced-motion 贯通、P3 i18n/列宽截断/翻页器上色）](../archive/历史更新记录/20260828-tui-status-interaction-upgrade.md) | 待提交 | — |
| 2026-08-14 | feature | 上下文压缩 | [按工具类型选择性清除（`COMPACTABLE_TOOLS` 保护 Task/Skill 语义工具，只清 bulk I/O 工具结果）](../archive/历史更新记录/20260814-tool-type-aware-microcompact.md) | 待提交 | [参考源码移植路线图](../archive/reports/参考源码移植路线图.md) |
| 2026-08-14 | feature | 权限系统 | [`dontAsk` 权限档（ask→deny）+ 权限模式配置优先级链（`--permission-mode`/env/settings）](../archive/历史更新记录/20260814-dontask-mode-precedence.md) | 待提交 | [参考源码移植路线图](../archive/reports/参考源码移植路线图.md) |
| 2026-08-14 | feature | 权限分类器 | [权限分类器规则层（allow/soft_deny/environment + 用户覆盖，从 yoloClassifier 结构移植 + 6 测试）](../archive/历史更新记录/20260814-classifier-rule-layer.md) | 待提交 | [参考源码移植路线图](../archive/reports/参考源码移植路线图.md) |
| 2026-08-14 | feature | prompt cache 诊断 | [Prompt 缓存断裂检测 + 根因归因（`src/prompt-cache.ts` + Anthropic 适配器接线 + 6 测试）](../archive/历史更新记录/20260814-prompt-cache-break-detection.md) | 待提交 | [参考源码移植路线图](../archive/reports/参考源码移植路线图.md) |
| 2026-08-14 | feature | 键位系统 | [Keybindings 系统（解析/匹配/解析器 + 用户配置加载 + App 全局热键接线 + 10 测试）](../archive/历史更新记录/20260814-keybindings-system.md) | 待提交 | [参考源码盘点](../archive/历史更新记录/20260814-network-dependency-audit.md) |
| 2026-08-14 | feature | vim 输入模式 | [Vim 模式引擎移植（claude-code `vim/` 状态机 + 操作符 → 框架无关 `src/tui/vim/` 引擎 + 11 测试）](../archive/历史更新记录/20260814-vim-engine-port.md) | 待提交 | [参考源码盘点](../archive/历史更新记录/20260814-network-dependency-audit.md) |
| 2026-08-14 | fix | web_search / web_fetch | [网络依赖审计 + web 工具代理/端点配置（可配置 `WEB_SEARCH_ENDPOINT` + 可操作网络错误提示）](../archive/历史更新记录/20260814-network-dependency-audit.md) | 待提交 | [项目评审报告](../archive/reports/20260623-项目评审报告.md) |
| 2026-08-13 | feature | 自定义命令 / 自定义子代理 / 输出风格 / 配置驱动 hooks / 测试基建 | [对齐官方 Claude Code 的五大能力补齐（`.claude/commands`、`.claude/agents`、`/output-style`、settings.json hooks、vitest 纳入 `.test.tsx`）](../archive/历史更新记录/20260813-parity-features.md) | 待提交 | [项目总览](../项目总览.md) |
| 2026-08-02 | fix | 工程基建 / 测试 / 文档体系 | [文档同步脚本（`doc-sync.mjs`）+ WebFetchTool 测试封闭化 + 文档数字校正](../archive/历史更新记录/20260802-doc-sync-and-hermetic-tests.md) | 待提交 | [项目评审报告](../archive/reports/20260623-项目评审报告.md) |
| 2026-07-08 | fix | BashTool / team / agent-loop / MCP / web-fetch / session-memory | [三周安全与架构优化（子代理权限继承、usage 口径统一、Web URL 验证增强、会话异步 I/O）](../archive/历史更新记录/20260708-three-week-security-architecture-fixes.md) | 待提交 | [项目评审报告](../archive/reports/20260623-项目评审报告.md) |
| 2026-07-08 | fix | markdown / InputBox / command / store | [代码审查修复（语法高亮 HTML 实体、历史输入位置、命令换行绕过、死代码清理）](../archive/历史更新记录/20260708-code-review-fixes.md) | 待提交 | [项目评审报告](../archive/reports/20260623-项目评审报告.md) |
| 2026-07-06 | fix | TypeScript / TUI 测试 | [修复类型收窄错误和 TUI 滚动测试超时问题](../archive/历史更新记录/20260706-typecheck-tui-timeout-fix.md) | 待提交 | — |
| 2026-07-04 | feature | TUI / commands / theme | [Shift+Tab 模式切换体验优化（Toast 反馈、帮助面板、/mode 命令、状态栏颜色）](../archive/历史更新记录/20260704-m38-mode-switch-ux.md) | 待提交 | [M38 计划表](../archive/20260702-M38计划表-指令深化与权限模式.md) |
| 2026-07-02 | feature | commands / sessions / compact / effort / permissions / TUI | [M38 `/` 指令深化（effort 定义、sessions 删除、compact 进度条）+ Shift+Tab 权限模式即时切换](../archive/历史更新记录/20260702-m38-command-permission-mode.md) | 待提交 | [M38 计划表](../archive/20260702-M38计划表-指令深化与权限模式.md) |
| 2026-07-02 | feature | TUI / theme / spinner-core / InputBox / CommandPicker | [角色分色（`theme.ts`）+ 思考态趣味动词循环（`verbAt`）+ `/help` 命令面板（方向键选择 + 视口滚动）](../archive/历史更新记录/20260702-tui-role-color-verb-command-palette.md) | 待提交 | — |
| 2026-06-29 | fix | TUI / FullScreenApp / InputBox / ScrollView | [全屏 TUI 实测修复（光标漂移 prompt 末行、busy 变色/缩小、Ctrl+U/D 滚动）+ 抽 FullScreenApp 独立模块解耦](../archive/历史更新记录/20260629-fullscreen-tui-fixes.md) | 待提交 | [M25 计划表](../archive/20260629-M25计划表-全屏TUI.md) |
| 2026-06-29 | feature | TUI / InputBox / 全屏布局 | [M25 多行输入（Ctrl+J / 行间光标）+ 可选全屏布局（alt-screen / ScrollView 回看，默认关）](../archive/20260629-M25计划表-全屏TUI.md) | 7db7a98 | [M25 计划表](../archive/20260629-M25计划表-全屏TUI.md) |
| 2026-06-28 | fix | TUI / store / InputBox / 流式响应 | [M24 TUI 响应平滑 + 输入框稳定（帧合批 + 字段订阅 + 流式区隔离 + 分隔线留 1 列治跳位）](../archive/历史更新记录/20260628-m24-tui-smoothing.md) | 待提交 | [M计划表 §十一 M24](../archive/20260627-M计划表-对齐CCB.md) |
| 2026-06-28 | feature | TUI / 状态行 / 流式响应 | [M23 TUI 体验对齐参考版（StatusLine / SpinnerGlyph / StreamBuffer / spinner-core）](../archive/历史更新记录/20260628-m23-tui-statusline.md) | 待提交 | [M计划表 §七 M23](../archive/20260627-M计划表-对齐CCB.md) |
| 2026-06-28 | feature | provider 路由 / 配置 | [`/provider` 多 API 端点档案热切换（中转站/国内平台免重启切换）](../archive/历史更新记录/20260628-provider-profiles.md) | 待提交 | [M计划表 §六 M22](../archive/20260627-M计划表-对齐CCB.md) |
| 2026-06-28 | feature | 测试基建 / 集成测试 | [M21 测试广度（5 大集成测试 + CI 冒烟元测试，508→613）](../archive/历史更新记录/20260628-m21-testing.md) | 待提交 | [M计划表](../archive/20260627-M计划表-对齐CCB.md) |
| 2026-06-28 | fix | TUI / InputBox | [`/` 命令面板陈旧选中索引越界崩溃修复](../archive/历史更新记录/20260628-inputbox-stale-suggestion-crash-fix.md) | 待提交 | — |
| 2026-06-28 | feature | 工程基建 / CI / 构建 | [M20 工程化对齐（Biome / esbuild / 冒烟 / husky / CI）](../archive/历史更新记录/20260628-m20-engineering.md) | 待提交 | [M计划表](../archive/20260627-M计划表-对齐CCB.md) |
| 2026-06-28 | feature | TUI / resume | [/resume 交互式 Session Picker（方向键 + 滚动窗口 + 历史回放）](../archive/历史更新记录/20260628-resume-session-picker.md) | 待提交 | — |
| 2026-06-26 | fix | BashTool / agent-loop / permissions | [Bash 工具死循环 / 转圈卡死修复](../archive/历史更新记录/20260626-bash-deadlock-fix.md) | ecabdae | [analysis](../archive/bash-deadlock-analysis.md) |
| 2026-06-26 | analysis | BashTool / 进程管理 | [Bash 死锁根因分析](../archive/bash-deadlock-analysis.md) | — | [fix](../archive/历史更新记录/20260626-bash-deadlock-fix.md) |
| 2026-06-26 | fix | TUI 终端界面 | [终端界面 bug 修复](../archive/历史更新记录/20260626-terminal-ui-fix.md) | — | — |
| 2026-06（里程碑） | feature | 终端渲染层 | [终端界面对齐记录](../archive/历史更新记录/20260620-terminal-ui.md) | — | — |
| M1–M6（里程碑） | feature | 全局 | [M 计划实现日志](../archive/历史更新记录/20260619-milestone-history.md) | — | 仅到 M6，已断档 |

> 新条目加在表格**最上方**。

## 索引 ②：按模块（出 bug 时从这里查某子功能的历次改动）

- **OpenCode Go 与模型切换**　[会话标识与服务隔离](20261217-opencode-go-session.md)记录 `MissingSessionID`、两种兼容接口和切换期间的请求隔离。
- **跨文件验收与补丁重放**　[离线排查](analysis/20261217-cross-file-verification-analysis.md)和[修复记录](20261217-cross-file-verification.md)覆盖金额精度、Git 配置隔离、连续编辑回读及失败阶段。
- **回合、模型重试与发布**　[20261217-runtime-and-release](20261217-runtime-and-release.md) 记录三个入口限额、原生进程启动、发布内容及基础样例复测。
- **中断协作 / TypeScript 工程 / 需求变更**：[20261122-interrupted-catalog-collaboration](20261122-interrupted-catalog-collaboration.md)（草案结果后主动中断、双 CLI 恢复原 agent/worktree、修订整合与补丁重放）。
- **多模块编码 / 精确金额 / 官方对照**：[20261123-subscription-billing-evaluation](20261123-subscription-billing-evaluation.md)（真实失败补丁复审、官方权限/恢复、v2 双方真实 0/4、evaluator 13 最终段审查、usage 和补丁重放）。
- **后台归属 / 委派隔离 / 会话切换**：[20261112-background-job-ownership](20261112-background-job-ownership.md)（五入口、稳定恢复作用域、精确退出集合和旧快照保真）。
- **SDK 强制收尾 / 进程树**：[20261112-sdk-process-tree](20261112-sdk-process-tree.md)（两端前后台命令、暂停消费者取消、输入失败、无关进程隔离及强停后恢复）。
- **工程任务 / 构建修复 / 源码迁移**：[20261112-repository-task-evaluation](20261112-repository-task-evaluation.md)（TypeScript 工具链、完整候选补丁重放、所有 Shell 固定审批与真实 k3 两轮）。
- **暂停状态 / 协作工作交接**：[20261112-collaboration-checkpoint](20261112-collaboration-checkpoint.md)（最近有效基线、尚未成立的回归草稿、恢复入口；不计作新修复）。
- **隔离子代理恢复**：[20261112-subagent-worktree-resume-fix](20261112-subagent-worktree-resume-fix.md)（Agent / Task 继续原隔离工作树，验证 Git 身份与工作会话）。
- **主模型委派、审查与整合**：[20261112-collaboration-evaluation](20261112-collaboration-evaluation.md)（真实 SDK、CLI 和第三方模型两轮验收）。
- **跨进程恢复子代理协作**：[20261112-collaboration-resume-evaluation](20261112-collaboration-resume-evaluation.md)（两个 CLI 进程、恢复主会话和原工作树、保留用户改动）。
- **多工作树冲突整合**：[20261112-collaboration-conflict-evaluation](20261112-collaboration-conflict-evaluation.md)（并发子代理、真实 Git 拒绝、同文件用户改动保留）。
- **自动化结果归属**：[20261112-sdk-result-ownership](20261112-sdk-result-ownership.md)（CLI 回传输入标识、两端 SDK 核验结果、中断和超时后恢复）。
- **Headless 强停恢复**：[20261112-headless-crash-recovery](20261112-headless-crash-recovery.md)（完整工具批次保存、真实 CLI 强停、恢复后按变更要求继续）。
- **Headless 工具执行与保存窗口**：[20261114-headless-partial-batch-recovery](20261114-headless-partial-batch-recovery.md)（部分结果保存、未确认调用的恢复提示、快照原子替换前强停）。
- **Workflow 未确认步骤**：[20261114-workflow-unconfirmed-recovery](20261114-workflow-unconfirmed-recovery.md)（worker 启动前保存、强停后定位步骤、默认阻止重复执行）。
- **后台 Bash 宿主强停**：[20261114-background-shell-supervisor](20261114-background-shell-supervisor.md)（通信断开触发监护清理，恢复时报告中断）。
- **上下文中的需求更正**：[20261114-context-correction](20261114-context-correction.md)（多次压缩后保留近期用户约束及变更）。
- **后台 / 进程树 / CLI 退出**：[20261112-background-process-lifecycle](20261112-background-process-lifecycle.md)（三级 PID/心跳、真实结算、输出/退出码、代理取消清理、CLI 正常退出和恢复）。
- **独立生态 / 来源 / 内联 MCP**：[20261112-independent-ecosystem](20261112-independent-ecosystem.md)（用户根独立；设置/env 来源；strict/disabled 一致性；实际字段清单；仅 settings 凭据启动）。
- **TS SDK / 输入取消与恢复**：[20261111-ts-sdk-continuity](20261111-ts-sdk-continuity.md)（挂起输入不阻塞退出；等待读取可取消；抑制迟到输入；缺失结果报错；真实 CLI 中断/继续/读回）。
- **Python SDK / 持续会话**：[20261111-python-persistent-client](20261111-python-persistent-client.md)（多轮、RPC、中断后继续、审批取消、真实 CLI 写入与跨进程恢复、发布包默认入口）。
- **SDK / 委派审批 / 进程收尾 / 消息信封**：[20261111-sdk-approval-contract](20261111-sdk-approval-contract.md)（真实 CLI 输入重写；子执行者策略复核；回合结束取消回调；非法消息诊断；异常退出评估失败）。

- **委派终止 / Team 状态 / Workflow 缓存**：[20261111-subagent-outcomes](20261111-subagent-outcomes.md)（五入口读取 Terminal；失败部分报告保留诊断；28 项矩阵与两轮 worktree 交接）。

- **压缩 / 当前任务 / 取消**：[20261111-context-continuity](20261111-context-continuity.md)（完整工具批次边界；保留最近真实输入；取消时不提交部分摘要、不启动新请求；两轮真实模型验收）。

- **完整编码闭环 / Shell 审批 / 执行证据**：[20261111-coding-loop-evidence](20261111-coding-loop-evidence.md)（固定测试命令；失败→修复→成功 trace；保留候选 patch）。

- **跨进程恢复 / 相对延时 / 后台诊断**：[20261111-runtime-process-recovery](20261111-runtime-process-recovery.md)（七项独立进程验收；恢复剩余等待时间；保留中断前 stderr）。

- **编码任务测量 / 打包 SDK**：[20261111-core-evaluation](20261111-core-evaluation.md)（隔离任务与可执行验收；SDK chunk 默认 CLI 定位；实际发布包执行检查）。

- **核心引擎验收 / SDK 控制审批**：[20261111-core-control-validation](20261111-core-control-validation.md)（固定核心测试集；畸形审批拒绝；中断后迟到批准与下一回合隔离）。

- **启动横幅 / 主题文字颜色**：[20261002-banner-text-colors](./20261002-banner-text-colors.md)（橙色品牌、亮灰正文、中灰信息及灰色斜体链接）。
- **全面升级 / 配置 / Hooks / 自动化 / 运行状态 / 代码理解**：[20261002-comprehensive-upgrade](./20261002-comprehensive-upgrade.md)（v1.6.0 行为、迁移、验证与外部服务边界）。
- **审查修复 / 权限 / LSP / MCP / 目标恢复**：[20261002-review-remediation](./20261002-review-remediation.md)（v1.6.1 已确认问题、条件性入口保护与永久回归）。
- **工具契约 / 官方参数名 / Hook 信封**：[20261002-official-param-parity](./20261002-official-param-parity.md)（`file_path` 等 snake_case 作为规范名，camelCase 保留为别名）。
- **工具契约 / 官方工具名 / Grep 分页**：[20261002-official-name-parity](./20261002-official-name-parity.md)（`Read`/`WebFetch`/`TodoWrite` 全链路可解析、Grep `context`/`offset`、补齐 `.github/` 与 `.gitignore`）。
- **工具契约 / Workflow / Agent 权限 / Notebook 单元格**：[20261002-official-contract-batch3](./20261002-official-contract-batch3.md)（NotebookEdit `cell_id` 真实寻址、Workflow `script`/`scriptPath`/无必填、Agent `mode` 只收不放宽）。
- **持久化 / session 保存 / Windows**：[20261002-windows-rename-share-violation](./20261002-windows-rename-share-violation.md)（`EPERM` 瞬时共享冲突曾静默丢保存；rename 加重试，压力脚本 300 轮 0 失败）。
- **原子写 / checkpoint / Windows**：[20261002-atomic-rename-coverage](./20261002-atomic-rename-coverage.md)（上一轮只搜了 `rename(` 漏掉 9 处 `renameSync`；本轮补齐，含每次编辑都走的 checkpoint blob 写）。

- **询问面板 / 权限补充 / AI 自定义回答**：[20261002-open-asking-panel](./20261002-open-asking-panel.md)（开放布局、浅紫配色、编号选择、Tab 补充、连续请求重置）。

- **执行约束 / checkpoint / 调度归属 / 工具目录 / 文档**：[20261001-runtime-ownership-fix](./20261001-runtime-ownership-fix.md)（父权限继承、统一 hook、恢复回退、任务归属与取消、实时目录及文档检查）。

- **/effort / Ultracode 动画**：[`20260930-effort-layout-ultracode-ripple`](../archive/历史更新记录/20260930-effort-layout-ultracode-ripple.md)（灰紫轨道、简洁布局、八档紫色像素波纹；档位中心线性扩散至操作提示行，保留键盘交互与减少动态效果模式）。

- **命令菜单配色**：[`20260930-command-menu-colors`](../archive/历史更新记录/20260930-command-menu-colors.md)（`/` 与 `/help` 普通灰色、选中淡紫色，名称/说明同色；兼容暗/浅主题与原始 TTY）。

- **/context / 上下文使用量**：[`20260930-context-usage-display`](../archive/历史更新记录/20260930-context-usage-display.md)（彩色网格、六类统计、已加载内存与技能来源清单；修复系统提示/消息计数，支持窄终端与模型容量覆盖）。

> 某个子功能再出问题时，先在这里找它涉及过哪些日志，再顺藤摸瓜到 commit 与设计决策。

- **TUI 主题 / 帮助面板 / picker / diff 渲染**：`20260910-tui-batch1-batch2-fixes`（模块级 palette 快照导致 `/theme` 在 5 个组件失效；HelpPanel 改为 map `PERMISSION_MODE_CYCLE` 消除模式顺序双真源 + 全量入 i18n + 宽度自适应；diff 经 `metadata.diffLines` 补 4 列行号槽而模型侧输出不变；新增 `/copy`、`/release-notes`）。
- **测试基建 / CI 抖动**：`20260910-tui-batch1-batch2-fixes`（根因是「固定 sleep 赌异步调度」，改用 `waitFor` 轮询正向断言 + `testTimeout` 提到 20s 兜底；此前 `PgUp` 与 `p0-tui-features` 的 Esc 用例单跑绿、全量红）。
- **BashTool / 进程管理 / 命令验证**：`bash-deadlock-fix-20260626`（spawn + taskkill 进程树 + timedOut 标志 + 非并发安全）、`bash-deadlock-analysis`（根因）、`20260708-code-review-fixes`（`bashCommandIsReadOnly` 增加换行符检查，防 `ls\nrm -rf /` 绕过只读判定）、`20260708-three-week-security-architecture-fixes`（S-2：Team 子代理权限继承，`createSubAgentApprover()` 包装）。
- **agent-loop 并行 / abort / usage 口径**：`bash-deadlock-fix-20260626`（并行路径加 abort 竞速）、`20260708-three-week-security-architecture-fixes`（S-4：统一 usage 口径，移除 `cache_creation_input_tokens` 双重计数）。
- **permissions 危险命令拦截 / 权限模式**：`bash-deadlock-fix-20260626`（补充易致死命令静态拦截）、`20260702-m38-command-permission-mode`（M38）、`20260704-m38-mode-switch-ux`（Toast 反馈）。
- **MCP / schema 安全**：`20260708-three-week-security-architecture-fixes`（P1-4：MCP schema 类型安全验证，拒绝恶意 schema 注入）。
- **Web 工具 / SSRF 防护**：`20260708-three-week-security-architecture-fixes`（P1-1：统一使用 `InputValidator.validateUrl()`，删除重复实现）、`20260814-network-dependency-audit`（审计确认全工具集仅 web_search/web_fetch 依赖外网；`WEB_SEARCH_ENDPOINT` 可配端点 + 网络错误提示，代理需 `HTTPS_PROXY` + `NODE_USE_ENV_PROXY=1`）。
- **vim 输入模式**：`20260814-vim-engine-port`（从 claude-code `vim/` 移植状态机 + 操作符 → 框架无关 `src/tui/vim/` 引擎 + InputBox 集成）。
- **键位系统**：`20260814-keybindings-system`（解析/匹配/解析器 + `~/.claude/keybindings.json` 用户覆盖 + App 全局热键接线；单键绑定，InputBox 编辑键迁解析器待做）。
- **prompt cache 诊断**：`20260814-prompt-cache-break-detection`（`src/prompt-cache.ts` 哈希可缓存前缀 + 工具 schema，比对 `cache_read` 降幅归因断裂根因，接 Anthropic 适配器）。
- **权限分类器**：`20260814-classifier-rule-layer`（`src/classifier-rules.ts` allow/soft_deny/environment 规则层 + 用户覆盖 `CCR_CLASSIFIER_RULES`，`classifyPermissionRisk` 用规则驱动提示词）。
- **权限模式**：`20260814-dontask-mode-precedence`（第 6 档 `dontAsk`：ask→deny 无交互档 + 权限模式优先级 `--permission-mode`/env/settings）。
- **上下文压缩**：`20260814-tool-type-aware-microcompact`（`COMPACTABLE_TOOLS` 按工具类型选择性清除，保护 Task/Skill 等语义工具结果）。
- **session-memory / 持久化**：`20260708-three-week-security-architecture-fixes`（M-7：会话加载改异步 I/O，`fsPromises` 替代 `fsSync`）。
- **agent-loop 并行 / abort**：`bash-deadlock-fix-20260626`（并行路径加 abort 竞速）。
- **permissions 危险命令拦截 / 权限模式**：`bash-deadlock-fix-20260626`（补充易致死命令静态拦截）、`20260702-m38-command-permission-mode`（M38：`ToolContext.getPermissionMode`/`setPermissionMode` 实时模式；TUI Shift+Tab 循环 `default → acceptEdits → bypassPermissions → plan`；安全地板仍在 bypassPermissions 前执行）、`20260704-m38-mode-switch-ux`（Toast 视觉反馈、`?` 帮助面板、`/mode` 命令、状态栏模式颜色区分）。
- **TUI 启动 / 渲染**：`终端界面bug修复-20260626`、`更新日志-终端界面`（渲染层对齐）、`20260628-m23-tui-statusline`（状态行对齐参考版：`spinner-core` / `StatusLine` / `SpinnerGlyph` / `StreamBuffer`，删除 `ParticleSpinner` 与 `ink-spinner`）、`20260628-m24-tui-smoothing`（M24：帧合批 `scheduleEmit`/`flush`/`setBatching`、字段切片订阅 `useStoreSelector`、`App` 拆六区域组件、流式区隔离、分隔线 `cols-1` 治 DECAWM 跳位；同时去 `/keybindings` 不实宣传、标注 M15.1/M17 漂移已回退）、`20260702-tui-role-color-verb-command-palette`（新增 `theme.ts` 统一角色分色；`spinner-core` 新增 `verbAt`/`VERB_CYCLE_MS` 时间驱动趣味动词循环接入 `StatusLine`）、`20260702-m38-command-permission-mode`（状态栏显示当前 mode，Shift+Tab 忙碌中也可即时切换权限模式）、`20260704-m38-mode-switch-ux`（FullScreenApp 独立 Shift+Tab 处理；Toast 居中通知；`?` 键弹出帮助面板含模式说明；`/mode` 命令；状态栏单行显示，模式名称带颜色区分）。
- **TUI 输入框 / 历史导航 / markdown 渲染**：`20260708-code-review-fixes`（修复历史浏览时输入插入位置 0→光标处；`parseHljsOutput` 增加 HTML 实体解码分支，代码块不再显示 `&lt;`；删除死代码 `formatError`/`unescapeHtml`/`getInputHistory`/`pushInputHistory`；简化语言别名查找）。
- **TUI 多行输入 / 全屏布局（M25）**：`M25计划表-全屏TUI`（M25.1 InputBox 多行 Ctrl+J / `\`+Enter / 行间光标 / 行内 Home·End；M25.2 可选全屏 `--fullscreen`：自造 `ScrollView` + `useTerminalSize` + `transcript-lines`，alt-screen 生命周期退出必复位）、`20260629-fullscreen-tui-fixes`（实测三修：① prompt 做成最后渲染行根治光标漂移；② `keepColorWhenDisabled`/`hideBottomRule` + 撤固定 width 治变色缩小；③ flex+`measureElement` 自测高度 + Ctrl+U/D/B/F/G 滚动兜底；并抽 `FullScreenApp.tsx` 独立模块，App.tsx 仅一委托分支，默认路径零回归）。
- **工程基建 / CI / 构建**：`20260628-m20-engineering`（M20：Biome 替 eslint+prettier、esbuild 转译构建、免 key 冒烟脚本、husky+lint-staged pre-commit、GitHub Actions CI、`.gitattributes` 强制 LF、cli `--version/--help`）。
- **文档同步 / 计数维护 / 测试封闭化**：`20260802-doc-sync-and-hermetic-tests`（新增 `scripts/doc-sync.mjs` 一键复核版本/行数/文件数/命令数/工具数/测试数并 `--check` 比对文档、挂 pre-commit 警告；`new-tools.test.ts` 的 WebFetchTool URL 测试 stub `fetch` 封闭化消除网络超时；`package.json` version 定 1.2.0 为唯一真源；文档四件套 + `.env.example` + CHANGELOG 校正）。
- **测试基建 / TypeScript 类型 / TUI 测试**：`20260706-typecheck-tui-timeout-fix`（修复 `path-security.test.ts` discriminated union 类型收窄问题 + `tui-components.test.tsx` 滚动测试超时问题，978/978 测试全过）、`20260708-code-review-fixes`（修正历史输入断言 + 新增换行符绕过回归用例，994/994 全过）。
- **测试基建 / 集成测试**：`20260628-m21-testing`（M21：tools/permissions/persistence/MCP/TUI 五大集成测试 + CI 冒烟元测试，508→613；真 git worktree 提交隔离、真 MCP SDK stdio/http mock server、分类器短路顺序、resume 折叠、30 轮长会话 store 不变量）。
- **TUI overlay / resume**：`20260628-resume-session-picker`（裸 `/resume` 弹 sessionPicker overlay、`nextOffset` 滚动窗口、`history-replay` 把 `Message[]` 回放进 transcript、零 token 恢复）。
- **provider 路由 / 配置**：`20260628-provider-profiles`（`/provider`：`.claude/providers.json` 存多套 `(provider/baseURL/apiKey/model)` 档案，TUI 方向键 overlay / `/provider <name>` 直切，`applyProfile` 原地改 `modelConfig`；`cli.ts` 把 `callModel` 改为按 provider 现解析以支持家族切换；不做 M22）。
- **斜杠命令 `/effort` / `/sessions` / `/compact` / `/mode`**：`20260702-m38-command-permission-mode`（M38：`/effort` 明确 6 档定义与供应商映射；`/sessions delete <prefix|id>` 唯一匹配删除历史会话；`/compact` 展示阶段式进度条）、`20260704-m38-mode-switch-ux`（新增 `/mode` 命令，支持直接设置权限模式）。
- **自定义命令 / 自定义子代理 / 输出风格 / 配置驱动 hooks**：`20260813-parity-features`（`.claude/commands/*.md` 与 `.claude/agents/*.md` 磁盘加载器；`/output-style` 输出风格预设；`.claude/settings.json` PreToolUse/PostToolUse/Stop 命令式 hook + 正则 matcher + fail-open；vitest 纳入 `.test.tsx`，7 个 TUI 测试恢复执行）。
- **全局里程碑**：`M计划更新日志`（M1–M6，后续断档，新特性请补登）。

> 新条目按「模块名: 日志（一句话改了什么）」追加到对应键下；模块名沿用《项目架构.md》的称呼。

---

## 状态约定

为方便回答「这个功能现在到底是好是坏、谁动过它」，建议在日志里标注四态之一并在涉及的 P0/P1 缺口处更新：

`已落地` / `进行中` / `已回滚` / `已知未修`。

当前已知未修缺口（详见 [`../20260623-项目评审报告.md`](../archive/reports/20260623-项目评审报告.md) 与 [`../模块维护方案.md`](../模块维护方案.md) 的「高风险区」）：已全部修复（2026-07-08）：Bash 审批链路、S-2 子代理权限继承、MCP 默认免审批、Web-fetch SSRF（统一到 InputValidator）、usage 口径、session-memory 同步 I/O。`bashCommandIsReadOnly` 换行符绕过已修复，见 `20260708-code-review-fixes`。
