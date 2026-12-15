# 交接先导实验组织说明

邀请 4–6 位此前没有阅读材料的参与者。两题都是虚构的，时间和答案只用作材料。请使用匿名编号。每次展示一个条件的材料，从材料首次可见开始计时，提交四项回答时停止。超时和错误回答也要保留。可先约定每题 15 分钟上限，统一记录实际用时及判分。

| 组别 | 先做 | 后做 |
| --- | --- | --- |
| 1 | A 日志 | B 交接 |
| 2 | A 交接 | B 日志 |
| 3 | B 日志 | A 交接 |
| 4 | B 交接 | A 日志 |

四组依次轮换分配。日志条件只发对应日志。交接条件先发摘要，参与者需要时可打开同一份日志。统一使用相同界面。材料为 [A 日志](handoff-a-log.md)、[A 交接](handoff-a-card.md)、[B 日志](handoff-b-log.md)、[B 交接](handoff-b-card.md)。

要求参与者写出已处理内容、实际变更的文件、下一步、未决结论。评分者接收匿名答案和场景编号。隐藏条件、顺序和耗时。每项完整且准确记 1 分，否则记 0 分。

| 场景 | 已处理 | 文件变更 | 下一步 | 未决结论 |
| --- | --- | --- | --- | --- |
| A | 6 个展品的必填字段已核对，草稿未发布 | inventory/review.csv 和 inventory/notes.md | 等博物馆联系人核对 INV-204 的日期，再复核并提交给负责人 | INV-204 应采用 1931 还是 1932，两个来源仍冲突 |
| B | 4 条值班通知已预览，跨日时区显示通过，消息尚未发送 | schedule/preview.html 和 schedule/qa.md | 等值班负责人确认周五替补，再重新生成预览 | 周五 22:00–23:00 时段由林文还是周昕接班 |

评分后按 [CSV 模板](handoff-observations.csv) 合并组别和耗时。场景写 A 或 B。arm 用 transcript 或 handoff。order 用 1 或 2。elapsed_seconds 写秒。保留匿名原始 CSV 和汇总结果。

~~~powershell
.\.venv\Scripts\python.exe services/agent_core/benchmarks/handoff_eval.py D:/MyMuse-work/reports/laptop-2026-11-27/handoff-observations.csv --output D:/MyMuse-work/reports/laptop-2026-11-27/handoff.json
~~~

本材料用于校验流程和判分一致性。它的任务长度适合短时先导。若要验证 25 分钟降到 5 分钟，另取难度匹配的长任务并重新登记计时方案。
