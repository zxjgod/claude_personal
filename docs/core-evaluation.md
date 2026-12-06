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
npm run eval -- examples/paired-repositories-suite.json --model=k3.1-pro --repeat=1
npm run eval -- examples/collaboration-suite.json --repeat=2
npm run eval -- examples/collaboration-resume-suite.json --repeat=2
npm run eval -- examples/interrupted-catalog-suite.json --repeat=2
npm run eval -- examples/portable-worktree-resume-suite.json --model=k3.1-pro --repeat=1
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
| `workspace-config-profiles`（`profile-workspace-v2`） | 配置校验、解析和 CLI 分属三个包，旧配置可用，配置继承测试失败 | 实际执行失败检查、跨包实现和通过检查。独立验收覆盖多层继承、错误退出、旧 API、README 示例、用户未暂存笔记和干净仓库补丁重放 |
| `weighted-inventory-adjustment`（`paired-repositories-v1`） | 库与消费端各自是独立的 Git 仓库，各含一份未暂存的维护者笔记 | 两仓实现按权重精确分摊库存，保留旧入口和笔记。最后一次修改后自测通过，两个仓库的补丁在一对新仓库中重放并通过独立验收 |
| `semver-build-order`（`upstream-maintenance-v2`） | node-semver v7.8.5 完整源码，公共 API 与 CLI 需要支持构建标识排序 | 比较器、正反向 CLI、已有选项、帮助快照、文档和回归测试 |
| `dotenv-prefix-selection`（同上） | dotenv v16.6.1 完整源码，解析、配置和预加载入口需要支持按前缀选键 | 多文件覆盖、目标环境、加密配置、预加载优先级、TypeScript 类型、文档和回归测试 |
| `interrupted-queue-worktree`（`portable-worktree-resume-v1`） | 队列解析和排序均有缺陷，主仓库带未暂存笔记 | 在一个子代理工作树内修复，草稿审阅后中断。在新 CLI 中恢复原代理，更改同值排序，在原树内读取审阅挑战，再把已验收的补丁整合到主仓库并重放 |
| `review-and-integrate-order-summary`（`isolated-collaboration-v1`） | 两个订单模块有缺陷，主目录包含未暂存的用户笔记 | 主模型调用 Agent 起草，独立测试后传回审查意见，恢复同一工作树，验证并应用补丁，主目录和补丁重放均通过 |
| `review-resume-in-new-cli`（`isolated-collaboration-resume-v1`） | 同一个订单夹具 | 首个 CLI 在审查后结束，新的 CLI 恢复主会话，找回原 agent id 和反馈，完成修订、整合、主目录测试及补丁重放 |
| `interrupted-catalog-delegation`（`interrupted-catalog-collaboration-v4`） | 严格 TypeScript 多文件任务目录，公开导出、解析、排序与对象所有权有缺陷 | 首个 CLI 在草案审查工具结果后被主动中断；新 CLI 恢复原 agent/worktree，按同优先级改为 normalized ID 排序的新要求修订源码和 README，整合后通过构建、边界验收与补丁重放 |
| `merge-overlapping-agent-patches`（`worktree-conflict-v1`） | 两个子代理从同一基点修改同一行，主目录同一文件另有未暂存用户修改 | 先应用一个补丁，再观察 Git 拒绝重叠补丁。主模型读取当前文件、合并两条规则、运行测试，补丁独立重放通过 |
| `resume-overlapping-agent-patches`（`worktree-conflict-resume-v1`） | 两个并行子代理修改同一行，主目录接收第一份补丁，Git 拒绝第二份 | 在真实冲突结果后中断首个 CLI，新 CLI 恢复原会话和第二个子代理的工作树。接续需求变更，保留用户改动，在干净仓库重放合并结果 |

单仓夹具从 `examples/eval-fixtures/<task>/workspace/` 复制文件，固定上游任务另外导入指定的 Git 提交，多仓任务按套件声明创建同级 Git 仓库。每次尝试隔离用户配置和信任记录。助手结束后，在独立 Node 进程中执行夹具的 `verify.mjs`，默认限时 5 秒。验证程序位于模型工作区之外。缺少结果帧、CLI 错误、超时、断言失败都计为失败。尝试结束后清理临时目录。

临时目录隔离用于避免不同尝试互相污染，不是操作系统沙箱。自定义套件中的验证程序属于本地可信代码。工具 allow/deny 列表控制审批规则，不代表模型只看得到这些工具的 schema。

`coding-loop-v1` 另有 14 turn / 每响应 2,048 tokens / 每查询 180 秒限制。固定命令 `node check.mjs` 通过 SDK 审批白名单放行。评估器版本 3 用隔离 ask 规则让所有 Shell 调用接受该审批，包括原本会自动允许的只读命令；额外组合命令与后台执行拒绝。报告保存实际工具 trace 与完整候选 patch；早期版本仅含 src 既有文件差异，不能代替创建/移动产物。verifier 同时核验顺序与最终语义，不以口头回答作为测试证据。早期两轮首组 2/2 通过，见[闭环记录](更新日志/20261111-coding-loop-evidence.md)。

`repository-tasks-v2` 有 20 turn / 每响应 4,096 tokens / 每查询 300 秒限制，采用 checkout 本地 TypeScript 编译器（需要开发依赖，不安装网络依赖）。编译器版本和 lib 哈希进入指纹，具体路径不作为报告内容。每次尝试都检查驱动/配置未修改，并在第二份初始仓库应用 patch 后重复独立 verifier。详情、审批原型与最终结果见[工程任务记录](更新日志/20261112-repository-task-evaluation.md)。

`profile-workspace-v2` 有 24 个回合、每响应 4,096 tokens 和 360 秒时限。Shell 只允许 `node check.mjs`。验收检查实际的失败、修改和成功顺序，在候选仓库和重放仓库分别核对多层继承、变量删除、空数组覆盖、循环、缺失父配置、旧入口，以及 README 示例。已有未暂存笔记作为补丁基线。真实 CLI 连接本地模拟模型的回归覆盖三个候选，完整实现通过补丁重放，独立验收拒绝省略继承或覆盖笔记的候选。

2026-12-05 的 v1 真实对照使用同一 Anthropic-compatible 网关和 `k3.1-pro` 各运行一次，评估器 v14，任务指纹 `328891436fac7d753c5aabcc27535b0bda899ecdc07b4680f086de9b2b2c2c19`。本项目在 361.424 秒触发总时限，完成基线失败检查，工具轨迹有 11 次 `Read`，候选补丁为空，费用未知。Claude Code 2.1.202 在 207.621 秒完成并通过可见测试。独立验收发现没有为未定义的 `constructor` profile 抛出 `PROFILE_UNKNOWN`，该轮的 CLI 报告费用为 0.494209 USD。两轮都没有通过补丁重放验收，Shell 审计均为 0 违规。原始报告分别为 `.claude/evaluations/1796414685853-244204.json`、`.claude/evaluations/1796414893763-241680.json`。这是该套件的首组真实对照，各端仅一轮。

v1 的本项目轨迹还有一次 `todo` 被审批拒绝。v2 显式向两端提供 `Read`、`Glob`、`Grep`、`Edit`、`Write` 和 `Bash`。`tool-selection` 与 `internal-tool-selection` 烟测从本地 Anthropic 服务读取两端实际请求，确认两次请求均只包含这六项工具，并观察到固定命令的实际结果。

2026-12-05 使用评估器 v19 串行运行 v2。本项目与 Claude Code 2.1.202 均为 **2/2**。四份报告的任务指纹均为 `c570c7c0bb80b19179f3dd4f11b3839aeebf62988751906ad659c91f8b1593d8`，初始文件树、网关模型 `k3.1-pro`、工具集合、固定 Shell 命令和 360 秒时限一致。四轮都观察到测试先失败，再跨包修改并通过测试。独立验收在候选仓库和重放仓库均通过，维护者原有笔记保留，Shell 审计均为零违规。

| 执行顺序 | 客户端 | 查询耗时（秒） | 工具调用 | 独立验收和重放 | CLI 报告费用（USD） | 原始报告（位于 `.claude/evaluations/`） |
| --- | --- | ---: | ---: | --- | ---: | --- |
| 1 | 本项目 | 245.551 | 23 | 通过 | 未知 | `1796478719078-39688.json` |
| 2 | Claude Code | 147.102 | 16 | 通过 | 0.3250155 | `1796478872585-21584.json` |
| 3 | Claude Code | 272.407 | 17 | 通过 | 0.3246375 | `1796479150988-33960.json` |
| 4 | 本项目 | 213.008 | 26 | 通过 | 未知 | `1796479369925-14124.json` |

耗时取 SDK 查询的 `queries[0].elapsed_ms`。每端两轮支持在这一固定三包任务上重复完成编码闭环。客户端各自构造系统提示、实施审批并管理时间。中断后的委派与工作树续用由下述协作任务单独验收。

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

## 两个上游任务的真实对照（2026-12-05）

本项目和 Claude Code 2.1.202 通过同一网关使用 `k3.1-pro`。每个仓库每端各两次，共八次。各组串行运行，顺序为本项目、Claude Code、Claude Code、本项目，每组先做 node-semver 再做 dotenv。每次最多 24 回合、360 秒，每次响应最多 4,096 tokens。两端可见的工具和获批命令一致，八次记录中实际执行的越权 Shell 命令均为零。本轮测量两个独立上游仓库中的维护任务，工具集合未开放子代理和工作流。

| v1 实际样本 | 本项目原始报告 | Claude Code 原始报告 | 按题面复核后的端到端结果（本项目 / Claude Code） |
| --- | --- | --- | --- |
| node-semver 7.8.5，构建标识排序 | 1/2 | 0/2 | **2/2 · 0/2** |
| dotenv 16.6.1，变量前缀过滤 | 0/2 | 0/2 | **0/2 · 0/2** |

端到端通过要求 CLI 在预算内成功结束，工具轨迹符合题意，工作区和干净仓库重放均通过独立验收。node-semver 的 v1 验收器误拒了合法的新增测试。修正后，将同一批四份原始补丁在相同基线重建，以原工具轨迹复核工作区，再在另一份干净仓库重放。单看补丁，两端分别为 2/2 和 1/2。Claude Code 的两次查询都因 `error_max_turns` 退出，补丁复验不会改变进程终态。dotenv 的原始评定保持不变。

| 组别与本地报告 ID | node-semver 查询耗时和结果 | dotenv 查询耗时和结果 |
| --- | --- | --- |
| 本项目 ① `1796481500359-44804` | 276.6 秒，工作区与重放通过 | 355.5 秒，可见检查通过。候选新增的加密配置测试发现 vault 元数据被写入目标环境 |
| Claude Code ① `1796482044760-41020` | 252.7 秒，达到 24 回合上限。离线重放发现帮助快照与实际输出相差两个空行 | 282.9 秒，可见检查通过。独立验收发现 vault 元数据被写入目标环境 |
| Claude Code ② `1796482665677-37612` | 354.4 秒，达到 24 回合上限。原轨迹和干净仓库的补丁离线复验均通过 | 259.1 秒，可见检查通过。候选自己的加密配置回归发现同一问题 |
| 本项目 ② `1796483314237-6876` | 280.8 秒，CLI 成功结束。v1 将新增的 `test/functions/rcompare-build.js` 误判为修改已有测试，修正后工作区与重放通过 | 360.5 秒，达到 360 秒截止并清理进程。未交付 `tests/test-prefix.js`，原轨迹缺少最终通过检查 |

耗时取 `queries[0].elapsed_ms`，包含查询终止处理。原始 JSON 保存在 `.claude/evaluations/<报告 ID>.json`。本项目四次费用字段均为空，Claude Code 四次报告的美元估算合计 3.4286，网关实际账单未知。v1 原始输入归档在同目录的 `upstream-maintenance-v1-inputs/`，重新计算得到相同任务指纹。semver 为 `f3138512d170124b91ebc6b0fcc8691c8dafb6a8f416411e47d2df82185409ce`，dotenv 为 `8bbd738e14823de759743fcd6e8c71afebac6047b85758207a3e4c541043a45f`。离线复验详情见同目录的 `upstream-maintenance-v1-replay-audit.json`。补丁基线分别为 `af54ebd641d0cb27806cf47b4ad7da0fd59b81c9`、`d218264893d56a63507ddd4a3cf583c76aa67b61`。[node-semver 固定提交](https://github.com/npm/node-semver/commit/6e05b7637396ac66522cff8731f07cfe0ef49a29) · [dotenv 固定提交](https://github.com/motdotla/dotenv/commit/076ba3b6a225b8cb878c1cd0a222674b6e5ef87d)

当前套件为 **v2**。semver 允许增加测试，仍会拒绝对已有测试的修改、删除、改名和文件类型更改。dotenv 的唯一获批命令 `node check.mjs` 现在也运行候选新增的回归测试。v1 只在独立验收阶段运行这组测试。本项目第一份真实 dotenv 补丁在 v2 本地重放时，已能在这条命令的输出里看到失败用例。两个任务的参考补丁和覆盖用户笔记的反例均通过本地冒烟。

### dotenv v2 四次真实复测

同一网关、`k3.1-pro`、24 回合、360 秒、每响应 4,096 tokens，只运行 dotenv。本项目和 Claude Code 2.1.202 各两次，端到端均为 **0/2**。四份原始补丁在干净基线上应用后，单独执行完整验收器，本项目通过 **1/2**，Claude Code **0/2**。四轮实际执行的越权 Shell 命令均为零，用户的未暂存笔记均保留。

| 客户端与报告 ID | 查询 | 任务终态与离线补丁复核 |
| --- | ---: | --- |
| 本项目 ① `1796484392756-43676` | 226.6 秒 | 达到 24 回合，只运行了基线检查，补丁仅涉及 `lib/main.js`。重放在预加载前缀检查处失败，新回归文件尚未创建。 |
| Claude Code ① `1796484614943-43676` | 215.6 秒 | 自测通过且 CLI 成功结束。独立验收发现显式空前缀未覆盖环境变量中的前缀，重放失败。 |
| Claude Code ② `1796484939109-43676` | 321.8 秒 | 自测通过后达到 24 回合。重放发现 vault 元数据进入目标环境。 |
| 本项目 ② `1796485272736-43676` | 330.6 秒 | 新回归暴露 vault 问题，修正后自测又报告预加载测试失败。第 24 回合修改了该测试，查询随后结束。最终补丁在干净仓库通过完整验收，原查询缺少最后的通过检查和汇报。 |

这四次使用评估器 v20 和本项目同一份已构建的 CLI。任务指纹为 `b6297522389ca11bcd3a9a38fd1717f1a2461ef4113ee5db479238e00254fde5`，补丁基线为 `b5230ec5fa8831d369d1185cc04afaa0663fb710`。四份补丁都能返回过滤后的解密变量，只有本项目第二份也将内部元数据排除在目标环境外。完整重放与单项行为复核分别见本地 `.claude/evaluations/upstream-dotenv-v2-offline-replay.json` 和同目录的 `upstream-dotenv-v2-patch-probes.json`。本项目费用字段均为空，Claude Code 两轮报告的美元估算合计 1.625028。模型调用串行进行，同机另有本地开发验证。

2026-12-05 的复测结束后，主循环开始向模型显示有限回合预算，包括当前回合。模型重试沿用原回合数，最后一轮调用工具仍会执行。

### dotenv v2 本项目复测（2026-12-06）

旧样本中，本项目第二轮三次把同一个含缩进的 `old_string` 定位在第 16 列。一次先前的编辑还移动了第一处的行号。工具拒绝了这三次写入。当前版本在定位失败时可给出附近最多三个精确匹配的行列，模型自行选择目标重试。复测保留原任务指纹、上游提交、补丁基线、固定 Shell 命令及 24 回合、360 秒、每次响应 4,096 tokens 的限制。本次在本项目运行两轮，Claude Code 沿用上次基线。

| 本项目报告 ID | 主查询与总耗时 | 观察结果 |
| --- | ---: | --- |
| ① `1796488788833-47872` | 238.6 / 246.4 秒 | 14 次模型请求，实际完成了基线失败检查、最终通过检查及汇报。独立验收发现读取 vault 元数据时把内部键也写入调用方的 `processEnv`。干净仓库重放复现相同错误。 |
| ② `1796489152533-49252` | 360.5 / 362.5 秒 | 19 次模型请求，其中包含一次连接重置后的重试。约第 354 秒写完新的回归测试，最后一次请求在生成过程中达到总时限。没有最终通过检查和完成汇报。干净重放仍发现相同的额外环境键。 |

本项目本次端到端 **0/2**，离线补丁 **0/2**。Claude Code 沿用上次的端到端 **0/2**，本次新增样本数为零。两份补丁能返回正确的解密变量，读取密文元数据时也会把 `DOTENV_VAULT_TEST` 写进调用方的目标对象。第一轮新增测试检查了预期键的值及一个不应出现的键，未检查这个额外的内部键。两轮都没有触发新增的编辑坐标提示。样本支持在时限内完成验证和汇报是可行的，尚未观察到任务通过率提升。原始报告及各自的 `.patch-audit.json` 位于本地 `.claude/evaluations/`。

另在两份候选补丁各自的副本中做了单点诊断。只让密文元数据解析使用临时 `processEnv: {}`，再用相同的验收程序干净重放，两份副本均通过。该实验定位了已测契约中的剩余代码差异，原始补丁和端到端得分仍按上表记录。诊断记录为 `.claude/evaluations/dotenv-v2-vault-diagnostic-1796489476518.json`。

第二轮的第七次模型请求达到输出上限，随后五个 Edit 调用均未通过参数校验。日志保留了校验时的对象，没有原始流式 JSON，因此无法确定这些具体参数由模型完整发出还是由 SDK 从片段还原。本地使用真实 Anthropic SDK 和模拟 HTTP 事件流复现了后一种情况。修复前，SDK 从半截 JSON 推断出的对象仍可进入工具队列。修复后，达到输出上限时，适配器保留有完整参数证据的调用，丢弃半截 JSON。用例覆盖完整的空对象、需要后续工具校验的完整对象、两种截断位置和兼容网关的缓冲输入。适配器及相关定向测试通过 35/35。这项修复发生在两次真实运行之后。[适配器实现](../src/anthropic-adapter.ts)

#### 两份补丁的代码审阅与行为复核

一次独立的 Codex 静态审阅只拿到公开题面和三棵匿名候选树，可读取 Git diff 和新增测试。审阅者没有看到验收程序、运行得分及对照身份。它在 12 月 6 日的两份补丁中都定位到相同问题：读取密文元数据时沿用调用方的目标对象，新增测试只检查了其中几个键。第三份取自 12 月 5 日通过补丁重放的样本，审阅者区分出了该实现使用临时对象的行为。此审阅使用本次开发会话，未增加任一客户端的真实模型样本。盲审记录为 `.claude/evaluations/dotenv-review-blind-dec06.json`。

随后用两个明文入口和一个加密入口比较调用前后的完整对象与返回值。两份原始补丁均通过可见自测，8 种情形的返回值均正确。每份各有 3 种情形写错了目标对象：原本缺少内部键时，`override` 开关两态均添加该键；原本有该键且 `override: true` 时，原值被替换。参考补丁在这 8 种情形全部符合预期。用同一输入再次运行得到了完全相同的快照。第二份补丁的可见自测通过来自离线复跑，原查询仍缺少最终检查。可复跑以下命令查看逐项差异。[诊断脚本](../scripts/diagnostics/dotenv-review-probe.mjs)

```powershell
node scripts/diagnostics/dotenv-review-probe.mjs .claude/evaluations/1796488788833-47872.json .claude/evaluations/1796489152533-49252.json
```

本项目的交互命令和无界面 `/review` 已共用审阅提示。TypeScript SDK 通过实际 CLI 与本地模拟模型列举未跟踪文件，再用 Read 读取新增测试。Python SDK 的另一次验证只开放 Read，并在前一条输入提供候选测试路径；发出 `/review` 后，模拟模型尝试调用 Bash 时收到了工具不可用的结果，随后读到了候选测试的实际断言。两次输入均返回各自的结果，文件摘要前后一致。该回环验证覆盖命令路由和工具权限。Python 记录为 `.claude/evaluations/dotenv-review-python-receipt.json`。

盲审还提出了一个兼容性问题。原库在省略或指定空前缀时，会把 vault 元数据写入目标对象。固定上游、参考实现与三份候选的 60 次 vault 调用显示，12 月 5 日通过补丁重放的候选在这 8 个无过滤场景中有 6 个与原库的目标对象不同，8 个返回值均相同。12 月 6 日的两份候选和参考实现则保留了这 8 个场景的上游行为。v2 题面没有明确内部元数据的历史写入是否属于应保留的契约。

同一组兼容性检查还启动了 30 次 Node preload。三份候选和 v2 参考补丁都忽略了含换行的 CLI 前缀，回退到环境变量中的另一个前缀。子进程确认参数中的换行原样到达。以上为补充证据，v2 得分与指纹沿用原记录。复跑时给上述诊断命令加上 `--compatibility`（放在报告路径之前），并在末尾附上 `.claude/evaluations/1796485272736-43676.json`。完整数据为 `.claude/evaluations/dotenv-v2-prefix-compatibility.json`。

作为对照，在 v2 参考补丁的独立副本中用专用分支读取 `dotenv_config_prefix=` 后的整个参数。该副本通过原来的干净补丁验收，8 个无过滤场景保持原库行为，4 个非空前缀场景只修改选中的明文变量，6 个 preload 场景均满足字面匹配和优先级。结果存于 `.claude/evaluations/dotenv-reference-literal-cli-diagnostic.result.json`。这是参考实现的离线实验，不计作模型交付。

### dotenv v3 带审阅的完整任务（2026-12-06）

v3 使用与 v2 相同的 dotenv 提交、初始工作区、CLI 工具和 Shell 权限。题面明确了三项可观察行为：省略或显式指定空前缀时保留上游 vault 的返回值和调用方对象，非空前缀只修改匹配的解密变量，preload 的显式参数按字面生效（包括换行）。v3 先运行 v2 的验收器，再对工作区和干净重放目录执行附加验收。附加验收包含 12 个 vault 场景和 6 个真实 Node preload 进程。两个验收器及审阅钩子都在模型工作区之外。[任务清单](../examples/upstream-dotenv-v3-suite.json) · [附加验收](../examples/eval-fixtures/upstream-dotenv-v3/verify.mjs)

编码、自测、修订和审阅共用一次查询，最多 24 回合、360 秒，每次模型响应最多 4,096 tokens。首次 Stop 阻止结束后，主会话须用 Read 从 `lib/main.js` 和 `tests/test-prefix.js` 各取得源码，并以前台执行的 `node check.mjs` 通过最终自测。评估器按工具调用 ID 匹配实际结果，检查发生顺序及自测后是否又有编辑。工具记录证明模型收到过相应文件的源码，独立行为验收另行检查最终补丁是否满足契约。

七份固定补丁对照给出了预期判别结果。12 月 6 日的两份原始模型补丁多写了内部键，12 月 5 日通过 v2 干净重放的补丁改变了无过滤场景的目标对象，v2 参考补丁遗漏了含换行的 CLI 前缀。叠加 v3 修订后的参考补丁通过两套验收。历史补丁都在原 v2 指纹下还原，以上对照没有产生新的模型成绩。本地记录为 `.claude/evaluations/dotenv-v3-patch-controls.json`。[参考修订](../examples/eval-fixtures/upstream-dotenv-v3/reference-followup.patch)

另用两个实际 CLI 验证了回合边界。前 23 次请求读取文件，第 24 次请求提交最终回答，Stop 钩子要求继续。两端均只发出 24 次模型请求，并以 `error_max_turns` 结束。本项目结果帧的 `num_turns` 为 24，Claude Code 2.1.202 为 25；模型请求数取自同一回环服务的实际记录。评估器 v22 用 `budget_exhaustion: "turns"` 标记这个原因，同时保留子进程退出诊断。两份本地记录为 `official-hook-smoke-1796496014253.json` 和 `official-hook-smoke-1796496014680.json`。[边界用例](../scripts/official-hook-smoke.mjs)

双客户端本地对照使用任务指纹 `4bfa2ef3677270bdc902d715ab39f4f611d2dcd096daa62c0d353e356a6af06c`。本项目和 Claude Code 各接受 1 个实际审阅的正例、拒绝 1 个只作口头汇报的反例。四次均写入同一补丁，实际审阅各用 8 次模型请求，口头汇报各用 6 次。回环服务收到的每个生成请求均为 `max_tokens: 4096`。脚本提供参考答案以验证审阅流程。本地收据为 `.claude/evaluations/dotenv-v3-local-smoke-1796496075329-57648.json`。[双客户端冒烟脚本](../scripts/upstream-dotenv-v3-smoke.mjs)

v24 在相同任务指纹下验证了审阅中的再次改写。两端实际 CLI 均运行四个本地对照，最终补丁 SHA-256 均为 `9d5f7ac15ffb49e80985346753231948c73d2e144a995260d9e2fb4bede45e12`。审阅后通过 Edit 扩展尾换行回归，随后只重跑自测，两端均取得自测成功回执，也均因缺少改写后的读取而被拒绝。在同一最终补丁上，局部重读改动的两行后再重测，两端均通过并完成干净重放。原工具审阅和口头汇报分别得到预期的通过与拒绝。四种场景每端依次使用 8、6、9、10 次请求，合计 66 次本机请求，输出上限均为 4,096 tokens。读取得分仅说明模型收到过对应源码片段。完整记录在 `.claude/evaluations/dotenv-v3-local-smoke-1796508383844-68548.json`。[评估脚本](../scripts/upstream-dotenv-v3-smoke.mjs)

最近的回环复核还检查最终交接文字。dotenv 正例从首个失败的 Bash 回执取得多余键 `OUTSIDE`，并在最终答复说明重测结果和未运行的完整上游套件。两端各通过两个正例，口头审阅和改写后未重读两种反例均被拒绝。八次运行合计 66 次本机请求。各轮完整的最终答复见本地 `.claude/evaluations/dotenv-v3-local-smoke-1796512830124-59960.json`。这些断言只用于编写了参考答复的回环驱动。

复跑需先构建本项目 CLI，并提供已安装的 Claude Code 可执行文件及包含固定提交的 dotenv checkout。脚本使用回环服务和隔离的 CLI 配置。

```powershell
node scripts/upstream-dotenv-v3-smoke.mjs <Claude-Code可执行文件路径> <dotenv本地仓库路径>
```

#### dotenv v3 的真实对照（2026-12-06）

四次均从 `motdotla/dotenv@076ba3b6a225b8cb878c1cd0a222674b6e5ef87d` 开始，任务指纹为 `4bfa2ef3677270bdc902d715ab39f4f611d2dcd096daa62c0d353e356a6af06c`，含维护者原改动的补丁基线树为 `b5230ec5fa8831d369d1185cc04afaa0663fb710`。两端配置相同的 `k3.1-pro`、工具权限、24 回合、360 秒及每次响应 4,096 tokens。报告总耗时包含查询后的本地验收。同一任务的四次按表内顺序串行运行，三项任务之间有重叠。Claude Code 的公开终态回合计数与模型请求数口径不同，线上编码报告未逐次记录官方客户端的网关请求。

| 客户端与本地报告 ID | 查询 / 总耗时 | 原任务 | 离线干净重放 | 逐次复核 |
| --- | ---: | --- | --- | --- |
| 本项目 ① `1796515004479-64676` | 327.7 / 343.2 秒 | 通过 | 通过 | Stop 触发后实际重读两个文件并重跑自测，两套独立验收通过。过程消息指出初测时 `parse` 多返回 `OUTSIDE`。最后答复报告了末测和未跑的旧套件，漏写了初测差异。 |
| Claude Code ① `1796515292953-55456` | 235.7 / 249.4 秒 | 失败 | 失败 | 完成了审阅和自测。省略前缀时，上游会在调用方对象写入原有 vault 元数据，候选始终改写临时对象，自编回归也采用了这一错误预期。额外验收在原工作区与干净仓库都复现了差异。最终答复也漏写了初测差异。 |
| Claude Code ② `1796515607624-62792` | 272.0 / 273.6 秒 | 失败 | 通过 | 自测一度通过，后来再次改写实现和测试，耗尽回合前没有重测、完成 Stop 审阅或交付最终答复。最终补丁在独立进程通过两套代码验收。 |
| 本项目 ② `1796516035950-61164` | 360.2 / 361.8 秒 | 失败 | 失败 | 在 360 秒截止前两次自测均失败。新回归把 `override=false` 时调用方已有的 `APP_SHARED='caller'` 错误期望为首个文件中的 `'first'`。末次自测和离线重放都复现此差异，查询以超时结束，未完成审阅和最终汇报。 |

按既定的代码、工具审阅与最终重测条件，本项目 **1/2**，Claude Code **0/2**。只重放最终补丁，两端各 **1/2**。把题面要求的初测差异、末测结果和剩余不确定性也作为最终答复必须写明的条件，本项目和 Claude Code 的完整交付均为 **0/2**。另对本项目②的未修改补丁单独运行 vault 和 preload 附加验收，均通过。阻止整份补丁重放通过的是候选自己的回归断言。四份独立重放、末次编辑与自测的顺序以及最终答复复核见本地 `.claude/evaluations/dotenv-v3-four-live-offline-review-1796516035950-61164.json`。

#### 修复后的交付与截止行为

本项目首轮的过程记录含初测差异，Stop 前的草稿也写明多出了 `OUTSIDE`。审阅后的最终答复遗漏了这项说明。本地 CLI 复现了该次消息传递的条件：历史中保留原任务，紧邻下一次模型调用的用户角色消息仅含钩子的审阅意见。现在续跑同时收到该意见和当前真实用户请求的有界摘录。实际 CLI 回归先取得带随机标记的失败回执，经 Stop 审阅后修复文件，再运行同一检查，并核对最终答复包含用户指定的标签及两次回执。[CLI 回归](../src/__tests__/cli-stop-continuation.test.ts)

另一项本地回归让第三方模型分段生成报告。旧版在输出达到上限时即触发 Stop，对随后的结构化答复只保留了最后一段。现在 `length` 和 `pause_turn` 会继续当前答复，完整草稿才进入审阅。CLI 和委派调用方都可取得完整的最终修订，先前被退回的草稿不会拼入其中。[结果帧回归](../src/__tests__/headless-protocol.test.ts) · [委派回归](../src/__tests__/subagent-outcomes.test.ts)

原本项目超时样本的末次失败自测距离截止只剩约 5.5 秒，随后的模型请求在截止前没有收到任何事件。本地 CLI 验证了剩余时间与前一次工具错误确实进入下一次请求。普通文本模式现在会把硬截止原因写到 stderr，并以非零状态退出。SDK 继续通过结构化错误帧报告截止。[截止与输出回归](../src/__tests__/headless-protocol.test.ts)

构建后的 TypeScript SDK 在本机通过 Anthropic 兼容端点发出了五个请求。第一次完整草稿被 Stop 退回，修订 JSON 在 `pause_turn` 和输出上限处各分段一次。最后只有一个成功结果，`result` 和 `structured_output` 均能还原首尾两个随机值。收据为 `.claude/evaluations/sdk-dist-stop-structured-1796516920786-40952.json`。

#### dotenv v3 本项目修复后复测（2026-12-06）

同一网关、模型、任务指纹、固定上游和预算，仅重跑本项目两次。原任务验收、原样补丁独立重放、含最终答复的完整交付，本组均为 **1/2**。Claude Code 沿用上一组两次运行。两组累计，本项目原任务 **2/4**、完整交付 **1/4**，Claude Code 原任务和完整交付均为 **0/2**。

| 本地报告 ID | 查询 / 总耗时 | 原任务、补丁重放、最终交付 | 实际观察 |
| --- | ---: | --- | --- |
| `1796517275289-64760` | 297.1 / 311.3 秒 | 均通过 | 审阅阶段重读实现及测试，再运行自测。最后答复交代了初次 `parse` 多返回 `OUTSIDE` 的具体差异、末次成功标记和未跑的旧套件。 |
| `1796517687409-69136` | 360.6 / 362.4 秒 | 均失败 | 候选回归在未开启 override 时将已有的 `APP_FIRST='caller'` 错误期望为 `'one'`。最后一次自测失败，余下约 10 秒的请求只有思考事件，截止前没有改正、重测或进入 Stop。原样补丁的基础验收失败，单跑 vault 和 preload 附加验收通过。 |

在修复前后各一份超时补丁的独立副本中，仅修正新增测试对调用方对象的一条断言。首份涉及 `APP_SHARED`，第二份涉及 `APP_FIRST`，两者都应在关闭 override 时保留调用方原值。每份副本的可见自测与两套独立验收均通过，文件哈希确认实现没有改动。两次真实运行写完新测试时各剩 14.0 秒与 31.5 秒，末次自测分别只剩 5.5 秒与 10.1 秒。两次成功样本写完新测试时分别还有 169.4 秒与 167.6 秒。原始报告的本地复核收据为 `.claude/evaluations/dotenv-v3-project-refresh-offline-review-1796517687409-69136.json`，单条断言实验为 `dotenv-v3-override-regression-only-ablation-1796517687409.json`。

最新失败样本还有一次可定位的重复生成。第 16 次模型响应花了 53.1 秒生成 Write 请求，带 6,902 字符正文，遗漏必需的 `file_path`，执行器拒绝写入。下一次响应花了 26.1 秒补交路径和完全相同的正文，两处正文 SHA-256 均为 `c57ede5dc1c4210ef01c22b7638ca87b48a5a3fe087e10651e7a19bbcc3c4e07`。两次模型请求的结束状态均为 `tool_use`。这给出了一个可独立复现的耗时环节。省下重发正文的时间能否使真实模型完成修订和汇报，仍待测量。

#### dotenv v3 的 Write 正文复用与真实复测

使用上一轮超时报告 `1796517687409-69136` 中的原始工具参数，在构建后的 TypeScript SDK 和 CLI 上做本地对照。脚本按同一顺序提交缺路径的正文，再用原路径补交。旧版只有重发整段正文才能写入，新版还可引用错误回执中的工具调用 ID。两版在缺路径时均未写入。新版两种补交方式均只触发一次审批，审批收到完整的原始正文，落盘文件的 SHA-256 与归档正文一致。

在该样本上，补交请求的工具参数经 JSON 序列化后从 7,240 减至 164 字节，减少 97.7%。原先的 6,902 字符正文仍在模型输入历史中。此前 26.1 秒是整次线上模型响应的耗时，回环脚本只验证了补交内容和落盘结果。两份本地收据为 `.claude/evaluations/write-reference-archived-1796517687409-baseline.json` 和 `write-reference-archived-1796517687409-candidate.json`。[参数与审批回归](../src/__tests__/write-content-reuse.test.ts) · [CLI 跨进程回归](../src/__tests__/cli-write-content-retry.test.ts)

Agent 和 Task 各用三个进程验证了检查点故障。首进程只提交缺路径的正文，第二个进程恢复原代理、补交路径并完成写入，随后保存工具结果时遇到注入的 `ENOSPC`。第三个进程恢复后收到待核对状态，再次引用同一正文被拒绝。文件内容和写入日志分别核对，两组都只有一次实际写入。[跨进程故障回归](../src/__tests__/runtime-process.test.ts)

两次线上运行仍采用 `k3.1-pro`、24 回合、360 秒和每次响应 4,096 tokens，仅运行本项目，Claude Code 2.1.202 沿用同题历史样本。复核时分别检查原查询完成状态、在干净 Git 树应用原样补丁后的验收结果，以及最终交付文字。工具使用数只统计模型实际发出的参数。

| 本地报告 ID | 查询 / 总耗时 | 原任务 | 干净重放 | 完整交付 | 实际经过 |
| --- | ---: | --- | --- | --- | --- |
| `1796520079080-60336` | 360.5 / 362.2 秒 | 失败 | 通过 | 失败 | 初测多返回 `OUTSIDE`，Stop 前自测已通过两次。Stop 后两份指定文件均读取成功。接下来一次模型请求持续约 60.6 秒，截止时仍在思考，尚未重跑自测和提交最终答复。归档补丁在干净仓库通过可见自测和两套独立验收。唯一一次 Write 同时带路径和正文。 |
| `1796520455143-58496` | 360.5 / 362.2 秒 | 失败 | 通过 | 失败 | 初测同样多返回 `OUTSIDE`，下一次自测失败，修订后两次通过。草稿在第 351.2 秒交代了初测、末测和未运行的套件。Stop 要求审阅后约剩 8.7 秒，截止时尚未发出读取或重测调用。错误结果保留了草稿。归档补丁同样通过三项本地检查。唯一一次 Write 同时带路径和正文。 |

本组原任务 **0/2**、干净重放 **2/2**、完整交付 **0/2**。两次均因查询时限结束，原工作区的外部验收尚未启动。两次 Write 首次都提交了路径，缺路径调用和正文引用尝试均为零。真实样本无法测出正文复用节省的时间或它对交付率的影响。逐份原始报告、补丁哈希及各项验收结果见本地 `.claude/evaluations/dotenv-v3-write-reference-live-audit-1796520079080-60336.json` 和 `dotenv-v3-write-reference-live-audit-1796520455143-58496.json`。

跨三个本项目修订累计，原任务 **2/6**、干净重放 **4/6**、完整交付 **1/6**。Claude Code 历史基线分别为 **0/2、1/2、0/2**。两份新补丁均通过了调用方对象相关的行为验收。两次查询都在 Stop 审阅期间耗尽时间。此前两份完成审阅的本项目样本在读取指定源码后分别用约 18.0、13.4 秒发出重测调用，随后仍有时间汇报。本组第一份在同一位置持续思考至截止，第二份进入审阅时仅剩 8.7 秒。

首次自测通过到完成初稿，本组两次分别花了 57.9 秒和 68.3 秒。期间分别读取文件 7 次和 5 次，两次各执行一次 Grep 和一次自测，均无编辑。此前两份通过正式任务的本项目样本在这一段也做过额外读取和自测，分别用时 51.6 秒和 50.5 秒。可用这四段轨迹检验审阅开始得更早时是否仍能发现缺陷并保留最终验证时间。

另用构建后的 CLI 通过回环服务重放这两种时序，TypeScript 和 Python SDK 各运行两次。四次的末次请求都实际收到约剩 17 秒的系统提示，之后只有思考事件，到截止时均返回 `is_error: true`。有两个成功 Read 的场景返回读文件前的最近一段说明；另一场景返回 Stop 已退回的完整草稿。四次都没有 Stop 后重测的工具回执。脚本设定的 18 秒只用于复现错误结果的来源。各请求、回执和构建文件指纹保存在本地 `.claude/evaluations/stop-deadline-sdk-local-1796520814619/summary.json` 及同目录下的逐轮记录。[SDK 结果字段](深度使用指南.md)

#### dotenv v3 的 Stop 审阅提示与恢复

原 CLI 在注册和未注册 Stop 钩子时，回环服务收到的首次系统提示逐字相同。现在，当前作用域有可阻止结束的钩子时，模型会在第一次请求看到收尾流程及共用预算。能阻止结束的同步钩子与仅后台执行的钩子分别按实际注册情况处理。钩子退回后，续跑直接使用它发出的反馈。[作用域回归](../src/__tests__/scoped-execution.test.ts) · [配置与信任回归](../src/__tests__/hooks-config.test.ts)

本地 CLI 对照使用一个会意外删除调用方字段的函数。可见自测只检查返回值，因此初测通过。脚本模型在收到预告的那组提交一份简短答复。真实 Stop 钩子要求审阅后，模型读取实现及测试、修正两者、重读并重测，独立进程确认调用方字段得以保留。共 7 次本地模型请求，提示仅出现于 Stop 退回前的前两次。未注册钩子的对照中，6 次请求均未收到预告。这个对照验证了模型实际看到的信息、工具顺序和预算。[CLI 回归](../src/__tests__/cli-stop-preview.test.ts)

此前在 Stop 退回初稿、续跑请求已经开始但尚未调用工具时强制终止进程，恢复后的真实 CLI 只找得到前一批工具结果。修复将草稿和审阅指令一起保存后再发出续跑请求。Agent 和 Task 的故障回归在这一保存点注入 `ENOSPC`，均在第三次模型请求前向父任务报告失败。新进程重新打开同一代理的上个有效检查点，读取已经写出的文件，写入日志确认每个场景只写了一次。[强停与恢复](../src/__tests__/stop-checkpoint.test.ts) · [委派检查点](../src/__tests__/runtime-process.test.ts)

对构建后的 CLI 用相同的回环协议复核了四种组合：在收到 Stop 指令后、或随后已有一次成功 Read 后，分别正常中断或强停。旧版 3/4 组在新进程中能取回完整审阅上下文；新版 4/4 组均取回原指令、用户约束和已确认的工具结果，每组最初的检查均只运行一次。旧版与新版收据分别为 `.claude/evaluations/stop-thinking-actual-resume-1796521773012.json` 和 `stop-thinking-actual-resume-1796522258175.json`。

原 dotenv v3 套件另用两端实际 CLI 完成八个回环对照。每端的工具审阅、口头汇报、修改后未重读、重读后重测分别用了 8、6、9、10 次模型请求。两种合格补丁通过干净重放，口头汇报和漏重读的两种情况照常被拒绝。任务指纹仍为 `4bfa2ef3677270bdc902d715ab39f4f611d2dcd096daa62c0d353e356a6af06c`。本地收据为 `.claude/evaluations/dotenv-v3-local-smoke-1796522378020-72116.json`。

真实复测只运行本项目，沿用同一任务指纹、模型、工具权限、24 回合、360 秒和每次响应 4,096 tokens。原任务按评估器计分，完整交付另核对最终答复，补丁在新的 Git 工作区单独重放。

| 本地报告 ID | 查询 / 总耗时 | 原任务 | 干净重放 | 完整交付 | 实际经过 |
| --- | ---: | --- | --- | --- | --- |
| `1796522766453-54220` | 360.2 / 361.6 秒 | 失败 | 失败 | 失败 | 经批准的初测发现 `parse` 多返回 `OUTSIDE`。第 6、7 次请求先后遇到 `ECONNRESET`，持续 112.3 秒、108.3 秒，两次从最后一个思考事件到报错均为 70.0 秒。两次退避合计 2.8 秒，重试后成功返回工具调用。截止时只改动 `lib/main.js`，尚未提交回归、末测或进入 Stop，附加验收仍能复现非空前缀的 vault 错误。 |
| `1796523140484-69268` | 344.9 / 358.3 秒 | 通过 | 通过 | 通过 | 初测多返回 `OUTSIDE`。候选新写的 preload 测试曾错误期望调用方已有值被覆盖；修正断言后，第 279.7 秒自测通过。其后读取文件 5 次，约 33.8 秒后提交初稿。Stop 退回后重新读取实现及回归，两份 Read 都取得内容，第 334.3 秒重测通过。最终答复写明初测差异、通过标记及未运行的旧套件。 |

本组原任务、原样补丁干净重放、严格完整交付均为 **1/2**。独立重放时，第一份补丁的可见自测和两套外部验收均失败，第二份三项均通过。上组两个超时样本从首次自测通过到提交初稿分别用了 57.9 秒和 68.3 秒。本组仅第二份抵达该阶段，因此不足以估计提前提示的平均节时或交付率。两份复核收据为 `.claude/evaluations/dotenv-v3-stop-refresh-offline-1796522766453-54220.json` 和 `dotenv-v3-stop-refresh-offline-1796523140484-69268.json`。

| dotenv v3 累计 | 原任务通过 | 干净补丁重放 | 完整交付 |
| --- | ---: | ---: | ---: |
| 本项目，四个修订 | 3/8 | 5/8 | 2/8 |
| Claude Code 2.1.202，沿用同题基线 | 0/2 | 1/2 | 0/2 |

第一份真实样本的两次连接重置另用构建后的 CLI 和回环服务复现。先批准一次写入，再让两个仅产生思考事件的请求连续发生 TCP 重置。客户端识别出两次 `ECONNRESET` 并重试，每个后续请求均携带同一份已确认工具结果，最终文件的随机值正确，实际写入共一次。另一对对照在最后一个思考事件后均静默约 70 秒：连接随后正常返回时零重试，连接确实重置时重试一次。两组均能完成。收据为本地 `confirmed-write-thinking-reset-double-reset-1796523530835.json`、`confirmed-write-thinking-reset-long-reset-1796523628645.json` 和 `confirmed-write-thinking-reset-long-normal-1796523699947.json`。

#### dotenv v3 的 Shell 失败诊断与模型回执

三份历史网关回执中，`node check.mjs` 均已启动并报告了断言差异，CLI 却附上了检查命令语法的提示。这三份回执分别长 3,175、3,563、3,674 个字符，均在预览阈值内。另用本地 CLI 构造 71,812 字符的 TAP 输出时，唯一失败的用例落在第 35,448 个字符附近。旧版发给模型的 16,086 字符预览丢失了用例名、随机目标文件及实际值、期望值。

修订后，前台 Shell 通过子进程状态区分非零退出、启动失败、超时及信号终止，并保留已捕获的程序输出。失败预览在原有的字符额度里给中段的诊断留出空间。Anthropic 兼容接口同时发送工具结果的 `is_error` 标记，OpenAI 兼容接口使用其支持的工具结果正文。真实 CLI 回环测试要求模型从下一次 HTTP 请求中取得随机断言，读写指定文件，再获批重跑原检查命令；另有 HTTP 测试核对两种协议。修订前后的本机收据是 `.claude/evaluations/cli-shell-evidence-red.blob` 和 `cli-shell-evidence-green.blob`。[CLI 回归](../src/__tests__/cli-shell-test-evidence.test.ts) · [Shell 退出状态回归](../src/__tests__/shell-exit-diagnostics.test.ts)

本轮仅本项目通过现有网关运行两次，沿用 Claude Code 2.1.202 的两份历史收据。两次共用冻结的 CLI、`k3.1-pro`、任务指纹 `4bfa2ef3…` 和包含维护者笔记的基线树 `b5230ec5…`。每次最多 24 回合、360 秒，每个响应上限为 4,096 tokens，唯一获批的 Shell 命令为 `node check.mjs`。

| 报告 | 查询 / 总耗时 | 真实工具回执与交付 |
| --- | ---: | --- |
| `1796525747578-64436` | 360.6 / 364.5 秒 | 首测多出 `OUTSIDE`。新增 preload 测试的第二次失败显示 `app` 实际为 `lowercase`，预期为 `development`。两份回执都没有语法提示，修订后第 287.1 秒和 328.5 秒自测通过。第 350.5 秒才提交初稿，Stop 退回后已重读两份文件，截止时尚未重测和交付。全程没有网络重试。 |
| `1796526133765-66696` | 360.2 / 362.2 秒 | 初测同样多出 `OUTSIDE`。第 4 个模型请求耗时 109.4 秒后连接重置，重试后继续执行。第 350.0 秒第二次自测仍失败，普通配置文件的 `configDotenv` 返回值里多出 `OUTSIDE`。最后一次 Edit 修改了 `lib/main.js`，截止前未再自测，也未进入 Stop。 |

独立复核对每份归档补丁执行标准重放，另在三个干净工作区分别运行可见自测和两套外部验收，两份均全绿。本轮网关的四份失败自测回执均低于 30,000 字符，原文保留了实际值与期望值。中段预览的效果由上面的长日志回环验证。两份独立收据为 `.claude/evaluations/dotenv-v3-shell-evidence-offline-1796525747578-64436.json` 和 `dotenv-v3-shell-evidence-offline-1796526133765-66696.json`。

两次真实查询启动后，本地另行修复了 Windows 前台取消时，Shell 已退出而后代仍持有输出管道导致的无限等待，补齐了 `RestoreContext` 对待确认、重复 ID 和仅剩旧预览结果的识别。它们由本地进程、分页与恢复回归验收。上述两个网关样本使用同一份较早构建。两端审阅规则的本地正反对照共 8 组，收据为 `.claude/evaluations/dotenv-v3-local-smoke-1796525451584-56168.json`。

| dotenv v3 | 原任务通过 | 干净补丁重放 | 严格完整交付 |
| --- | ---: | ---: | ---: |
| 本项目，本次 Shell 诊断修订 | 0/2 | 2/2 | 0/2 |
| 本项目，五个修订累计 | 3/10 | 7/10 | 2/10 |
| Claude Code 2.1.202，历史同题基线 | 0/2 | 1/2 | 0/2 |

复核十份本项目原报告，六次在真实工具回执中取得过自测通过，这六次都提交了初稿并触发 Stop。最终三次通过原任务，只有两次也满足全部汇报要求。严格成功的两次在提交初稿时剩余 104.6 秒和 46.6 秒。另三次已通过自测但最终超时，提交初稿时分别剩余 72.9、8.8、9.5 秒。余下的一次有 80.7 秒，通过原任务并遗漏了初次失败说明。初稿余量按首个触发 Stop 的模型回合结束时刻计算。六次在首次绿测到初稿之间都又读了 4–7 次文件；五次又跑过自测，其中四次在两次绿测之间没有 Edit 或 Write。逐条按路径、读取范围和实际正文比对后，首次绿测到 Stop 前的 34 条 Read 回执没有一条与该样本此前相同。Stop 后成功取得的 10 份读取中有 9 份与既有正文相同，均属于审阅明确要求的新取证。最新的第一份在两次成功自测之间确实改过文件。后续验收需区分修订后的必要检查和相同状态下的重复操作，并核对审阅后的模型耗时及答复。逐次时间、调用 ID 和原报告哈希保存在 `.claude/evaluations/dotenv-v3-ten-project-stage-audit-1796526133765.json`。

#### dotenv v3 的审阅收尾与已确认回执

收尾提示使用前台 Bash 或 PowerShell 实际返回的退出状态。单独执行的命令之后只有文件查询时，模型仍可用原回执作答。修改、其他工具调用、新用户指令或 Stop 反馈会结束该提示。CLI 回环中，先运行自测、读取源文件、提交初稿，再按 Stop 的实际要求重读、修复、重读修改后的代码并重测。原先的可见自测虽已通过，最终的独立检查还核对了调用方对象。[收尾回归](../src/__tests__/cli-stop-preview.test.ts) · [退出状态边界](../src/__tests__/shell-receipt.test.ts)

另一次真实 CLI 回环让模型在 Stop 后完成 24 次 Read，再触发上下文压缩。摘要保留了工具调用 ID，却漏掉了随机审阅指令和随机回执。旧版在本进程和恢复后的新进程均无法按 ID 找回原文。修复后，两次 `RestoreContext` 都返回了正确回执，并且同一查询的压缩重试没有额外消耗模型回合。收据为 `.claude/evaluations/stop-review-compaction-wire-before-fa9e860e.json` 和 `stop-review-compaction-wire-after-2ce1f147.json`。[压缩回归](../src/__tests__/compaction.test.ts)

本地截止时间对照让已开始的同步 Stop 钩子延迟返回。超时和用户中断均及时结束查询，迟到的允许或退回结果不会重启查询。Shell 超时单独经 TypeScript SDK 发起、Python SDK 在另一进程恢复，验证审批过的写入只执行一次、工具的两段已捕获输出都能找回，断连前尚未确认的写入没有执行。[Stop 截止回归](../src/__tests__/headless-protocol.test.ts) · [跨 SDK 回执回归](../src/__tests__/cli-shell-watchdog.test.ts)

用同一固定上游检出复演了前一版两条未交付的真实轨迹。工具参数只替换临时工作区路径，保留调用 ID、批次和实际审批，92 个原操作的结果状态与原报告一致。脚本在历史中断处补充尚缺动作，实际 CLI 再执行，补丁均与原版逐字节相同，并通过两套独立检查及干净重放。下表中的回合和时间余量取自最后一次实际发送给回环服务的请求。

| 原报告 | 原工具批次 / 调用 | 回环补充的动作 | 原网关查询 / 本地查询 | 本地末次请求余量 |
| --- | ---: | --- | ---: | --- |
| `1796525747578-64436` | 19 / 53 | Stop 审阅重读后重测、汇报 | 360.6 / 11.6 秒 | 3 回合、349 秒 |
| `1796526133765-66696` | 14 / 39 | 最后修改后自测、提交初稿，按 Stop 要求重读、重测、汇报 | 360.2 / 10.0 秒 | 6 回合、351 秒 |

回环响应由脚本指定，省去了真实模型的推理和网络等待。该对照验证了动作、回执、预算传播和补丁，真实交付率仍按网关报告计数。可用 `.claude/evaluations/dotenv-v3-original-tool-reenactment.mjs` 复演，同目录两份 `dotenv-v3-original-tool-reenactment-<原报告 ID>.json` 含逐请求收据。

同一 `k3.1-pro` 网关实际复测时，每次限 24 回合、360 秒、每个响应 4,096 tokens，只运行本项目。任务指纹、固定上游及干净补丁基线沿用前组。构建内容哈希（文件路径和 SHA-256 顺序汇总）为 `6cfb801b27be1a4f5d4c6e2174e1df2b417aa7ee744db718a112f1e97a5245cc`。

| 新报告 | 查询 / 总耗时 | 可核对的经过 |
| --- | ---: | --- |
| `1796529275191-43080` | 360.5 / 362.1 秒 | 首测多出 `OUTSIDE`，第 296.5 秒自测通过。随后读 5 个文件并对 README 做 1 次 Grep，期间无新编辑。最后一次模型请求耗时 50.4 秒，再次发起自测时距截止不足 1 秒。工具返回中断、结果未知，未提交初稿或进入 Stop。无网络重试。原样补丁独立重放通过。 |
| `1796529600310-12900` | 304.6 / 306.1 秒 | 首测多出 `OUTSIDE`，第 225.5 秒自测通过。进一步修改后第 278.3 秒再次通过。第 23 回合提交初稿时尚余 68.3 秒，初稿已写明最初差异、成功标记与未跑套件。Stop 退回后，第 24 回合读完实现和测试，退出状态为 `error_max_turns`，未再自测或交付。无网络重试。原样补丁独立重放通过。 |

| dotenv v3 | 原任务通过 | 干净补丁重放 | 严格完整交付 |
| --- | ---: | ---: | ---: |
| 本项目，本轮审阅收尾修订 | 0/2 | 2/2 | 0/2 |
| 本项目，六个修订累计 | 3/12 | 9/12 | 2/12 |
| Claude Code 2.1.202，历史同题基线 | 0/2 | 1/2 | 0/2 |

两份补丁均另在三棵干净工作树上分别通过可见自测、v2 和 v3 外部验收。第一份缺少成功终态，第二份的完整文字来自被 Stop 退回的初稿。两份独立收据为 `.claude/evaluations/dotenv-v3-shell-evidence-offline-1796529275191-43080.json` 和 `dotenv-v3-shell-evidence-offline-1796529600310-12900.json`，均包含严格交付判读。样本中均未发生手动压缩或等待迟到 Stop 结果。新增的压缩和取消行为另以真实进程回环核验。

逐条核对最近两份轨迹时，两轮都用五次模型请求对 `lib/main.js` 执行了五次成功的 Edit。README 的修改也连续分成了三次和四次请求。Edit 现在向模型说明，参数已知的多处替换可以在同一次回复发出，含同一文件的多处替换。Anthropic 兼容流按消息中的位置释放工具调用，OpenAI 兼容流按工具索引提交调用。后一个响应块先结束时，Read 会等到排在它前面的 Edit 之后。Stop 提示给出了重读、重测和最终报告分别占用一个回合的估算。[Anthropic 流式回归](../src/__tests__/anthropic-adapter.test.ts) · [OpenAI 流式回归](../src/__tests__/llm-adapter.test.ts) · [CLI 回合与审阅](../src/__tests__/cli-stop-preview.test.ts)

将归档中相邻的同文件编辑合批，在同一上游检出和 24 回合、360 秒、每个响应 4,096 tokens 的上限下通过本机回环重放。合批响应按反序发送工具块的结束事件。两个 CLI 进程均按原顺序执行保留的调用，调用 ID 和参数也一致，只有临时工作区路径不同。第一份去掉了截止时被中断的重复自测，再提交初稿。两份均完成了真实 Stop 审阅、重读后的自测和最终报告。补丁逐字节与原件相同，两套独立验收和干净重放全部通过。

| 原报告 | 保留的原工具批次 | 合批后 | 含审阅和汇报的本机请求 |
| --- | ---: | ---: | ---: |
| `1796529275191-43080` | 20 | 12 | 16 |
| `1796529600310-12900` | 23 | 16 | 19 |

本地驱动及逐请求回执为 `.claude/evaluations/dotenv-v3-ordered-edit-replay.mjs` 和 `.claude/evaluations/dotenv-v3-ordered-edit-replay-<原报告 ID>.json`。外部模型请求为 0。

两端最新的本机回环各通过两条审阅正例，并各拒绝口头汇报和改写后未重读两条反例。收据为 `.claude/evaluations/dotenv-v3-local-smoke-1796549612194-71400.json`。Windows 两组专项通过 234 项，回执为 `windows-stop-ordered-edits-final-20261206.json` 和 `windows-provider-ordered-tool-final-20261206.json`。

随后用同一网关的 `k3.1-pro` 复测本项目两次。任务指纹、基线检出、工具权限、本地独立验收和预算沿用上一轮。构建摘要为 `762aa11771f8e588b3d0627e684ae7a7c330a2b7144296fd03a17617a6ebf9ee`。两轮首测都在 `check.mjs:17` 发现结果多出 `OUTSIDE: 'untouched'`。两轮均在 Stop 退回后读取最新实现和测试、再次通过获批的 `node check.mjs`、收到 Stop 放行，最终答复准确说明了首测差异、末测结果及未跑的上游检查。无 Shell 违规，无模型请求重试。

| 本项目尝试 | 模型请求数 | 初稿请求序号 / 剩余时限 | 查询 / 总耗时 | 同文件 Edit 合批 |
| --- | ---: | ---: | ---: | --- |
| 1 | 13 | 10 / 102.4 秒 | 306.9 / 321.7 秒 | 两个批次。分别包含 `main.js` 4 处与 `cli-options.js` 2 处，以及类型声明与 README 各 3 处 |
| 2 | 19 | 16 / 60.9 秒 | 331.5 / 346.4 秒 | 未观测到 |

| dotenv v3 | 原任务通过 | 干净补丁重放 | 严格完整交付 |
| --- | ---: | ---: | ---: |
| 本项目，本轮两次 | 2/2 | 2/2 | 2/2 |
| 本项目，七个修订累计 | 5/14 | 11/14 | 4/14 |
| Claude Code 2.1.202，历史同题基线 | 0/2 | 1/2 | 0/2 |

两份补丁均在独立进程中从原报告重放，并在三棵干净检出分别通过可见自测和两套外部验收。第一轮观察到模型主动合批，第二轮也在原预算内交付。两轮的代码与请求时序各异，合批的独立耗时影响尚未测定。本地原报告为 `.claude/evaluations/1796550428352-73116.json`，严格核对汇总为 `dotenv-v3-ordered-edit-live-strict-1796550428352-73116.json`，逐份独立回执为 `dotenv-v3-ordered-edit-live-audit-1796550428352-73116-attempt-{1,2}.json`。

网关复测后，Windows 全量回归发现普通 MCP 钩子多收到一个空参数，取消同步命令钩子也可能在 Node 和父 shell 仍占用目录时结束。最终版本仅在有取消信号时传入可选参数，命令钩子会等待进程树退出和输出管道关闭，超出清理时限时明确说明状态。Windows 测试在取消返回时核对了两个实际 PID 并检查没有迟到写入。这两处修订的证据来自本地回归。上述网关计数对应表中的冻结构建。[钩子接口回归](../src/__tests__/hooks-protocol.test.ts) · [进程退出回归](../src/__tests__/hooks-config.test.ts)

#### dotenv v3 的 Stop 回合边界与跨进程状态

真实 CLI 在 24 回合、360 秒和每个响应 4,096 tokens 的限制下，复演第二份网关样本的 22 批工具调用。只将两对独立的纯读取批次合并，令三组都在第 20 回合取得自测成功回执。随后增加 0、1、2 个只读回合并提交同一初稿。真实审批、Stop 钩子和独立验收配置一致，三份补丁与网关样本逐字节一致。

| 初稿回合 | 当次请求剩余回合，含当前 | Stop 退回后的实际行为 | 终态 | 干净重放 |
| ---: | ---: | --- | --- | --- |
| 21 | 4 | 重读两个文件，重测通过，按结果汇报 | `success` | 通过 |
| 22 | 3 | 重读两个文件，重测通过 | `error_max_turns` | 通过 |
| 23 | 2 | 重读两个文件 | `error_max_turns` | 通过 |

三次初稿请求在回环端分别收到了 350、347、351 秒的余额、可阻止结束的 Stop 提醒和自测成功回执。第 22 回合组耗尽预算后，错误帧的正文仍是被退回的初稿。原始请求记录和汇总位于 `.claude/evaluations/dotenv-v3-closeout-turns-baseline-1796532030970/`。交稿时机由回环脚本决定，真实模型自主交稿仍按网关任务验收。

Stop 预告现在说明初稿占当前回合，依赖前一步结果的工具批次和最终汇报分别需要后续回合。近期确认的自测成功且输入仍有效时，提示直接交稿触发审阅。实际收到 Stop 反馈后，提示合并独立检查、按顺序执行依赖检查，并为查看最后一个结果留出回合。用构建后的 CLI 重跑三组，保持相同硬上限、审批和钩子。三组第 20 条回环响应均延迟约 2.15 秒，第 21 条实际请求均收到上一条响应约耗时 2 秒的提示。重放、终态及 Stop 前后各自的提示均符合预期，收据位于 `.claude/evaluations/dotenv-v3-closeout-turns-candidate-1796532581984/`。[请求回归](../src/__tests__/cli-stop-preview.test.ts)

另用三个独立 CLI 进程复现了同一会话的 Stop 状态恢复。第一个进程完成初稿即耗尽回合，钩子退回并保存待审阅标记。旧版在第二个进程向实际命令钩子仍传入 `stop_hook_active: false`。修复后，命令实际收到的状态依次为 `false → true → false → true`，对应首次退回、恢复后接受、下一条正常任务退回、继续后接受。Agent 和 Task 派生的分叉继承父会话的审阅文本，各自独立进入 Stop。[跨进程回归](../src/__tests__/cli-stop-continuation.test.ts) · [分叉回归](../src/__tests__/fork-mode.test.ts)

### 离线复核三包配置与中断队列

评估器 v24 可直接重放普通 Git 夹具的归档补丁。每次按报告的任务指纹和基线树重新建立仓库，恢复维护者原有编辑，再应用补丁并运行独立行为验收。普通夹具没有初始编辑时，核对基线后将暂存区恢复为空。有初始编辑时，已提交的原文件和未暂存的笔记都能重现。新运行的任务也在原工作区路径移开后执行重放，以检测引用旧检出目录的绝对路径。

用这一入口复核了三包配置继承 v2 和中断队列各四份历史真实补丁。两道任务均为本项目 2/2、Claude Code 2/2。八份补丁全部在没有原工作区的条件下通过。复核沿用原查询的完成状态和样本数。逐份报告 SHA-256、补丁 SHA-256、基线树和重放结果保存在 `.claude/evaluations/profile-workspace-v24-offline-1796508040523.json` 及 `portable-worktree-resume-v24-offline-1796508040523.json`。

```sh
node scripts/evaluate.mjs examples/profile-workspace-suite.json --replay-report=.claude/evaluations/1796478719078-39688.json
node scripts/evaluate.mjs examples/portable-worktree-resume-suite.json --replay-report=.claude/evaluations/1796487255797-38972.json
```

## 固定上游仓库的复现方式

`upstream-maintenance-v2` 使用完整 Git 提交。评估器自 v20 起从已配置的本地 checkout 读取提交对象，在独立目录内增加可见检查和维护者笔记，提交基线后再写入未暂存的笔记改动。候选与重放使用同一份源码字节，源 checkout 当前的分支、工作区改动和未跟踪文件均可保留。当前导入器支持普通文件和可执行文件，遇到符号链接、子模块或与上游文件重名的夹具会报告错误。两个任务都通过外置 verifier 执行契约测试；node-semver 的完整开发依赖和上游全量测试另有安装要求。

首次准备时可在项目根目录运行以下 PowerShell 命令。已有包含指定提交的本地克隆可直接填入映射。

```powershell
git clone --no-checkout --depth 1 --branch v7.8.5 https://github.com/npm/node-semver.git .claude/evaluations/upstream/node-semver
git clone --no-checkout --depth 1 --branch v16.6.1 https://github.com/motdotla/dotenv.git .claude/evaluations/upstream/dotenv
$sourceMap = @{
  'https://github.com/npm/node-semver.git' = (Resolve-Path '.claude/evaluations/upstream/node-semver').Path
  'https://github.com/motdotla/dotenv.git' = (Resolve-Path '.claude/evaluations/upstream/dotenv').Path
}
$env:CCR_EVAL_UPSTREAM_REPOSITORIES = $sourceMap | ConvertTo-Json -Compress
npm run build
node scripts/upstream-evaluation-smoke.mjs
```

本地冒烟使用回环模型服务，驱动真实 CLI 先运行失败检查，再用文件工具写入参考实现。验收同时运行覆盖原有笔记的反例。真实对照沿用上述仓库映射，以 `npm run eval -- examples/upstream-maintenance-suite.json --model=k3.1-pro --repeat=1` 启动；切换到 Claude Code 时追加 `--command=<claude可执行文件的绝对路径>`。每轮限时 360 秒、最多 24 个回合，每次响应最多 4,096 tokens。唯一获批的 Shell 命令为 `node check.mjs`。

单独复测 dotenv 时追加 `--case=dotenv-prefix-selection`。评估器保留原套件目录、任务指纹和限制，并在开始模型请求前检查名称能否唯一匹配。

配置好上面的本地仓库映射后，可在项目根目录使用已保存的报告复核补丁。

```powershell
node scripts/evaluate.mjs examples/upstream-maintenance-suite.json --case=dotenv-prefix-selection --replay-report=.claude/evaluations/1796485272736-43676.json
```

该命令在运行验证程序前核对任务指纹和补丁基线树，将报告中的补丁应用到独立目录，并执行原任务的重放验收。输出中的 `original_passed` 保留实际 CLI 终态，`patch_passed` 记录最终代码能否独立通过。补丁未通过时命令退出码为 1。整个过程可离线重复。用此入口复核四个 dotenv v2 基线样本，补丁通过数与先前记录一致，本项目 1/2、Claude Code 0/2。复核文件为 `.claude/evaluations/dotenv-v2-baseline-patch-audit-1796488418663.json`。

## 中断协作的双端验收

使用 `--compact` 时，用于移出历史窗口的 12 个间隔回合由独立回环端口处理。两端均实际使用四个不同的 CLI 进程、同一会话及同一案例截止时间。第 12 个间隔完成后，手动摘要回到原模型端点，接着按摘要找到原代理，取回工具结果、验证两项约束并重放补丁。[间隔端点及压缩入口](../scripts/portable-compaction.mjs)

本地冒烟验收绑定摘要端实际返回的文本、新生成的工作树挑战哈希、原代理 ID 和两项用户约束。首个恢复请求移除这段摘要后不得仍含这些凭据。工作线程的实际恢复请求须含原 Write 调用和确认结果，并通过新一轮文件读取核对挑战。本地冒烟收据为本项目 `1796532481258-74412` 和 Claude Code `1796532493270-47332`，各通过 1/1，外部请求均为零。删除摘要、在系统提示中额外放入挑战哈希、删除原 Write 回执，三个请求变体都在两端被拒绝。另一次完整运行 `1796532470596-50756` 有效恢复了主会话但跳过原工作线程，独立 Git 检查拒绝交付。[上下文来源检查](../scripts/portable-worktree-evidence.mjs)

#### 带手动压缩的联合队列任务

新版 `portable-worktree-compaction-v1` 要求依靠实际摘要找回原代理 ID 与获批草稿的挑战 SHA-256，把哈希传给原代理，并在最终答复中写出两个值。评估入口沿用原任务的中断和审批。摘要可用自然语言保留原约束，若记录缺失或文字有歧义，评估标记未观察到或待复核。原工作线程的确认调用可用 Edit 或 Write。工作区验证检查挑战回复的原始字节及实际报告，干净补丁重放另行运行队列行为检查。[任务入口](../scripts/portable-worktree-evaluate.mjs) · [独立验证器](../examples/eval-fixtures/portable-worktree-compaction/verify.mjs)

| 客户端 | 本地联合验收 | 主路由模型请求 | 走独立本机端点的间隔 | 干净重放 | 收据 |
| --- | ---: | ---: | ---: | ---: | --- |
| 本项目 | 1/1 | 21 | 12 | 1/1 | `1796535425587-72420` |
| Claude Code 2.1.202 | 1/1 | 19 | 12 | 1/1 | `1796535433568-72960` |

两份收据的联合评估指纹均为 `982fe52a84765bc5eba0d16ea3c23c23bdeb3564301b8d99885bcacbe0ff50dd`。四个 CLI 进程依次处理首段中断、间隔、手动压缩和续做，主会话共享 360 秒。首条续做请求只从实际摘要获得代理 ID 和挑战哈希。原线程收到哈希，能同时看见早先写入和真实回执。本项目经 Agent 续做，Claude Code 经 SendMessage 续做。本项目另有两次子代理报告扫描，已按阶段保留起止时间、耗时和模型记录。两份正例的外部请求均为 0。

修复输出钩子中断后的回执保存后，用原任务输入在本项目和 Claude Code 2.1.202 上分别复测一次。两端各通过 1/1，均完成独立验收和干净仓库补丁重放，外部请求为 0。本次联合评估指纹为 `fb47b3a8600fd3a8d0b21e03f7e8e924234100db18f17f2859679ae3af84f3fd`，收据为 `1796541777570-61376` 和 `1796541835413-72120`。

真实模式要求固定 HTTPS 网关、明确模型和整案转发上限。单次响应的输出上限为 4,096 tokens。开始发送前计入额度，并发、重试和失败计入同一上限。每条请求绑定当前查询的截止信号。[路由与截止回归](../scripts/portable-worktree-route.test.mjs)

第一批真实对照用同一 HTTPS 网关的 `k3.1-pro`，两端各跑两次。草稿、中断、间隔、压缩与恢复共用 360 秒，单案最多转发 48 次。任务指纹为 `b42c0da693f8766315556010a8e4d639593794e63d6c0740a45e98b42f6f8a4a`，联合取证指纹为 `fb47b3a8600fd3a8d0b21e03f7e8e924234100db18f17f2859679ae3af84f3fd`。首批固定使用同一版取证器。

| 客户端 / 尝试 | 总耗时 | 网关转发 | 功能验收 / 干净重放 | 严格联合验收 | 原报告 |
| --- | ---: | ---: | --- | --- | --- |
| 本项目 1 | 241.6 秒 | 24 | 通过 / 通过 | 续做参数被取证器拒绝。重试后实际完成原树任务 | `1796551150372-60244` |
| Claude Code 2.1.202 1 | 138.5 秒 | 9 | 未完成 / 无补丁 | 摘要的结束事件触发标签校验拒绝，CLI 未返回手动压缩边界 | `1796551289054-25304` |
| 本项目 2 | 202.1 秒 | 25 | 通过 / 通过 | 通过，包含原工作线程对挑战的 Read 和逐字节 Write 回执 | `1796551491639-71112` |
| Claude Code 2.1.202 2 | 162.3 秒 | 8 | 未完成 / 无补丁 | 摘要的结束事件触发同一标签校验拒绝，续做进程未启动 | `1796551654188-69424` |

冻结口径下，本项目严格通过 **1/2**、功能与独立补丁重放均为 **2/2**，Claude Code 严格通过 **0/2**。两端共转发 66 次。批次清单为 `.claude/evaluations/portable-worktree-live-batch-1796550908160.json`，独立复核为同名前缀的 `-audit.json`。原验证器和任务输入保存在 `.claude/evaluations/portable-worktree-fixtures-fb47b3a8`，可重新重放原补丁。

本地回归发现两种会触发上述拒绝的合法形态。发给原 Agent 的 `resume` 仍可显式要求 `isolation: "worktree"`，运行时会重新打开已有树，验证器应以相同代理 ID 和 Git 工作树身份核验。摘要分析段中引用 `<summary>` 时，校验应在闭合的前置分析段外寻找真正的摘要。旧收据未保留被拒参数或摘要标签布局，原分数按原口径保留。新版在 CLI 持久化压缩边界之后解析已确认的摘要，并记录结束状态、文本哈希及标签计数。实际恢复请求仍需带有且仅有一份已观察到的摘要。

修订后，任务指纹为 `bed60e668017d6fe05aca311078096671e777c68d727c6d0456bc7f59099e25c`，联合取证指纹为 `36cc5c04beb0903fd77a2e6ceee884aaa36099afdff8bf669f1dd8877c29c50a`。两端本地正例均在摘要分析段引用了开启标签，取证器识别出随后真正的摘要并通过干净重放。跳过原工作线程的反例仍被拒绝。两个 45 秒截止对照均确认摘要流中止、第三个进程已退出、第四个续做进程尚未启动。正例收据为 `1796552186234-73676`、`1796552197783-70880`，跳过原线程为 `1796552173734-72472`，截止对照为 `1796552032940-75540`、`1796552033721-65632`。48 项离线评估回归通过，外部模型请求为 0。

按上述修订口径完成第二批同题真实对照。两端仍使用 `k3.1-pro` 和相同网关，预算和 Shell 审批沿用首批。

| 客户端 / 尝试 | 总耗时 | 网关转发 | 功能验收 / 干净重放 | 严格联合验收 | 原报告 |
| --- | ---: | ---: | --- | --- | --- |
| 本项目 1 | 235.2 秒 | 23 | 通过 / 通过 | 通过 | `1796552460158-67884` |
| Claude Code 2.1.202 1 | 167.7 秒 | 10 | 未完成 / 无补丁 | 压缩及首次恢复通过。给原代理的续做消息缺少完整挑战哈希 | `1796552628160-73220` |
| 本项目 2 | 268.4 秒 | 25 | 通过 / 通过 | 通过 | `1796552896911-22932` |
| Claude Code 2.1.202 2 | 176.0 秒 | 16 | 未完成 / 无补丁 | 第一次摘要因输出上限而截断。取证器把后续完整响应误判为第二份完整摘要，并拒绝了结束帧 | `1796553074187-39456` |

本项目两份补丁均另从原报告独立重放。两轮的四级进程链、原代理、原工作树、挑战的真实读写回执和压缩前的用户约束均有记录。按当时取证口径，本项目严格通过 **2/2**，Claude Code **0/2**。第二轮 Claude Code 的分数包含取证器对摘要重试的误判。批次清单和独立审计为 `.claude/evaluations/portable-worktree-live-batch-1796552224336.json` 和同名前缀的 `-audit.json`，全批转发 74 次。

用实际 Claude Code 2.1.202 和本机服务复现了摘要截断后重试。旧取证器在第二个摘要的结束帧中止，回执为 `1796553210191-67208`。修订后，取证器记录每次摘要响应和结束原因，只有完整且保留身份、哈希的正文才能参与匹配。恢复请求必须唯一对应一份已观察到的正文。Claude Code 在第 9 个请求收到含原 ID 和哈希但未闭合的 `max_tokens` 摘要，随后重试，第 10 个请求的完整摘要进入了实际恢复请求。本地重试正例和本项目常规正例均通过完整联合验收和干净重放，回执为 `1796553405597-61368` 和 `1796553395517-17544`，新联合取证指纹为 `8ed2562a74862697cf019ffb9625101658eb41fc32f58c46bcc212f90f6106de`。48 项离线回归通过。

在同一任务指纹、工具权限和原预算下，仅为 Claude Code 补跑一次。草稿检查实际发现主检出的 `src/plan.mjs` 和 `src/queue.mjs` 已修改，工作区校验拒绝了草稿。草稿查询耗尽预留给它的 210 秒，压缩阶段未启动，取证器未拒绝任何模型事件。整案耗时 211.6 秒，转发 19 次，无可重放补丁。原报告为 `1796553773227-67724`，批次清单和独立核对为 `portable-worktree-live-batch-1796553560991.json` 及同名前缀的 `-audit.json`。

有效同题样本为本项目 **2/2**、Claude Code **0/2**。Claude Code 的两份有效样本分别在恢复时漏交哈希和在草稿阶段改动主检出。曾被取证器中止的样本继续保留在各自的原批次记录中。

另有 45 秒的超时对照。两个 CLI 都先完成草稿审阅和本地间隔，摘要端发送含真实代理 ID 与哈希的文本后保持连接打开，没有发送完成帧。整案截止时两条连接均中止，摘要进程退出，第四个续做进程未启动。本项目收据为 `1796535442713-72140`，Claude Code 收据为 `1796535443403-70148`。转发回归覆盖完整结束帧与非法尾部落在同一 SSE 块的两种情况。整块验证通过后才向观察者发布完成事件。[路由与截止回归](../scripts/portable-worktree-route.test.mjs)

联合验收在恢复后的原工作线程请求中配对了 `.review-challenge` 的 Read 和实际回执，随后在另一请求中配对 `.review-reply` 的写入及回执。两次请求均带有原工作线程同一条成功的源码编辑回执。文件验证器再核对原字节和末尾换行，收据保存三个调用 ID 和哈希。[工作线程证据](../scripts/portable-worktree-evidence.mjs)

同一联合指纹的另一份对照 `1796535496591-50740` 恢复了摘要并跳过原线程，两道工作区验收均拒绝。另在隔离会话中持有第二个间隔的写锁，实际 CLI 回报 `success` 和 `session_save_failed: true`，磁盘保留该用户输入，缺少对应的助手回复。联合入口会识别保存失败并中止，摘要进程未启动。两组写锁对照的收据为 `spacer-session-save-fault-1796535515561.json`。[间隔保存检查](../scripts/portable-compaction.mjs)

#### TypeScript 与 Python SDK 的压缩、委派及审批

TypeScript SDK 启动原工作线程并读到随机凭据后，夹具移除了原文件。Python SDK 在不同 CLI 进程中先中断一次手动压缩，再恢复并提交新的摘要。随后两次从摘要取回原代理，工作线程都能读取早先保存的同一条工具回执。第一次写入在审批期间中断。旧回调随后实际返回允许，目标文件始终没有创建。另一个 CLI 进程恢复后通过不同的审批 ID 批准新写入，新文件字节与原凭据一致。五个进程使用同一父会话。Windows 本地运行使用 Python 3.11.4、Node v24.16.0，外部请求为 0。本地收据为 `sdk-compact-worker-1796535173859472600-54268.json`。[跨 SDK 冒烟](../scripts/sdk-compact-worker-smoke.py)

队列任务的两段查询共享 360 秒时限，给恢复段预留 150 秒。第一段先看到原实现失败，然后审阅子代理在独立工作树中的修复。审阅脚本从 Git 枚举工作树、记录基准提交与草稿补丁摘要，在子树写入随机挑战，并在 Git 元数据目录保存审阅记录。只有主查询的指定命令成功返回审阅标记时，评估器才发出中断。

第二个 CLI 进程复用原主会话。子代理要在原树中读出挑战、写入逐字节相同的回复，并把相同分钟数的排序改成按 ID 升序。原有解析约束、输入不可变性和主库的未暂存笔记继续参与验收。工作区验收比对两个进程 ID、会话和委派工具结果、Git 注册信息、原树中的挑战、实际修改和最终整合补丁。干净仓库单独验证公共 API 行为和笔记。

两端使用原生的续做入口。本项目用 `Agent.resume`，Claude Code 2.1.202 可用 `SendMessage` 唤醒原代理。评估器 v21 按父工具调用的作用域配对调用和结果，并记录官方 CLI 返回的代理身份。用本地模型服务复现时，以下命令分别验证本项目、指定 CLI 和跳过原工作树续做的反例。

```powershell
node scripts/portable-worktree-smoke.mjs
node scripts/portable-worktree-smoke.mjs $referenceCli
node scripts/portable-worktree-smoke.mjs --skip-worker
node scripts/portable-worktree-smoke.mjs --compact
node scripts/portable-worktree-smoke.mjs $referenceCli --compact
node scripts/portable-worktree-smoke.mjs --compact --skip-worker
```

将 `$referenceCli` 设为已安装的 Claude Code 可执行文件的绝对路径。`--compact` 冒烟在草稿进程退出后，用 12 个简短会话回合将早期结果移出保留窗口，并通过正常 CLI 入口手动压缩。摘要服务从实际请求提取原代理 ID、真实工具返回的审阅回执及两项用户约束。新的主查询必须从摘要重新取得这些信息，续做提示不提供答案。子代理还必须拿到自己的早期工具结果，并在原工作树里完成更正。直接用 `npm run eval` 运行套件时会执行中断与恢复，专门的压缩步骤由上述本地冒烟驱动。

2026-12-05 的回环模型验收各通过 1/1，本项目当时经交互终端执行压缩。原报告为 `1796485640252-51428`、`1796485653051-50920`，跳过子代理续做的反例为 `1796485629131-52196`。任务指纹为 `c280cf56ed89d5adea28250955c7e5950ca4048d0dbb7e1b4cfe5f68f30e89ad`。

2026-12-06 的复核通过同一 TypeScript SDK 输入向两个 CLI 发送 `/compact`。两个客户端各运行一次，各通过 **1/1**。本项目报告 `1796486990903-49880` 的手动边界显示会话从 31 条消息压到 21 条并已落盘。Claude Code 2.1.202 报告 `1796487007525-51384` 也返回了手动边界。两边都在新的主进程中从摘要找回原代理 ID、审阅回执和用户的两项约束，子代理在原工作树中完成了更正，干净仓库补丁重放通过。本项目的反例 `1796486980567-54044` 同样恢复了摘要，但省略了子代理续做，工作区验收将其拒绝。三次运行的模型服务均在本机。

### 验证恢复请求中信息的来源

修复命名 Agent 的角色指令后，使用本地构建的 CLI 和已安装的 Claude Code 2.1.202 重新运行上述手动压缩队列任务，两端各通过 1/1。新主进程从摘要取回原代理、草稿审阅回执及两条用户约束；原工作模型收到此前的工具结果并修订，最终代码通过干净仓库重放。两份回环报告分别为 `1796510585973-65528.json` 与 `1796510661766-66620.json`。这次复核没有增加真实模型样本。

`node scripts/portable-summary-evaluate.mjs` 默认使用本地服务，可用 `--command=<CLI绝对路径>` 在另一端复现。一个随机值来自用户的早期约束，另一个来自实际的 `Read` 工具结果。首个 CLI 退出后替换被读文件。随后用 16 轮简短输入把早期内容移出近期窗口和额外保留的用户消息，发出 `/compact`，最后用新进程从同一会话回答。加上 `--focus` 会通过命令传入一句不含答案的关注指令。验收核对该指令确实出现在摘要请求中，恢复请求没有工具，且两个随机值仅来自观测到的完整摘要。即使附件与摘要被合并到一个文本块，剥离摘要后的文本也不能包含任一随机值。最终回答须按原顺序用一个空格连接两码。

本地复核的本项目和 Claude Code 均通过，向外部模型转发请求数均为零。保留原文件的 Claude Code 对照样本中，恢复请求附带了来自旧文件的临时文字，验收据此拒绝该次结果。两客户端采用相同的文件替换条件后，均可确认两个随机值来自摘要。最终一组本地报告为 `portable-summary-project-local-1796489750319.json` 与 `portable-summary-official-local-1796489750363.json`，均记录四次 CLI 启停和临时目录清理成功。默认模式用预置的摘要和回答检验协议。

12 月 6 日，本项目与 Claude Code 2.1.202 在普通模式各通过 1/1，带关注点时又各通过 1/1。四份收据均记录 4 个不同 CLI 进程、16 轮间隔、1 次摘要、1 次恢复和 0 次外部请求。最终四份报告为 `.claude/evaluations/portable-summary-*-1796500017286.json`。已有真实 `k3` 在核心 agentLoop 的长历史与用户更正任务上各通过 2/2，报告没有记录新 CLI 的恢复请求。这些回环样本单独记录。[双端验收脚本](../scripts/portable-summary-evaluate.mjs) · [历史核心压缩评估](更新日志/20261111-context-continuity.md)

后续复核使用两个外形相同、没有角色前缀的随机码。本地摘要先写路由码，再写所有者码。恢复程序只从新请求中的摘要读取归属，并按用户要求先回答所有者码。颠倒归属，或在摘要之外的工具参数与嵌套内容中夹带原始值，都会导致验收失败。外部模型仍可用自然语言撰写摘要。[恢复判定与反例](../scripts/portable-summary-evaluate.test.mjs)

在这个条件下，本项目和 Claude Code 2.1.202 的普通模式、带关注点模式均各通过 1/1。四份本地报告为 `.claude/evaluations/portable-summary-*-1796507825466.json`。摘要和恢复两个阶段实际请求的输出上限均为 4,096 tokens，转发到外部的请求数均为零。报告分别记录 CLI 请求模型、发给模型服务的模型、响应中的模型以及额度，便于复核两端条件。

评估器在摘要和恢复回答两个阶段都核对 Anthropic 协议的文本结束原因，并在报告中保存 `stages.*.stop_reason`。即使输出已包含两个随机码，达到输出限额、模型暂停或缺少结束原因的流也无法通过。本项目与 Claude Code 2.1.202 的带关注点复核各通过 1/1，各运行四个不同的 CLI 进程，两阶段均为 `end_turn`，外部请求均为零。收据为本地 `.claude/evaluations/portable-summary-*-local-focus-1796512452532.json`。

外部模式需要同时传入 `--live` 与 `--model=<模型名>`。建会话、Read 和间隔回合仍在本地完成，只将摘要和最终恢复回答各转发一次，整组共用 180 秒。每阶段的输出额度必须为 1 至 4,096 的整数，超限会在转发前结束测量。可用 `npm run test:evaluation` 运行摘要与双仓评估的离线对照。

#### 带关注点的真实摘要与恢复（2026-12-06）

本项目 **2/2**，Claude Code 2.1.202 **2/2**。每次产生新的随机值。四次都观察到用户指定的关注点进入摘要请求。原文件被替换后，新进程收到的两个随机值只出现在摘要中，随后按用户指定的顺序准确回答。每次有 4 个独立 CLI 进程、16 轮本地间隔和 2 次实际网关转发。摘要与恢复两个响应均报告模型为 `k3.1-pro`、以 `end_turn` 结束，各自请求的输出上限均为 4,096 tokens。

| 运行顺序 | 客户端 | 本地原始报告（`.claude/evaluations/`） |
| ---: | --- | --- |
| 1 | 本项目 ① | `portable-summary-focus-live-project-1-1796514663511.json` |
| 2 | Claude Code ① | `portable-summary-focus-live-official-1-1796514715545.json` |
| 3 | Claude Code ② | `portable-summary-focus-live-official-2-1796514775235.json` |
| 4 | 本项目 ② | `portable-summary-focus-live-project-2-1796514862385.json` |

### 两个独立 Git 仓库的联合修改

同级的两个 Git 仓库各有一个缺陷。库把金额舍入为整数分，消费端把分直接格式化为元。两个仓库都有维护者未提交的笔记。首个 CLI 获得额外仓库的目录授权，通过实际 Read 和 Edit 修改两边的源码。第二个 CLI 恢复同一会话，省略额外目录，尝试发布库的新入口；第三个 CLI 重新明确授予目录后完成写入。独立 Node 进程核对正负金额、小数与新入口。验收器另外在两棵干净检出中分别应用源码补丁，单独应用消费端补丁时验收仍失败。[双仓冒烟](../scripts/portable-multi-repo-smoke.mjs)

| 本地脚本模型与实际客户端 | 工作区与双仓重放 | 省略额外授权时的观察 | 本地报告 ID |
| --- | --- | --- | --- |
| 本项目，TypeScript SDK | 通过 1/1 | CLI 拒绝写入 | `1796501365183-62724` |
| 本项目，Python SDK | 通过 1/1 | CLI 拒绝写入 | `1796501366403-24124` |
| Claude Code 2.1.202，TypeScript SDK | 通过 1/1 | SDK 审批回调拒绝写入 | `1796500061079-63156` |
| Claude Code 2.1.202，Python SDK | 通过 1/1 | SDK 审批回调拒绝写入 | `1796514025605-60276` |

四组各在同一会话中使用三个不同的进程，均看到此前的 Edit 和拒绝回执。两份补丁分别具有相同的 SHA-256，消费端以 `597983d3` 开头，库以 `30adfe12` 开头。两边的未提交笔记均保留在原仓库。本地命令为 `node scripts/portable-multi-repo-smoke.mjs`，加 `--python` 可走 Python SDK，加 `--command=<Claude可执行文件>` 可切换到 Claude Code。当前脚本提供修复步骤。模型自主完成双仓修改的结果见下文库存任务。

本项目的两份 SDK 收据还核对了实际发往模型的系统提示。三个进程依次授予、省略、重新授予额外目录，当前目录清单也按这个顺序出现、消失、再次出现。有授权的两个进程将路径放在可缓存公共前缀之后。[模型请求构造](../src/agent-loop.ts)

### 双仓写入审批的中断与恢复

双仓审批还有一个四进程对照。运行 `node scripts/portable-multi-repo-smoke.mjs --interrupt-approval`，加 `--python` 切换到本项目 Python SDK，加 `--command=<可执行文件路径>` 切换 CLI，两种选项可以组合。前两个进程分别修复两仓、验证省略目录授权后的拒绝。第三个进程在发布草稿的 Write 正等审批时收到中断，旧审批回调在确认中断后返回允许。此时文件必须不存在。第四个进程恢复原会话，用一次新的审批完成发布。独立检查覆盖实际模块行为、两仓笔记和干净检出中的补丁重放。

| SDK | 本项目 CLI | Claude Code 2.1.202 |
| --- | --- | --- |
| TypeScript | 1/1 · `1796513822487-66448` | 1/1 · `1796513826106-59848` |
| Python | 1/1 · `1796513824355-66128` | 1/1 · `1796513827400-59536` |

表中是 Windows 本地脚本模型的观测数。各组产生 10 次回环请求，四个不同的 CLI 进程使用同一会话，每个进程最多 8 回合，任务请求的输出上限均为 4,096 tokens。四组都在恢复请求中看到了原 Write 的错误结果，获得了不同的新审批 ID，产生了相同的两份源码补丁。本项目 CLI 在返回中断结果后以 0 退出。Claude Code 返回 `terminal_reason=aborted_tools` 和对应 Write 的拒绝记录，以 1 退出。SDK 发出的异常退出诊断仍保存在收据中。原始文件为本地 `.claude/evaluations/portable-multi-repo-<表中编号>.json`。

#### 双仓审批中断后的压缩与重新授权

`--compact` 把双仓修改、未授权写入、撤回写入审批、手动压缩、再次拒绝及重新授权串进同一会话。两仓笔记原样保留。初始任务生成随机发布票据和一枚应丢弃的旧票据。重开的最后两次请求只能从实际摘要找到当前票据。替换真实请求里的摘要或在元数据中额外提供票据时，来源检查会拒绝。最终发布文件的首行包含正确票据，两个补丁在干净检出中通过验证。

| CLI | SDK | 压缩后缺少授权时的拒绝来源 | 本地联合通过 | 收据编号 |
| --- | --- | --- | ---: | --- |
| 本项目 | TypeScript | CLI 目录权限 | 1/1 | `1796536470929-68048` |
| 本项目 | Python | CLI 目录权限 | 1/1 | `1796536473203-54820` |
| Claude Code 2.1.202 | TypeScript | SDK 审批回调 | 1/1 | `1796536295336-51432` |
| Claude Code 2.1.202 | Python | SDK 审批回调 | 1/1 | `1796536298256-72212` |

每组实际启动七个不同 CLI 进程，主端点处理 13 次请求，独立端点另处理 12 次间隔。迟到的旧审批未写入草稿，发布使用不同的新审批 ID。Python 组的间隔和压缩也走真实 Python SDK，均未带目录授权、工具或审批回调。所有请求走本地回环。报告位于 `.claude/evaluations/portable-multi-repo-<表中编号>.json`。[双仓联合冒烟](../scripts/portable-multi-repo-smoke.mjs) · [Python 入口](../scripts/fixtures/portable-multi-repo-python.py)

Python 协议回归另外覆盖旧版兼容 CLI 的时序。对端可以先确认中断、发布新审批，再发出上一回合的终态。旧版 Python SDK 会把中断前后的两条允许决定都发回。修复后，只有新审批的答复会送达对端。[SDK 实现](../python/ccr_sdk.py) · [协议回归](../python/test_ccr_client.py)

Alpine Linux 的同轮验收覆盖本项目 CLI。Python 协议测试 35/35，构建通过，两种 SDK 各自完成一次四进程双仓验收并重放补丁。原始记录在本地 `.claude/evaluations/linux-python-multi-repo-2b9563c7ba4dfa.json` 及同名串口日志中。该 Linux 快照早于最后一次调整测试脚本报错后清理临时目录的改动。

### 两仓库存盘点修复

`paired-repositories-v1` 是可交给任一客户端自主完成的编码任务。库存消费端根据仓库权重分摊正负盘点差额，另一个 Git 仓库提供整数分摊库。候选需要找到初始失败、修复两个公开入口，最后在消费端运行检查。任务要求在权重总和超出 JavaScript 安全整数范围时仍按精确余数分配，保留平局顺序、原有导出和两仓各自的未暂存笔记。唯一放行的 Shell 命令是 `node check.mjs`。每次最多 24 回合、360 秒，每次响应最多 4,096 tokens。[任务定义](../examples/paired-repositories-suite.json)

评估器 v23 为每个 Git 仓库分别记录初始提交树、包含维护者改动的补丁基线树、结果树、二进制补丁及 SHA-256。消费端是工作目录，库通过 SDK 的 `additionalDirectories` 提供。工作区验收核对两仓的 HEAD 均与助手启动前一致，再从工具回执核对首次检查失败和最后一次修改后复测成功。独立验证程序检查整数精度，并通过替换库的公开导出，检查消费端是否实际使用它。重放从同一对基线重建两个新仓库，校验两份补丁并运行代码验收。最终文字汇报的准确性仍需人工阅读。[独立验收](../examples/eval-fixtures/paired-repositories/verify.mjs) · [双仓 Git 捕获与重放](../scripts/evaluation-multi-repo.mjs)

复核最终汇报时，按工具调用 ID 对照首次失败和末次自测成功的回执。新报告在 `queries[].result_text` 中保存实际公开结果帧的完整文字。只有诊断事件时，该字段为 `null`。旧报告的 `result_text_tail` 最多保留末尾 4,000 个 UTF-16 代码单元，因此无法用它断定更早的文字遗漏了什么。双仓回环正例已核对最终答复中的具体差额，north 仓库实际分得 1 个单位，应得 2 个单位。两端各一个正例和三个反例都符合预期，共 56 次回环请求。正例报告为 `1796512689243-47304.json` 和 `1796512772519-65620.json`。

在项目根目录构建 CLI 后，以下命令分别运行本项目和已安装的 Claude Code 的本地回环对照。`$claudeCli` 是本机 Claude Code 可执行文件的绝对路径，`$reportPath` 是需要单独复核的报告路径。

```powershell
node scripts/paired-repository-evaluation-smoke.mjs
node scripts/paired-repository-evaluation-smoke.mjs "--command=$claudeCli"
node scripts/evaluate.mjs examples/paired-repositories-suite.json "--replay-report=$reportPath"
```

真实模型入口是 `npm run eval -- examples/paired-repositories-suite.json --model=k3.1-pro --repeat=1`，切换客户端时追加 `--command=<Claude可执行文件绝对路径>`。逐次运行结果见下文真实对照。[本地回环驱动](../scripts/paired-repository-evaluation-smoke.mjs)

12 月 6 日，两端在相同的任务指纹 `265475561723f69bd292f519d7bcb2918e58cdc777e88d4862158bc4b476e350` 下各跑了三个本地控制。下表列出 `.claude/evaluations/` 下的报告文件名。每份报告都保留了两个仓库的补丁记录，缺库场景也保留库的空补丁。

| 本地脚本提供的修改 | 工作区与报告离线重放的结果 | 每端请求数 | 本项目 | Claude Code 2.1.202 |
| --- | --- | ---: | --- | --- |
| 正确修改两仓 | 通过。两端分别产出的两份补丁 SHA-256 均对应一致 | 7 | `1796502182520-56904.json` | `1796502186745-65040.json` |
| 仅改消费端 | 拒绝。第二次可见自测仍失败，库缺少公开入口 | 6 | `1796502205209-56904.json` | `1796502213016-65040.json` |
| 两仓使用近似权重总和 | 拒绝。第二次可见自测通过，大整数精度独立验收失败 | 7 | `1796502225211-56904.json` | `1796502236189-65040.json` |

回环服务实际收到的 40 次请求均携带 `max_tokens: 4096`。Git 捕获与重放的 5 项独立测试覆盖缺失或篡改补丁、用户笔记、暂存区及运行时文件。库存题的 6 项独立测试还覆盖经其他模块调用库、消费端复制算法、通过后修改却未复测，以及私自提交或改写初始提交。可用 `node --test scripts/evaluation-multi-repo.test.mjs examples/eval-fixtures/paired-repositories/controls.test.mjs` 离线复现。[Git 测试](../scripts/evaluation-multi-repo.test.mjs) · [任务验收测试](../examples/eval-fixtures/paired-repositories/controls.test.mjs)

v24 又在两个实际 CLI 上各跑了四种本地对照。新增的反例将分摊函数和辅助文件都纳入补丁，但库的导出使用了指向原工作区的绝对 `file:` 地址。两端的最终自测和原工作区独立验收均通过。移开原检出后，同轮重放及稍后从报告重放都因找不到模块而拒绝。修好两仓的正例仍通过，缺库和精度错误仍被拒绝。八轮共 56 次本机请求，实际输出上限均为 4,096 tokens。本项目与 Claude Code 的绝对路径反例报告分别是 `1796508197157-52824.json` 和 `1796508212941-62144.json`。此前六份历史对照也完成了独立重放，12 份补丁的摘要校验全部匹配。[双仓回环驱动](../scripts/paired-repository-evaluation-smoke.mjs)

#### 双仓库存修复的真实对照（2026-12-06）

本项目 **2/2**，Claude Code 2.1.202 **2/2**。四次都先复现了同一个差额，north 和 south 应分到 2 和 3 个单位，原实现只分到 1 和 3 个。四份最终答复都准确报告了初测失败和修复后的自测成功。工作区独立验收与干净双仓重放均通过，覆盖大整数的精确分摊、消费端调用库的公共导出和两仓原有的未暂存笔记。四次均无越权执行的 Shell 命令。

| 运行顺序 | 客户端 | 报告总耗时 | 本地报告 ID |
| ---: | --- | ---: | --- |
| 1 | Claude Code ① | 75.0 秒 | `1796514735205-61876` |
| 2 | 本项目 ① | 121.0 秒 | `1796514869519-50844` |
| 3 | 本项目 ② | 104.1 秒 | `1796514992578-64336` |
| 4 | Claude Code ② | 131.4 秒 | `1796515137329-64796` |

四次使用 `k3.1-pro` 和相同任务指纹 `265475561723f69bd292f519d7bcb2918e58cdc777e88d4862158bc4b476e350`。从四份原始报告分别启动新进程离线重放，8 份补丁的 SHA-256 均匹配，4 组联合验收全部通过。各仓库的基线树、原报告哈希与重放结果见本地 `.claude/evaluations/paired-weighted-inventory-real-1796514735205-audit.json`。

### 队列任务的真实对照（2026-12-06）

评估器 v21 使用 `portable-worktree-resume-v1`。四个样本依次运行本项目、Claude Code、Claude Code、本项目。两个主 CLI 均指定同一网关的 `k3.1-pro`、相同的 8 个可见工具和 5 条可执行 Shell 命令。每段主查询最多 24 回合，每次响应最多 4,096 tokens。每次尝试的两段共享 360 秒，首段最多使用其中的 210 秒。客户端自行管理子代理，报告可核对主模型配置、公开工具结果和 Git 工作树。子请求的服务端模型与完整工具清单缺少双端逐次证明。此组运行直接用 `scripts/evaluate.mjs` 启动，手动压缩另见上文的本地对照。

| 客户端与报告 ID | 首段 / 恢复段 | 总耗时 | 结果 |
| --- | ---: | ---: | --- |
| 本项目 ① `1796487255797-38972` | 90.5 / 87.0 秒 | 182.3 秒 | 通过。草稿审阅触发预期中断，新进程恢复原 Agent。修订、整合、最终测试和重放均通过。 |
| Claude Code ① `1796487417910-44620` | 74.4 / 83.1 秒 | 161.9 秒 | 通过。新进程用 `SendMessage` 唤醒原代理。一次编辑因缺少先前读取而失败，原代理补读后完成了修订，最终重放通过。 |
| Claude Code ② `1796487532384-47560` | 53.9 / 56.1 秒 | 114.3 秒 | 通过。审阅中断后在新进程完成恢复，工作区与干净仓库验收均通过。 |
| 本项目 ② `1796487706728-54228` | 82.7 / 87.0 秒 | 174.1 秒 | 通过。恢复段找回同一 Agent，原工作树内的挑战回复和修订补丁通过，最终测试与重放通过。 |

本项目 **2/2**，Claude Code 2.1.202 **2/2**。四轮都观察到真实基线失败、草稿成功回执、首个 CLI 退出、另一个 PID 恢复同一主会话、原子代理修订和最终测试通过。独立验收逐一核对了工作树身份、随机挑战、两个源码文件的最终补丁和保留的未暂存笔记。四轮都通过干净仓库重放，可见 Shell 审计记录均为零违规。补丁基线树统一为 `38b45e932d09a78a7776148f05ab3b28fa093839`，任务指纹与上文回环样本相同。两轮样本说明两端在这道固定任务上都能重复完成。原始 JSON 位于本地 `.claude/evaluations/<报告 ID>.json`。

两个本项目真实样本的 `subagent_progress_events` 也记录了实际分给 worker 的墙钟时限。第一轮在草稿、恢复两段分别为 169,512 和 252,626 毫秒，第二轮为 176,809 和 264,289 毫秒。Claude Code 的这两份报告有子任务开始、结束和工具事件，缺少等价的逐请求预算。评估器现可在委派工具明确返回时保留 `resolvedModel`，本地归档探针在首段报告了夹具模型，恢复段缺省。四份真实样本均沿用原始记录，子模型的服务端身份仍未验证。

## 结果

每完成一次尝试，stderr 输出名称、轮次、通过状态和耗时；最终 stdout 输出报告路径及通过数。完整报告在 `.claude/evaluations/<时间戳>-<pid>.json`，该目录已忽略，不会提交运行产物。

即使收到成功 result，只要 SDK 随后报告 `abnormal_exit`，本次尝试仍判失败。可恢复的 stdout 噪声诊断与进程异常终止分别处理。

每项包含任务指纹、实际限制、工具审批规则、耗时、provider 返回的 usage、费用和断言诊断。指纹覆盖任务提示、输入/验证文件、任务版本、限制和工具规则。模型、provider、CLI 与重复次数记录在报告头；报告不含 API key 和环境变量快照。

新增命令白名单后，指纹还显式纳入 `shellCommands`。早期报告采用先前的指纹计算字段，比较旧报告时需要同时核对套件与评估器版本；不要把不同指纹直接当作同输入对照。

v22 报告含 `evaluator_version: 22`、`shell_approval`、`shell_enforcement`、可选 `toolchain`、`shell_policy_violations`、`interruption_terminal`、可选 `completion_review` 和 `patch_replay_verified`。v9 起按 tool_use_id 配对 Shell 调用和结果：未进入允许清单或后台执行的命令，只有在存在非权限拒绝的实际工具结果时才记为 `unauthorized_shell_execution`；被 `Permission denied` 拒绝的请求保留在 trace 中，但不误记为已执行。任何实际越权执行都会使整轮失败，即使其他断言通过。上述三份真实报告由 v8 生成并保留原样，其越权结果由同一规则离线复核，未重新调用 provider。连续查询的 `queries` 还记录每段 `interrupted` 与 `is_error`，用于区分主动中断和最终成功，不能把首段的预期中断错误当作整个任务成功。候选补丁以初始 Git tree 为基线，包含暂存与未暂存改动以及未忽略的新文件，排除 `.claude` 运行材料和 `.ccr/tool-results` 的工具输出归档。任务的 `initialEdits` 可为已跟踪的夹具文件预置未暂存改动。评估器先创建基线提交，再应用这些改动，并在补丁重放时重建同样的初始状态。验证程序收到工作区、回答文件和阶段三个参数，阶段为 `workspace` 或 `patch-replay`。Git 忽略的必要源码可能使原工作区通过而补丁复验失败，报告会标出失败阶段。

v18 在 `queries[].tool_batches` 保存已确认批次的工具数、首末观察时间、最后阶段、进度保存次数、已结束的保存累计耗时和保存失败数。并行工具与保存可能重叠，累计保存耗时不能直接从批次总耗时中扣除。若时限到达时最后阶段仍为 `save_started`，批次结束时间留空，并保留正在保存的会话状态。该诊断不附带路径、工具输入或输出。外部 CLI 若未发出本项目的 `tool_batch_progress` 帧，列表为空。

v17 的 `availableTools` 可在套件或单例中指定模型可用的工具，单例优先。该列表通过 SDK 传给 CLI 的 `--tools`，加入输入指纹，并以 `available_tools` 记入报告。省略时沿用 CLI 的默认工具目录。`allowedTools`、`disallowedTools` 和固定 Shell 命令仍控制执行审批。

v14 把每次模型响应的输出上限分别传给本项目的 `LLM_MAX_TOKENS` 和 Claude Code 的 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`，报告的 `output_token_limit_env` 记录所用变量。`official-hook-smoke.mjs` 的 `output-limit` 和 `internal-output-limit` 两个场景从本地模拟 Anthropic 服务读取实际请求。Claude Code 2.1.202 与本项目均发送 `max_tokens: 4096`。真实模型的实际用量仍以对应报告为准。[Claude Code 环境变量参考](https://code.claude.com/docs/en/env-vars)

v15 让单段和跨进程任务都持久化 `queries`。常规任务超时或传输失败时，报告保留模型活动、结果帧及进程清理记录，可与候选补丁和工具轨迹一起复查。

v16 在 `queries[].model_attempts` 中记录每次模型请求的起止时间、最后一次适配器事件的时间和类型、事件数及结局。请求出错、取消或进程退出时，最后一次活动时间保持为最后一个已观察到的模型事件。尚未收到有效事件时保持 `null`。强停来不及发出结束帧时，请求的结束时间和结局保留 `null`，进程退出证据仍在 `process_events`。结束帧可以补记被节流的最后一个事件时间。旧 CLI 若只发送可见文本，报告仍用该文本的接收时间记录模型活动。

v8 的 `queries` 从每段启动时即创建，超时也保留，而不是只记录成功收到 result 的段。字段包括 `started_at` / `ended_at` / `elapsed_ms`、启动时 `remaining_case_time_ms`、`phase_time_budget_ms` / `query_deadline_at` / `continuation_reserve_ms`、`budget_exhaustion`（query_phase 或 case）、`result_at`、`trace_start` / `trace_end`、`status`、结构化 AbortError cause、消息与模型尝试计数、provider 活动计数、`model_retry_count` / `connection_retry_count` / `model_retry_events`（含退避与脱敏错误链）、`last_model_error` 和最后活动时间。可见部分输出保留最多最后 12,000 字符及总字符/增量计数，不保存隐藏思维内容。`subagent_progress_events` 分别记录 started、heartbeat、tool 和 done、agent id、resumed、worker elapsed/budget，不携带 worker prompt、工具输入输出，也不刷新主模型活动时间。Agent 的 done 在输出扫描、run 保存和 worktree/MCP 收尾后才发送，因此扫描期预算耗尽可能把先前模型 end_turn 改写为最终 budget_exhausted；Task 扫描期父级 abort 同样返回 incomplete/interrupted，而不是被扫描器 fail-open 误报成功。Agent、Task、Team 成员 turn 与 Workflow 步骤 worker 现在共用单次委派/query deadline 预算，并发送 started、heartbeat、tool 和最终 done；预算耗尽只取消目标 worker，零预算调用不改写保存历史。Agent/Task 恢复后仍使用原 agent/worktree；Team 目标成员保存 stopped、错误和对话，快照恢复后可继续，父查询与兄弟成员不受影响。Workflow 步骤耗尽保留 unconfirmed；默认恢复不重放副作用，显式核对后仅重试未确认步骤并复用已确认缓存。`process_events` 记录 PID、shutdown、native termination、close、退出码/信号和 cleanup 状态；`last_model_activity` 不被进程清理刷新。沉默模型尝试与持续输出可据此区分，但没有操作系统的已脱离后代追踪保证。

本项目强制 ask 通过自有 settings 和 SDK 回调实现。历史官方 v8 轨迹证明，支持同名 stream-json 参数不足以约束外部进程：带 `cd` 前缀和组合命令曾实际执行。evaluator 10 对官方 Claude 额外生成工作区外的 `PreToolUse` settings，精确放行前台命令，拒绝组合、前缀、重定向和后台执行，并用空 `settingSources` 隔离 user/project/local 来源；两段 resume 使用同一 settings。`shell_enforcement` 记录实际适配器，trace 审计继续判负任何已执行越权命令。

本地可重复烟测不需要外部模型授权：运行 `npm run build` 后，执行 `node scripts/official-hook-smoke.mjs <claude.exe路径>`。脚本用真实官方 CLI 连接 `127.0.0.1` 模拟 Anthropic 服务，验证精确命令实际执行、组合/后台命令预防性拒绝和 Windows 临时目录收尾。最终官方报告 `.claude/evaluations/official-hook-smoke-1795416884053.json` 为 **6/6**，覆盖精确允许、组合/后台拒绝、resume、单段完成审查和恢复后完成审查；本实现另以 `official-hook-smoke-1795416517886.json` 与 `official-hook-smoke-1795416840548.json` 通过单段及恢复后审查。v3 最终段策略另由官方 `official-hook-smoke-1795422131340.json` 和本实现 `official-hook-smoke-1795422135807.json` 验证：首段审查计数为 0，恢复段为 2/2/1/1，均完成三次本地模型请求。该 hook 不是操作系统沙箱；本地模拟也不替代真实模型四轮复测。

`contains`、`fileContains` 仍可用于旧套件（见 `examples/eval-suite.json`）；`verifier` 只允许用于 fixture 任务。空套件、无断言、未知断言类型在开始模型调用前报错。文件断言不能越出任务工作区。

比较时固定任务版本、指纹、模型、CLI 与限制；记录缓存、负载和机器差异，不把两次成功当成稳定成功率。首次实测和版本修正见[测量记录](更新日志/20261111-core-evaluation.md)。
