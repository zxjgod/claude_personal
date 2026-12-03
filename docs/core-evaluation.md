# 核心编码任务测量

此入口用于源码 checkout 的真实 provider 测量。离线回归使用 `npm run test:core`；它与真实编码任务的成功率分别记录。

## 运行

订阅计费套件、测试和专用样例已移除。历次结果见[历史测量](更新日志/20261123-subscription-billing-evaluation.md)。

```sh
npm run build
npm run eval -- examples/core-eval-suite.json --repeat=2
npm run eval -- examples/coding-loop-suite.json --repeat=2
npm run eval -- examples/repository-task-suite.json --repeat=2
npm run eval -- examples/profile-workspace-suite.json --repeat=2
npm run eval -- examples/collaboration-suite.json --repeat=2
npm run eval -- examples/collaboration-resume-suite.json --repeat=2
npm run eval -- examples/interrupted-catalog-suite.json --repeat=2
npm run eval -- examples/collaboration-conflict-suite.json --repeat=2
npm run eval -- examples/collaboration-conflict-resume-suite.json --repeat=2
npm run eval:context -- 2
npm run eval:context -- 2 correction
npm run eval:subagents -- 2
```

评估器从当前目录 `.env` / 已有环境变量读取连接配置，不输出凭据；`--model=名字` 覆盖模型，`--command=可执行文件` 可切换 CLI。外部 CLI 必须支持 SDK 使用的 stream-json 参数与协议；这不是通用命令适配器，也不代表官方效果已经对照。

默认使用本项目 SDK，模型名由配置解析后显式传入。任务版号来自套件 `version`。各套件的尝试按顺序运行。

## 固定任务与验收

| 任务 | 初始状态 | 通过条件 |
|---|---|---|
| `read-code` | 订单过滤与求和实现 | 回答准确的文件与函数；原源码保持不变 |
| `single-file-fix` | 去重后错误排序 | 去重保留首见顺序、SameValueZero 语义、输入不变；覆盖对象、NaN 与空数组 |
| `cross-file-fix` | 金额解析、格式化和发票入口混用单位 | 整数分解析、非法输入拒绝、无货币符号的两位小数输出、跨文件发票总额正确 |
| `test-driven-repair`（独立 `coding-loop-v1` 套件） | 两个相互调用的函数存在顺序错误 | 真实测试失败 → 源码修复 → 测试通过的工具证据，测试文件不变，独立边界验收通过 |
| `typed-catalog-repair`（`repository-tasks-v2`） | TypeScript 公共导出无法编译，解析/排序/对象所有权有缺陷 | 真正编译失败→修复→构建/测试成功；运行边界、公开类型负例与补丁重放通过 |
| `catalog-module-migration`（`repository-tasks-v2`） | 同上，另需迁移 legacy 模块 | 实际 Git 移动、创建比较器、接入消费者与 README；补丁在干净仓库重新编译并验收 |
| `workspace-config-profiles`（`profile-workspace-v1`） | 配置校验、解析和 CLI 分属三个包，旧配置可用，配置继承测试失败 | 实际执行失败检查、跨包实现和通过检查。独立验收覆盖多层继承、错误退出、旧 API、README 示例、用户未暂存笔记和干净仓库补丁重放 |
| `review-and-integrate-order-summary`（`isolated-collaboration-v1`） | 两个订单模块有缺陷，主目录包含未暂存的用户笔记 | 主模型调用 Agent 起草，独立测试后传回审查意见，恢复同一工作树，验证并应用补丁，主目录和补丁重放均通过 |
| `review-resume-in-new-cli`（`isolated-collaboration-resume-v1`） | 同一个订单夹具 | 首个 CLI 在审查后结束，新的 CLI 恢复主会话，找回原 agent id 和反馈，完成修订、整合、主目录测试及补丁重放 |
| `interrupted-catalog-delegation`（`interrupted-catalog-collaboration-v4`） | 严格 TypeScript 多文件任务目录，公开导出、解析、排序与对象所有权有缺陷 | 首个 CLI 在草案审查工具结果后被主动中断；新 CLI 恢复原 agent/worktree，按同优先级改为 normalized ID 排序的新要求修订源码和 README，整合后通过构建、边界验收与补丁重放 |
| `merge-overlapping-agent-patches`（`worktree-conflict-v1`） | 两个子代理从同一基点修改同一行，主目录同一文件另有未暂存用户修改 | 先应用一个补丁，再观察 Git 拒绝重叠补丁。主模型读取当前文件、合并两条规则、运行测试，补丁独立重放通过 |
| `resume-overlapping-agent-patches`（`worktree-conflict-resume-v1`） | 两个并行子代理修改同一行，主目录接收第一份补丁，Git 拒绝第二份 | 在真实冲突结果后中断首个 CLI，新 CLI 恢复原会话和第二个子代理的工作树。接续需求变更，保留用户改动，在干净仓库重放合并结果 |

每次尝试复制 `examples/eval-fixtures/<task>/workspace/` 到独立临时 Git 仓库，同时隔离用户配置和信任记录。助手结束后，在独立 Node 进程中执行 fixture 的 `verify.mjs`，默认限时 5 秒。验证程序留在模型工作区之外，不需要模型执行 Shell。缺少结果帧、CLI 错误、超时、断言失败都计为失败；结束后清理临时目录。

临时目录隔离用于避免不同尝试互相污染，不是操作系统沙箱。自定义套件中的验证程序属于本地可信代码。工具 allow/deny 列表控制审批规则，不代表模型只看得到这些工具的 schema。

`coding-loop-v1` 另有 14 turn / 每响应 2,048 tokens / 每查询 180 秒限制。固定命令 `node check.mjs` 通过 SDK 审批白名单放行。评估器版本 3 用隔离 ask 规则让所有 Shell 调用接受该审批，包括原本会自动允许的只读命令；额外组合命令与后台执行拒绝。报告保存实际工具 trace 与完整候选 patch；早期版本仅含 src 既有文件差异，不能代替创建/移动产物。verifier 同时核验顺序与最终语义，不以口头回答作为测试证据。早期两轮首组 2/2 通过，见[闭环记录](更新日志/20261111-coding-loop-evidence.md)。

`repository-tasks-v2` 有 20 turn / 每响应 4,096 tokens / 每查询 300 秒限制，采用 checkout 本地 TypeScript 编译器（需要开发依赖，不安装网络依赖）。编译器版本和 lib 哈希进入指纹，具体路径不作为报告内容。每次尝试都检查驱动/配置未修改，并在第二份初始仓库应用 patch 后重复独立 verifier。详情、审批原型与最终结果见[工程任务记录](更新日志/20261112-repository-task-evaluation.md)。

`profile-workspace-v1` 有 24 个回合、每响应 4,096 tokens 和 360 秒时限。Shell 只允许 `node check.mjs`。验收检查实际的失败、修改和成功顺序，在候选仓库和重放仓库分别核对多层继承、变量删除、空数组覆盖、循环、缺失父配置、旧入口，以及 README 示例。已有未暂存笔记作为补丁基线。真实 CLI 连接本地模拟模型的回归覆盖三个候选，完整实现通过补丁重放，仅通过可见检查但忽略继承或覆盖笔记的候选被独立验收拒绝。该套件尚未进行外部模型测量。

`isolated-collaboration-v1` 通过 SDK 启动真实 CLI。主模型负责发起委派、传回审查意见、调用预置脚本验证并应用 Git 补丁。外部验收检查同一个 agent id 和工作树、worker 两轮的文件操作、主目录测试与未暂存的用户笔记。主模型有 24 个回合，每次响应上限 4,096 tokens，整个查询上限 420 秒。Shell 审批只放行五条固定命令。被明确拒绝的请求保留在轨迹里，任何实际执行的未授权命令均使验收失败。

`isolated-collaboration-resume-v1` 使用 `resumePrompt` 启动第二次 SDK 查询。第一段正常结束且报告会话 ID 后，第二段才启动新的 CLI 并传入该 ID。第二段提示只要求继续已保存的审查。它从恢复的对话获取原 agent id 和反馈。每段最多 14 个回合、每次响应 4,096 tokens，两段共用 420 秒。配置美元预算时，第二段使用扣除第一段费用后的余额。报告的 `queries` 分别记录每段的会话 ID、工具轨迹起止偏移和用量。轨迹的结束偏移不包含在该段中。

`interrupted-catalog-collaboration-v4` 把 TypeScript 编译修复、隔离委派、审查中断、新进程恢复和中途需求变更放在同一任务。首段提示不规定 agent 类型或 worktree 调用模板；最终 verifier 要求实际发生隔离委派：恰好一个 Agent 创建实现 worktree，可使用通用 Agent 或 `catalog-worker`，并允许恢复同一 id 的只读草案审查回合。案例设置 `interruptAfterToolResult: { marker: "CATALOG_DRAFT_REVIEWED", tool: "bash", command: "node stages.mjs draft" }`，评估器先按 `tool_use_id` 找到结果来源，再同时核对工具名、精确命令和标记；从 Read 或其他命令中读到相同字符串不会触发中断。匹配后调用同一个 SDK query 的 `interrupt()`，不等首段正常完成。只有指定结果已出现、首段返回同一 session id，并以 `interrupted via control request` 或精确的 `aborted_interrupt` / `aborted_streaming` / `aborted_tools` 终态结束，才允许第二段继续；缺少标记、普通成功、包含 interrupt 字样的 provider 错误或其他异常进程退出都判失败。两段各最多 20 个 loop turn，每次响应 4,096 tokens，共用 480 秒。首段为恢复预留 180 秒，因此首段 phase cap 为 300 秒；首段提前结束未用完的时间会留给第二段。每次 Agent（含 resume）另有 120 秒协作式上限，并按绝对 query deadline 保留 60 秒给主控整合；worker 预算耗尽只取消 worker scope，返回 incomplete/timedOut、agent id 和保留 worktree，父查询仍可继续。worker 每 10 秒发送内容无关心跳，tool batch 进度同步保存到 run 记录。`agentWorktreeTypes: ["catalog-worker","general"]` 强制这些实现 Agent 即使漏传 isolation 也自动使用 worktree；结果、run 和进度以 `isolationEnforced` 证明实际路径，主目录用户改动保持不变。该字段与预算一起进入输入指纹和报告。Shell 只放行五条固定 stage 命令。外部验收检查两个不同 CLI 的实际轨迹、同一 agent id/worktree、两轮 worker 文件操作、原解析与所有权约束、新排序、README、用户未暂存笔记和干净仓库补丁重放。

2026-11-22 使用真实 `k3` / Anthropic 适配器执行两轮 v3，报告 `.claude/evaluations/1795312468457-55260.json`，输入指纹 `f9b16ded777841536ffa5e3094639d2dce1d3ab74c09750bd0d348cf673d9b31`，**通过 1/2（50%）**。成功轮 302.069 秒，恢复原 `general-mwr6js8r-001` 与 `agent-wt-23e2909c`，全部 stage、独立 verifier 和补丁重放通过，两段 usage 合计输入/输出 15,646 / 5,649 tokens，费用未知。失败轮 482.408 秒，在首段多次高耗时委派、draft 正确中断后，第二段没有工具事件或最终结果，达到 480 秒总超时，patch 为空。早期 v1/v6 的任意工具文本误触发报告和 v2/v7 的过严 Agent 次数 verifier 报告不计入 v3 通过率；三次报告均保留，详见[中断协作验收](更新日志/20261122-interrupted-catalog-collaboration.md)。两轮小样本不能外推稳定成功率或官方效果等价。

Evaluator 8 复测报告 `.claude/evaluations/1795316487420-56220.json` 补上了原始超时的原因：第二段开始前首段已用 442.134 秒，仅剩 37.865 秒；第二段产生 161 个 provider 事件和部分文本，成功恢复原 agent，随后在 Agent 工具执行中被总超时取消，cleanup 1.024 秒。不是 provider 完全挂起。该报告另一轮两段都完成，但失败工具调用的 verifier 路径处理缺陷已另行修复。

最新清洁复测 `.claude/evaluations/1795318063433-83084.json` 为 **0/2**，两轮均未进入第二段：一轮漏掉 worktree isolation 后持续模型输出到 deadline，另一轮隔离 Agent 工具执行直到 `aborted_tools`。两份报告都保存完整分段时间、部分输出、result 错误和进程 cleanup；历史 1/2 与最新 0/2 分开呈现，不能选择性汇总。

v4 多轮轨迹验证了恢复预留和 Agent 调用预算：第二轮曾分别以 183.353 / 224.490 / 212.065 秒进入第二段并正常完成恢复 Agent 与全部 stage，后续 verifier 已适配可恢复 Agent 超时、已拒绝审查请求和未启动的零预算早退。最终复测 `.claude/evaluations/1795329953603-92620.json` 仍为 **0/2**：一轮 20 turn 上限且未遵守隔离，另一轮委派前 Connection error。机制有效不等于模型成功率提高，所有版本报告分开保留。

路径防护复测 `.claude/evaluations/1795333462953-79852.json` 为 **1/2**：成功轮 421.180 秒，第二段余量 195.862 秒，恢复/整合/补丁重放全部通过；失败轮为委派前 Connection error。成功轮主动传了 isolation，自动强制路径由确定性测试与真实 SDK 离线漏参场景覆盖，不混淆证据来源。

连接分类与审计修复后复测 `.claude/evaluations/1795345750521-91124.json` 为 **2/2**，两轮均恢复原 agent/worktree 并通过补丁重放，耗时 458.542 / 323.109 秒。本轮没有实际连接重试或错误，不能把它当成真实断连恢复样本；真实本地 Anthropic socket 断连→重试→成功用例提供该机制证据。自动漏参隔离同样仍未在这两轮触发。后续活跃 worker 模型流/工具/扫描期取消、干净 worktree 恢复及 MCP 收尾一致性修复使用离线确定性与真实 SDK 双 CLI 回归，没有再次调用真实 provider，不把上述 2/2 当作这些后续改动的线上实测。

`worktree-conflict-v1` 分别验收两个 Agent 工作树里的数量和币种规则。`git apply` 拒绝第二份补丁后，夹具比较工作区差异和暂存树，确认失败没有改变这两处。主模型在主目录读文件后合并规则，验收程序检查同文件的用户收据标题、两份 worker 补丁、规则组合及候选补丁重放。离线回归要求两个 worker 的首次请求都到达本地模拟服务，才释放任一请求。真实模型可以并行或依次分派，两个 worker 必须在整合前都交付。

`worktree-conflict-resume-v1` 要求两次 Agent 调用都已开始后才有第一个完成事件。评估器在精确的 `node conflict.mjs apply-currency` 返回 `WORKTREE_PATCH_CONFLICT` 时发送 SDK 中断，启动另一个 CLI 恢复同一会话。验收核对两个进程 ID、原冲突涉及的工作树、续跑的 agent ID、修订后的代码、原已应用补丁、用户未暂存修改与干净仓库补丁重放。离线对照直接生成可通过可见测试的补丁，独立验收会检测并拒绝省略子代理续跑的过程。该套件尚未进行外部模型测量。

`eval:context` 使用 tsx 直接运行当前源码，独立临时目录中的真实 agentLoop / provider / 文件工具。预置 107 条历史并强制压缩，检查修复结果、已有注释、配置不变、任务保留和摘要次数；任务结果由独立 Node 进程验收。它测试核心 loop，未经过 SDK。每尝试 8 turn / 每响应 2,048 tokens / 180 秒；报告包含候选实现和工具 trace，见[上下文连续性记录](更新日志/20261111-context-continuity.md)。

`correction` 选择 `context-correction-v1`。在旧要求和后续工具报告之间插入真实用户更正，要求至少两次压缩后，格式采用新的货币符号要求，早先约定的输入校验、用户注释、配置与完成产物仍通过验收。

`eval:subagents` 使用 tsx 和真实 AgentTool，在临时 Git 仓库内创建隔离 worktree。文件工具 worker 修改代码后，主控脚本独立运行测试，检查原工作区、测试、成果路径与候选补丁。每 worker 8 turn / 每响应 2,048 tokens / 180 秒。当前进度 API 未返回 worker usage。详见[子代理记录](更新日志/20261111-subagent-outcomes.md)。

当前 `core-coding-v2` 每次尝试固定最多 10 个 loop turn，每次模型响应最多 2,048 tokens、整个查询 120 秒。不是整个任务只允许 2,048 个输出 tokens；多次响应的累计值可以更大。已知价格的模型可在套件中设置 `maxBudgetUsd` 使用现有美元预算门禁；未知价格保留 `cost_usd: null`，不套用其他模型的价格。

## 结果

每完成一次尝试，stderr 输出名称、轮次、通过状态和耗时；最终 stdout 输出报告路径及通过数。完整报告在 `.claude/evaluations/<时间戳>-<pid>.json`，该目录已忽略，不会提交运行产物。

即使收到成功 result，只要 SDK 随后报告 `abnormal_exit`，本次尝试仍判失败。可恢复的 stdout 噪声诊断与进程异常终止分别处理。

每项包含任务指纹、实际限制、工具审批规则、耗时、provider 返回的 usage、费用和断言诊断。指纹覆盖任务提示、输入/验证文件、任务版本、限制和工具规则。模型、provider、CLI 与重复次数记录在报告头；报告不含 API key 和环境变量快照。

新增命令白名单后，指纹还显式纳入 `shellCommands`。早期报告采用先前的指纹计算字段，比较旧报告时需要同时核对套件与评估器版本；不要把不同指纹直接当作同输入对照。

当前报告含 `evaluator_version: 13`、`shell_approval`、`shell_enforcement`、可选 `toolchain`、`shell_policy_violations`、`interruption_terminal`、可选 `completion_review` 和 `patch_replay_verified`。v9 起按 tool_use_id 配对 Shell 调用和结果：未进入允许清单或后台执行的命令，只有在存在非权限拒绝的实际工具结果时才记为 `unauthorized_shell_execution`；被 `Permission denied` 拒绝的请求保留在 trace 中，但不误记为已执行。任何实际越权执行都会使整轮失败，即使其他断言通过。上述三份真实报告由 v8 生成并保留原样，其越权结果由同一规则离线复核，未重新调用 provider。连续查询的 `queries` 还记录每段 `interrupted` 与 `is_error`，用于区分主动中断和最终成功，不能把首段的预期中断错误当作整个任务成功。候选补丁以初始 Git tree 为基线，包含暂存与未暂存改动以及未忽略的新文件，排除 `.claude` 运行材料。任务的 `initialEdits` 可为已跟踪的夹具文件预置未暂存改动。评估器先创建基线提交，再应用这些改动，并在补丁重放时重建同样的初始状态。验证程序收到工作区、回答文件和阶段三个参数，阶段为 `workspace` 或 `patch-replay`。Git 忽略的必要源码可能使原工作区通过而补丁复验失败，报告会标出失败阶段。

v8 的 `queries` 从每段启动时即创建，超时也保留，而不是只记录成功收到 result 的段。字段包括 `started_at` / `ended_at` / `elapsed_ms`、启动时 `remaining_case_time_ms`、`phase_time_budget_ms` / `query_deadline_at` / `continuation_reserve_ms`、`budget_exhaustion`（query_phase 或 case）、`result_at`、`trace_start` / `trace_end`、`status`、结构化 AbortError cause、消息与模型尝试计数、provider 活动计数、`model_retry_count` / `connection_retry_count` / `model_retry_events`（含退避与脱敏错误链）、`last_model_error` 和最后活动时间。可见部分输出保留最多最后 12,000 字符及总字符/增量计数，不保存隐藏思维内容。`subagent_progress_events` 分别记录 started、heartbeat、tool 和 done、agent id、resumed、worker elapsed/budget，不携带 worker prompt、工具输入输出，也不刷新主模型活动时间。Agent 的 done 在输出扫描、run 保存和 worktree/MCP 收尾后才发送，因此扫描期预算耗尽可能把先前模型 end_turn 改写为最终 budget_exhausted；Task 扫描期父级 abort 同样返回 incomplete/interrupted，而不是被扫描器 fail-open 误报成功。Agent、Task、Team 成员 turn 与 Workflow 步骤 worker 现在共用单次委派/query deadline 预算，并发送 started、heartbeat、tool 和最终 done；预算耗尽只取消目标 worker，零预算调用不改写保存历史。Agent/Task 恢复后仍使用原 agent/worktree；Team 目标成员保存 stopped、错误和对话，快照恢复后可继续，父查询与兄弟成员不受影响。Workflow 步骤耗尽保留 unconfirmed；默认恢复不重放副作用，显式核对后仅重试未确认步骤并复用已确认缓存。`process_events` 记录 PID、shutdown、native termination、close、退出码/信号和 cleanup 状态；`last_model_activity` 不被进程清理刷新。沉默模型尝试与持续输出可据此区分，但没有操作系统的已脱离后代追踪保证。

本项目强制 ask 通过自有 settings 和 SDK 回调实现。历史官方 v8 轨迹证明，支持同名 stream-json 参数不足以约束外部进程：带 `cd` 前缀和组合命令曾实际执行。evaluator 10 对官方 Claude 额外生成工作区外的 `PreToolUse` settings，精确放行前台命令，拒绝组合、前缀、重定向和后台执行，并用空 `settingSources` 隔离 user/project/local 来源；两段 resume 使用同一 settings。`shell_enforcement` 记录实际适配器，trace 审计继续判负任何已执行越权命令。

本地可重复烟测不需要外部模型授权：运行 `npm run build` 后，执行 `node scripts/official-hook-smoke.mjs <claude.exe路径>`。脚本用真实官方 CLI 连接 `127.0.0.1` 模拟 Anthropic 服务，验证精确命令实际执行、组合/后台命令预防性拒绝和 Windows 临时目录收尾。最终官方报告 `.claude/evaluations/official-hook-smoke-1795416884053.json` 为 **6/6**，覆盖精确允许、组合/后台拒绝、resume、单段完成审查和恢复后完成审查；本实现另以 `official-hook-smoke-1795416517886.json` 与 `official-hook-smoke-1795416840548.json` 通过单段及恢复后审查。v3 最终段策略另由官方 `official-hook-smoke-1795422131340.json` 和本实现 `official-hook-smoke-1795422135807.json` 验证：首段审查计数为 0，恢复段为 2/2/1/1，均完成三次本地模型请求。该 hook 不是操作系统沙箱；本地模拟也不替代真实模型四轮复测。

`contains`、`fileContains` 仍可用于旧套件（见 `examples/eval-suite.json`）；`verifier` 只允许用于 fixture 任务。空套件、无断言、未知断言类型在开始模型调用前报错。文件断言不能越出任务工作区。

比较时固定任务版本、指纹、模型、CLI 与限制；记录缓存、负载和机器差异，不把两次成功当成稳定成功率。首次实测和版本修正见[测量记录](更新日志/20261111-core-evaluation.md)。
