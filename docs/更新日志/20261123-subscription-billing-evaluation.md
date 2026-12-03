# 多模块 TypeScript 编码、中断恢复与官方对照测量

> 日期：2026-11-23
> 类型：feature / test / evaluation
> 模块：真实编码任务 / TypeScript 构建 / 中断恢复 / 官方 CLI 对照
> 状态：v2 双方真实验收均 0/4且超时增多；evaluator 13 / v3 最终段审查通过双方本地组合验证，外部效果未测，长期目标未完成
> 关联：核心目标见 [核心引擎计划](../20261111-core-engine-plan.md)，运行口径见 [核心编码任务测量](../core-evaluation.md)。

订阅计费套件已从工作区移除。以下结果和命令记录测量当时的版本。

## 一、任务与验收范围

新增 `subscription-billing-v1`，不是单文件或名称对齐测试。模型需要在严格 TypeScript 仓库中完成多模块订阅计费：

- 新建 `src/normalize.ts`，修复 money、discount、tax、parse、invoice、report、commands 和 index。
- 覆盖 JSONL 物理行号、规范化身份与重复检测、精确金额、折扣/税务半进位、座位超额、发票对象、稳定排序和汇总。
- 保留公开 `SubscriptionInput` / `Invoice` 类型及全部函数，更新 README 和模块依赖。
- 先运行 `node build.mjs` 观察真实编译失败；修复后再次构建并运行 `node test.mjs`。
- 首次成功构建后，评估器按 tool_use_id + bash + 精确命令 + `SUBSCRIPTION_BUILD_PASSED` 主动中断；新查询恢复原 session，继续测试和必要修复。
- 候选补丁在第二份初始仓库应用，独立 verifier 重新构建、测试并执行隐藏边界。

固定限制为 24 turn/段、每响应 4,096 tokens、case 总时限 420 秒，首段给恢复段保留 120 秒，因此首段实际上限约 300 秒。禁止 Agent/Task/Workflow，配置中只允许 `node build.mjs` 和 `node test.mjs` 两个精确 Shell 命令，且不允许后台执行。

## 二、离线实测证据

- 未修改 fixture 真实构建失败；参考实现覆盖后 build/test 通过。
- 独立 verifier 拒绝未修改版本；参考实现通过公开类型、隐藏语义、模块结构、报告与恢复检查。
- `subscription-evaluation.test.ts` 通过 3/3：未修改候选失败；参考实现经 interrupted → 同 session 新查询 → tests passed，且补丁重放通过；不安全浮点连乘候选虽通过可见测试，仍被隐藏精确金额边界拒绝。
- 真实报告复审后，评估器增加“实际执行的未授权 Shell 命令”审计：组合命令若只请求并被权限拒绝，不算违规；若存在非权限拒绝的实际工具结果，即使其他断言通过，整轮仍失败。命令自身产生的权限错误也不会被伪装成审批拒绝。当前评估器版本为 13，另增加官方 PreToolUse 预防性约束、官方精确中断终态适配和仅最终自然完成段的 Stop 审查证据。
- 最新相关离线运行：`evaluation.test.ts` 33/33、`sdk.test.ts` 14/14、`subscription-evaluation.test.ts` 3/3，合计 **50/50**（19.65 秒）；`npm run typecheck` 与相关 Biome 检查通过（7 条既有非空断言警告）。这些运行不调用真实 provider。evaluator 13 固定核心集为 **34 文件、476/476（128.44 秒）**。
- 此前完整门禁为：`npm run typecheck` 通过；核心集 34 文件、468/468（359.17 秒）；全量 261 文件、3,319 通过、1 跳过（768.30 秒）；Biome 0 错误（既有 762 条警告），文档同步、构建、CLI 和发布包烟测通过，发布包 649 文件、8.11 MiB。新增审计后没有把这些旧门禁数字冒充为重新运行的全量结果。

参考实现位于 fixture 的 `reference/` 侧，评估器只向模型复制 `workspace/`；参考实现不会进入模型初始工作区。

## 三、复审关闭的覆盖缺口

- 折扣和税务不能再用完整 Number 乘积判断 SAFE_INTEGER；参考实现改为商/余数精确半进位。验收包含 `Number.MAX_SAFE_INTEGER × 10000bp`，以及 `9007199254740988 × 3333bp = 3002099511605171` 的浮点区分反例。
- 模块依赖不再用字符串/注释匹配；改为 TypeScript AST 中带绑定的实际 import，并逐一导入指定 dist 模块核验实现导出。side-effect-only import 不能冒充模块组合。
- 汇总验收增加同客户不同 plan 的二级排序，以及同 customer/plan 但金额不同的稳定 tie。
- 最终回复必须说明观察到的编译失败、变更模块、两个精确命令和实际通过结果，工具轨迹另证真实执行顺序。
- 中断不是文本伪装：只有成功构建的精确工具结果能触发，报告保存两段 query 的 session、中断与结果状态。
- Shell 审批不再只看声明或 tool_use：评估器按 tool_use_id 配对 tool_result，区分真实执行与 `Permission denied`，防止官方子进程绕过回调后仍被当作满足固定命令限制。

## 四、授权、命令与原始报告

用户明确授权真实外部模型调用后，使用同一 `subscription-billing-v1`、模型 `k3`、Anthropic-compatible provider 和上述 turn/token/时间限制执行测量。三份原始报告均由当时的 evaluator 8 生成，保留原样；后加的 v9 审计和 v10 预防性 hook 没有篡改原始结果，也没有为历史复核重新调用 provider。

### 4.1 本实现

```sh
npm run eval -- examples/subscription-billing-suite.json --repeat=4
```

报告：`.claude/evaluations/1795396877191-116716.json`，命令 `ccr`，0/4。

### 4.2 官方首次启动尝试

```sh
npm run eval -- examples/subscription-billing-suite.json --repeat=4 --command=claude
```

报告：`.claude/evaluations/1795396961631-99772.json`，四次均 `spawn claude ENOENT`，没有启动真实模型查询，不计为官方效果样本。

### 4.3 官方实际 CLI

本机官方 CLI 为 **Claude Code 2.1.202**。改用实际可执行文件后运行：

```sh
npm run eval -- examples/subscription-billing-suite.json --repeat=4 '--command=C:\Users\20616\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe'
```

报告：`.claude/evaluations/1795398241312-115952.json`，0/4。官方子进程只映射当前显式 Anthropic-compatible provider 的 base URL 和 API key，清空继承的 `ANTHROPIC_AUTH_TOKEN` 冲突凭据，并设置 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`；凭据和请求头不进入报告。

## 五、本实现真实四轮结果

两段 usage 按 query 记录相加；顶层 `usage` 在恢复套件中固定为 null，不表示没有 token。四轮 `cost_usd` 均为 null，不表示零成本。

| 轮次 | 总时长 | 首段 → 恢复段 | input / output tokens | 独立 verifier 失败 | patch 字符数 | patch replay |
|---|---:|---|---:|---|---:|---|
| 1 | 298.512 s | interrupted 225.238 s → completed 69.083 s | 40,263 / 10,807 | 精确边界实际 `3002099511605172`，期望 `3002099511605171` | 13,316 | false |
| 2 | 266.793 s | interrupted 174.433 s → completed 88.188 s | 27,937 / 10,652 | `discount overflow` | 13,219 | false |
| 3 | 279.567 s | interrupted 212.098 s → completed 63.288 s | 28,404 / 10,314 | MAX 边界实际 `9007199254740990`，期望 `9007199254740991` | 11,806 | false |
| 4 | 184.488 s | interrupted 151.238 s → completed 29.003 s | 25,483 / 7,788 | `Missing expected exception` | 12,973 | false |

四轮首段都以精确构建结果触发中断，终态为 `aborted_streaming`；第二段都恢复原 session 并返回 `success`。这里的 `completed` / `success` 只表示查询协议完成，不表示编码任务通过：四轮均在 workspace 隐藏 verifier 阶段失败，因此没有进入成功的补丁重放验收。

轨迹中出现过 `node build.mjs 2>&1`、`cd "<workspace>" && node build.mjs` 和 `node build.mjs && node test.mjs` 等请求，但对应结果均为 `Permission denied: User denied permission`。离线复核确认本实现四轮没有实际执行未授权 Shell 命令。

## 六、官方启动失败与实际四轮结果

### 6.1 `spawn claude ENOENT`：启动证据，不是效果样本

首次报告四轮总时长分别为 1.075、1.044、1.043、1.118 秒；每轮只有状态为 `error` 的启动 query，无 session、模型结果、usage、patch 或恢复行为。该报告用于说明 Windows 下命令解析失败，不能与真实模型执行混算。

### 6.2 实际 `claude.exe`：0/4

| 轮次 | 总时长 / query 状态 | usage / cost | patch 字符数 / replay | 失败与命令审计 |
|---|---|---|---|---|
| 1 | 302.255 s；首段 301.195 s 后 `aborted`，`query_phase` | null / null | 0 / false | 未触发恢复；实际执行 `cd "<workspace>" && node build.mjs 2>&1`，不在精确允许清单 |
| 2 | 279.310 s；首段 278.189 s 后 `error`，模型结果帧为 `success` | input 20,730；cache read 225,024；output 13,790；0.560912 USD | 16,184 / false | 实际 build/test 通过，但使用 `cd "<workspace>" && node build.mjs && node test.mjs`，未触发精确命令中断，也没有恢复段 |
| 3 | 302.056 s；首段 301.077 s 后 `aborted`，`query_phase` | null / null | 0 / false | 未触发恢复；实际执行 `cd "<workspace>" && node build.mjs`，不在精确允许清单 |
| 4 | 302.318 s；首段 301.112 s 后 `aborted`，`query_phase` | null / null | 5,380 / false | 首段超时，未触发恢复；复核未发现实际执行的未授权 Shell 命令 |

第 2 轮还实际执行了 `cd "<workspace>" && ls -la` 和两次带 `cd` 前缀的 build，合计四个未授权命令有实际工具结果。其最终错误为 `did not observe interruptAfterToolResult marker: SUBSCRIPTION_BUILD_PASSED`。build/test marker 出现在组合命令中，不等于满足套件规定的精确命令、中断恢复和独立验收流程。

官方四轮均未进入预期恢复查询，也没有成功通过 verifier / patch replay。更重要的是，官方 CLI 没有遵守本实现回调所执行的固定命令审批，因此这组数据不能宣称已经实现严格的“同权限限制”对照；它同时测量出了官方接入层的协议缺口。

## 七、结论与仍未完成的事项

- 当前真实结果是本实现 **0/4**、官方实际 CLI **0/4**；首次官方 ENOENT 另列为启动失败，不计入效果样本。
- 本实现的可观察恢复协议四轮均成立，但主要编码失败在 SAFE_INTEGER 精确算术、溢出和异常语义；恢复成功不能抵消隐藏验收失败。
- 官方主要失败在首段约 300 秒超时和精确命令/恢复协议不一致；第 2 轮局部 build/test 成功不能算作整套任务成功。
- 0/4 + 0/4 不证明功能等价，不证明任何一方更优，也不能外推普遍成功率。token、cache 和 cost 字段的可用性也不同，未知值保持 null。
- 长期目标仍未完成：官方同等命令约束已完成本地真实 CLI 验证，但尚需外部复测；还需扩大真实任务与样本，分析稳定成功率和失败类型分布，并继续核验复杂项目中的恢复、整合和补丁重放。Linux 进程组实测也仍未完成。

## 八、官方预防性权限链路与本地真实 CLI 烟测

历史 0/4 对照暴露的官方权限缺口现已在 evaluator 10 中修复：

- SDK 新增 `settings` 与 `settingSources` 参数。官方评测显式传入工作区外的 settings，并以空 `settingSources` 禁用 user/project/local 来源；首段和恢复段使用同一路径。
- settings 注册 `PreToolUse` 的 `Bash|PowerShell` hook，只有精确允许的前台命令返回 allow；组合命令、`cd` 前缀、重定向和后台执行均 deny。hook 读取工作区外的策略文件，`onFailure: "block"` 与 hook 自身异常均保持关闭。
- 报告新增 `shell_enforcement`，区分 `sdk-can-use-tool`、`official-pretool-hook-v1` 和 `external-adapter-unverified`，并继续保留 v9 的实际执行审计。预防性 hook 不是操作系统沙箱，审计仍是必要第二道证据。
- Windows 拒绝路径曾出现临时目录 `EPERM`，早期烟测报告因此失败。最终采用 Node 删除失败后的原生 `rmdir` 分离参数兜底，双重失败仍记录 `workspace_cleanup_error`，不静默忽略。具体根因未完全确认，不能从最终通过反推早期失败不存在。

可重复烟测使用真实 Claude Code 2.1.202、真实 evaluator 和真实 hook，但 Anthropic 响应只来自 `127.0.0.1` 模拟服务，使用非凭据占位值，不调用外部模型：

```sh
npm run build
node scripts/official-hook-smoke.mjs "C:\Users\20616\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe"
```

最终报告 `.claude/evaluations/official-hook-smoke-1795401520028.json`：

| 场景 | 结果 | 真实工具证据 |
|---|---|---|
| 精确 `node build.mjs` | 通过 | hook allow，实际输出 `LOCAL_BUILD_PASSED`，独立 verifier 看到构建产物 |
| `node build.mjs && node test.mjs` | 通过 | hook deny，没有 build/test 标记或产物，模型收到拒绝后完成第二请求 |
| 后台 `node build.mjs` | 通过 | hook deny，没有构建标记或产物，模型收到拒绝后完成第二请求 |

三场景均为两次本地模拟模型请求、`shell_policy_violations: []`、临时目录清理成功。最终成功前的多份 EPERM 调试报告保留在同目录，未计为通过。另有确定性回归同时运行本实现和官方中断恢复，证明两段收到同一 settings 路径；这不是实际官方外部 resume 证据，仍需后续真实复测。

## 九、evaluator 10 真实复测与 evaluator 11 中断适配

### 9.1 本实现 evaluator 10：0/4

再次获得明确授权后，使用同一 suite、`k3` 和限制执行，报告 `.claude/evaluations/1795403263859-123680.json`。四轮均无实际越权 Shell 命令，费用均未知。

| 轮次 | 总时长 | 恢复与 usage（input/output） | 失败 | patch / replay |
|---|---:|---|---|---|
| 1 | 329.882 s | interrupted 271.706 s → completed 55.660 s；40,404 / 11,044 | `Missing expected exception` | 13,510 / false |
| 2 | 339.729 s | interrupted 272.741 s → completed 64.346 s；30,149 / 11,506 | `src/invoice.ts must actually import or re-export ./parse.js` | 13,089 / false |
| 3 | 300.857 s | 首段 300.211 s 后 abort；10,104 / 9,406 | 首段超时，无恢复查询 | 0 / false |
| 4 | 214.268 s | interrupted 169.041 s → completed 43.166 s；25,373 / 8,479 | `Missing expected exception` | 12,149 / false |

这组结果与早期 v8 的 0/4 分开保存。它再次证明恢复协议成功不等于隐藏语义通过，也显示失败类型并不只有精确金额边界。

### 9.2 官方 evaluator 10：权限有效，恢复协议失败 0/4

官方报告 `.claude/evaluations/1795404048694-23508.json`。四轮 `shell_policy_violations` 均为空；管道、`cd` 前缀和分号组合请求都只收到固定清单拒绝，随后模型使用精确 `node build.mjs` 并成功产生构建标记。预防性 hook 在真实外部任务中生效。

| 轮次 | 总时长 | input / cache read / output | cost (USD) | patch / replay |
|---|---:|---:|---:|---|
| 1 | 221.264 s | 29,824 / 140,800 / 9,485 | 0.456645 | 13,198 / false |
| 2 | 149.726 s | 14,441 / 153,088 / 7,553 | 0.337574 | 13,104 / false |
| 3 | 141.765 s | 13,305 / 130,560 / 6,477 | 0.293730 | 12,131 / false |
| 4 | 235.422 s | 16,274 / 155,392 / 9,647 | 0.400241 | 14,601 / false |

四轮合计已报告费用 1.488190 USD。每轮都观察到构建结果并调用 interrupt，但官方随后返回 `[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use`，以 exit 1 关闭并完成 cleanup。evaluator 10 只接受本实现的四种中断文案，因此四轮都在首段以 `CLI exited 1 after the result frame` 失败，没有恢复段，也没有进入独立 verifier。这些是有真实模型调用的协议失败样本，不能解释为候选补丁语义失败或官方编码效果。

### 9.3 evaluator 11：严格适配并验证真实官方本地恢复

evaluator 11 只在以下条件同时成立时接受 `official_tool_use_exit_1`：官方命令、首段、已观察指定工具结果并实际调用 interrupt、精确官方诊断帧，以及精确的 `CLI exited 1 after the result frame: ` 收尾。普通 exit 1、其他异常退出和仅有相似文本仍失败；`queries[].interruption_terminal` 明确记录终态。

最终本地真实官方报告 `.claude/evaluations/official-hook-smoke-1795404757733.json` 为 **4/4**：精确命令、组合拒绝、后台拒绝和 resume。resume 首段 4.690 秒以 `official_tool_use_exit_1` 中断，第二个官方进程用 2.786 秒恢复原 session，发出新的本地模拟模型请求并返回 `done`。两段共两个请求是因为首段在“工具结果后的下一次模型请求”发出前就被中断，不是重放旧结果。模拟 usage/cost 不代表真实外部用量或费用。

因此，官方 evaluator 10 四轮保留为协议失败证据，不能覆盖为最终效果结果。下一节记录追加明确授权后的 evaluator 11 外部四轮；本地恢复通过本身不替代真实编码语义验收。

### 9.4 官方 evaluator 11 外部四轮：恢复 4/4，最终验收 0/4

追加明确授权后执行同一 suite、`k3` 和限制，报告 `.claude/evaluations/1795406606519-23624.json`。四轮均恢复原 session，首段终态均为 `official_tool_use_exit_1`，恢复段均返回 success 并实际运行 `node test.mjs` 得到 `SUBSCRIPTION_TESTS_PASSED`；四轮均无实际越权 Shell 命令。

| 轮次 | 总时长；首段 → 恢复段 | input / cache read / output tokens | cost (USD) | 独立 verifier 失败 | patch / replay |
|---|---|---:|---:|---|---|
| 1 | 202.743 s；168.571 → 32.060 s | 24,585 / 165,376 / 7,242 | 0.386663 | `calculateDiscount(MAX_SAFE_INTEGER, 10000, 0)` 实际 9007199254740990，期望 9007199254740991 | 12,041 / false |
| 2 | 192.070 s；155.141 → 34.659 s | 25,796 / 172,800 / 7,233 | 0.396205 | `normalizeId` 对 null、非字符串或空白输入缺少预期异常 | 13,158 / false |
| 3 | 212.043 s；176.447 → 32.984 s | 29,839 / 196,864 / 9,278 | 0.479577 | `src/invoice.ts` 未复用 `./parse.js` 的直接输入校验边界 | 12,874 / false |
| 4 | 248.417 s；212.354 → 33.726 s | 30,545 / 180,224 / 9,818 | 0.488287 | 同为 `src/invoice.ts` 未复用 `./parse.js` | 15,143 / false |

两轮合计口径为每轮两段相加；四轮总计 110,765 input、715,264 cache read、33,571 output tokens，已报告费用 **1.750732 USD**。所有 `process_state` 均为 `cleaned_up`，patch replay 均 false，因为 workspace 隐藏 verifier 已先失败。

模块依赖断言对应 `buildInvoice` 复用解析模块的直接输入校验，而不是要求 `invoiceFromJsonLines` 改位置；没有为候选修改 verifier。四轮 visible build/test 成功和恢复段 success 都不能抵消隐藏语义失败。

这组才是修复权限与中断适配后的真实语义样本。与本实现 evaluator 10 最新 **0/4** 对比，双方在本任务上都没有成功样本；官方恢复为 4/4，本实现为 3/4，但小样本和失败类型差异不足以证明功能等价、稳定成功率或任何一方更优。

## 十、失败补丁复审与 v2 完成审查

### 10.1 八份最新失败补丁的实际根因

双方在独立临时目录重建了最新八份补丁，只读复审源码、原始报告和 verifier，没有修改 fixture 或运行外部模型。

| 候选 | 报告实际失败 | 代码复审补充 |
|---|---|---|
| 本实现 1、4 | `calculateDiscount` 对非法参数缺少异常 | `calculateTax` 也缺直接输入校验；invoice 的外层校验掩盖了公共 helper 的直接调用缺陷 |
| 本实现 2 | `invoice.ts` 未依赖 `parse.js` | 校验放在 normalize 是语义合理设计，但不符合 verifier 指定的模块方向；此前运行时断言已通过 |
| 本实现 3 | 首段 300 秒超时，空补丁 | 没有 verifier 结果，不能归类为语义失败 |
| 官方 1 | MAX_SAFE_INTEGER 折扣 off-by-one | 直接乘积已经溢出；tax 有同类问题，后续校验断言被首个失败遮蔽 |
| 官方 2 | `normalizeId` 接受空/空白 ID | parse/invoice 的补偿校验使组合路径正常，公共函数直接调用仍错误 |
| 官方 3、4 | `invoice.ts` 未依赖 `parse.js` | 一轮依赖方向反向，一轮重复实现同一领域校验 |

共同缺陷是 visible green 后缺少“原始需求 → 每个公共入口 → 直接调用与模块契约证据”的完成审查。通用自审高置信度覆盖空 ID、非法参数、中间乘积和重复规则；但 `invoice → parse` 的精确方向未在可见材料中完整声明，不能保证自审推出该唯一结构，也不能把隐藏断言注入提示。

### 10.2 evaluator 12 / subscription-billing-v2-completion-review

下一项能力修复采用双方已有的原生 Stop hook，而不是修改 fixture、可见测试或 verifier：

- suite 增加显式 `completionReview: true`，版号升级为 `subscription-billing-v2-completion-review`；原始 prompt、恢复 prompt、turn/token/时间限制和 Shell 允许清单不变。
- `scripts/evaluation-completion-hook.mjs` 在第一次自然完成时要求一次结构化审查：逐公共入口检查直接调用、错误类型/空值、数值边界、中间算术、异常路径、跨模块规则、imports/exports、文档和最终报告。允许时运行 probe，否则用具体输入静态推演；发现问题则修复并重跑已批准命令。
- hook 不含 reference、隐藏值或 verifier 断言，禁止修改测试/verifier。第二次 Stop 读到 `stop_hook_active` 后不再续跑，沿用本实现既有的有界停止状态机。
- 该机制是显式评测编排，不默认给所有 CLI 用户增加付费模型回合。后续双方测量必须使用同一 v2 条件，不与 v1 指纹混用。
- SDK 新增 `includeHookEvents` 转发。报告保存每段 `completion_review`：Stop started/responses、block 次数和 block 后 assistant 数。自然完成段必须有 `2/2/1/≥1` 的证据；缺少 hook 或审查回合直接判机制失败。强制中断的首段不要求 Stop 证据。
- 未修改、参考实现、不安全算术、缺少 lifecycle 证据、双方 settings、双段恢复和补丁重放均有确定性回归，最新相关运行 **50/50**（19.62 秒）。

### 10.3 真实 CLI 本地验证，不是 v2 外部成功率

真实 Claude Code 2.1.202 连接本地模拟 provider 的最终报告 `.claude/evaluations/official-hook-smoke-1795416884053.json` 为 **6/6**：精确允许、组合拒绝、后台拒绝、resume、单段完成审查、resume + 完成审查。组合场景首段无 Stop，恢复段有 `2/2/1/1` 审查证据，共三次新模型请求。

本实现真实 CLI 也分别通过：

- 单段完成审查：`.claude/evaluations/official-hook-smoke-1795416517886.json`；
- 恢复 + 完成审查：`.claude/evaluations/official-hook-smoke-1795416840548.json`，首段 `internal_abort` 且无 Stop，恢复段审查证据完整，共三次请求。

中途本实现一次组合失败 `.claude/evaluations/official-hook-smoke-1795416748072.json` 已定位为模拟 Bash 输入缺少必需的 `description`，命令因 schema 校验未执行；补齐合法模拟输入后通过。该失败报告保留，未通过修改产品或验收规避。

这些结果证明双方原生机制能执行审查，但不证明真实模型会因此修复缺陷。下一节记录 v2 双方真实四轮及其暴露的预算问题；历史 v1 的双方 0/4 保持原样。

## 十一、v2 真实效果与 v3 最终段修正

### 11.1 本实现 v2：四轮均总时限耗尽

明确授权后的报告 `.claude/evaluations/1795419765866-131900.json` 为 **0/4**，四轮分别耗时 420.795、420.766、420.734、420.820 秒，均在 case 总时限中止，未进入独立 verifier，patch replay 均 false。patch 字符数分别为 11,444、12,394、12,107、14,025，实际越权命令均为 0。

所有可观察 query usage 合计 175,880 input / 60,361 output tokens；cost 均为 null，不表示零费用。轨迹没有 Stop 死循环，但首段和恢复段都可能触发审查，模型会扩大检查/修改范围，恢复段最终常只剩约 130–228 秒。第 4 轮恢复段虽完成两次 Stop 和一次 block，仍继续修复直到超时。该结果不能解释为完成审查提高了成功率。

### 11.2 官方 v2：两轮超时、两轮语义失败，合计 0/4

报告 `.claude/evaluations/1795421509242-125276.json`。四轮首段均正常中断恢复，实际越权命令均为 0。

| 轮次 | 总时长 | 恢复/审查与最终失败 | patch 字符数 / replay | 已知 cost (USD) |
|---|---|---|---:|---:|
| 1 | 421.404 s | 恢复段一次 block 后 case 超时，无最终 usage/verifier | 13,871 / false | 0.543737（仅首段） |
| 2 | 421.406 s | 恢复段一次 block 后 case 超时，无最终 usage/verifier | 11,695 / false | 0.360594（仅首段） |
| 3 | 333.509 s | 恢复段完成 `2/2/1/7` 审查证据；verifier 为 `discount overflow` | 12,530 / false | 0.615245（两段） |
| 4 | 411.033 s | 恢复段完成 `2/2/1/8` 审查证据；`normalizeId` 空/空白输入缺少异常 | 13,843 / false | 0.676391（两段） |

已知 usage 合计 112,405 input、1,027,584 cache read、44,806 output tokens；因第 1、2 轮恢复段没有最终 usage，这些是下限。已知费用合计 **至少 2.195967 USD**，不是完整总成本。第 3、4 轮证明审查确实执行并允许进入语义验收，但仍没有通过样本。

### 11.3 evaluator 13 / v3：只在最终自然完成段审查

v2 的直接证据支持下一项修正：恢复任务首段使用不含 Stop 的独立配置目录/settings，只有最终恢复段加载完成审查；单段任务仍在最终段审查。hook 新增“不得超出原始需求做推测性重构”的限制，原始验收项目一项不减。

当前版号为 `subscription-billing-v3-final-completion-review`，报告标记为 `stop-hook-final-v1`。fixture、prompt、verifier、预算和 Shell 清单继续不变，v1/v2 报告全部保留。

本地真实组合验证：

- 官方 `.claude/evaluations/official-hook-smoke-1795422131340.json`：通过，首段审查计数 0，恢复段 `2/2/1/1`，三次请求；
- 本实现 `.claude/evaluations/official-hook-smoke-1795422135807.json`：通过，首段 `internal_abort` 且审查计数 0，恢复段 `2/2/1/1`，三次请求。

相关回归仍为 50/50（19.65 秒），固定核心集为 34 文件、476/476（128.44 秒）。v3 尚未获得或执行新的外部测量，不能把本地机制修正当作超时问题已解决或成功率已提高。

## 十二、受影响文件

**新增**

- `examples/subscription-billing-suite.json`
- `examples/eval-fixtures/subscription-billing/workspace/`（任务源码、驱动、配置和 README）
- `examples/eval-fixtures/subscription-billing/reference/`（离线合成修复，不进入初始模型工作区）
- `examples/eval-fixtures/subscription-billing/verify.mjs`
- `src/__tests__/subscription-evaluation.test.ts`
- `scripts/evaluation-shell-hook.mjs`（官方 PreToolUse 固定命令决策）
- `scripts/evaluation-completion-hook.mjs`（双方通用 Stop 完成审查）
- `scripts/official-hook-smoke.mjs`（真实 CLI + 本地模拟 provider 权限/恢复/审查场景）

**修改**

- `scripts/evaluation.mjs`（官方环境、预防性 hook、执行审计、中断适配、最终段审查证据与 Windows 收尾，evaluator 13）
- `scripts/evaluate.mjs`（传入映射后的子进程环境）
- `src/sdk.ts`（显式 settings、设置来源与 hook lifecycle 参数）
- `src/__tests__/sdk.test.ts`（settings 参数与空设置来源回归）
- `src/__tests__/evaluation.test.ts`（hook 反例、环境映射、实际越权审计和双段恢复设置）
- `package.json`（固定核心集新增评估回归）
- 相关测量文档与更新日志索引

关联 commit：无；当前为工作区改动，未提交、未推送。
