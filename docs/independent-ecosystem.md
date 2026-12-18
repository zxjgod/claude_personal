# 独立生态与配置规则

更新：2026-12-05，适用 v1.6.1 工作区增量。此页描述本项目实际消费的格式；不承诺直接运行官方扩展或读取官方账号凭据。第三方模型继续使用本项目的 provider/路由和 `LLM_*` 配置。

## 根目录与来源

| 来源 | 默认位置 | 覆盖与边界 |
|---|---|---|
| 用户根 | `~/.claude-code-replica/` | `CCR_USER_CONFIG_DIR` 可显式重定向，建议绝对路径 |
| 项目根 | `<workspace>/.claude/` | 本项目沿用这个目录名；目录内格式以本文为准 |
| 显式旧位置开关 | `CCR_COMPAT_CLAUDE=1` | 未指定用户根时改用 `~/.claude/`，并允许发现项目 `.mcp.json`；默认关闭，不应当作独立部署的必需配置 |
| 用户扩展独立重定向 | `CCR_USER_SKILLS_DIR`、`CCR_USER_AGENTS_DIR`、`CCR_USER_COMMANDS_DIR` | 分别覆盖对应用户扩展目录，不改变设置或其他扩展的根 |

默认 MCP 使用用户 `mcp.json`、项目 `.claude/mcp.json` 和已安装插件配置。不会自动发现 `~/.claude.json`，也不读取官方订阅登录令牌。项目指令保留 `CLAUDE.md` / `AGENTS.md` 文件名，不代表与官方用户目录或完整语义共用。

## 设置合并与凭据

常规设置从低到高合并：用户 `settings.json` → 项目 `.claude/settings.json` → 本地 `.claude/settings.local.json` → `--settings <文件或内联 JSON>` → `CCR_MANAGED_SETTINGS` 指定文件。

对象递归合并；数组累积并去重；标量由高优先级覆盖。因此空数组不会清除较低层数组。`--setting-sources user,project,local` 或 `CCR_SETTING_SOURCES` 选择前三种来源，顺序始终固定，不按参数排列改变；空字符串关闭前三层，显式和 managed 层仍会读取。写入命令按键所属的活动磁盘层选择目标，managed 和内联 CLI 覆盖不等于可写持久目标。

`env` 单独限制来源：只允许活动 user 层、显式 `--settings`、managed 层；项目/local 的 env 不注入进程。字段只接受字符串值。优先级为现有进程环境 > managed env > 显式 settings env > 活动 user env；设置只填补未定义环境变量，不覆盖已有值。启动时 dotenv 已按进程环境、当前目录 `.env`、安装目录 `.env` 的顺序补值，因此这些值也高于 settings env。

凭据可以只保存在信任的 settings env，交互启动与 `loadConfig` 使用同一个读取规则，无需额外创建 `.env`。不要提交含凭据的设置文件。停用 user 设置来源也会停用其中的 env，但该开关仅选择设置文件，不是关闭用户 skills、agents 或指令的总开关。

当前识别的顶层设置如下。启动时会报告未知顶层键、固定结构中的未知子键，以及 Hook 阶段、匹配块和对应 Hook 类型的未知字段。诊断指向完整键路径，例如 `hooks.PreToolUse[0].hooks[0].timout`。环境变量名、HTTP Hook 请求头、MCP Hook 输入参数和 `loop.profiles` 继续使用各自的配置规则。

| 顶层键 | 实际用途 |
|---|---|
| `model` | 模型名字符串，或模型对象的 `provider` / `name`；CLI / 环境选择还会参与最终路由 |
| `theme` | 终端主题，接受 `dark` 或 `light` |
| `loop` | 循环任务的 `selectedProfile` 和 `profiles` |
| `env` | 上述受限来源的字符串环境变量 |
| `permissions`、`permissionMode` | allow/deny/ask、默认权限模式；项目授权放宽另经内容指纹信任，deny 保留 |
| `hooks` | 本项目 hook 配置与执行协议；项目/local 可执行配置经指纹信任 |
| `telemetry` | 本地记录开关 `enabled`；不向网络上传 |
| `screenReader` | `axScreenReader` 显示与交互行为 |
| `disableAgentView` | 后台代理视图功能开关 |
| `memory` | `requireApproval` 用户记忆写入确认；采用只能收紧的层级规则 |
| `subagents` | `thinking`、`sidechainMode`（`audit` / `report`） |
| `disabledMcpjsonServers` | 按配置中的原始 server 名禁用文件和插件内联 MCP；不是包名或包装后的工具名 |

损坏 JSON 会告警后忽略该文件；这会同时丢弃其中的权限规则，不是 fail-closed 配置校验。切换命令拒绝覆盖损坏的设置文件。`--safe-mode` / `--bare` 抑制扩展等定制加载，不等于删除所有权限与 managed 约束。

## 指令发现

顺序为：本项目用户根的 `CLAUDE.md` 与 `.claude/rules/` → 从文件系统祖先到 workspace 的逐层指令和 rules → 访问文件时加载 workspace 内路径上的子目录指令/匹配 rules → `CCR_MANAGED_INSTRUCTIONS`。

每层按 `CLAUDE.md`、`.claude/CLAUDE.md`、`CLAUDE.local.md` 查找；没有找到这些文件时退回 `AGENTS.md`。`CCR_INSTRUCTION_FILES=both` 会同时读取 AGENTS。规则文件位于每层 `.claude/rules/**/*.md`；frontmatter `paths` 以该层目录为基准匹配。用户根的规则路径因此是 `<user-root>/.claude/rules/`，不是 `<user-root>/rules/`。

指令中的 `@file.md` 导入默认不能越出所属目录的信任根，代码围栏内的示例不导入；递归深度和单文件体积有上限。`CCR_TRUST_INSTRUCTION_IMPORTS=1` 显式放宽导入边界。safe/bare 仅保留显式 managed 指令。路径指令的注入、已读去重与已有内容变化由 `instructionAttachment` 管理。

## 磁盘扩展

| 类型 | 文件布局 | 注册/调用规则 |
|---|---|---|
| Skill | 用户/项目 `skills/<目录名>/SKILL.md` | 用户先、项目后；同名大小写不敏感，后注册覆盖；模型仅看发现目录，调用时展开正文 |
| Command | 用户/项目 `commands/**/*.md` | 递归，注册名来自文件名，后注册覆盖；正文按提示词模板执行 |
| Agent | 用户/项目 `agents/**/*.md` | 递归，frontmatter name 可改注册名；用户先、项目后；CLI 内联代理最后覆盖 |

Skill 实际读取的字段：`name`、`description`、`group`、`whenToUse`、`context`（inline/fork）、`agent`、`model`、`effort`（low/medium/high/xhigh/max）、`hooks`、`allowed-tools`/`allowedTools`、`disallowed-tools`/`disallowedTools`、`disable-model-invocation`、`user-invocable`。用户来源才可提供自动授权 grant 和 hooks；项目的工具列表在 fork 中作为限制。模板的 shell/env 展开沿用安装即信任策略，模型触发项目 shell 模板另有审批门。

Agent 实际读取的字段：`name`、`description`、`whenToUse`、`tools`、`disallowedTools`/`disallowed-tools`、`model`、`effort`、`thinking`、`skills`、`permissionMode`、`hooks`、`background`、`isolation`（worktree）、`omitClaudeMd`/`omit-claude-md`、`mcpServers`、`maxTurns`、`memory`（user/project/local）。工具缺省时继承；委派仍保留父级权限限制。项目 agent hooks / 预加载 skill 的可执行配置另经信任门。

Command 的前置元数据目前只消费 `description`，名称来自文件名。正文中的参数和 shell 模板仍会展开。Skill、Agent 和 Command 加载时会报告未使用的 frontmatter 字段，消息包含文件路径和字段名。每个来源路径的同一字段在进程内报告一次，其余受支持字段继续加载。

workspace 切换会重建磁盘 command/skill/custom-agent 注册表：移除旧项目内容，重新读取用户和新项目，重新应用会话内联 agents。模型与 CLI 的发现列表来自注册表。

会话空闲时接受下一条输入，会检查用户、项目和启用插件中的 Markdown 扩展。新增、修改或删除的技能、命令和代理会在这次输入分发前重新加载。持续运行的 SDK 查询也会在接收下一条 prompt 时执行同样的检查。

## 插件与 MCP

插件从用户 `plugins/` → 项目 `.claude/plugins/` → 显式 `--plugin-dir` 读取。manifest 为 `.claude-plugin/plugin.json`，否则 `plugin.json`；安装器以 `name` 创建目录。要求安全名称和 semver，组件路径不能绝对定位或包含 `..`。

manifest 消费 `name`、`version`、`description`、`dependencies`、`skills`、`commands`、`agents`、`hooks`、`mcp`、`mcpServers`、`lspServers`、`disabled`。发现未使用的顶层字段时会报告 manifest 路径和字段名。同名插件按 manifest 的 `name` 比较，忽略 ASCII 大小写。项目包覆盖用户包，显式包覆盖项目包，多次传入 `--plugin-dir` 时同名包以后传入者为准。选中的版本提供整包组件，且保留其 manifest 中的名称拼写。若选中的 manifest 为 `disabled: true`，同名插件在本次发现中全部停用。

选定包后，组件依次读取 `.claude/<kind>`、`<kind>`、manifest 声明路径，去重后按后者覆盖。技能/命令/代理注册为 `pluginName:name`，MCP server 包装为 `pluginName__server`。`/plugin list` 会按实际选中的启用包检查 `dependencies`，依赖名称也忽略 ASCII 大小写。版本支持精确版本、通配与 SemVer 范围。缺失、版本不符或格式错误会给出提示，检查只报告状态。

`/plugin marketplace add <url>` 接受含 `plugins` 数组的 HTTP(S) 索引。条目的相对 `source` 以索引重定向后的地址为基准。通过 `/plugin install <name>` 安装裸 manifest 时，文件形式的组件路径以 manifest 的最终地址为基准，包括 `mcpServers` 和 `lspServers`。包含脚本或目录组件的插件可用 ZIP 随包分发。索引结构无效时保留已有索引。

交互会话中的 `/plugin install`、`enable`、`disable` 和 `remove` 会刷新技能、命令和代理目录，并重建受影响的插件 MCP 连接。已信任的插件 hooks 也会刷新，首次信任仍在交互启动时确认。`/plugin reload` 会重新读取磁盘上的所有插件并重建它们的连接。`/cd` 切换到新工作区的插件和已信任的项目 hooks。用户 hooks 的执行目录在启动时确定，输入仍携带当前工作区。用户和项目的非插件 MCP 连接继续运行，工具列表继续受 `--tools` 约束。

直接修改磁盘上的插件 MCP 或 hooks 配置后，使用 `/plugin reload` 应用变更。会话自动刷新只重建 Markdown 注册表。

MCP 文件发现顺序为：显式 `--mcp-config` → 用户 `mcp.json` → opt-in 的项目 `.mcp.json` → 项目 `.claude/mcp.json` → 插件文件；同 server 名已连接时保留先连接者并告警。插件文件可来自 manifest `mcp` / 字符串 `mcpServers`、`.mcp.json`、`mcp.json`、`.claude/mcp.json`。插件对象形式 `mcpServers` 在文件之后加载，使用同一条目校验、disabled 和全局名称禁用规则。CLI 从这些配置新启动 stdio server 时，以当时的工作区作为进程工作目录。

`--strict-mcp-config` 只加载显式 MCP 配置，包含禁止自动插件内联配置；safe/bare 不加载任何 MCP。MCP `disabled:true` 跳过该条目，不会为后续配置预留该名字；全局禁用名单则对所有来源的原始名字生效。项目配置需内容指纹信任，插件配置保留安装即信任取舍。transport 支持 stdio/http/sse/ws，command 形式可推断 stdio。单个 server 的工具权限审批仍独立存在。

MCP 工具的“始终允许”绑定到当前连接和该工具的定义。同一连接刷新且定义一致时继续沿用授权。连接替换或定义变动时，需要重新确认，尚未处理的旧审批会撤回。MCP 工具授权随连接结束而失效。

## 插件 LSP

manifest 的 `lspServers` 可以直接列出 server，也可以指向插件内的 JSON 文件。文件接受直接映射或 `{ "lspServers": { ... } }` 包装。`command` 和各个 `args` 中的 `${CCR_PLUGIN_ROOT}` 与 `${CLAUDE_PLUGIN_ROOT}` 都指向选中的插件目录。例如随包提供 `server.mjs` 时，可用 `command` 为 `node`，`args` 为 `["${CCR_PLUGIN_ROOT}/server.mjs"]`。服务器仍在工作区目录启动，LSP 初始化也使用工作区 URI。

用户与可信项目配置可以按同名 server 覆盖。不同插件的 server 各自独立，同名声明可以服务不同扩展名。同一个扩展名命中多个有效 server 时使用发现顺序中的第一个。无效条目会跳过，保留同文件中的有效项。插件命令会立即停止受影响的 LSP 进程，下次查询按需启动。直接修改配置后，下一次有效文件的查询会清理失效实例并复用配置未变的实例。`--safe-mode` 和 `--bare` 跳过这些外部 LSP 配置。

## 验收与后续

固定入口为 `npm run test:core` 中的 `ecosystem-contract.test.ts`。覆盖独立根、设置合并与来源、env、项目覆盖、插件命名空间、同名整包优先级与禁用、workspace 重建、指令、未知顶层设置、真实 MCP 工具往返，以及插件 LSP 的实际导航和进程停用。发布包烟测另验证只用 settings 凭据进入交互 CLI。

`npm run smoke:package` 在解包目录运行一项编码任务。已解包的 CLI 安装项目插件，通过显式选择的 `.claude/settings.json` 连接本地自定义模型服务。首次响应发出插件工具名后达到输出上限，SDK 此时收到的审批请求以及插件写入的收据均为零。模型随后发送完整参数 `{}`，SDK 在默认权限模式下依次审批 MCP 工具和 Write。stdio 工具生成一次性随机值，模型从工具结果取得该值并写入新的 JavaScript 模块。独立检查用 SHA-256 核对磁盘内容。整个任务发出四次回环模型请求。[发布包任务](https://github.com/zxjgod/claude_personal/blob/main/scripts/package-ecosystem-smoke.mjs)

本轮回归验证了嵌套插件的 Agent、Skill 和 Command 正常加载，未知字段会指向对应磁盘路径。重复加载不会重复报告同一个字段，诊断也只包含键名和位置。九个定向测试文件 97/97，类型检查、文档同步和发布包冒烟均通过。

持续运行的 SDK 验收覆盖同一进程第二轮更新后的技能正文和代理描述。行式 REPL 验收覆盖更新后的插件命令正文、同一 MCP 进程及继续执行的 hooks。完整编码任务效果和多模型质量继续使用独立任务套件衡量。
