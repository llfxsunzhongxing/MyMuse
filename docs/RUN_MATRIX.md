# 六模块运行矩阵

最新一次覆盖六模块的证据来自多次验收。每行列明实际环境，整套生产链路仍需接入真实账户和受控 guest 管理网络后再签收。端口是默认 Compose 端口，健康检查只确认服务可达。

| 模块 | 进程或服务 | 启动命令 | 健康检查 | 端口 | 依赖与版本 | 真实模式开关 | 实测模式 | 实测结果 | 证据 | 未跑通范围 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 对话 | Web、BFF、DeepSeek | A；真实模型用 B | GET /api/health | 8081、8787 | Node 24、pnpm 11.19.0、PostgreSQL 16 | WORKSPACE_MODE=live、AGENT_BACKEND=model | 2026-10-30 live | 1 次真实回显冒烟通过 | [模型报告](verification/2026-10-30/live-model-report.json) | 本轮模型调用沿用历史结果，通用任务质量未测 |
| 浏览器 | Playwright Worker、guest Chromium | A；guest 用 C | Worker GET /health；guest 终端就绪 | 8790；guest 经 vsock | Playwright 1.62.1、Chrome 157.0.8103.79、KVM | 配置 Worker URL 和 Token；guest 使用 cloud-hypervisor | 真实 Chrome 本地回放、真 VM 本地 HTML | 8 项正向回放及双 VM 文件读取通过 | [浏览器报告](verification/2026-11-25/page-context.json)、[双 VM](verification/2026-11-26/two-vm-smoke.json) | 真实网站模型自主成功率与 guest 外网待测 |
| 任务 | BFF、SQL 租约、Go Infra | A；C | GET /api/health | 8787、8789 | Node 24、Go 1.24、PostgreSQL 16、CH v55.0 | TASK_WORKER_ENABLED=true，双 VM 注册两个 Agent ID | 真 VM + 回环模型协议夹具 | 任务暂停、转交、在第二台 VM 续做 | [双 VM 后台任务](verification/2026-11-26/two-vm-task-handoff.json) | 真实模型自主长任务尚无跨机成功率 |
| 记忆 | BFF、Python Agent Core、数据库、SSE | A；C | GET /api/health、GET /health | 8787、8792 | Python 3.12+、FastAPI ≥0.116、PostgreSQL 16 | AGENT_CORE_URL，模型联调使用 B | PostgreSQL 交接、真实 DeepSeek 配对实验 | 四字段保存和续做，缓存按 hit/miss 计量 | [交接](verification/2026-11-26/two-vm-task-handoff.json)、[缓存](verification/2026-11-25/cache-live-500.json) | 无人因耗时观测 |
| 风险 | BFF、Python 策略、Go 出口 | A | Python GET /health | 8787、8792、8789 | Python 3.13.9 实测、FastAPI ≥0.116、Go 1.24 | 指向 Python sidecar；生产启用严格 SPIFFE | 手工场景与生成回归 | 30 条场景及 2,400 条生成样例通过 | [风险报告](verification/2026-11-25/risk-eval.json) | 独立盲标集、真实自主流量中断及强化审批待验收 |
| 凭据 | Go Infra、PostgreSQL、SPIRE | A；生产身份用 D | Go GET /health | 8789；SPIRE 见 D | Go 1.24、pgx v5.7.6、PostgreSQL 16、SPIRE 1.14.0 | MYMUSE_REQUIRE_SPIFFE=true；Google 需专用 OAuth 客户端 | 真 PostgreSQL 与 SPIRE、OAuth 协议夹具 | 签发、绑定、拒绝跨 Agent 使用与撤销通过 | [Go 回归](verification/2026-11-26/two-vm-go-tests.log)、[真实签发](verification/2026-11-26/spire-issuance.json) | 账户尚未授权，guest 内续签待测 |

- A：在仓库按 [安装配置](SETUP.md) 初始化后，执行下面的 Compose 命令。默认是 sample，机器 provider 为 fake。
- B：按 [README 的 DeepSeek 配置](../README.md#启用-deepseek)，在密钥已就绪的本地环境运行 pnpm test:live。
- C：按 [双 VM](TWO_VM_VERIFICATION_zh.md) 启动 Go Infra、PostgreSQL 与 BFF，已有报告使用 WSL2 上的 Cloud Hypervisor。
- D：按 [SPIRE / OAuth 联调](../infra/spiffe/README.md) 配置身份或授权账户。

~~~powershell
docker compose --env-file .env -f infra/compose.yaml up --build -d
curl.exe --fail http://127.0.0.1:8787/api/health
curl.exe --fail http://127.0.0.1:8790/health
curl.exe --fail http://127.0.0.1:8792/health
curl.exe --fail http://127.0.0.1:8789/health
~~~

模块冒烟：对话用 pnpm test:live，期望回显文本。浏览器用 pnpm bench:page-context，期望页面最终状态断言。任务和记忆用 pnpm exec tsx --import ./tests/setup.ts --test tests/task-handoff.test.ts，期望检查点保留和并发接管拒绝。风险用 pnpm bench:risk，期望输出各类混淆矩阵。凭据用 go -C services/infra test ./...，配置独立 PostgreSQL 后期望 TestReviewedEgressWithPostgres 通过。

历史验收环境为 Windows 11 10.0.22631、WSL2 6.18.40.1、Docker Desktop、Node 24、pnpm 11.19.0、TypeScript ~5.9.2、Python 3.13.9、Go 1.24、PostgreSQL 16、Cloud Hypervisor v55.0、SPIRE 1.14.0、Chrome 157.0.8103.79、Playwright 1.62.1，Compose OTel Collector 固定为 0.139.0。Go OTel 库为 v1.38.0。版本声明见 [Node](../package.json)、[Go](../services/infra/go.mod)、[Python](../services/agent_core/pyproject.toml)、[Compose](../infra/compose.yaml)。
