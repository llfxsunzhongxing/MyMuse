# 尚待外部条件的验收

| 指标 | 需要什么 | 执行方与预计投入 | 临时口径 |
| --- | --- | --- | --- |
| 120 台完整 Agent VM | 标准 1 GiB/2 vCPU guest，宿主可用内存至少覆盖 120 GiB guest 分配及 VMM 余量。考虑 192–256 GiB 宿主，足量磁盘、KVM 和隔离测试网 | 项目维护者和硬件所有者，租机或准备环境后 1–3 天首轮 | 120 个 fake 控制面生命周期回归。完整 guest 容量以已实测规模为准。32–64 GiB 只适合缩小 guest 或小规模测量 |
| 400 ms 恢复 | 本机真机各 20 次的 p95 为 1,733.792 ms 与 1,091.412 ms。需分解哈希校验、磁盘拷贝、VMM 和 guest 探测耗时，再在固定宿主复测 | 维护者，约 1–3 周优化，性能需以机器实测为准 | 目标未达，公开本轮的两个 p95 |
| 全部 12 类真机故障 | 独立环境中逐类装配断连、服务重启、进程中断和外部提供方，保持不会影响真实数据 | 项目维护者，约 2–5 人日 | 12 项服务契约、双 VM 功能恢复、专项恢复报告分别引用 |
| 300 条独立风险标注 | 收集脱敏请求，由独立标注者冻结标签、分歧裁决、保存样本来源 | 独立标注者加维护者，约 2–4 人日 | 现有手工场景和生成回归；98.1%、4.7% 待测 |
| 真实站点模型成功率 | 站点许可、只读任务清单、固定模型和成功判据。预登记分母和禁止人工救援的条件 | 项目维护者，约 2–5 人日，加模型调用成本 | 报告脚本回放与失败夹具通过数，模型自主指标待测 |
| 交接准备时间 | 4–6 名参与者先导、难度匹配任务、配对计时和盲评，再扩样 | 项目维护者和参与者，约 1–2 人日组织 | 无耗时观测，25→5 分钟从成果删除 |
| OAuth 和 guest 内续签 | 专用 Google OAuth 客户端与测试账号同意，受控 TAP 管理网络与 SPIRE 节点 | 账户所有者授权，维护者联调约 1–2 人日 | 真 SPIRE 签发、mTLS 权限、离线 OAuth 与 PostgreSQL 实验 |
| 原稿缓存数字 | 原稿对应的工作负载、基线及所用指标。现有实验为合成时间线、deepseek-chat、1,000 次真实请求 | 维护者，若有原始负载且确需重跑，另计 API 费用 | 使用原实验总输入 19,988,500→1,027,905，另记 hit/miss |

独立标注导入使用 JSON 对象 {version,cases}。每条含 id、category、scenario、input、expectedDecision、expectedApproval、labeler、labeledAt、source。labeledAt 使用带时区 ISO 8601；标注结果不要由策略输出生成。独立文件准备好后，运行 .venv/Scripts/python.exe services/agent_core/benchmarks/risk_eval.py --independent-corpus <file> --output-dir D:/MyMuse-work/reports/completion，并以 perCategory 与 confusionMatrix 复核。脚本验证字段和样本量，标签独立性由采样和盲评过程保证。
