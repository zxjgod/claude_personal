# 修复切换到 OpenCode Go 后的 MissingSessionID

| 日期 | 类型 | 模块 | 状态 | 基线 |
|---|---|---|---|---|
| 2026-12-17 | fix / test | 模型切换、会话路由与 SDK 请求 | 已实现，离线验证 | `2d5bed4` 上的工作区改动 |

## 现象与根因

通过 `/model` 从普通 Anthropic 兼容服务的 `k3.1-pro` 切到 Go 的 `deepseek-v4.1-flash` 后，下一条消息返回 HTTP 400 和 `MissingSessionID`。本机模拟服务复现了这个错误，收到的请求只有 SDK 默认的客户端标识，缺少 `x-opencode-session`。

切换器已正确应用模型、地址和凭证。修复前的 `src/anthropic-adapter.ts:361,462` 与 `src/llm-adapter.ts:213` 没有传入 [Go 要求的会话头与客户端标识](https://opencode.ai/docs/console/go/#where-can-i-use-it)。另外，档案会原地修改模型配置。在异步准备附件期间切换，可能导致进行中的请求读到新档案的字段。离线测试分别在两个协议上复现了这一时序。

## 修复方式

- 每次调用模型时先保存本次请求使用的配置，再进入用量统计、预算检查、SDK 加载和附件处理。切换只影响后续调用。
- 只识别 `https://opencode.ai` 下的 Go API 根路径，兼容原有 `/zen/go` 和[现行接口](https://opencode.ai/docs/console/harnesses#base-urls)。保留配置中的地址、模型和密钥。其他服务及同域的按量付费接口沿用原请求头。
- 从当前会话 ID 派生 `ses_` 开头的 SHA-256 截断摘要，不发送原始会话名。客户端标识使用本项目名称和版本。恢复会话时复用标识，分叉、新会话和拥有独立会话的子任务各自隔离。没有会话的直接调用按配置对象分配随机标识。
- Anthropic Messages、上下文计数和 OpenAI Chat Completions 使用相同的判断。快速模型按它自己的地址选用请求头。配置步骤见[快速开始](../快速开始.md#opencode-go)。

## 离线验证

- 用同一台本机模拟服务分别运行修复前后的 CLI。两次均通过 `/model --profile go` 从 `k3.1-pro` 切到 `deepseek-v4.1-flash` 并发送 `hello`，路径均为 `/zen/go/v1/messages`。旧版返回 HTTP 400 和 `MissingSessionID`，新版返回正常的流式回答。
- `npm test -- src/__tests__/opencode-go.test.ts` 包含 8 项新增测试，覆盖真实选择器与 SDK 组装、上下文计数、快速模型、两种协议的并发切换、用量统计复制配置、子任务隔离、匿名会话和地址边界。与原选择器、档案及两套适配器测试合跑，共 74 项通过。
- 在 Windows 上分别使用 Node.js 22.22.1 和 24.16.0 运行同一份构建产物。每个版本向本机回环服务发出 11 个请求，验证普通服务与 Go 双向切换、连续两轮、跨协议切换、跨进程恢复、分叉和新建会话。服务逐次检查会话头、客户端标识和模拟凭证。所有请求通过，测试进程只允许访问本地测试端口。
- 在相同本机模拟服务上对比修复前后的构建产物。12 组非 Go 配置的请求方法、路径、请求头、消息体和流式事件完全一致，涵盖七类供应商、同名模型、同域按量付费接口及相似域名。4 组 Go 配置覆盖两种协议的新旧路径，差异仅有 `User-Agent` 和 `x-opencode-session`。这四组使用同一个测试会话，标识一致。
- 另用 9 次本机请求验证首次 429 后重试、`/context` 计数和交互中执行 `/resume`。重试及计数沿用当前标识，恢复会话后使用目标会话的标识。
- `npm run build`、`npm run typecheck`、`npm run check`、`npm run smoke` 和 `npm run smoke:package` 通过。包测试仍出现 Node.js 对 `punycode` 和 `url.parse()` 的弃用提示。独立离线评估测试 `npm run test:evaluation` 通过 73 项。
- 三进程并行运行完整测试时，`src/__tests__/runtime-process.test.ts:1629` 的一项旧版嵌套 Agent 恢复测试报告旧进程仍在运行。该检查位于 `src/tools/extended/agent.ts:346`，发生在发起模型请求之前。相同用例在最终代码上单独连续运行三次均通过。未调整进程保护或测试断言。
- 最终使用 `npm run test:coverage -- --maxWorkers=2` 在 Windows、Node.js 24.16.0 和 FFmpeg 7.1 下复核，279 个文件全部通过，3,919 项通过，3 项按平台跳过，0 项失败，包含上述旧版恢复用例。整体行覆盖率 82.91%，分支覆盖率 73.67%。`src/opencode-go.ts` 命中 18/18 行、16/16 个分支和 3/3 个函数。
- 使用隔离配置和假密钥，没有向真实模型接口发起请求。服务端是否继续支持原路径、账户额度与模型可用性均未线上验证。

## 受影响文件

| 操作 | 文件 | 内容 |
|---|---|---|
| 新增 | `src/opencode-go.ts` | 识别端点、派生会话标识、构造请求头 |
| 新增 | `src/__tests__/opencode-go.test.ts` | 两套 SDK 的离线回归测试 |
| 修改 | `src/cli-main.ts`、`src/types.ts`、`src/provider-profiles.ts`、`src/query/turn-context.ts` | 读取当前会话，并为档案、快速模型和子任务传递会话信息 |
| 修改 | `src/llm-adapter.ts`、`src/anthropic-adapter.ts` | 固定单次请求的配置并附加相应的请求头 |
| 修改 | `docs/快速开始.md`、`docs/项目架构.md`、`docs/项目总览.md`、`docs/更新日志/README.md` | 配置、模块定位、项目指标及本记录索引 |
| 新增 | `docs/更新日志/20261217-opencode-go-session.md` | 本记录 |

未删除文件，未修改用户的 `.env` 或 `.claude/providers.json`。
