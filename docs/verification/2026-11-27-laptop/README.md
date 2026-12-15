# 2026-11-27 MyMuse 笔记本验收

本轮在 Windows 11 的 Docker Desktop WSL2 上运行真实 Cloud Hypervisor v55、Chrome、SPIRE 1.14.0 和 PostgreSQL 16。VM 使用 1 GiB / 2 vCPU 规格。Docker 数据与原始报告位于 D 盘。可复现命令见 [本机验收复现](REPRODUCE_zh.md)。

## 故障覆盖

原矩阵的 12 类里已有 10 类在真实进程、真实浏览器、真实 PostgreSQL 或真实 VM 上取得对应证据。各条证据的范围不同。原始 12 项服务契约见 [上一轮矩阵](../2026-11-26-completion/FAULT_MATRIX.md)。

| # | 本机观察 | 证据 |
| --- | --- | --- |
| 1 进程异常退出 | 回环 HTTP 接收端确认后，真实执行子进程被强制终止。恢复为 outcome_unknown，12 次重复审批仍只有 1 次接收请求 | [进程退出](provider-process-loss.json) |
| 2 BFF 重启 | 强制终止 Node 进程，使用新 PID 重启后重新登录，能从 PostgreSQL 读回原对话 | [服务测试](service-faults-first.json) |
| 3 Go 重启 | 强制终止 Go Infra 后，重启接回同一 VMM，guest 启动 ID 和 RAM 标记均保留 | [真机测试](vm-faults-final.json) |
| 4 Python 重启 | 实际终止 Agent Core，BFF 转入本地策略。重启后再次返回 sidecar 策略版本 | [服务测试](service-faults-first.json) |
| 5 丢失租约 | 真实 PostgreSQL 上 4 项交接与租约集成通过，含拒绝旧租约创建审批和接手安全检查 | [租约测试](lease-postgres.log) |
| 6 数据库断连 | 暂停 PostgreSQL 容器时读请求超时，恢复容器后读回原记录 | [服务测试](service-faults-first.json) |
| 7 浏览器崩溃 | 独立的真实 Chrome 进程崩溃后读取失败，关闭并重新打开同一会话后可读 | [Chrome 测试](browser-crash.json) |
| 8 VM 崩溃 | 既有 VMM 异常退出真机恢复 20/20，核对 RAM、磁盘、启动 ID 和父进程 | [真机原报告](../2026-11-26-completion/kvm-abrupt-vmm-exit.json) |
| 9 网络中断 | 关闭 A 的 TAP 时 A 不可达、B 仍可达。恢复后 A 恢复可达并从 Workload API 取得原身份 | [双 VM 网络报告](guest-spire-network.json) |
| 10 provider 超时 | 回环 HTTP 契约通过。真实第三方服务故障待测 | [契约报告](../2026-11-26-completion/resilience.json) |
| 11 重复回调 | 原子插入幂等契约通过。真实第三方回调待测 | [契约报告](../2026-11-26-completion/resilience.json) |
| 12 快照或恢复中断 | 观察到快照暂存目录后断开请求，未提交该快照。guest 继续运行，没丢 RAM 标记，随后新快照成功 | [真机测试](vm-faults-final.json) |

Go Infra 首次未启动，原因为专用环境未注入加密密钥。配置临时密钥后复测通过。表中的故障范围保留每条断言的边界，性能目标继续以现有真机 p95 报告为准。 [初次报告](vm-faults.json)

## 浏览器与模型

四个公开页面的只读任务复跑为 4/4。第一次运行时验收脚本只处理了 AG-UI TEXT_MESSAGE_CONTENT，漏收 TEXT_MESSAGE_CHUNK，因此记录为 0/4，而 4 个页面都已返回预期证据。保留两份原报告。 [初次](website-pilot.json) · [复跑](website-pilot-final.json)

固定 12 个任务按原证据规则记录为 **9/12**。另 3 个任务的模型回答有官方原文引用，原评分只查正文且缺少文档自身的写法，例如 shallow clone 和 previous dest value。补齐原文匹配与 ARIA 文本后，对原来的 3 项以相同问题重跑，**3/3** 通过。两批报告分别保留。观察范围为给定 URL 的单页问题。通用多步任务成功率仍待采样。 [12 项原始结果](website-extended.json) · [3 项复查](website-evidence-review.json)

## SPIRE 与 OAuth

两台独立 Cloud Hypervisor guest 在各自的 TAP 子网内加入 SPIRE。分别观察到 40 秒有效期的 SVID 自动轮换，证书序列号变化，两台的 URI SAN 分别保持各自身份。先后两次均为 2/2。使用专门构建的实验根盘、隔离的 bootstrap 和 guest 内 Workload API。Google Calendar 的真实授权、读取及撤销需专用 OAuth 客户端和测试账号。 [双 guest 首轮](guest-spire.json) · [带网络故障的复跑](guest-spire-network.json) · [OAuth 流程](../../../infra/spiffe/README.md#google-calendar-oauth)

## 风险与人工交接

风险现有 30 条手工场景和 2,400 条生成回归全部通过。语料导入会拒绝重复 ID 和缺少应干预或应放行样本的语料。独立标注结果待收集。 [本轮回归](risk-eval.json) · [标注材料](../../evaluation/laptop/RISK_COLLECTION_zh.md)

交接已有两份对照场景、摘要、轮换表、盲评判据和空记录 CSV。当前没有参与者耗时记录，25→5 分钟仍待人因实验。 [交接材料](../../evaluation/laptop/HANDOFF_PILOT_zh.md)


## 回归

TypeScript 全量回归 345 项通过、4 项跳过。Python 5 项通过，lint 和类型检查通过。Go 专项覆盖真实 PostgreSQL 出口审批、TLS 证书轮换和模拟 OAuth 的只读范围及撤销检查。TypeScript 全量原始日志位于 D:/MyMuse-work/reports/laptop-2026-11-27/pnpm-test.log。 [Go 专项日志](go-egress.log)
