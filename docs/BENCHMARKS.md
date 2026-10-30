# Benchmark 与结果口径

目标值是验收方向，不是当前机器已经达到的承诺。每次报告必须带 provider、主机、样本量和时间；fake/Docker 结果不能命名为 Cloud Hypervisor 真机结果。

## 当前本机实测

在 Windows 11、Node 24、Python 3.13 上：

| 测试          | 实际结果                                        | 口径                                           |
| ------------- | ----------------------------------------------- | ---------------------------------------------- |
| 归因并发      | 8,000 写入；覆盖率 100%；约 2.87s               | PGlite 测试数据库，不是生产 PostgreSQL 延迟    |
| 风险样例      | 2,400 条合成样例；recall 1.0；FPR 0             | 确定性合成回归，不代表真实攻击集               |
| fake 容量     | 120 个实例；0 failure；约 108ms                 | 仅状态/目录生命周期，不是 120 台 VM            |
| 12 类故障契约 | 12/12 通过                                      | 状态/持久化/超时测试，不是 CH 真机恢复时延     |
| 长页面上下文  | 原始文本约 19,223 tokens；预算上下文 419 tokens | 合成 180 段页面、Chrome、字符/4 近似 tokenizer |
| 单元/API 回归 | TypeScript、Go、Python 套件                     | 浏览器/Docker/KVM 依赖项单独报告               |

报告写入 `.data/benchmarks/`，不提交运行数据。

## 复现

```powershell
npx tsx benchmarks/attribution.ts
npx tsx benchmarks/resilience.ts
npx tsx apps/worker/benchmarks/page-context.ts
.\.venv\Scripts\python.exe services/agent_core/benchmarks/risk_eval.py
go -C services/infra run ./cmd/capacity
go -C services/infra test ./...
```

## 目标矩阵

| 指标              | 目标              | 必需环境                             |
| ----------------- | ----------------- | ------------------------------------ |
| 故障恢复 p95      | < 400ms           | Linux/KVM + 热快照                   |
| 单节点实例        | 120               | 固定 CPU/RAM/盘、真实 CH             |
| 外部重复写入      | 0                 | provider 幂等/不确定结果回归         |
| 归因覆盖          | 100%              | 8,000 并发、生产 PostgreSQL 可选压测 |
| 风险召回          | 98.1%（目标）     | 标注危险动作集；当前只跑合成样例     |
| 误拦截率          | 4.7%（目标）      | 同上                                 |
| 长页面中位上下文  | 约 450 tokens     | 固定 tokenizer、真实页面和 ARIA 提取 |
| 长页面成功率      | 96.2%（目标）     | 任务回放 + 最终状态断言              |
| 500 轮 cache read | 约 600 万（目标） | DeepSeek live token、成本预算        |
