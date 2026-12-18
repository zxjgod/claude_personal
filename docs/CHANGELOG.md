# 更新日志 (Changelog)

> 安装版本以 `package.json` 的 `version` 为准。每个版本使用 `## v版本号` 标题，并提供非空的“使用影响”段落；构建会校验当前版本。旧版和未标明版本的记录保留为历史资料。

## v1.6.1

### 使用影响

- **回合与命令行**。TUI、`--no-tui` 与 `-p` 统一采用命令行优先的回合上限。结果帧的 `num_turns` 计入最后一次回答。无效的限额或输入输出格式在调用模型前报错，详细模式横幅显示当前包版本。
- **Shell 执行**。策略文件无效时拒绝执行命令。Windows 原生模式要求受限令牌，启动失败不会回到普通进程。目录与网络限制见[局限性说明](局限性说明.md)。
- **SDK 与发布包**。TypeScript SDK 支持 `bare: true`。发布包排除测试声明，未随包分发的说明改为仓库链接。
- **会话与工作树**。工作树内切换子目录后，附件、文件工具与审批预览使用同一目录。项目记忆按来源仓库读取和归档。`--resume` 找不到指定会话会停止，`--continue` 按更新时间选择，`--session-id` 保留明确指定的新 ID。
- **上下文和费用**。压缩旧工具结果后重新判断是否需要模型摘要。SDK 输入的 PDF 按转换后的文本与页面估算。会话、循环与共享预算采用同一套缓存计费逻辑。
- **扩展与运行环境**。技能短目录按模型可调用性筛选。可兼容的端点支持按需加载 MCP 定义。`/status` 展示媒体能力来源和 Shell 目录。原生沙箱下，Bash 工具只向模型提供前台选项。
- **委派与评估**。可按主查询限制子代理总调用次数和累计 token。使用 `npm run eval:review` 离线检查审查对照流程。[预算和实测说明](深度使用指南.md#共享预算与审查分工)。

- **子 Agent 审查用量**。内置探索和审查角色默认使用低推理档，读取普通文本时按页返回，默认每页 100 行。审查主循环上限为 12 轮，最后 3 轮提示剩余轮数。K3.1 Pro 的 Messages 请求会带上实际档位。运行详情显示调用次数、累计输入、输出和缓存，历史恢复也受会话并发上限约束。

- **TUI 子 Agent 状态**。输入框和快捷键提示下方按列显示角色、下一项待办、耗时和 token 用量。嵌套任务折叠为数量。恢复会话后，用 `Alt+A` 或 `/agents` 可查看历史任务与结果，也可停止运行中的子 Agent。恢复子 Agent 后，耗时和用量都按本次调用统计。

- **Windows 命令语法**。`Bash` 工具明确向模型说明它使用 `cmd.exe`。遇到 `cd /d/项目` 这类 Git Bash 路径时，工具会提示正确的 Windows 调用方式。

- **统一子代理工具命名**。模型工具列表使用 `Agent`，旧 `Task` 调用和配置作为兼容别名。委派、取消与恢复共用一套运行逻辑。

- **子代理调度**。前台和后台委派共用会话并发额度。主代理可通过 `SendMessage` 向正在运行的子代理追加指令，也可按同一 ID 恢复已结束的子代理。后台结果自动通知委派者，支持通过 `TaskStop` 取消。新增只读的 `Plan` 角色。详见[子代理使用说明](深度使用指南.md#二子代理深度使用)。

- **收敛六条斜杠命令**（2026-12-07 本地增量）。会话配置并入 `/status`，每轮 token 显示并入 `/cost`，精简导出并入 `/export`，API 配置切换并入 `/model`。按 `?` 或运行 `/help keys` 查看快捷键和自定义绑定。子代理分叉可由 AI 通过 `Agent` 或 `task` 发起。

- **终端主题配色**（2026-12-07 本地增量）。命令输出、选择器、权限提示、历史搜索和代码高亮采用薰衣草紫与玫瑰紫，深浅主题分别取色。

- **方向键选择斜杠命令和选项**（2026-12-07 本地增量）。输入 `/` 后按 ↑↓ 和 Enter。主题、权限模式等可以直接选择，目录和搜索词可在独立输入框填写。`/release-notes`、`/commands` 和 `/recap` 已移除。

- **父会话强停后可找到仍在执行的子代理**（2026-12-03 本地增量）。恢复原会话时，模型可根据原工具调用中的恢复提示，继续各子代理的工作树和已保存进度。

- **持久化单次任务可在原会话续投递**（2026-12-03 本地增量）。单次 cron 与相对延时任务在会话队列落盘后移除登记，强停后可由同一会话继续。旧版待投递记录也可以迁移到持久化会话。

- **持久化周期任务中断后可继续入队**（2026-12-03 本地增量）。调度器保存触发分钟和目标会话，原会话恢复后会接续尚未确认的入队操作。

- **压缩后的会话仍能定位工具结果归档**（2026-12-03 本地增量）。新进程恢复会话时，模型可以通过 `Read` 找回已经移出上下文的原始输出。

- **超大工具结果可归档后继续**（2026-12-03 本地增量）。遇到上下文超限时，模型可收到较短的结果预览，并通过 `Read` 分页查看工作区中保存的原始输出。

- **摘要超限时可分段压缩**（2026-12-03 本地增量）。新一段接续先前的摘要，工具调用与结果保持成组。全部分段完成后才写入压缩后的会话历史。

- **压缩优先保留结果未知操作的原始请求**（2026-12-03 本地增量）。跨进程恢复后，模型可以同时看到原来的文字与图片、后来给出的更正，以及仍需要核对的工具结果。

- **SDK 可撤回单条工具审批**（2026-12-03 本地增量）。当 Team 回合被停止时，CLI 按请求 ID 通知 TypeScript 和 Python SDK 取消对应审批回调。父回合与其他审批可继续。

- **停止 Team 回合会撤下交互审批**（2026-12-03 本地增量）。TUI 保留其他审批的顺序。纯终端和管道输入会释放旧审批对键盘和下一行输入的占用。

- **Team 回合可跨进程停止**（2026-12-03 本地增量）。恢复同一会话后，可以用 `task_stop` 请求执行进程停止指定成员。`task_get` 可读取正在运行和已停止的状态。已完成的工具结果会保留，其他成员可以继续执行。

- **回退在进程强停后可继续**（2026-12-02 本地增量）。恢复原会话时，`/rewind` 会补齐未完成的检查点文件恢复和历史发布。

- **回退后的会话历史抵抗迟到保存**（2026-12-02 本地增量）。`/rewind` 按最新已保存的历史核对回退范围，并在同一份会话快照发布截断后的历史和新版本。旧进程需要重新恢复会话才能继续提交回合。

- **回退等待同一会话的文件写入**（2026-12-02 本地增量）。`Write`、`Edit`、`MultiEdit` 和 `NotebookEdit` 在共享锁内校验文件、保存原文并写入。`/rewind` 和交互回退可以在另一个进程提交修改时等待同一把锁。

- **并发恢复的回合有独立文件检查点**（2026-12-02 本地增量）。两个 CLI 提交相同文字时会分配不同的回合编号。交错保存仍按回合开始顺序合并。旧会话视图执行回退时若发现更新回合，会提示重新恢复会话。

- **压缩会话时保留结果未知的工具批次**（2026-12-02 本地增量）。强停后即使触发多次压缩，模型仍能看到原工具调用、同批已确认结果和待核对的操作。

- **SDK 在会话级错误后收尾**（2026-12-02 本地增量）。TypeScript 和 Python 在会话失败后都会关闭自有 CLI，即使消费者暂停读取。错误帧仍可读取，已保存的会话可以在新进程中恢复。

- **交互会话支持插件即时切换**（2026-12-02 本地增量）。安装、启用、停用、卸载与 `/plugin reload` 会刷新当前会话的插件命令、技能、代理、可信 hooks 和 MCP 工具，并停止需要替换的 LSP 进程。`/cd` 会切换工作区的插件组件。

- **移除订阅计费评估套件**（2026-12-02 本地增量）。多模块编码评估继续使用任务目录协作和三包配置继承用例。历史测量保留在更新日志。

- **CLI 强停时清理前台 Bash 与 PowerShell**（2026-12-02 本地增量）。普通前台命令由独立进程监护，CLI 的 IPC 断开后会清理可追踪的命令树。恢复时仍展示未落盘的工具结果，供调用方核对实际状态。

- **并发压缩会保留刚完成的工具结果**（2026-12-02 本地增量）。同一会话的另一进程保存真实结果后，恢复会用它替换待确认占位，保留调用、结果与随后回复的顺序。

- **Marketplace 支持相对来源与组件地址**（2026-12-02 本地增量）。索引和 manifest 均按重定向后的地址解析相对文件，裸 manifest 可下载 MCP 与 LSP 配置。`/plugin list` 按当前启用的包报告 SemVer 依赖缺失和版本不符。

- **插件可从自己的目录启动语言服务器**（2026-12-02 本地增量）。插件 LSP 的 `command` 和 `args` 支持插件根目录变量。不同插件的同名 server 可以同时服务各自的语言。直接修改磁盘配置后，下一次 LSP 查询会清理失效实例。

- **Workflow 可续用人工确认的步骤报告**（2026-12-02 本地增量）。强停后如果已核实某个步骤完成，可以用当前检查点和调用 ID 提交报告。后续运行会标注报告来源并复用它，检查点已变化的确认会被拒绝。

- **SDK 收到会话级失败后停止接受操作**（2026-12-02 本地增量）。TypeScript 停止读取后续输入，Python 持续客户端拒绝新查询。两端结束挂起的控制调用，忽略随后到达的审批请求，并交付原始错误结果。

- **旧 Workflow ID 可继续最新快照**（2026-12-02 本地增量）。使用原运行或后续恢复的 ID 时，都会接续同一运行历史的最新快照。遇到结果未知的步骤，工具会给出最新快照的运行 ID，核对后可显式重试。

- **Workflow 连续恢复保留未确认步骤**（2026-12-02 本地增量）。恢复再次中断时，原快照中未确认的步骤仍需核对。仅复用报告的恢复也生成可继续使用的快照。

- **Workflow 的原运行和后续恢复共享执行权**（2026-12-02 本地增量）。同一台机器上的并发恢复会收到正在运行或清理中的提示。强停后仍需显式重试结果未知的步骤。

- **Agent 和 Task 共享跨进程执行权**（2026-12-02 本地增量）。同一台机器上，一个运行的 Agent 只能由一个进程继续。原进程退出后，可用原 ID 恢复保存的历史和工作树。历史列表会区分正在运行与已中断。

- **Team 回合可恢复工具批次**（2026-12-02 本地增量）。成员完成的工具结果随进度保存。强停后仍未记录的结果标为未知，下一次发送可带着这些记录核对工作区后继续。

- **Team 成员回合有唯一执行进程**（2026-12-02 本地增量）。同一成员忙时，新请求会收到提示。源进程正常结束回合后，后续请求读到最新报告。源进程强停后，新进程可用已保存的成员输入继续。

- **Team 成员交错保存（2026-12-02 本地增量）**：同一会话的多个进程各自更新不同成员时，恢复后可读取双方保存的报告和历史。旧进程的改动不会恢复已删除成员，也不会覆盖同名新成员。

- **会话定时输入并发恢复（2026-11-25 本地增量）**：会话任务到期后先保存队列，再显示排队提示或交给空闲回合。同时恢复同一会话的进程各自领取尚未交付的输入。周期任务的不同分钟分别保留，旧快照保存时会保留另一个进程新排队的输入。进程在保存用户回合前被强停时，输入可在恢复后重新交付。已写入会话的回合保留原记录，恢复后跳过重复交付。

- **后台作业交错保存（2026-11-25 本地增量）**：同时使用同一会话的进程会分配不同的 `job-N`。新进程恢复时可读到各作业实际确认的状态、输出和退出码，过期的中断诊断不会覆盖已有结果。Headless 启用 `--no-session-persistence` 时只在内存中分配作业编号。

- **结构化任务交错保存（2026-11-25 本地增量）**：两个进程恢复同一会话时，各自创建的任务会获得不同的数字 ID。后续恢复保留双方保存的任务进度和依赖，已删除的任务不会被另一进程的过期编辑恢复。

- **并发压缩保留双方摘要（2026-11-25 本地增量）**：同时恢复同一会话的进程可各自压缩历史。合并后的历史保留一个压缩边界和双方摘要。可识别的共享工具批次保留一次，独立回合即使回复文本相同也各自保留。

- **并发保存保留会话回合（2026-11-25 本地增量）**：同一进程继续保存已合并会话时会保留另一进程的消息。工具结果紧随原调用，压缩时新增的并行回合留在摘要之后，新进程恢复时仍可读取。

- **回复结束后的连接关闭（2026-11-25 本地增量）**：OpenAI-compatible 流进入用量阶段后若连接断开，保留已确认的文字与工具调用。Anthropic 在 `message_stop` 结算消息。若用量缺失，Headless 会标记 `usage_incomplete`，预算按预留额结算。

- **模型流过早结束时重试（2026-11-25 本地增量）**：OpenAI-compatible 流需要 `finish_reason`，Anthropic 流需要 `message_stop`。异常 EOF 进入现有网络重试，OpenAI-compatible 尾部尚未确认的工具调用不会提交。Headless 在重试时移除失败段落，并向开启部分输出的客户端报告应撤回的字符数。

- **带图请求在压缩和恢复后延续（2026-11-25 本地增量）**：headless `stream-json` 及 TypeScript/Python SDK 支持顺序混排文本与图片。自动压缩可额外保留近期旧请求的图片，最多两张、合计 5 MiB，图片超限时仍保留符合文本预算的约束。见[SDK 用法](深度使用指南.md)。

- **同名插件按整包选择（2026-11-25 本地增量）**：显式插件目录、项目安装、用户安装依次决定优先级。选中版本提供整包组件，禁用则屏蔽所有较低优先级的同名版本。见[独立生态说明](independent-ecosystem.md#插件与-mcp)。

- **SDK 控制请求去重（2026-11-25 本地增量）**：TypeScript 与 Python SDK 在同一 CLI 进程内只处理一次审批请求 ID。重复帧产生协议诊断。CLI 收到重复控制请求时重发原响应，避免上一轮的中断命令取消下一轮审批。

- **中断后的编码协作验收（2026-11-22 本地增量）**：核心测量新增严格 TypeScript 多文件任务。首个 CLI 在隔离 worker 草案审查后被 SDK 主动中断，新 CLI 恢复原 agent 和工作树，按变更后的排序要求修订并整合，最终通过构建、测试、边界检查和干净仓库补丁重放。评估器只在指定工具、精确命令的结果和预期中断终态都已观察到时允许续跑，普通错误不会被当作恢复证据。历史 v3 两轮曾为 1/2；v4 增加首段恢复预留、Agent 调用预算、内容无关心跳、可恢复超时，以及按 Agent 类型在漏传 isolation 时自动强制 worktree 的路径防护，路径防护后复测曾为 1/2；补齐 Anthropic 通用连接错误的统一 transient 重试及脱敏重试审计后，两轮复测为 2/2，均完成恢复、整合和补丁重放。本轮未实际触发连接重试，断连恢复由真实本地 Anthropic socket 故障测试证明。报告保存每段起止/剩余预算、部分输出、worker 进度、result 错误与进程 cleanup，不再笼统归因 provider 挂起。活跃 worker 回归另覆盖模型流、工具和输出扫描期间取消；Agent/Task 不再在扫描与资源收尾前误发成功终态，Task 晚取消会保存 interrupted 并可恢复原 worktree。可恢复 typed run 即使无修改也保留原 worktree，MCP 异步收尾中的晚取消不会再造成结果、run 与进度原因互相矛盾。Task 现已继承与 Agent 相同的单次委派墙钟预算、started/heartbeat/tool/done 进度、零预算早退和扫描期耗尽保护，预算只取消 worker，不连带中止父查询。Team 成员 turn 也支持同一预算与进度契约；目标成员耗尽后保存 stopped、错误和对话快照，父查询与兄弟成员继续，恢复后可沿用原成员历史。Workflow 步骤 worker 同样获得独立预算与进度；耗尽后保留未确认位置，默认恢复不重放任何副作用，只有核对后显式 retryUnconfirmed 才重试未确认步骤并复用已确认缓存。见[中断协作验收](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261122-interrupted-catalog-collaboration.md)。
- **多模块编码与官方真实对照（2026-11-23 本地增量）**：新增严格 TypeScript 订阅计费任务，覆盖精确金额、JSONL、发票、排序汇总、构建后中断恢复和干净仓库补丁重放。用户明确授权后，本实现真实四轮为 **0/4**：均恢复原 session，但隐藏精确金额、溢出或异常验收失败，patch replay 均 false。官方首次 `spawn claude ENOENT` 仅作启动证据；Claude Code 2.1.202 实际四轮也为 **0/4**，三轮首段超时，一轮组合 build/test 命令绕过精确限制而未恢复。官方组实际越权命令暴露了对照权限缺口，不能据此宣称效果等价或优劣。再次授权后的 evaluator 10 本实现复测仍为 0/4；官方也为 0/4，但预防性 PreToolUse hook 已阻止全部越权，失败转为官方专用中断终态未适配，不能当作最终语义结果。evaluator 11 窄条件接受该官方终态，真实官方 CLI + 本地模拟 provider 的权限/恢复四场景 4/4，相关回归 48/48、核心集 34 文件 474/474。追加授权后的官方 evaluator 11 外部四轮均恢复原 session 且无越权执行，但最终仍为 0/4：隐藏验收发现精确边界、normalizeId 异常和 parse 校验复用问题，patch replay 均 false。本实现最新同为 0/4，不提前宣称效果等价。逐轮 usage、费用、失败、补丁和权限/恢复证据见[测量记录](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261123-subscription-billing-evaluation.md)。
- **v2 真实复测与 v3 最终段审查（2026-11-23 本地增量）**：本实现 v2 四轮均总时限耗尽，官方两轮超时、两轮隐藏语义失败，双方均 0/4。开放式审查显著增加预算风险。evaluator 13 / v3 改为只在最终自然完成段审查一次，首段不加载 Stop，并禁止超出原始需求的推测性重构；双方本地组合验证首段 0、恢复段 2/2/1/1。相关回归 50/50、核心集 476/476，v3 外部效果尚未测量。见[测量记录](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261123-subscription-billing-evaluation.md)。
- **完成前公共契约审查（2026-11-23 本地增量）**：基于双方八份失败补丁的共同根因，`subscription-billing-v2-completion-review` 通过原生 Stop hook 增加一次结构化公共 API、边界、异常、中间算术和模块契约审查；fixture、prompt、verifier 和预算不变。报告强制保存 Stop lifecycle 与审查续跑证据，缺失即失败。相关回归 50/50，固定核心集 34 文件 476/476，官方本地六场景 6/6，本实现单段/恢复审查通过。该显式能力不默认增加普通用户付费回合，真实复测未获通过样本，结果见上一条。见[测量记录](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261123-subscription-billing-evaluation.md)。
- **上下文保留近期更正（2026-11-14 本地增量）**：自动压缩保留最新真实用户请求及最多两条近期纯文本请求，按时间顺序提供给模型。额外保留的旧文本合计最多 12,000 字符，旧附件仍由摘要处理。见[更正验收](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261114-context-correction.md)。
- **后台 Bash 宿主强停（2026-11-14 本地增量）**：后台命令由独立监护进程持有。CLI 被强制终止后，监护进程尝试停止其仍可追踪的命令树。恢复后的任务记录会报告中断，并说明磁盘快照无法确认命令是否已退出。见[后台进程监护](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261114-background-shell-supervisor.md)。
- **Workflow 未确认步骤（2026-11-14 本地增量）**：worker 启动前保存步骤位置。宿主强停后，`/workflows` 显示原运行 ID 与未确认步骤。默认恢复会停在执行前，核对旧步骤影响后可显式重试。见[恢复记录](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261114-workflow-unconfirmed-recovery.md)。
- **Headless 批次中断恢复（2026-11-14 本地增量）**：会话快照保留整批工具调用及已收到的结果。恢复后，未确认的调用会提示先检查磁盘和外部状态，再决定是否重试。见[批次中断恢复](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261114-headless-partial-batch-recovery.md)。
- **Headless 长任务恢复（2026-11-12 本地增量）**：CLI 接收用户输入后及完整工具批次结束后保存会话。模型响应尚未结束时宿主被强停，可以从最近保存的批次恢复并继续处理新要求。见[恢复记录](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261112-headless-crash-recovery.md)。
- **SDK 结果归属（2026-11-12 本地增量）**：本项目 CLI 为带 `input_id` 的输入回传相同标识。TypeScript 与 Python SDK 拒绝用重复、乱序或缺少必需标识的结果完成后续输入。中断后的新输入与恢复后的新进程使用各自标识。见[结果归属记录](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261112-sdk-result-ownership.md)。
- **工作树补丁冲突验收（2026-11-12 本地增量）**：真实 CLI 测试覆盖并发子代理修改同一处代码、Git 拒绝重叠补丁、主模型解决冲突以及同文件用户改动的保留。见[冲突验收](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261112-collaboration-conflict-evaluation.md)。
- **跨进程协作验收（2026-11-12 本地增量）**：评估器支持在首个 CLI 正常退出后用原会话 ID 启动新的 CLI。新增离线回归验证从已保存的审查继续原工作树并整合补丁，另用真实 `k3` 测量完成率与超时。见[跨进程验收](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261112-collaboration-resume-evaluation.md)。
- **子代理协作验收（2026-11-12 本地增量）**：通过真实 CLI 验证主模型委派、审查、恢复同一工作树及整合补丁。评估器可在 Git 夹具内预置未暂存改动，独立重放候选补丁并检查改动是否保留。见[协作验收](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261112-collaboration-evaluation.md)。
- **隔离子代理恢复（2026-11-12 本地增量）**：Agent 和 Task 用同一个 agent id 恢复时继续原隔离工作树，沿用工作会话。原工作树缺失、分支变更或偏离初始基点时，恢复会在运行工具前报错。见[修复记录](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261112-subagent-worktree-resume-fix.md)。
- **工程编码验收（2026-11-12 本地增量）**：新增 TypeScript 构建修复与模块迁移套件，验证公开类型、运行边界、实际构建/测试及候选补丁重放。评估器补丁现在包含暂存移动、创建文件和根文档，固定命令审批覆盖原本自动允许的只读 Shell。真实 `k3` 严格配置两轮 4/4 通过，口径与边界见[记录](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261112-repository-task-evaluation.md)。进程收尾另补齐 Windows 非零原生返回码的状态核验。
- **SDK 命令进程收尾（2026-11-12 本地增量）**：TS 查询早退、外部取消、输入源失败和 Python 断开现在清理自有 CLI 的普通进程树，避免 CLI 已结束而前台/后台命令仍运行；TS 暂停消费时取消仍能触发清理。已完成请求先允许正常 EOF 保存；硬停止后恢复读取最后快照的中断状态与诊断，不自动重启命令。主动脱离或已失去父关系的进程仍不在保证内。
- **后台任务归属（2026-11-12 本地增量）**：子代理启动的后台任务由主会话统一管理，子代理仅可访问自身及下级任务；Agent/Task 恢复与 Team 连续回合保持范围。CLI 切换会话后退出会清理本次访问过的会话作业，保留无关会话；旧会话只更新后台诊断，不改变目标、队列或保存时间。
- **后台生命周期（2026-11-12 本地增量）**：取消和 TTL 等真实进程关闭或代理清理完成后才发布终态；不带 reason 的取消正确记录 killed，父回合取消的后台代理也不会误报 done。后台命令非零退出报告 error 与退出码，补齐解码尾字节并按 stdout/stderr 合计限制输出。取消输出等待不结束任务；已取消的 Bash/PowerShell 请求不启动进程。headless 正常结束、REPL 退出和 TUI `/exit` 清理自有作业后再保存状态，无法停止的作业报告告警并保持 running 记录。
- **独立生态配置（2026-11-12 本地增量）**：受信任 settings env 现在遵守 user 来源开关，并支持显式 `--settings` 文件/JSON；项目/local env 仍不注入进程。只用 settings 保存 API key 也能通过交互启动检查。插件内联 MCP 遵守严格配置模式、条目 disabled 和名称禁用名单，畸形条目告警跳过；正常内联插件与显式配置仍可调用。自有配置、指令、扩展和 MCP 的实际规则见随包发布的[独立生态说明](independent-ecosystem.md)。
- **TypeScript 多轮查询收尾（2026-11-11 本地增量）**：CLI 退出、外部取消或主动关闭 query 时停止读取输入源，请求输入迭代器清理，迟到输入不再发送；`return()` / `throw()` 可以结束等待中的读取。缺少结果帧的正常退出现在报错，输入源失败保留原始原因。TS/Python 仅在已提交回合均有结果时允许正常 EOF 清理，未完成时直接终止，避免关闭后继续执行排队任务。真实 CLI 验收覆盖中断审批后继续、模型切换与新进程恢复后读文件。
- **Python 持续会话（2026-11-11 本地增量）**：新增独立 `CCRClient`，支持多轮输入、运行中中断、模型/权限切换、恢复已有会话和显式结束输入；后台读取任务独立处理控制回复与审批。一次性 `query()` 复用相同传输，标准错误仅保留末尾 8,000 字节；缺少结果帧的进程退出会报错。发布包烟测验证包内 Python 客户端能找到默认 CLI 并完成控制往返。
- **核心可靠性（2026-11-11 本地增量）**：相对延时恢复保留已过等待时间，后台中断保留原始诊断；连续工具批次可安全压缩，最近真实用户任务保留，取消压缩后停止额外请求。五个委派入口按循环返回的 Terminal 判断完成，失败部分报告不再误报成功或进入 Workflow 完成缓存。
- **SDK 审批与资源收尾（2026-11-11 本地增量）**：输入重写可经过子代理审批包装器，并按实际执行上下文重新检查权限；回合结束取消挂起回调，TS 查询早退等待 CLI 退出并有强制结束兜底。TS/Python 对非法消息信封返回诊断后继续读取，Python 诊断保持 JSON 可序列化；TS 拒绝非法控制回复。评估器不再将结果帧后的异常退出计为通过。
- **SDK 控制协议与权限审批通道（2026-11-07 本地增量）**：headless 新增官方同名 `--permission-prompt-tool stdio`，stream-json 会话的权限询问改走 `can_use_tool` 控制帧，由对端应答 allow/deny（可附 `updatedInput` 改写参数，经工具校验与权限复查后执行）；stream-json 输入改为独立泵，turn 运行中可处理 `interrupt`/`set_model`/`set_permission_mode`/`initialize`，EOF 把挂起审批全部拒绝。TS SDK 新增 `canUseTool` 回调与 `query()` 上的 `interrupt()`/`setPermissionMode()`/`setModel()` 方法；Python SDK 新增 `can_use_tool` 回调，并修复了先于本轮存在、导致文件根本无法运行的 try 块缩进语法错误。不设回调时 headless 审批自动拒绝的旧行为不变。
- **受控循环进度锚定（2026-10-25 本地增量）**：`/loop` 默认启用进度文件 `.claude/loops/<session>.progress.md`，对抗长循环中聊天历史自动压缩导致的质量衰减——启动时写入模板（Objective/Done/Key findings/Next plan/Blockers），每轮系统指令要求模型把累计状态更新进该文件，每轮注入消息重新携带其当前内容（约 12,000 字符截断，回放不显示重注入段），最终 wrap-up 轮要求写入 `## Final Report`（结果对照、验证证据、交付物、遗留问题），停止/完成时运行时追加带时间戳的备注。settings.json 的 `loop.profiles.<profile>.progressFile` 可关闭。另：启动任务若未配置任何完成检查（命令/文件），命令行与菜单都会提示补配，避免循环只能依赖模型自评结束。
- **全面代码审查修复（2026-10-24 本地增量）**：六域审查（权限安全 / 子代理 / 持久化调度 / 模型 MCP / CLI·TUI·SDK / 构建发布）后集中修复。安全：always-allow 存储迁移到用户目录并按工作区分键（仓库不再能预置免审批）；项目 agent 的 hooks 与预加载 skill 的 shell 指令进入一次性指纹信任门；权限命令分段补齐裸 `&` 与换行；Windows 引号语义（`%VAR%` 展开、单引号重定向）纳入只读判定；shell/沙箱改用 System32 绝对路径杜绝 CWD 劫持；文件权限规则按解析路径匹配；`@file` 拒绝指向工作区外的符号链接；hooks 信任库不再回退到仓库目录；`/cd` 重载新工作区的权限策略与记忆审批；SSRF 私网识别覆盖 6to4。数据：checkpoint 读错误不再被当作"文件不存在"导致误删（ENOENT 与 EACCES 三态区分，索引写入/GC 加跨进程锁）；审计日志并发写不再丢条目；durable 一次性任务改为"投递后才删除"，跨进程注册/触发/删除加文件锁并双向合并，`+N` 延时改用单调时钟，recurring 忙时按到期分钟入队不再吞次；同进程 `/resume` 不再覆盖存活的后台任务与 team 成员；双终端保存改为公共前缀合并、退出保存等待锁。模型/MCP：`@modelcontextprotocol/sdk` 升级至 1.32.1（修复 GHSA-6qxp-vccf-f47h / GHSA-6prh-2h8m-c8cw），旧未绑定 issuer 的令牌一次性作废重授权；Anthropic 缓存断点避开 thinking 块、`pause_turn` 进入有界续写、缓存断裂检测修复 scope、无法压缩的超长上下文直接报错不再重试；MCP 非文本与结构化结果可见；`finishAuth` 有超时；agent 作用域 MCP 连接失败如实报错。CLI/TUI/SDK：`ccr -p "指令"` 现在会读管道正文并合并（空闲管道带超时防挂）；TS/Python SDK 对异常退出显式报错；TUI `/exit` 等待最终保存并触发 SessionEnd；`!command` 可取消；空 MCP 表单可退出；合并按键块末尾 Enter 正常提交；TUI resume 回放历史；删除当前会话后轮换新 id 防复活。构建发布：`prepack` 自动构建，`exports` 提供 `./sdk` 等入口，随包发布 `.d.ts` 与 LICENSE；发布包校验改为进程内 Node 解包，不再依赖系统 tar（Windows runner 的 bsdtar 3.8 在英文 locale 下把 npm 写入 ustar 头的 UTF-8 文件名判为不可读并退出非零）；评估脚本无结果帧按失败计；冒烟检查改为驱动真实会话保存。

- **PDF 与多模态（2026-10-08 本地增量）**：PDF 改为本地提取文字与渲染 PNG 页图，再发送给模型，兼容 Kimi 等不支持原生 PDF 的聊天接口。Read 新增 `pages`，默认前 5 页、单次最多 5 页；PDF 最大 20 MiB，本地处理超时或文件损坏会返回工具错误。恢复旧会话时自动转换已有 PDF 附件，避免后续输入持续失败。已知纯文本模型只读取 PDF 文字，图片输入会给出明确提示；自定义接口可设置 `LLM_SUPPORTS_IMAGES=false`。
- **项目收紧（2026-10-07 本地增量）**：发布包仅包含运行代码、SDK、必要示例与用户文档，不再包含 source map、测试源码、历史报告或本地 `.claude` 设置；开发构建仍保留 source map。供应商模板移至 `examples/providers.json`，按需复制到自己的工作区。未接入产品的旧健康检查与资源限制实现已移除，实际 `/doctor`、并发限制和超时控制保持现有行为。
- **受控循环（2026-10-06 本地增量）**：输入 `/loop` 后回车打开二级管理菜单。`Collaborative`、`Autonomous`、`Scheduled`、`Conservative` 分别保存配置，均不限制总时长。`Collaborative`、`Autonomous` 和 `Conservative` 设置最大轮数，倒数阶段注入收敛提示，最后一轮仅做验证与收尾；未通过验收会暂停并保存进度。`Scheduled` 固定周期巡检不限轮数，直到手动停止或预算耗尽。间隔可用左右键调整为3～30分钟；菜单提供状态、暂停、恢复、停止、完成检查、重试与通知、执行历史、限额及恢复时段设置。累计预算计入子代理与评估调用；未知单价使用token限制，启用金额限制前应配置输入／输出单价。程序关闭期间不执行，默认恢复后需手动继续。

- **终端输入与帮助（2026-10-06 本地增量）**：多行消息的上下键现在只移动光标，到首尾行停留；单行或空输入仍可回顾已发送消息。输入 `@` 即显示当前项目的文件，继续输入可筛选，Tab 插入所选路径。按 `?` 打开的帮助页已加宽并统一两列对齐，长介绍完整换行，超出窗口时可用上下键或 PgUp/PgDn 查看。
- **消息与选择器（2026-10-06 本地增量）**：用户消息使用整行灰底和白字；回复带圆点并统一缩进；普通输入框使用两条横线。帮助、通知和选择器使用淡紫色高亮，模型、会话与供应商选择器的当前项圆点为绿色。启动欢迎框保持原样，无需调整主题配置。
- **会话回退（2026-10-06 本地增量）**：空闲时连按两次 Esc，或执行 `/rewind`，选择消息后可恢复对话。恢复对话创建新会话并保留原会话，所选请求回填到输入框；没有代码变更时不显示代码恢复选项。两种摘要分别总结所选消息及之后的内容、或它之前的内容，会调用已配置的模型；摘要失败时保留原对话。文件还原仅覆盖被文件工具记录的修改，手动或 Bash 修改不保证还原。
- **恢复与权限**：`/resume` 会切换目标、定时任务及 MCP 审批的会话归属；修改项目 `.claude/lsp.json` 后需要重新确认信任。MCP 工具定义改变或切换会话后可能再次请求审批，这属于权限重新验证。
- **运行环境**：最低 Node.js 版本为 `22.22.1`。启动前运行 `node --version` 检查；低于该版本时先升级 Node.js，再安装依赖和构建。
- **版本说明（2026-10-06 本地增量）**：`/release-notes` 只显示当前安装版本，标题、列表、加粗和代码示例按 Markdown 渲染。使用 `/release-notes all` 查看全部历史；缺少当前版本或使用影响说明时，构建会明确报错。

### 使用示例

```text
?                      查看快捷键帮助
@                      打开当前项目的文件候选
/rewind                打开会话回退菜单
/resume                选择已保存会话
/release-notes         查看当前版本及使用影响
/release-notes all     查看完整历史记录
```

### 变更依据

- [v1.6.1 审查问题修复与运行环境调整](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261002-review-remediation.md)
- 2026-10-06 本地增量：消息布局、输入与文件补全、帮助页、选择器配色、会话回退和版本说明。
- 2026-10-07 本地增量：发布白名单、无调用代码清理、文档与旧计划归档。
- [2026-10-08 PDF 故障修复与多模态检查](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261008-multimodal-pdf.md)。
- [2026-11-07 SDK 控制协议与权限审批通道](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261107-sdk-control-protocol.md)。

---

## v1.6.0 - 2026-10-02

### 使用影响

- **配置迁移**：用户配置默认位于 `~/.claude-code-replica/`，已有 `.claude` 项目配置继续可用，不读取官方登录令牌。旧用户目录需要显式设置 `CCR_USER_CONFIG_DIR`；Windows 下可在 PowerShell 执行 `$env:CCR_USER_CONFIG_DIR = 'C:\path\to\config'` 后启动。
- **只读与排障**：`--safe-mode` 用于禁用自定义扩展排障；需要只读执行时使用 `--read-only` 或 `--permission-mode plan`。`--bare` 跳过扩展和项目指令的自动加载。
- **委派与工作树**：子代理和 fork Skill 保留父会话的权限限制。工作树有修改、独有提交或执行异常时会保留，结束任务后可继续检查成果。
- **LSP 与自动化**：LSP 需要自行安装对应语言服务器。TypeScript 和 Python 自动化接口需要已构建的本地程序；它们使用本项目协议，不能直接假定兼容官方 Agent SDK 的全部控制消息。

### 变更依据

[v1.6.0 全面升级、配置迁移及能力边界](https://github.com/zxjgod/claude_personal/blob/main/docs/更新日志/20261002-comprehensive-upgrade.md)

---

## 2026-08-02

### 文档同步 + 测试封闭化

- 新增 `scripts/doc-sync.mjs`（`npm run docs:sync`）一键复核项目指标（版本/行数/文件数/命令数/工具数/测试文件数），`--check` 与 `项目总览.md` 比对，已挂 `.husky/pre-commit` 作警告。
- `new-tools.test.ts` 的 WebFetchTool URL 测试改为 stub `fetch`，不再依赖真实网络（此前受限网络下超时，套件 951/952）。
- `package.json` version 定为 **1.2.0**（唯一版本真源），`项目总览.md`/`架构.md`/`维护方案.md`/`快速开始.md`/`.env.example`/CHANGELOG 同步校正。详见 [`更新日志/20260802-doc-sync-and-hermetic-tests.md`](https://github.com/zxjgod/claude_personal/blob/main/docs/archive/历史更新记录/20260802-doc-sync-and-hermetic-tests.md)。

---

## v1.2.0 - 2026-07-11

### 架构重构 + 质量完善

#### P1 高优先级改进

**P1-1: agent-loop.ts 拆分**（1302→500 行）
- 拆分为 4 个模块：
  - `src/tool-executor.ts`: 工具执行器（M36 streaming + type-ahead）
  - `src/auto-compact.ts`: 上下文自动压缩（M31-M33）
  - `src/error-recovery.ts`: 错误恢复机制（429 指数退避）
  - `src/agent-loop.ts`: 主循环（精简后的协调层）
- 保留所有功能：speculation 预测预取、并发安全分组、token budget

**P1-2: types.ts 分区注释完善**
- 添加结构化分区注释：
  - Tool & ToolCall 相关类型
  - Event 类型
  - Message & Turn 相关类型
  - Config 类型
  - 其他类型

**P1-3: result-spill.ts → truncation.ts 重命名**
- 文件重命名：`src/tools/result-spill.ts` → `src/tools/truncation.ts`
- 更新所有引用
- 更准确反映功能（截断而非溢出）

**P1-4: 端到端集成测试**
- 新增 `src/__tests__/session-lifecycle.test.ts`
- 13 个新测试覆盖：
  - 会话启动 → 对话 → 压缩 → 退出 → resume
  - 持久化完整性
  - 原子性写入
  - 损坏文件恢复

#### P2 质量改进

**P2-1: DEBUG_STREAM 完整实现**
- 新增 `src/debug-logger.ts` 调试日志模块
- 实现完整的 `debugStream` 函数（runtimeMonitor 替代 stub）
- 支持 DEBUG_STREAM、DEBUG_PERMISSIONS、DEBUG_TOOLS 等环境变量
- 运行时性能监控（工具延迟、并发安全）

**P2-2: 权限决策链路日志**
- 在 `permissions.ts` 添加 structured logging
- `DEBUG_PERMISSIONS=1` 开启权限决策日志
- 记录：检查模式、危险模式匹配、最终决策

**P2-3: 会话版本迁移机制**
- 在 `session-memory.ts` 添加 `SESSION_FORMAT_VERSION = 2`
- 实现 `migrateV1toV2()` 迁移函数
- 启动时自动检测并迁移旧版本会话文件
- 保留 v1 格式作为 fallback

**P2-4: smoke test 扩展**
- 扩展 `scripts/smoke.mjs` 覆盖：
  - TUI 启动测试
  - 会话保存路径验证
  - Provider 配置检查
  - 基本工具功能

#### 测试结果

```
TypeScript: 0 编译错误
Test Files: 76 passed
Tests: 952 passed (100%)
Smoke Test: PASSED
```

---

## 2026-07-09

### 安全 / 工程基建 / i18n（`f471601`）

- **token 估算**：新增 `src/token-estimator.ts` —— 分档估算（代码 3.0 / 自然语言 3.5 / 结构化数据 2.5 字符-token）。
- **错误恢复模块化**：从 agent-loop 拆出 `src/error-recovery.ts`，集中错误分类与恢复策略。
- **审计日志**：新增 `src/audit-log.ts`，追踪破坏性操作。
- **文件缓存**：新增 `src/file-cache.ts`（LRU 淘汰 + mtime 校验）—— 后随 07-11 重构移除。
- **i18n 国际化**：新增 `src/tui/i18n.ts`，中/英文双语；错误消息统一为英文。
- **vitest 配置**：新增 `vitest.config.ts`（include `src/**/*.test.ts`、排除参考目录），修复 `npm test` 超时（移除非法 `--dir` 标志）。

**测试**：新增 audit-log / file-cache / i18n 测试共 34 个（合计 947 通过）。

---

## 2026-07-08

### 安全与架构修复（`0ca3cd4`：S-2 / S-4 / P1-1 / P1-4 / M-7）

详见 [`更新日志/20260708-three-week-security-architecture-fixes.md`](https://github.com/zxjgod/claude_personal/blob/main/docs/archive/历史更新记录/20260708-three-week-security-architecture-fixes.md)。

- **S-2 子代理权限继承**：Team 子代理改用 `createSubAgentApprover()`，破坏性工具（bash/write/edit）不再绕过父级审批，与 task.ts fork 模式一致。
- **S-4 统一 usage 口径**：移除 Anthropic 路径的 cache token 重复计数，`input_tokens` 用 provider 上报值。
- **P1-1 WebFetch 统一 URL 校验**：改用 `InputValidator.validateUrl()`，删除重复的 BLOCKED_HOSTS 实现（-45 行）。
- **P1-4 MCP schema 类型安全**：拒绝非对象属性，防恶意 schema 注入。
- **M-7 异步 I/O**：session-memory 改用 `fs/promises`，避免大会话文件阻塞事件循环。

### 代码审查修复（M41 改动复审）

对未提交的 M41 改动（输入历史导航 + Emacs 行编辑 + highlight.js 语法高亮 + 结构化错误显示）进行代码审查，修复 4 个问题并清理死代码。详见 [`更新日志/20260708-code-review-fixes.md`](https://github.com/zxjgod/claude_personal/blob/main/docs/archive/历史更新记录/20260708-code-review-fixes.md)。

#### 修复

- **代码块 HTML 实体未解码**（`src/markdown.ts`）：`parseHljsOutput` 逐字符解析 highlight.js 输出时未识别 HTML 实体，导致 `<`/`>`/`&` 显示为 `&lt;`/`&gt;`/`&amp;`。新增实体匹配分支调用 `decodeHtmlEntities` 解码，并增加未闭合 span 的防御性 drain。
- **历史浏览输入位置错误**（`src/tui/InputBox.tsx`）：浏览历史条目时输入字符被插入到缓冲区开头（位置 0）而非光标位置。移除 `historyIndex >= 0 ? 0 : cursorRef.current` 特殊分支，统一在 `cursorRef.current` 插入。
- **换行符绕过只读命令判定**（`src/tools/utils/command.ts`）：`bashCommandIsReadOnly` 只按 `|`/`&&`/`||`/`;` 分割，不处理换行符。`ls\nrm -rf /` 第一段通过只读检查但实际执行 `rm`。新增 `[\r\n]` 检查，含换行的命令一律判为非只读。
- **死代码清理**：删除无调用方的 `formatError`、`unescapeHtml`（`src/markdown.ts`）和 `getInputHistory`/`pushInputHistory`（`src/tui/store.ts`）；简化语言别名查找（3 次 `toLowerCase` → 1 次 + `??`）。

#### 测试

- 修正 `input-box.test.tsx` 历史输入断言（`"xhistory item"` → `"history itemx"`）
- 新增 `tools.test.ts` 换行符绕过回归用例
- 全部 994 个测试通过（+1），`tsc --noEmit` 通过

---

## 2026-07-07

### 代码审查与修复

#### 发现并修复的问题

- **`confirm` 覆盖缺失**: `Overlay` 类型中存在 `confirm` 类型，但 TUI 组件中缺少对应的渲染逻辑
  - `src/tui/Prompts.tsx`: 新增 `ConfirmPrompt` 组件（Yes/No 二选一，←→ 切换）
  - `src/tui/App.tsx`: 添加 `case "confirm"` 分支
  - `src/tui/FullScreenApp.tsx`: 添加对应的全屏模式覆盖

#### 遗留 lint 警告（非本次引入）

| 文件 | 问题 |
|------|------|
| `src/utils/input-validator.ts` | static-only-class |
| `src/utils/resource-limiter.ts` | static-only-class |
| `src/tools/core/read.ts` | unused imports |
| `src/tools/summary.ts` | unused imports |
| `src/__tests__/path-security.test.ts` | 使用 `require("os")` 而非 `node:os` |

---

## 2026-07-06

### 工具系统全面升级

#### 核心工具增强

- **Read 工具**: 补充 `promptDescription`，详细说明参数（filePath、offset、limit）和图片/PDF 支持
- **Write 工具**: 完善描述，强调自动创建父目录功能
- **Edit 工具**: 强化 `old_string` 精确匹配规则说明，添加 replace_all 参数指引
- **MultiEdit 工具**: 说明原子性保证，清晰阐述失败回滚机制
- **Bash 工具**: 补充 timeout 参数说明，强调非交互式命令要求
- **Glob 工具**: 添加参数说明和示例模式
- **Grep 工具**: 说明输出格式（filepath:line:content）和结果限制

#### 遗留工具迁移到 Zod

所有扩展工具已从 `createTool`（JSON Schema）迁移到 `buildTool`（Zod Schema），实现严格运行时验证：

- **web_search**: 使用 Zod `z.strictObject()` 验证 query，添加 searchHint 和 aliases
- **web_fetch**: 使用 Zod 验证 URL 和 fetchInfo，保留 SSRF 安全检查
- **task**: 使用 Zod 验证 description、prompt 和 subagent_name，保留动态 promptDescription 生成
- **todo**: 使用 Zod 嵌套 schema 验证 TodoItem 结构

#### 工具元数据完善

为所有工具添加：

- **searchHint**: 语义化搜索提示词（如 "file read view cat"）
- **aliases**: 工具别名（如 web_search 的 "search"）

#### 测试更新

- 更新 `src/__tests__/new-tools.test.ts` 以适应 Zod 验证行为
- 所有测试通过（982 tests passed）

### 修复

- 构建系统正常工作（145 files → dist/）
- TypeScript 类型检查通过

---

## 提交历史

| 提交 | 描述 |
|------|------|
| `41321e1` | refactor: architecture improvements and quality fixes (P1-P2) |
| `f471601` | fix: security, architecture, i18n improvements (P0-P3) |
| `0ca3cd4` | fix: security and architecture improvements (S-2, S-4, P1-1, P1-4, M-7) |
| `eda2a18` | feat: M41 TUI upgrades — history, syntax highlight, confirm prompt, risk levels |
| `7f30422` | fix: code review — abort delay, HTML entity decode, --force flag, and cleanup |
| `dd121f3` | feat: 工具系统全面升级 - promptDescription 补充 + Zod 迁移 |
| `0334c9f` | fix: correct path-security symlink test setup and add update log |
| `7187011` | Enhance Stability |
| `7d12aa9` | security: prevent symlink escape via realpath check in resolveInWorkspace |
| `600f45e` | security: harden command validation and path traversal checks |
| `fbc3035` | docs: 生成最终完成报告 |
| `e5f9432` | docs: 更新项目文档 - 反映鲁棒性提升成果 |
| `6abeb99` | test: 修复最后的测试 - 100% 通过率达成！ |
| `0a6feac` | test: 修复所有测试 - 100% 通过 |
| `535b9c5` | docs: 项目完成 - 鲁棒性提升总结报告 |
