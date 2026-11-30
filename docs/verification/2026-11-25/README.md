# 2026-11-25 本地验收报告

- [PostgreSQL 归因](attribution.json)
- [PostgreSQL 和回环服务故障契约](resilience.json)
- [风险案例与合成样例](risk-eval.json)
- [Chrome 浏览器回放](page-context.json)
- [DeepSeek 30 轮配对实测](cache-live-30.json)
- [DeepSeek 500 轮配对实测](cache-live-500.json)

归因报告的主机名替换为操作系统名称。故障契约中的耗时表示夹具操作耗时。完整复现流程、待验收环境和指标解释见 [验收记录](../../BENCHMARKS.md)。

TypeScript 全量回归通过 336 项、跳过 3 项。后续新增的快照和撤销外网用例通过定向验证。Go 全套含真实 PostgreSQL 的出口联调通过，Python 5 项和 Docker Chromium 生命周期 2 项通过。使用本次导出的网页，中文界面扫描通过，浏览器验证了快照创建、刷新后保留、取消恢复、确认后只发出一次恢复请求。界面验证使用回环 VM 夹具。
