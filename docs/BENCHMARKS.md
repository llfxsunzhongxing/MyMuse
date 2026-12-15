# MyMuse 验收记录

## 2026-11-25 可复现结果

| 项目 | 本次结果 | 验收边界 |
| --- | --- | --- |
| 归因并发 | PostgreSQL 16，8,000/8,000 条完整且匹配，50 个并发请求，11.936 秒 | 通过 `PlatformService.recordAudit` 和同步事件写入。动作由测试生成。SPIRE 实际签发和生产负载需独立验收。 |
| Agent 数据范围 | 目标会话可读，其他 Agent 和其他所有者的四项会话及记忆查询被拒绝或返回空 | 会话和记忆已验证。文件库、真实网络和浏览器仍需端到端隔离验收。 |
| 故障与重复写入 | PostgreSQL 16 上 12/12 项服务契约通过。回环 HTTP 提供方收到两个独立操作各一次，模拟收据丢失后的重复审批未触发再次写入 | 含持久化恢复及不可用模拟。两个旧用例保留为状态文件格式验证，故障耗时属于本地契约。真实 Google 等提供方需独立验收。 |
| 出口审批 | PostgreSQL 集成测试验证请求匹配、权限范围、一次签发、请求体校验及撤销后失效 | 通用代理只向获准的 HTTPS 目的地转发。生产证书、真实 OAuth 提供方的下发和撤销仍需联调。 |
| 容量 | 本机 Docker Linux 中 120/120 个 fake 实例就绪，0 失败 | 无 guest、无 KVM。保留为控制面回归。 |
| 风险 | 手工案例 30/30，合成样例 2,400/2,400。两套夹具正例召回率 100%、误拦截率 0% | 本地规定动作集合。真实标注样本上的 98.1% 和 4.7% 待测。 |
| 浏览器 | 真实 Chrome 执行脚本回放 8/8，含长页 6/6。长页原文中位 12,433.5 tokens，实际有预算的观测中位 372 tokens | 本地用例、固定 cl100k_base 编码。真实页面的模型自主成功率 96.2% 待测。 |
| 交接时间 | 有四字段交接、原文索引、试验流程和统计程序 | 25 分钟降至 5 分钟需要参与者计时和盲评。 |
| 缓存 | DeepSeek 500 轮/组，完整历史 19,988,500 输入 tokens，分层 1,027,905，下降 94.9%。cache hit 19,872,128 → 6,400，cache miss 116,372 → 1,021,505 | 1,000 个实际 API 请求，使用合成任务时间线。两组的 cache hit 和 cache miss 呈不同趋势，生产负载与账单需另测。 |

## 2026-11-26 双 VM 结果

本机已通过加载 WSL 的 KVM 模块启动两台真实 Cloud Hypervisor VM。两台各有独立的文件工作区和持久 Chromium。磁盘、RAM、启动 ID 和已有标签页恢复断言通过，恢复到 guest 就绪的单次耗时为 4,188 ms。后台任务在两台真 VM 间交接并续做，网页入口的切换、写文件和交接也通过。SPIRE 独立签发及严格接口权限使用真实服务验证。原始报告见 [双 VM 验收记录](verification/2026-11-26/README.md)。

## 2026-11-26 专项复测

| 项目 | 测量结果 | 条件 |
| --- | --- | --- |
| 真机容量 | 4/4 就绪，持续运行 30 秒，0 失败 | WSL2 KVM，每台 1 GiB、2 vCPU，无网卡，Chromium 根盘，空载 guest。120 台完整 VM 待测。 |
| 真机正常停止恢复 | 20/20，p95 1,733.792 ms | 从注入故障到磁盘、RAM、启动 ID、父进程核对，未达 400 ms。 |
| 真机异常退出恢复 | 20/20，p95 1,091.412 ms | 同一快照重复恢复，未达 400 ms。 |
| 归因 / 重复写入 | PostgreSQL 8,000/8,000、50 并发、7,068 ms；故障契约 12/12 | 生成动作；回环提供方只执行两个独立写各一次。 |
| 浏览器 | Chrome 158，8/8 正向脚本、4/4 负向断言，长页中位 12,433.5→371.5 tokens | cl100k_base；无模型和外部站点。历史 Chrome 157 为 12,433.5→372。 |
| 风险 | 30/30 手工、2,400/2,400 生成，新增分类矩阵、分子和分母 | 独立 ≥300 条尚无样本；98.1% 与 4.7% 待测。 |

本轮真机报告与复现条件见 [交付回执](verification/2026-11-26-completion/README.md)。120 个 fake 生命周期的结果是 120/120，完整生产密度待测。25→5 分钟无人因样本。原稿缓存值缺少对应的工作负载与计量证据，沿用实测总输入和 hit/miss 计数。

## 真机和生产验收

- Linux/KVM 下先运行单 guest 冒烟，再运行磁盘、RAM、进程状态与启动 ID 恢复断言。对正常停止和异常退出分别计算 p95，并单独验证 120 实例容量。两类真机场景只是完整故障矩阵的一部分。参见 [Cloud Hypervisor 真机验收](CLOUD_HYPERVISOR_VERIFICATION_zh.md)。
- 在有 SPIRE 的环境分别验证运行时、Go 服务和多个 guest 的 SVID。双 VM 的 guest 浏览器及文件已验收，受控外网、guest 内身份续签和真实 Google 账户仍需联调。当前应用文件库是所有者级；会话及记忆有进一步的 Agent/线程范围。
- 风险评估使用有独立标签的真实动作，并在固定测试集统计二分类和各级策略结果。浏览器验收用经允许的网站数据，在固定模型、固定任务集、最终状态断言下统计成功率和输入预算。参见 [风险与浏览器验收](RISK_BROWSER_VERIFICATION_zh.md)。
- 长任务用脱敏时间线比较完整记录和交接。缓存同时报告总输入、命中、未命中、样本数和模型。参见 [分层记忆与交接验收](MEMORY_VERIFICATION_zh.md)。

## Windows 本地复现

把运行产物、临时数据库、Go 构建缓存、Playwright 下载和文件系统镜像放在空间较大的盘。本次使用 `D:/MyMuse-work`，源码继续位于 E 盘。现有环境的 Docker 数据位置应在 Docker Desktop 中单独确认。正式 Linux 压测应为 VM 状态盘和快照指定专用挂载。

~~~powershell
New-Item -Type Directory -Force D:/MyMuse-work/reports,D:/MyMuse-work/tmp | Out-Null
$env:MYMUSE_BENCH_OUTPUT = 'D:/MyMuse-work/reports'
$env:MYMUSE_BENCH_TEMP = 'D:/MyMuse-work/tmp'
# 可选。仅指向验收专用 PostgreSQL，结果会在该库中写入隔离夹具记录。
# $env:MYMUSE_BENCH_DATABASE_URL = '<isolated PostgreSQL URL>'
pnpm bench:attribution
pnpm bench:resilience
.\.venv\Scripts\python.exe services/agent_core/benchmarks/risk_eval.py
~~~

参考 [运维清单](OPERATIONS.md) 和 [本轮报告](verification/2026-11-25/README.md)。原始报告及日志在 D 盘的 reports 目录，fake 容量的逐实例报告在 ch-bench/benchmarks。

## 2026-11-27 笔记本验收

本轮新增真实服务故障、Chrome 崩溃、两台 guest SPIRE 自动轮换与 TAP 恢复。真实模型公开网页试跑为原规则 9/12，复查有争议原文的三个任务为 3/3。人工交接和独立风险标签已准备采集材料。详见 [本机验收报告](verification/2026-11-27-laptop/README.md)。
