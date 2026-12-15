# MyMuse 面试讲法

已验证项报实测结果、样本量和环境。目标项讲方法与缺少的条件。原稿与测量不一致时，用测量结果替换，并解释是指标、样本或环境发生了变化。

## 六条各 60 秒

1. **机器隔离与恢复。** 每个 Agent 有独立 guest、状态盘、Chromium 和私有 vsock。快照暂停 guest，记录 RAM、进程、设备与盘的清单，校验后恢复。两台真 VM 实际隔离且恢复标签页、磁盘和 RAM，通过任务转交继续做。已有单次功能验收为 4,188 ms。两类专项故障各 20 次通过，p95 为 1,733.792 ms 和 1,091.412 ms。对外写入遇到不确定回执会停下来核对，回归里两个独立操作各写一次。
2. **SPIFFE 与动作归因。** 服务记录主体、动作、资源、策略、Trace ID 和人为来源，通过真实 SPIRE 签发四个身份后验证了严格 mTLS 权限。归因压测为 8,000 条生成动作、50 并发，写入字段 8,000/8,000 完整。会话与记忆有四项负向断言，真实 VM 另验了文件和浏览器隔离。
3. **凭据与污染。** 长期密钥加密存于 Go 代理侧。一次性出口能力绑定审批、Agent、URL、方法、范围和正文摘要。撤销后代理在消费时拒绝。污染标签暂停自主路径，恢复需所有者操作。真实 PostgreSQL 和 OAuth 回环夹具已测，真实 Google 授权及 guest 身份续签尚待联调。
4. **分级审批。** 只读放行、私有写合批、对外交互审批、不可逆请求拒绝。模型不直接决定风险。30 条手工场景和 2,400 条生成回归复查确定性策略。生成标签和策略共享规则，独立盲标需要分别统计真阳、假阳、真阴、假阴。
5. **浏览器上下文。** ARIA 和语义元素 ID 构成行动目标，导航后旧 ID 失效，Canvas/PDF 降级截图。真实 Chrome 对本地任务脚本回放 8/8、长页 6/6，分词实测约 12,433.5→372 tokens。模型自主真实网站成功率待测。
6. **记忆与交接。** 常驻背景与最近状态分层，历史按需取原文。四字段保留已做、文件、未完成、未决项，接手方用自己的 guest。DeepSeek 实跑两组各 500 轮，总输入 19,988,500→1,027,905，同时 miss 变多。没招募受试者，不能报告准备时长。

## 数字台账

| 原稿数字 | 测试场景 | 样本量 | 分子 / 分母 | 实测结果 | 与原件差异 | 口径与边界 | 证据路径（脚本→报告） | 状态 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 12 类故障 <400 ms | 服务契约与真 VM 恢复 | 12 项契约；专项各 20 次 | 12/12；20/20 和 20/20 | 双 VM 单次 4,188 ms；专项 p95 为 1,733.792 / 1,091.412 ms | 契约与真机时延属两种观测 | 详见真机专项和故障矩阵 | [脚本](../benchmarks/resilience.ts) → [契约](verification/2026-11-25/resilience.json)；[正常停止](verification/2026-11-26-completion/kvm-graceful-stop.json)、[异常退出](verification/2026-11-26-completion/kvm-abrupt-vmm-exit.json) | 与原稿不符（已改用实测值） |
| 单节点 120 实例 | 生命周期与真 VM | 120 个 fake；4 台真 VM 空载 | 120/120 fake；4/4 真 VM | 120 控制面回归，4 台真 VM 符合就绪判据 | 完整 120 台 guest 仍待测 | fake 不占同等物理资源 | [容量脚本](../services/infra/cmd/capacity/main.go) → [fake](verification/2026-11-26-completion/capacity-fake-historical.json)、[真机](verification/2026-11-26-completion/kvm-capacity-four.json) | 待测（目标值） |
| 重复外部写入 0 次 | 结果未知、重复审批 | 两个独立操作 | 0 次多写 / 2 个操作 | 回环收到两次预期请求 | 效果只覆盖夹具 | 应核对真实提供方回执 | [脚本](../benchmarks/resilience.ts) → [契约](verification/2026-11-25/resilience.json) | 已验证 |
| 8,000 条并发动作 | PostgreSQL 归因 | 8,000 条 | 8,000/8,000 条；并发度 50 | 全部落库 | 总动作数与同时并发要区分 | 生成动作 | [脚本](../benchmarks/attribution.ts) → [报告](verification/2026-11-25/attribution.json) | 与原稿不符（已改用实测值） |
| 归因覆盖率 100% | PostgreSQL 字段一致性 | 8,000 条 | 8,000/8,000 | 100% | 只对样本范围成立 | 测身份、来源和动作等字段 | [脚本](../benchmarks/attribution.ts) → [报告](verification/2026-11-25/attribution.json) | 已验证 |
| 跨 Agent 记忆/工作区访问 0 | 记忆与 VM 工作区隔离 | 4 项归因脚本负向断言，另有双 VM | 4/4 防住；VM 断言通过 | 会话、记忆、VM 文件和读页面合格 | 网络、共享应用文件库未给出全覆盖率 | 测设备及任务范围 | [脚本](../scripts/two-vm-smoke.ts) → [报告](verification/2026-11-26/two-vm-smoke.json) | 已验证 |
| 2,400 条危险动作 | Python 合成回归 | 2,400；另有手工 30 | 2,400/2,400；30/30 | 均符合夹具 | 合成集含应放行样本 | 不作真实危险动作样本宣称 | [脚本](../services/agent_core/benchmarks/risk_eval.py) → [报告](verification/2026-11-25/risk-eval.json) | 与原稿不符（已改用实测值） |
| 高风险召回 98.1% | 外部独立标签 | 无外部样本 | 待测 TP / (TP+FN) | 夹具 100% | 原值未复现 | 需独立标注 | [脚本](../services/agent_core/benchmarks/risk_eval.py) → [报告](verification/2026-11-25/risk-eval.json) | 待测（目标值） |
| 误拦截 4.7% | 外部独立标签 | 无外部样本 | 待测 FP / (FP+TN) | 夹具 0% | 原值未复现 | 需足够应放行样本 | [脚本](../services/agent_core/benchmarks/risk_eval.py) → [报告](verification/2026-11-25/risk-eval.json) | 待测（目标值） |
| 13,000→450 tokens | Chrome 长页分词 | 6 个长页，12 次预算观测 | 中位数；分母分别为页面与观察 | 12,433.5→372 | 450 是估算预算 | cl100k_base 计数 | [脚本](../apps/worker/benchmarks/page-context.ts) → [报告](verification/2026-11-25/page-context.json) | 与原稿不符（已改用实测值） |
| 长页面成功率 96.2% | 本地脚本与真实网站评估 | 8 项回放，外部无样本 | 8/8 全部，6/6 长页 | 夹具通过 | 未调用模型 | 模型自主指标待测 | [脚本](../apps/worker/benchmarks/page-context.ts) → [报告](verification/2026-11-25/page-context.json) | 待测（目标值） |
| 500 轮 3,000 万→600 万 | DeepSeek A/B 配对 | 各 500 轮、共 1,000 请求 | 1,000/1,000 请求 | 19,988,500→1,027,905 总输入 | 原数字未出现；不能把总输入当 cache hit | 合成时间线，hit 与 miss 分开 | [脚本](../services/agent_core/benchmarks/cache_eval.py) → [报告](verification/2026-11-25/cache-live-500.json) | 与原稿不符（已改用实测值） |
| 准备时间 25→5 分钟 | 人因交叉实验 | 0 份记录 | 待采集完整组对 | 未测 | 简历删除 | 需要参与者、计时和盲评 | [脚本](../services/agent_core/benchmarks/handoff_eval.py) → [方案](MEMORY_VERIFICATION_zh.md) | 待测（目标值） |

## 简历定稿

以 Cloud Hypervisor 为每个 Agent 提供独立内核、独立状态盘与 RAM/磁盘/进程联合快照；双 VM 真机验证隔离、快照恢复与跨 VM 任务接管，控制面按 120 实例/节点设计并完成生命周期回归。

## 五个追问

1. **怎么避免夹具自证？** 先冻结集、标注规则和分析方法，策略开发者与盲标人员分离。生成回归留作代码回归。
2. **p95 怎么算？** 按时长从小到大排，取第 ceil(0.95×n) 个。每类计划 20 个有效完整恢复样本，失败单列。
3. **误拦截率分母？** FP+TN，即人工标为应放行的样本数。召回用 TP+FN。
4. **120 台真跑过吗？** 120 是控制面回归规模。真机双 VM 可现场展示，另有四台真机空载测量。完整 120 台按 1 GiB/台超过本机约 8 GiB WSL 资源；需要足量主机，先单机、再容量 soak 和两类故障 p95。
5. **跨 Agent 测了哪几层？** 线程、记忆、VM 内工作区和浏览器已分别测过。共享产品文件库、guest 管理网络和真实账户连通的边界需分别验收。

其余指标的阻塞和下一次实验入口见 [阻塞项](verification/2026-11-26-completion/BLOCKERS.md)。
