# 可复现演示索引

命令在仓库根目录执行。大体积报告先设置 MYMUSE_BENCH_OUTPUT 为 D:/MyMuse-work/reports。准备环境前先看 [运行矩阵](RUN_MATRIX.md)。

| 功能 | 可执行命令 | 报告与运行条件 | 证明范围 | 未证明范围 |
| --- | --- | --- | --- | --- |
| 隔离和恢复 | pnpm bench:resilience；真机执行 node --import tsx scripts/two-vm-smoke.ts | [服务契约](verification/2026-11-25/resilience.json)、[真机报告](verification/2026-11-26/two-vm-smoke.json)，真机配置见 [步骤](TWO_VM_VERIFICATION_zh.md) | 12 项夹具契约、双 VM 恢复磁盘及 RAM | 120 台完整 VM、400 ms 目标 |
| 主体归因 | pnpm bench:attribution | [PG 报告](verification/2026-11-25/attribution.json)、[来源核对](verification/2026-11-26-completion/PROVENANCE.md)，设置 MYMUSE_BENCH_DATABASE_URL 选择隔离 PG | 8,000 条动作记录，50 并发；[真实 SVID](verification/2026-11-26/spire-issuance.json) | 8,000 同时在途及所有隔离层零越权 |
| 凭据出口 | pnpm exec tsx --import ./tests/setup.ts --test tests/egress-approval.test.ts；go -C services/infra test ./... | [Go 验收](verification/2026-11-26/two-vm-go-tests.log)，Go PG 集成设 MYMUSE_TEST_DATABASE_URL | 审批绑定、一次性令牌、撤销、只读 OAuth 夹具 | 真实 Google 授权与 guest 管理网络续签 |
| 四级风险 | .venv/Scripts/python.exe services/agent_core/benchmarks/risk_eval.py --strict | [风险报告](verification/2026-11-25/risk-eval.json)，需 Agent Core Python 依赖 | 手工场景与生成回归分开 | 外部独立危险动作集的 98.1% / 4.7% |
| ARIA 浏览器 | pnpm bench:page-context | [浏览器配置](RISK_BROWSER_VERIFICATION_zh.md)、[报告](verification/2026-11-25/page-context.json)，Chrome 和可选 js-tiktoken 1.0.21 | 8 项确定性回放、定位稳定性、Canvas/PDF 降级 | 96.2% 的模型自主成功率 |
| 记忆与交接 | pnpm exec tsx --import ./tests/setup.ts --test tests/task-handoff.test.ts；pnpm bench:cache | [交接报告](verification/2026-11-26/two-vm-task-handoff.json)、[真实缓存配对](verification/2026-11-25/cache-live-500.json)，缓存脚本默认 dry-run，付费选项见 [说明](MEMORY_VERIFICATION_zh.md) | 四字段、真实 VM 续做、真实 API 500 轮配对 | 人工 25→5 分钟和原稿 3,000 万→600 万 |

详见 [本轮验收回执](verification/2026-11-26-completion/README.md)。
