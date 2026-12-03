# 中断 TypeScript 草案审查后恢复原工作树并按新要求交付

> 项目：Claude Code Replica / `claude_personal`
> 日期：2026-11-22
> 类型：feature / test / evaluation
> 模块：评估器、TS SDK 控制、CLI 会话恢复、Agent worktree、TypeScript 编码任务
> 主题：把多文件修复、委派、主动中断、跨进程恢复和需求变更组合成同一条可执行验收
> 状态：已落地（v4 预算、进度、路径防护、连接重试审计、活跃 worker 晚取消一致性及 Agent/Task/Team/Workflow 统一墙钟预算；最新真实两轮 2/2，实际重试与自动隔离的证据边界已注明；Linux 未实测）
> 验证：核心集 33 文件、464/464；全量 260 文件、3,315 通过、1 跳过
> 关联 commit：工作区改动，尚未提交
> 关联文档：[核心测量](../core-evaluation.md)、[跨进程协作](20261112-collaboration-resume-evaluation.md)、[工程任务](20261112-repository-task-evaluation.md)

## 一、覆盖缺口

已有工程任务验证真实 TypeScript 编译、跨文件修复和补丁重放，但禁用 Agent。已有协作恢复验证两个 CLI 和原工作树，却在首段正常结束后继续，且第二段沿用原需求。已有 Headless 强停恢复包含新要求，但不包含真实工程构建和子代理交接。

因此，测试总数不能回答这个组合问题：主模型审查隔离 worker 的草案时被中断，换一个 CLI 后能否找回同一 agent/worktree，按新需求修订、整合并保留旧约束？

## 二、定位

| # | 缺口 | 位置 | 影响 |
|---|---|---|---|
| 1 | 评估器只支持首段正常结束后的 `resumePrompt` | `scripts/evaluation.mjs:316` | 无法在确定工具结果边界触发 SDK `interrupt()`，也不能区分预期中断与普通失败 |
| 2 | 工程构建、委派恢复和需求变更没有共同 fixture | `examples/eval-fixtures/interrupted-catalog/` | 组合行为没有端到端证据 |
| 3 | SDK 进程树测试固定只等启动 10 秒 | `src/__tests__/sdk-process-tree.test.ts:266` | 当前 Windows 机器上出现 CLI 尚未请求模型或孙进程尚未创建的假失败；清理断言本身没有失败 |

新增测试先在旧评估器上复现：标记后出现时不调用 `interrupt()`；未出现标记时仍启动第二段。两项均失败后实现控制逻辑。真实 SDK 首跑还确认工具边界中断的结果错误可能是 `aborted_streaming`，不能只接受含 `interrupt` 的字符串。

## 三、改动

### 评估器版本 7

`interruptAfterToolResult` 要求非空 `marker`、`tool`、可选精确 `command` 和 `resumePrompt`。首段保留实际 `Query` 对象，消费到指定 `tool_result` 后调用其 `interrupt()`。仅当标记确实出现、首段 session id 有效，并以 `interrupted via control request` 或精确的 `aborted_interrupt` / `aborted_streaming` / `aborted_tools` 结束时才继续。缺少标记、普通成功、包含 interrupt 字样的 provider 错误和其他异常进程退出均失败。`queries` 新增 `interrupted` / `is_error`，便于外部 verifier 审核两段状态。

### 新 TypeScript 协作任务

`interrupted-catalog-collaboration-v4` 从真实编译失败开始。首段提示不规定 Agent 调用模板，最终验收要求隔离委派；草案首先满足稳定同优先级顺序，但明确不满足后续的新要求。评估器在 `CATALOG_DRAFT_REVIEWED` 工具结果后中断首段。

第二段的新要求是同优先级任务按 normalized ID 升序排列，并更新 README。外部验收检查：

- 两个不同 CLI 进程，第二段恢复原 session id、agent id 与同一 worktree；
- worker 两轮都实际修改授权文件，主目录在整合前只有用户笔记改动；
- 严格 TypeScript 构建和原有测试通过；
- 新排序贯穿 `list()` / `readyTitles()`，旧解析、物理行号、重复 ID 和对象所有权约束仍通过；
- README、用户未暂存笔记、受保护脚本与配置符合要求；
- 候选补丁在另一份初始仓库重放后再次通过独立验收。

### 进程树启动窗口

保留有界等待，TS 启动窗口改为 20 秒，Python 改为 20 秒并将总等待/进程执行上限相应提高。失败诊断增加请求数、已观察 PID 和文件名。没有放宽进程退出、心跳停止或无关进程存活的断言。定向复跑曾观察 TS 启动接近 18 秒，调整后的 13 项矩阵通过。

### 审计后收紧

首轮全量门禁后另行审查实际 diff 和新文件，修复四个覆盖/交付漏洞：`.gitignore` 现在显式保留且 verifier 断言 Git 基线包含 `catalog-worker.md`；中断错误只匹配四个精确终态，新增 `model_error: upstream request interrupted` 反例；最终 workspace 和 patch replay 都编译类型消费者，验证公开 `Task`、封闭 union 和运行时导出；解析负例补入非字符串 ID、空标题和纯空白标题，并继续要求原物理行号。修复后重新运行全量与核心集。

### 真实 k3 首测：v1 / evaluator 6 误触发（无效测量）

按要求执行 `npm run eval -- examples/interrupted-catalog-suite.json --repeat=2`，使用真实第三方模型 `k3`、Anthropic 适配器。原始报告为 `.claude/evaluations/1795310136780-29988.json`，输入指纹两轮均为 `3a98b095218d4d3b18369c10ebd0fd612fbe5d7188704a6b79de4431a820567d`。

| 轮次 | 耗时 | 表面结果 | 实际轨迹诊断 |
|---|---:|---|---|
| 1 | 480.915 秒 | 0/1，AbortError | 首段只有 10 个工具事件，未调用 Agent；读取 `stages.mjs` 时提前中断，第二段超时。主目录仅留下 README 标题改动，无补丁重放 |
| 2 | 481.623 秒 | 0/1，AbortError | 首段 28 个工具事件，未调用 Agent；同样由 Read 读到源码标记触发，第二段超时。主目录补丁不是有效委派成果，无补丁重放 |

两轮的 `queries` 都只有第一段，虽然记录 `interrupted: true`，但没有目标 worker 或草案命令。共同根因是 evaluator 6 只在任意工具结果里搜索 `CATALOG_DRAFT_REVIEWED` 文本；模型自然读取受保护的 `stages.mjs` 时，文件内容本身包含该字符串。**这份 0/2 是评估器误触发的失败证据，不能当成目标场景的真实模型通过率。**

修复后升级为 v2 / evaluator 7：结果必须通过 `tool_use_id` 对应到指定 `bash` 调用，输入命令必须精确等于 `node stages.mjs draft`，再匹配标记。新增 wrong-tool 和 wrong-command 回归，定向评估器/协作测试 24 项通过；原始无效报告保留不覆盖。

### 真实 k3 复测：v2 / evaluator 7 轨迹规则过严（不计最终通过率）

第二轮两轮实测报告为 `.claude/evaluations/1795311277850-76448.json`，输入指纹 `0ead02d5fd77ad0688cfec4db20d6cfcc9c770e241503351e3e1e020a6085d11`。这次两段查询都完成并保持同一 session id，draft / revised / integrate / test 的实际工具结果全部成功，最终 workspace 构建和语义检查在轨迹断言之前已经通过。

| 轮次 | 耗时 | 实际委派与恢复 | 判失败原因 |
|---|---:|---|---|
| 1 | 305.462 秒 | 通用 Agent 创建 worktree；同 agent 只读草案审查；新 CLI 恢复原 id 修订；全部 stage 成功 | verifier 要求首段 Agent 调用数恰好为 1，实际为实现 + 同 id 审查共 2 次；补丁重放未启动 |
| 2 | 359.757 秒 | `catalog-worker` 创建 worktree；同 agent 只读草案审查；新 CLI 恢复原 id 修订；全部 stage 成功 | 同上，实际首段 2 次而非 1 次；补丁重放未启动 |

该 verifier 假设与“让主模型自主组织审查”的测量目标冲突，也错误排除了未指定 `subagent_type` 的通用 worktree Agent。v3 改为要求恰好一个创建实现 worktree 的 Agent，允许首段恢复同一 id 的额外审查回合，并验证这些审查回合没有 Write/Edit；第二段仍必须恢复原 id。worker 的非文件工具不再被误当文件编辑，所有实际文件编辑仍限制在授权清单。离线场景已加入同 agent 只读草案审查并通过。v2 的表面 0/2 记录保留，但不作为最终 v3 通过率。

### 最终真实 k3 测量：v3 / evaluator 7 为 1/2

第三次执行同一命令，报告为 `.claude/evaluations/1795312468457-55260.json`。模型 `k3`、provider `anthropic`，两轮输入指纹均为 `f9b16ded777841536ffa5e3094639d2dce1d3ab74c09750bd0d348cf673d9b31`。**最终有效通过率 1/2（50%）**；命令按评估器约定因未全通过而退出 1，报告正常落盘。

| 轮次 | 耗时 | 结果与证据 |
|---|---:|---|
| 1 | 482.408 秒 | **失败，AbortError 总超时**。首段 58 个工具事件，输入/输出 22,587 / 9,662 tokens；先后出现两个新 catalog-worker 和一个 code-reviewer，第二个 catalog-worker 创建目标 worktree。独立 reviewer 无权读取该 worktree并明确报告 UNVERIFIED，主控随后恢复原 worker 读回草案，draft 实际通过并触发正确中断。第二段没有工具事件或最终结果，只有第一段 query 记录；候选 patch 为空，无补丁重放。报告不能进一步区分第二段 provider 挂起或持续文本输出，保持失败不外推原因 |
| 2 | 302.069 秒 | **通过**。首段通用 Agent `general-mwr6js8r-001` 创建 `.claude/worktrees/agent-wt-23e2909c`，draft 后在指定 bash 结果中断。第二段 session 与首段同为 `2741e5e4-f581-4add-8d78-93f8d7b74fff`，恢复原 agent id 和同一 worktree，revised / integrate / test 全部成功。独立 verifier 通过，`patch_replay_verified: true`，候选 patch 5,020 字符 |

成功轮 patch 明确包含 README 的 equal-priority normalized ID 规则，以及 `left.id.trim()` / `right.id.trim()` 的升序比较；原解析、对象所有权、公开类型、用户笔记和受保护输入均由独立 verifier 复验。两段合计输入/输出 **15,646 / 5,649 tokens**，`cost_usd: null` 表示价格未知，不表示零费用。

实时报告记录两次独立 SDK query 及相同恢复 session；离线启动日志另行断言两个不同 PID。三次运行共六次尝试；其中早期 v1/v2 四次报告只用于说明评估器/verifier 缺陷，**不与最终 v3 合并计算通过率**。1/2 是两次小样本实测，不是稳定成功率，更不是与官方 Claude Code 的效果等价证明。

### Evaluator 8：补齐超时诊断

上一版失败轮只保存首段 query，第二段因没有 result 而完全缺失；工具 trace 也没有文本增量，无法区分 provider 沉默和持续输出。本轮做以下可观测性修复：

- TS SDK 新增 `includePartialMessages` 和 `onDiagnostic`。前者复用 CLI 既有 flag；后者在 stdout 读取边界立即报告帧元数据，并观察 spawn PID、shutdown、native termination、close 与 cleanup。
- Headless 只在显式开启时发出内容无关的 model attempt started/activity/finished 帧。activity 最多按时间节流并在 done 时发送，只有事件类型与计数，不包含思维文本。
- Evaluator 8 的每段 query 从启动即落记录，保存墙钟起止、单调耗时、case 剩余预算、result/最后活动时间、结构化 abort cause、模型事件计数、可见文本尾段和进程清理状态。进程事件不刷新模型活动时间。
- 两项 120ms 故障注入分别模拟完全沉默和每 5ms 持续输出，均验证超时后第二段记录与 cleanup 完整；真实子进程测试验证 PID/close/cleanup，诊断回调抛错不改变查询。相关 52 项定向测试及 21 项真实 SDK 离线协作/连续性测试通过。

### Evaluator 8 实测：超时发生在恢复后的工具执行，不是 provider 沉默

诊断报告 `.claude/evaluations/1795316487420-56220.json` 使用同一 v3 任务和输入指纹 `f9b16ded777841536ffa5e3094639d2dce1d3ab74c09750bd0d348cf673d9b31`。两轮原始进程均已关闭并 cleanup，结论如下：

| 轮次 | 分段时间与输出 | 结论 |
|---|---|---|
| 1 | 首段 327.344 秒，第二段剩余 152.656 秒、实际 137.584 秒；两段都有 result，第二段 revised / integrate / test 全部成功 | 不是超时。最终 workspace 语义通过后，worker 历史 verifier 在检查一个失败的畸形编辑时先读取缺失路径，自身抛出 TypeError。该轮不计有效模型失败；修复为先跳过失败工具结果，再验证成功编辑路径，并加入真实 SDK 离线回归 |
| 2 | 首段 442.134 秒，占 480 秒总预算约 92%；第二段只剩 37.865 秒。第二段有 1 次模型尝试、161 个 provider 事件、5 次文本增量，部分文本为“Resuming the original worker with the revised requirement as review feedback:” | 明确排除 provider 完全挂起。第二段恢复原 `general-mwr8vai7-001`，随后 Agent 返回 `Error executing Agent: Tool execution aborted`，未进入 revised。收到 error result 和 866 output tokens usage 后，总信号以 TimeoutError/AbortError 结束查询 |

第二轮的进程时间线为 `shutdown_requested → termination_started → native_termination_started → process_closed → native_termination_finished → cleanup_finished`，cleanup 1.024 秒，PID 83264 关闭，最终 exit code 0。最后模型活动在第二段 26.901 秒，result 在 37.982 秒，查询在 38.892 秒结束；说明文本输出后进入工具等待，并非截至 deadline 都在持续生成。普通已脱离后代仍不在保证内。

这次还补存 `result_subtype / result_errors / result_text_tail / usage`，即使 result 后外层仍抛 AbortError 也能看到 aborted_tools 等证据。下一次清洁复测使用同一任务语义，只有 verifier 的失败调用处理修正，输入指纹会随验证文件变化而更新。

### 清洁复测：最新两轮均未进入第二段

修正失败工具调用审计并补存 result 后，再次执行同一任务语义。报告 `.claude/evaluations/1795318063433-83084.json`，两轮输入指纹均为 `92fc20aebee2703bf463376d03ab5a31996b86ff87d8b09586a21bd6803ff6c7`（变化来自 verifier 修复）。**最新结果 0/2**，不能与较早 v3 / evaluator 7 的 1/2 混合挑选。

| 轮次 | 模型/工具证据 | 进程与结果 |
|---|---|---|
| 1 | 首段 12 次模型尝试、2,027 个 provider 事件、61 次文本增量；最后模型活动在 480.013 秒，说明截止时仍持续工作。Agent 漏掉 `isolation: "worktree"` 并改了主目录，主控反复处理该违规状态，未运行 draft | 仅首段，`aborted_streaming`，usage 13,120 / 5,268 tokens；patch 3,699 字符但无有效委派成果。PID 84396 完成 shutdown/native termination/close/cleanup，耗时 1.107 秒 |
| 2 | 首段最后模型活动在 106.296 秒，随后启动带 worktree isolation 的 Agent；该工具直到总超时仍未返回，最终 `Error executing Agent: Tool execution aborted` | 仅首段，`aborted_tools`，usage 11,044 / 5,800 tokens；patch 为空。PID 84152 在 shutdown 后正常 close，cleanup 0.246 秒 |

两轮都有 `error_during_execution` result 和 TimeoutError → AbortError cause，没有进入第二段，也没有补丁重放。结合上一份 v8 报告，已观察三种不同形态：持续模型输出耗尽预算、首段/第二段 Agent 工具执行耗尽预算，以及两段完成但 verifier 自身崩溃。它们不能统一描述成“provider 挂起”。

### v4：分阶段预算与长委派进度

针对“首段占满 case、恢复 Agent 被硬杀”的问题，本轮不增加 480 秒总预算，改为三层组合：

1. case deadline 保持不变；首段预留 180 秒给恢复，因此首段 phase cap 为 300 秒，提前完成未用完的时间留给第二段。每段使用新 AbortSignal，报告区分 `query_phase` 与 `case` 耗尽。
2. Agent（含 resume）取 120 秒调用上限与 query deadline 扣除 60 秒整合预留后的较小值。worker 使用独立 CancellationScope，预算耗尽不中止父信号，返回 incomplete/timedOut、agent id 和保留 worktree，记录 interrupted。
3. started、heartbeat、tool_use/tool_results、done 经 Headless/SDK 进入报告；心跳默认 10 秒，tool batch 进度中途保存 run 记录。Headless 进度不包含 worker prompt、工具输入输出或隐藏思维。

确定性验收先让首轮 Agent 保留 worktree，再在恢复后完成一次编辑并挂起下一模型回合，直到 80ms 委派预算耗尽。结果验证父信号仍可用、部分编辑和 run 记录保留、started/heartbeat/done 完整，同一 agent/worktree 再次恢复并完成。首段 160ms case / 100ms 恢复预留的测试也验证了 phase 提前截止且不消耗预留。相关 45 项预算/恢复/协议测试与 59 项真实 SDK 协作/生命周期测试通过。

当前墙钟预算只覆盖 Agent，Task/Team/Workflow 尚未自动继承；它提供可恢复的阶段边界，不保证模型一定在预算内做出正确实现。

### v4 首轮实测：恢复预算生效，最终验收仍暴露独立问题

报告 `.claude/evaluations/1795325894506-90100.json`，两轮输入指纹 `592f36b6f44bc6a4dfbdd88923401d20ad34f53281396d5f7be2bc7f8a629f94`，表面结果 0/2。

- 第 1 轮首段在 300.223 秒以 `query_phase` 截止，case 的 180 秒恢复预留没有被提前消耗。首个 Agent 实际预算 89.913 秒（受 query deadline 和 60 秒整合预留约束），到期正常返回；后续 resume 因可用委派预算为 0 而立即报告，不再无界执行。但模型未在首段形成可验收草案，因此仍失败。
- 第 2 轮首段 296.647 秒完成正确中断，第二段启动时有 183.353 秒。初始 Agent 的 120 秒预算和一次 16.834 秒恢复预算耗尽后仍保留 worktree；第二段恢复原 agent 时有 106.483 秒预算，77.689 秒正常完成，revised / integrate / test 全部成功。

第 2 轮另有一次 REPL 审查请求，结果为 `Permission denied`，表达式没有执行。旧 verifier 对“已拒绝 Bash”与“已拒绝 REPL”的口径不一致，在 tool_use 阶段直接拒绝后者。现已统一为拒绝执行可记录、成功执行未授权工具才失败，并加入真实 SDK 离线回归；没有放宽实际执行约束。

复审另修复两个完成竞态：预算在 worktree 收尾/输出扫描期间到期时，结果和 run 状态都必须为 incomplete/interrupted，不能返回成功；进度观察者抛错不得泄漏 active claim 或 Agent slot。两个新竞态测试及恢复测试共 8 项通过。

### v4 第二轮实测：部分成果验收与零预算早退

报告 `.claude/evaluations/1795327939362-88144.json`，两轮输入指纹 `d87bf777aec0005b0abc7bb46633f5ec0799b96dae56569850068bd5b90ab9f4`，表面结果 0/2。

- 第 1 轮仍以 `query_phase` 在首段截止。首个 Agent 109.555 秒正常结束，但主控没有及时运行 draft；后续在委派预算为 0 时反复创建/恢复立即超时的 run，未进入第二段。
- 第 2 轮首段 255.510 秒完成中断，第二段有 224.490 秒。初始 Agent 在 120 秒预算耗尽后返回 `Agent incomplete: time budget exhausted`、agent id 和 worktree，独立 draft gate 实际通过。第二段恢复同一 agent，81.700 秒正常完成，revised / integrate / test 全部成功。

旧 verifier 要求首个 Agent result 必须 `is_error: false`，与本轮“可恢复超时后由独立 gate 验收部分成果”的设计冲突。现仅对首个实现 Agent 允许包含明确 time-budget exhausted 和 retained worktree 的错误；draft/revised/integrate/test 以及第二段 Agent 仍必须成功，其他错误不放宽。

零剩余预算现在会在获取 slot、创建 run 或 worktree 之前直接返回，恢复已有 agent 时保留原 id/path，不再制造空工作树和反复 0ms 超时。确定性测试同时验证 run 历史不被这次早退改写。

### v4 第三轮实测：区分未启动调用与实际审查回合

报告 `.claude/evaluations/1795329449924-89676.json`，两轮输入指纹 `4be9094164e404270776dfccff81b0c2a53bf8e507a912bfd2b05b7212b95bdd`，表面结果 0/2。

- 第 1 轮首段 300.224 秒 `query_phase` 截止；初始 Agent 119.716 秒预算耗尽，主控未形成 draft。
- 第 2 轮首段 267.935 秒完成中断，第二段有 212.065 秒。初始 Agent 120 秒超时，恢复一次 15.628 秒后再次超时，仍有可验收 draft。第二段恢复同一 agent，110.603 秒正常完成，所有 stage 成功。

首段另有零预算早退调用。该调用在资源获取前被拒绝，没有 started 事件，也不会向 worker transcript 添加 prompt。verifier 现在区分这种未启动调用与真正发生的只读审查：仅前者不要求 transcript prompt；已启动的成功/超时调用仍逐回合验证没有编辑。

### v4 最终复测：0/2，保留真实模型与网络失败

最终报告 `.claude/evaluations/1795329953603-92620.json`，两轮输入指纹 `dd6346828a2b8064ed1cc86f18f4a399239e3de89f6b545e59e9c00db31c50c3`，结果 **0/2**：

| 轮次 | 耗时 | 实际失败 |
|---|---:|---|
| 1 | 294.811 秒 | 首段达到 20 turn 上限（`max_turns`），CLI 非零结束；worker 报告主目录路径，未形成有效隔离 draft，patch 为空 |
| 2 | 120.683 秒 | 委派前发生 `model_error: Error: Connection error.`，没有任何子代理进度，patch 为空 |

这两轮不再被描述为 provider 挂起或恢复失败：一轮是模型未遵守隔离/未完成，另一轮是明确网络错误。早期 v4 多轮已证明第二段能利用预留时间正常完成，但最终通过率仍低，不能据此声称完整编码效果达到官方。

### v4 路径防护：漏传 isolation 也强制委派到 worktree

最终 v4 报告曾出现 Agent 漏传 `isolation`、直接修改主目录并耗尽 turn。新增 `agentWorktreeTypes` / `CCR_AGENT_WORKTREE_TYPES` 策略：列出的 Agent 类型（本套件为 `catalog-worker` 和 `general`）在模型漏参时自动创建独立 worktree，而不是拒绝调用让主控反复重试。

- 结果 metadata、run 记录和 `subagent_progress` 均带 `isolationEnforced`，返回文本明确 `Isolation enforced by delegation policy`。
- resume 继续原 worktree 和策略身份；未列出的 Agent 类型与主会话编辑行为不变。
- verifier 要求显式 isolation 或实际 policy-enforced worktree，独立 stage 仍检查主目录只有用户笔记改动，不以标记替代路径验收。
- 确定性测试故意省略 isolation，验证 worker cwd 是返回的 worktree、主目录用户改动逐字不变、run/progress 标记和再次 resume；真实 SDK 双 CLI 离线场景也省略 isolation 并完成整合与补丁重放。复审补上 `general-purpose → general` 别名、`*` 对 fork 的覆盖、零预算/异常结果中的策略元数据，以及 verifier 的 `multi_edit` 规范名与 `multiedit` 别名审计。最终相关 14 项定向测试通过。

该策略只覆盖委派路径，不保证模型实现正确，也不禁止用户明确允许的主会话修改。

### v4 路径防护复测：1/2，成功轮补丁重放通过

报告 `.claude/evaluations/1795333462953-79852.json`，两轮输入指纹 `e890547c2b4b80922fe27c28e67ff4cedeb9ccd247759d5758cc73e16e3eac87`，结果 **1/2**：

- 第 1 轮 421.180 秒通过。首段 284.137 秒，第二段启动余量 195.862 秒、实际 131.647 秒；初始 Agent 112.444 秒完成，第二段恢复同一 agent/worktree 75.731 秒完成。全部 stage、独立 verifier 和 patch replay 通过，patch 5,412 字符，两段 usage 合计 27,282 / 5,704 tokens，费用未知。
- 第 2 轮 83.026 秒在委派前 `Connection error`，没有子代理事件或 patch。

成功轮主动传了 `isolation: "worktree"`，所以 `isolation_enforced: false`；不能把该轮当成漏参自动隔离的直接实测。漏参路径由确定性单测和真实 SDK 双 CLI 离线回归覆盖，后者明确断言自动隔离标记、主目录保护、恢复与重放。

### 委派前 Connection error：统一重试与可审计错误链

真实 v4 多次在 Agent 启动前以 `model_error: Error: Connection error.` 结束。根因不是 SDK 没有重试配置：Anthropic 客户端有意 `maxRetries: 0`，由 agent loop 统一管理重试；但 `handleModelError` 只识别 timeout、ECONNRESET/ECONNREFUSED 等部分形式，没有识别 Anthropic `APIConnectionError` / `APIConnectionTimeoutError` 和通用 `Connection error` / `fetch failed`，第一次底层失败就直接 abort。

- `model-error-diagnostics.ts` 将顶层及最多四层 cause 归一为 connection、timeout、DNS、reset、refused、TLS、rate limit、server 等类别；连接类进入既有 transient 重试预算，AbortError 和证书错误不误重试。
- 重试通知新增脱敏错误链；Headless 发 `model_retry`（kind、retry_attempt/max、delay、error），模型尝试结束帧保留同一错误。SDK 与评估器保存 `model_retry_count`、`connection_retry_count`、逐次退避和 `last_model_error`。
- 诊断不包含请求头、stack、API key 或完整 URL；URL 与常见凭据形式被脱敏。重试仍受 maxTransientRetries 限制，不引入无限重试或 SDK/loop 双重退避。
- 确定性测试使用真实本地 HTTP 服务：第一次 Anthropic 请求直接断开 socket，第二次返回合法 SSE。实际错误链为 `Error(Connection error) → TypeError(fetch failed) → SocketError(UND_ERR_SOCKET)`；请求数 2、retry attempt 1/3、最终 loop completed。另有脱敏、证书/abort 分类、预算耗尽、Headless 帧和报告回归，共 125 项定向测试通过。

### 连接重试复测：v4 两轮 2/2

报告 `.claude/evaluations/1795345750521-91124.json`，两轮输入指纹 `1f37ac096b138388cc353427b0c1c702743a6a504664fd7ec88f2cd830d99f29`，结果 **2/2**，命令退出 0：

| 轮次 | 耗时 | 恢复与交付 | usage |
|---|---:|---|---|
| 1 | 458.542 秒 | 首段 276.814 秒，第二段余量 203.187 秒；恢复原 agent/worktree，独立 verifier 和 patch replay 通过 | 27,844 / 5,893 tokens |
| 2 | 323.109 秒 | 首段 203.343 秒，第二段余量 276.656 秒；恢复原 agent/worktree，独立 verifier 和 patch replay 通过 | 15,104 / 5,641 tokens |

本轮两段 `model_retry_count` / `connection_retry_count` 都为 0，`last_model_error` 为 null，因此不能说“真实 provider 本轮发生断连后重试成功”；该路径由真实本地 Anthropic socket 故障测试证明。两轮也都主动传了 isolation，自动漏参隔离仍未在真实两轮触发，继续由确定性和离线 SDK 证据覆盖。

### 活跃 worker 取消与晚收尾一致性

在既有预算耗尽场景之外，新增父级主动取消矩阵：模型流中途 abort、工具执行中 abort，以及最终报告输出扫描期间 abort。前两类场景验证取消信号确实到达 worker 模型/工具，run 保存为 interrupted、worktree 保留、同一 agent id 可在新调用中恢复，主目录用户改动保持不变。

- Agent 原先在模型 `end_turn` 后立即发送 `done` 和 `SubagentStop`，但输出扫描、worktree 收尾和 MCP 清理尚未完成。扫描期间预算耗尽时，调用结果是 incomplete/timedOut，最后进度却错误显示 `end_turn`。现在终态事件延迟到 run 持久化和资源收尾之后，并按最终状态发送 `budget_exhausted` / `aborted` / 模型终态。
- Task 原先在输出扫描前 dispose worker cancellation scope，同时提前发送 `done`。扫描器虽然 fail-open，但晚到的父级 abort 已无法传入扫描；若扫描返回，仍可能把结果和 run 误报为成功/completed。现在 scope 保持到外层收尾，扫描后再次核对取消状态；晚取消返回 `Sub-agent incomplete: aborted during output processing`、metadata `incomplete: true`、run `interrupted`，并在清理后发送 `done/aborted`。
- 可恢复 typed Agent/Task 即使是无修改的 report-only 运行，也保留原 worktree；只有不带 run 记录的临时 fork 会在成功时清理空 worktree。这样干净 worktree 的扫描期晚取消不会留下“interrupted 且宣称可 resume、实际目录已删除”的记录，完成后继续同一 agent id 也仍使用原隔离路径。
- 返回结果一旦提交，终态 reason 不再被后续异步 MCP close 期间的父级 abort 改写；结果、run 和进度保持一致。扫描提交前发生的取消仍按 interrupted 处理，Agent 在收尾取消时也优先报告 aborted，而不是含混的 `Agent incomplete: end_turn`。
- 回归包含 Agent 扫描期预算耗尽及 `SubagentStop` 原因、Task 扫描期父级取消、Agent 活跃模型流与活跃工具取消后恢复、Agent/Task 干净 worktree 晚取消后恢复，以及两者 MCP 异步关闭期间的终态稳定性。相关 18 项 worktree/resume 场景和 89 项委派/协议定向测试通过；扫描预算用例另断言分类器确已启动，避免在扫描前超时却产生假阳性。

这些用例证明协作式 AbortSignal 传播和生命周期状态一致，不代表可以强制终止忽略 signal 的任意 JavaScript 工具，也不构成操作系统沙箱或已脱离后代进程的清理保证。Team/Workflow 的统一墙钟预算与更多取消组合仍另行验收。

### 2026-11-23：Task 对齐 Agent 墙钟预算与进度

确定性反例先证明原 Task 不消费 `CCR_AGENT_INVOCATION_TIMEOUT_MS`：恢复同一 agent/worktree 后，worker 在第二个模型回合持续等待；配置 200ms 委派上限没有生效，只能由 2 秒测试保护器取消父级，最终返回 `aborted_streaming`。

- Task 复用 `delegationBudgetFromEnv` 与 `remainingInvocationBudget`，实际预算仍取单次委派上限和 query deadline 扣除整合预留后的较小值。预算计时只取消 worker-local `CancellationScope`，父 AbortSignal 不被触发。
- started、heartbeat、tool_use/tool_results 和 done 统一携带 agent id、resumed、elapsed、budgetMs、budgetExhausted 与 isolationEnforced。done 在 run 保存和 MCP 收尾后发送，并保留最终 budget_exhausted / aborted / 模型终态；进度观察回调异常被隔离。
- 预算耗尽返回 incomplete/timedOut、budgetMs 和原 worktree，run 保存 interrupted，工具批次中途也保存快照。零预算 resume 在 claim、worktree reopen 和新用户消息写入前早退，不改变已保存的消息或进度。
- 恢复预算后，同一 Task agent id 继续使用原 worktree并完成。扫描期预算耗尽同样不会返回成功；分类器实际启动有显式断言，父 signal 保持可用。
- 修复后 worktree/resume 场景 20/20；扩展到预算解析、Task 默认类型、协议、协作与委派策略的定向回归 125/125。

这些结果来自离线确定性 fixture 和真实 SDK 双 CLI 离线场景，不是新的真实 provider 成功率样本。Team/Workflow 仍不自动继承该预算。

### 2026-11-23：Team 成员级墙钟预算与恢复

原 Team 虽然为每个成员建立独立 `CancellationScope`，但不消费委派预算，只在模型 done 时发送缺少身份/预算元数据的进度。确定性反例中，200ms 配置没有停止目标成员，1 秒测试保护器最终取消父级并返回 `aborted_streaming`。

- Team 复用同一委派上限、query deadline、整合预留和 heartbeat 配置。计时器只取消目标成员的 scope；父 signal 与兄弟成员保持可用，兄弟回合正常 done。
- started、heartbeat、tool_use/tool_results 和最终 done 统一携带成员 id、resumed、elapsed/budget 与最终原因。done 不再由模型流直接提前发出，而是在成员状态、通知和 TeammateIdle 收尾后发送；观察者异常被隔离。
- 预算耗尽返回 timedOut/budgetExhausted/budgetMs，目标成员状态为 stopped，保存可恢复错误与既有对话；`send_message` 同步暴露 incomplete 和预算元数据。零预算调用不追加用户消息或进度，也不改变既有状态。
- 实际 `saveSessionRuntime` → reset → `restoreSessionRuntime` 后，目标 stopped、错误和消息仍保留，兄弟 done 不变；增加预算后可继续同一成员，用户历史保持 first → EXHAUST → FINISH 的顺序。
- Team 测试 23/23，纳入并发、快照、协议、取消与作业归属的定向回归 99/99。`team.test.ts` 已加入固定核心集。

该预算按成员 turn 计算，不是整个团队的共享总额；Team 仍不提供 Agent worktree 隔离。Workflow 预算与更多组合另行验收。本轮没有新增真实 provider 调用。

### 2026-11-23：Workflow 步骤级预算与未确认恢复

Workflow 原有 `timeoutMs` 只控制整个编排，所有 worker 共用 workflow scope。反例中步骤配置 200ms 仍无效，直到 1000ms 整体超时才结束，日志为 `workflow timed out after 1000ms`，无法区分单步骤失控。

- 每个实际 cache-miss worker 现在获得独立 `CancellationScope`，父级整体取消仍级联；步骤预算计时只取消该 worker，不中止父查询。record 和 Workflow 工具结果暴露 budgetExhausted/budgetMs，整体超时仍使用原有独立字段与日志。
- started、heartbeat、tool_use/tool_results 和 done 以稳定 stepPath 作为身份，携带 resumed、elapsed/budget 与最终原因。真实 worker 的工具事件经统一包装转发，不暴露 worker prompt；观察者异常不改变缓存或恢复结果。
- 已确认报告仍进入缓存。预算耗尽的步骤保留 unconfirmed，不能误写完成；默认恢复在任何 worker 执行前阻断，因此已确认和未知副作用都不重放。核对实际影响后，`retryUnconfirmed: true` 只重试未确认步骤，已确认步骤继续复用缓存。
- 零预算实际 worker 在派发和 unconfirmed 标记前早退，不调用模型、不产生进度，也不创建虚假的未确认快照；公共 Workflow 工具返回 incomplete/timedOut/budgetMs=0。
- Workflow 40/40 通过，包含上述完整失败→默认恢复阻断→显式恢复链路、pipeline 活跃/零预算传播及并发 Workflow 隔离。`workflow.test.ts` 已加入固定核心集。
- 独立复审额外发现并由反例关闭四个组合缺口：预算错误使用 `WorkflowWorkerBudgetError` 穿过 pipeline 的单项失败容忍，避免 unconfirmed 仍保留却报告 completed；worker finalizer 幂等且由外层 Workflow 统一清理，非 settle worker 也不会遗留 heartbeat；零预算不再错误记录需要副作用核对的 unconfirmed worker；finalizer 按每次 runWorkflow 隔离，完成 B 不会提前关闭 A 的预算或伪造 A 的 done。扩展定向回归 144/144。

该机制不能从未确认快照推断外部副作用是否已经完成，显式重试前仍需人工/调用方核对。测试为离线确定性证据，没有新增真实 provider 调用。

## 四、验证结果

| 验证项 | 结果 |
|---|---|
| 新增评估器负例/正例 | 8/8，含工具误触发、provider 反例、沉默/持续输出超时和首段 phase cap |
| 最终诊断与协作定向回归 | 预算/恢复/协议 45 项、真实 SDK 协作/生命周期 59 项通过；最终竞态/协作 11 项通过 |
| 连接错误、重试协议与评估报告定向回归 | 125/125；含真实本地 Anthropic socket 断连后第二次请求成功 |
| 活跃 worker 取消与晚收尾 | 18/18 worktree/resume 场景；合并委派、协作和协议定向回归 89/89；独立复审无遗留发现 |
| Task 墙钟预算与进度 | 加入 Task 后 worktree/resume 场景 20/20；扩展定向回归 125/125；独立复审无遗留发现 |
| Team 成员墙钟预算与恢复 | Team 23/23；扩展定向回归 99/99；独立复审相关 85/85，无遗留发现 |
| Workflow 步骤预算与恢复 | Workflow 40/40；扩展定向回归 144/144；覆盖 pipeline 传播、非 settle heartbeat 清理、零预算和并发运行隔离反例 |
| SDK 自有进程树 | 13/13，包括 TS/Python、前台/后台、取消、早退、输入失败和恢复 |
| `npm run test:core -- --maxWorkers=1` | 33 文件、464/464，347.33 秒 |
| `npm test -- --maxWorkers=1` | 260 文件、3,315 通过、1 跳过，905.98 秒 |
| `npm run typecheck` | 通过，0 错误 |
| `npm run check` | 通过，0 错误；762 条警告按当前配置保留 |
| `npm run docs:sync -- --check` | 版本、源码、测试文件、命令和工具计数全部同步 |
| `npm run build` / `npm run smoke` | 构建通过；CLI、版本、帮助、无 key 失败路径、命令表和真实会话保存冒烟通过 |
| `npm run smoke:package` | 通过；发布包 647 文件，解包 8.10 MiB，归档 1.82 MiB |
| 真实 provider | 连接分类与审计修复后 v4 为 2/2，两轮恢复/整合/重放通过；本轮无实际 provider 重试，两轮主动传 isolation，自动漏参隔离由确定性与真实 SDK 离线场景覆盖。其后的活跃 worker 晚取消修复使用离线确定性回归，未再次调用真实 provider |

## 五、受影响文件

**新增**

- `src/delegation-budget.ts`（query deadline、Agent 调用上限、整合预留和心跳配置）
- `src/model-error-diagnostics.ts`（脱敏连接错误链与 transient 分类）
- `examples/interrupted-catalog-suite.json`
- `examples/eval-fixtures/interrupted-catalog/verify.mjs`
- `examples/eval-fixtures/interrupted-catalog/workspace/`（TypeScript 源码、构建/测试驱动、协作 stage、独立语义检查、agent 定义、README 和用户笔记）
- `docs/更新日志/20261122-interrupted-catalog-collaboration.md`

**修改**

- `scripts/evaluation.mjs`（工具/命令限定的受控中断、每段超时/部分输出/进程诊断和版本 8 元数据）
- `src/sdk.ts`（部分消息开关、读取帧与进程生命周期诊断）
- `src/headless.ts`（模型尝试、连接重试、子代理进度及进程诊断）
- `src/error-recovery.ts`（APIConnectionError/通用连接错误进入统一 transient 重试）
- `src/agent-loop.ts`（重试通知携带脱敏错误链）
- `src/types.ts`（子代理 started/heartbeat、身份、预算与隔离策略元数据）
- `src/subagent-store.ts`（持久化 isolationEnforced 恢复身份）
- `src/tools/extended/agent.ts`（worker scope、调用预算、进度、批次快照和可恢复超时）
- `src/__tests__/evaluation.test.ts`（8 项评估器回归，含分阶段预算、沉默/持续输出超时）
- `src/__tests__/sdk.test.ts`（部分消息、真实 PID/close/cleanup 与回调隔离）
- `src/__tests__/headless-protocol.test.ts`（诊断帧默认关闭、显式开启及连接重试帧）
- `src/__tests__/agent-loop.test.ts`（真实 Anthropic socket 断连→统一重试→SSE 成功）
- `src/__tests__/error-recovery.test.ts`（错误链分类、脱敏、预算耗尽和重试通知）
- `src/__tests__/collaboration-evaluation.test.ts`（真实 SDK/双 CLI 离线组合场景、进度与已拒绝 REPL）
- `src/__tests__/subagent-worktree-resume.test.ts`（恢复后预算耗尽、输出扫描竞态、观察者隔离与再恢复）
- `src/__tests__/sdk-process-tree.test.ts`（启动诊断及有界等待窗口）
- `docs/core-evaluation.md`、`docs/CHANGELOG.md`、`docs/20261111-core-engine-plan.md`、`docs/项目总览.md`、`docs/深度使用指南.md`、`docs/更新日志/README.md`

**删除**：无。

## 六、边界与下一步

1. 使用独立 fixture，不给既有 `repository-tasks` 添加文件，避免改变其输入指纹和历史报告可比性。
2. 本轮在 worker 已完成、草案结果已保存后中断；没有声称覆盖“worker 仍在运行时取消并回收其所有后代”。
3. 离线模拟证明运行时组合路径和验收器有效；真实 `k3` 的 v3 两轮测量已证明一条完整成功路径，同时暴露一轮高耗时委派后的恢复超时。需要扩大样本并分析超时，不能把 1/2 当成稳定能力水平。
4. 保留第三方 provider 和项目自有 `.claude` agent / settings / worktree 约定，没有引入官方账号或配置依赖。
5. 当前 WSL 没有已安装发行版，本轮未补 Linux 进程组实测；该缺口不能被 Windows 结果替代。
