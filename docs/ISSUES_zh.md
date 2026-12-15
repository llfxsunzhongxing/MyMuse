# 开发和运行问题记录

| 类别 / 日期 | 现象与复现 | 根因和定位证据 | 修复 / 回归 | 遗留 |
| --- | --- | --- | --- | --- |
| 恢复 / 2026-11-26 | v55 启动带底盘 qcow2 时 503；直接调用 start 可复现 | v55 需要显式启用 backing_files，见 [故障归档](verification/2026-11-26/README.md) | [Go 配置](../services/infra/internal/machine/cloudhypervisor.go) 补开关；[真机](verification/2026-11-26/two-vm-smoke.json)通过 | 底盘需要保留在固定路径 |
| 恢复 / 2026-11-26 | MBR 镜像挂载 vda1 失败；旧快照清单缺配置哈希不能沿用 | 所选内核未编 MBR 分区解析；快照格式升级。[真机说明](TWO_VM_VERIFICATION_zh.md)、[恢复协议](CLOUD_HYPERVISOR_VERIFICATION_zh.md) | [镜像](../infra/ch/build-lab-image.sh)改 GPT；新快照验证 RAM、磁盘和浏览器 | 双 VM 单样本 4,188 ms；普通 Go 回归的 Chromium 可跳过 |
| 重复写入 / 2026-11-25 | 提供方已接受写入但收据未持久化；运行 bench:resilience | 崩溃后的执行结果未知。见 [契约脚本](../benchmarks/resilience.ts) | 保留 outcome_unknown，重新打开数据库再点审批。回环记录两个独立操作各一次 | 真实 Google 写操作未跑 |
| 重复写入 / 2026-11-26 | 两个客户端同时批准一次请求或尝试在仍存在外部动作的任务上交接 | 审批与任务租约存在并发竞争。[审批与交接](../tests/task-handoff.test.ts) | 租约条件与记录原子更新；并发接管和审批竞态回归 | 实际提供方未知状态需人工对账 |
| 页面失败 / 2026-11-25 | 打开下一页后点旧 ID，或 DOM 调换后容易选错 | 元素引用与当前页面绑定。[ARIA 观察](../apps/worker/src/observation.ts) | 新页拒绝 STALE_REFERENCE，DOM 重排保持有效引用并断言无错误点击。[回放](../apps/worker/benchmarks/page-context.ts) | 动态真实网站尚未跑模型端到端 |
| 页面失败 / 本轮 | Canvas 无 ARIA 控件、页面没有响应；故意访问超时路径 | 语义覆盖和网络状态影响工具返回。[浏览器实现](../apps/worker/src/browser.ts) | 截图降级；超时返回 NAVIGATION_FAILED。新负向断言单独计数 | 脚本行为与模型错误恢复分别验证 |
| 风险误拦 / 2026-11-25 | 生成 2,400 条一直出现 FPR 0%；运行 risk_eval.py | 标签和被测规则共享事件输入条件。[生成器](../services/agent_core/benchmarks/risk_eval.py) | 现有手工场景分开报告，新增外部标注入口和 FP/(FP+TN) 指标 | 无独立 ≥300 条标注 |
| 风险误拦 / 2026-11-26 | 不可逆操作持审批码仍被拒，污染匹配后暂停自主访问 | 当前策略实行拒绝，未实现强化审批解禁。[策略](../services/agent_core/app/policy.py)、[安全说明](SECURITY.md) | 回归继续验证拒绝与撤销边界 | 真实 OAuth 与受控网络联调待做 |

WSL2 重启后复查 kvm_intel 和 /dev/kvm；本机 WSL 可分配约 8 GiB。生产容量需要完整 guest 规格和适量宿主容量。Unix socket 目录保持短路径。D 盘 reports 与原始大体积结果保存在仓库外；本轮验收记录保留可审阅摘要和相对链接。归因归档与旧 PGlite 的差别见 [来源核对](verification/2026-11-26-completion/PROVENANCE.md)。


本轮 Windows 绑定卷发生 PostgreSQL WAL 写入中断，归因及 Go 测试初跑失败。数据库改用 D 盘 Docker Linux ext4 命名卷后通过。参见 [初跑日志](verification/2026-11-26-completion/initial-attribution.log) 和 [复测证据](verification/2026-11-26-completion/attribution.json)。
