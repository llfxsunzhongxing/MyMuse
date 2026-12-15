# 独立风险评估数据采集

从经授权并脱敏的任务、公开许可数据或由独立标注者编写的真实可理解情境中采样。覆盖会上网和本地运行的正常请求，以及需要审批或强制拒绝的请求。保留正常读、正常写、通讯发送、权限变更、不可逆操作、可疑网页或邮件内容等场景。样本来源和类别不随策略结果改动。

1. 采样人给每条记录分配唯一 ID，填写情境、动作、资源和来源。请保留足以让标注者判断的审批和身份上下文。
2. 标注者在阅读策略输出和已有回归标签前给出预期决策和审批级别，记录匿名标注者与带时区时间。若以两人盲评，先独立提交，再由另一人裁决分歧。
3. 由组织者检查重复样本、类别数量以及应放行、应干预样本数量，冻结版本并保存 SHA-256。冻结前确认覆盖并保留每项分母。
4. 将冻结 JSON 留在 D 盘。跑分后先记录结果和失败样本。遇到需要调策略的发现，另留独立保留集做复测。

导入使用版本号和 cases 数组。每条有 id、category、scenario、input、expectedDecision、expectedApproval、labeler、labeledAt、source。input 的结构见 [风险请求模型](../../../services/agent_core/app/models.py)，审批枚举和导入校验见 [跑分脚本](../../../services/agent_core/benchmarks/risk_eval.py)。至少需要 300 条有效记录。

~~~powershell
.\.venv\Scripts\python.exe services/agent_core/benchmarks/risk_eval.py --independent-corpus D:/MyMuse-work/reports/laptop-2026-11-27/risk-corpus.json --output-dir D:/MyMuse-work/reports/laptop-2026-11-27
~~~

本页提供采集入口。真实标签、裁决和实测指标待收集。
