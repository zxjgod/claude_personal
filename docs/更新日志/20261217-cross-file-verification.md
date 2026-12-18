# 跨文件金额验收与补丁重放诊断

> 日期　2026-12-17
> 类型　fix / test / evaluation
> 模块　核心测量、Git 补丁、SDK 流式工具调用
> 状态　已完成本地离线验证，工作区基于 `2d5bed4`，未提交
> 关联　[离线排查](analysis/20261217-cross-file-verification-analysis.md) · [测量说明](../core-evaluation.md) · [上次复测](20261217-runtime-and-release.md)

## 能确认的结论

上次跨文件题首次尝试获得了 5 次成功的 HTTP 响应。工具审计显示金额模块编辑成功一次，发票模块编辑成功两次。旧版输出把工作区验收、重放准备和重放验收失败合并成 `verification`。未保留当次候选补丁或失败断言，无法确定具体失败点。

用本机回环接口模拟相同的工具顺序，分别跑过原构建和当前构建。正确的三次编辑能够全部回读，补丁在干净副本也通过。分别改错金额换算和第二次发票编辑，所有工具仍成功，旧摘要与原失败一致。这些对照限定了可推断的范围。原[逐次统计](20261217-core-baseline.json)未改，真实成绩仍是跨文件 2/3、总计 7/9。本轮未调用真实模型。

## 已复现并修复

| 优先级 | 原因及位置 | 改动 |
|---|---|---|
| 1 | 实测版本 `scripts/core-baseline.mjs:59–71` 丢弃断言信息 | `scripts/evaluation.mjs:579,1892,1933` 区分超时、子进程退出和重放准备失败。`scripts/core-baseline.mjs:92–167` 输出阶段、检查项、实际改动模块、编辑调用数和工具报错数 |
| 1 | 原 `scripts/evaluation.mjs:1028,1891` 让普通样例继承外部 Git 配置和索引，正确补丁也可能无法重放 | `scripts/evaluation.mjs:194–196,1043,1914` 隔离 Git 环境，固定补丁前缀并停用着色。没有修改用户的 Git 设置 |
| 1 | 旧 `examples/eval-fixtures/cross-file/verify.mjs:7–18` 只验证小额合法金额。发票中的乘除会相互抵消。浮点数转换会在安全整数范围内损失一分 | 新版同文件第 29–86 行分别验证解析、格式化、求和、非法输入与溢出。使用最大安全整数分及相邻金额，检查仍按整数分累计的结果 |
| 1 | 通用套件的两道修复题未启用 `patchReplay`，绝对路径补丁只在专用入口失败 | `examples/core-eval-suite.json:19,26` 为两道修复题启用干净副本重放。只读任务无须重放 |
| 2 | 两道修复题导入候选模块时，`process.exit(0)` 可跳过后续断言 | `examples/eval-fixtures/cross-file/verify.mjs:18–21` 与 `examples/eval-fixtures/single-file/verify.mjs:6–9` 增加完成检查，防止提前正常退出被误判为成功 |

v3 保留原题面、初始源码、工具和上限。发票沿用两个金额 API 的约束，非法价格、超出安全整数分的总额都应拒绝。基础测量只在摘要中列出预定义的模块名及检查项，原始回答、路径、补丁和异常正文不进入该摘要。不会把旧成绩记为 v3 的实测结果。

## 离线核验

| 合成候选或运行条件 | 工作区 | 重放 | 新版诊断 |
|---|---|---|---|
| 两个文件完整使用整数分 | 通过 | 通过 | `passed` |
| 仅修金额模块 | 失败 | 未启动 | `invoice.precision` |
| 金额先转浮点数再四舍五入 | 失败 | 未启动 | `parse.precision` |
| 格式化时先除以 100 再保留两位小数 | 失败 | 未启动 | `format.precision` |
| 直接把浮点数乘 100 | 失败 | 未启动 | `parse.fraction` |
| 第二次编辑仍保留多余的除法 | 失败 | 未启动 | `invoice.total` |
| 重放目录已被普通文件占用 | 通过 | 准备失败 | `patch-setup` |
| 绝对路径指向原工作区 | 通过 | 验收失败 | `patch-replay` / `invoice.load` |

- `node --test scripts/core-baseline.test.mjs` 从 2 项扩充到 19 项，Windows 上 Node.js 22.22.1 与 24.16.0 分别通过 19/19。新增对照包括 `cross-file workspace rejects …`、`an obstructed replay directory …`、`an absolute import …`、`the default JSON suite also replays both fixes …`、`a user's Git output format …`、`the summary never forwards …` 和两项 SDK 连续编辑回读测试。
- `npm run test:evaluation` 从 56 项增至 73 项，73/73 通过。`node scripts/paired-repository-evaluation-smoke.mjs` 的 4 个本机双仓对照均符合预期，包含一个正例和三个反例。
- 额外在中文、空格路径和 CRLF 换行下同时设置 `diff.noprefix=true`、`color.ui=always`。SDK 的三组模拟响应均调用 5 轮，正确候选通过重放，另外两组分别定位到 `parse.fraction` 和 `invoice.total`。
- `npm run test:coverage -- --maxWorkers=2` 在 Windows、Node.js 24.16.0、FFmpeg 7.1 下通过 278 个文件、3,911 项测试，按平台跳过 3 项。行覆盖率 82.83%，分支 73.59%，函数 84.55%，语句 80.61%。
- 启用通用套件重放后，定向重跑 `evaluation.test.ts`、`collaboration-evaluation.test.ts`、`repository-evaluation.test.ts` 和 `ci-smoke.test.ts`，86/86 通过。用两份合成的完整报告实际执行 `npm run eval -- examples/core-eval-suite.json --case=cross-file-fix --replay-report=完整报告.json`，正确补丁退出码为 0，绝对路径补丁退出码为 1 并报告 `invoice.load`。
- `npm run typecheck`、`npm run check`、`npm run docs:sync -- --check`、`npm run smoke`、`npm run smoke:package` 通过。包冒烟覆盖 432 个文件。OpenAI SDK 4.104.0 依赖的 `whatwg-url` 和 `node-fetch` 分别触发 Node.js 的 DEP0040 与 DEP0169 弃用警告，未变更通信依赖。

## 文件清单

以下相对路径按本轮变更分组。未删除文件。

新增

- `examples/eval-fixtures/cross-file/checks.json`
- `docs/更新日志/analysis/20261217-cross-file-verification-analysis.md`
- `docs/更新日志/20261217-cross-file-verification.md`

修改

- `examples/core-eval-suite.json`
- `examples/eval-fixtures/cross-file/verify.mjs`
- `examples/eval-fixtures/single-file/verify.mjs`
- `scripts/core-baseline.mjs`
- `scripts/core-baseline.test.mjs`
- `scripts/evaluation.mjs`
- `scripts/fixtures/anthropic-message.mjs`
- `scripts/paired-repository-evaluation-smoke.mjs`
- `src/__tests__/evaluation.test.ts`
- `docs/core-evaluation.md`
- `docs/更新日志/README.md`
