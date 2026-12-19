# 方案 B：十万到百万级记忆检索实施说明

本文对应 2026-12-19 实施方案，记录已落地的 P0–P2 代码、隔离路径与后续实测入口。当前阶段只写代码与脚本，尚未安装依赖、启动服务或运行压测。

## 基线与回滚

- 基线提交：`0a2a30f`，标签 `baseline-plan-b-20261219`
- 开发分支：`feat/memory-scale-b`
- 开发前未提交的安卓/USB 改动保存在 `stash@{0}`（`pre-plan-b WIP android usb/daily phone`），仍保留在工作区，不随本次提交。
- 回滚到基线：`git switch --detach baseline-plan-b-20261219`；回滚本次开发提交：`git revert <commit>`。

## 隔离目录与临时数据库

- 工作目录：`D:\MyMuse-work\memory-scale-b\{corpus,postgres,index,checkpoints,reports,tmp}`
- 准备目录与检查资源：`powershell -File scripts/memory-scale-b/setup.ps1`
- 创建独立 pgvector 实例（仅监听 `127.0.0.1:55489`，密码写入 `tmp\pg-password.txt`，不触碰日常库）：
  `powershell -File scripts/memory-scale-b/setup.ps1 -StartDatabase`
- 本机已有镜像 `pgvector/pgvector:pg16`；日常库镜像未启用 vector 扩展，因此压测只使用独立实例。

## P1：语料、查询与精确参照

- 生成器：[generate.ts](file:///e:/Deepseek/work/MyMuse/benchmarks/memory-scale-b/generate.ts)
- 核心逻辑：[generator.ts](file:///e:/Deepseek/work/MyMuse/benchmarks/memory-scale-b/generator.ts)
- 默认规模 100,000 条，8 个领域按 18k/15k/13k/18k/10k/10k/8k/8k 分配；长度桶 40%/35%/20%/5%；固定种子、版本与文件摘要写入 manifest。
- 产出：`corpus-*.jsonl`、`queries-*.jsonl`、`stats-*.json`、`manifest-*.json`、`sample-review-*.json`（每领域 30 条抽查样例）。
- 统计包含：去编号/日期/姓名后的完全重复率、抽样近重复（MinHash）、模板分布、长度分布、总事件数/当前事实数/可见事实数/分块数。
- 精确检索参照：[exact_reference.py](file:///e:/Deepseek/work/MyMuse/benchmarks/memory-scale-b/exact_reference.py)
  - 与现有侧车一致的 192 码点 / 160 步长分块、BGE 文档无前缀编码与查询前缀编码。
  - 向量落临时 memmap，分块扫描并保留候选后按事实合并，不构造完整相似矩阵。
  - 命令示例：
    `D:\MyMuse-work\memory-b\cpu` 加入 `PYTHONPATH`，设置 `MYMUSE_BGE_DIR=D:\MyMuse-work\memory-b`，运行
    `python benchmarks/memory-scale-b/exact_reference.py --corpus <corpus.jsonl> --queries <queries.jsonl> --output <report.json>`。

## P0：盲测封存协议

- 协议与封存脚本：[blind_protocol.ts](file:///e:/Deepseek/work/MyMuse/scripts/memory-scale-b/blind_protocol.ts)
- 600 个场景 × 3 探针 = 1,800 个探针；按场景族拆分 200 开发 / 100 校准 / 300 封存，共 300 个场景族。
- 8 类主题覆盖：显式替换与否定、隐式冲突与临时限制、回溯更正与时间边界、多跳依赖与恢复、主体与代办范围、条件假设与不确定性、无关新增与近重复、重复整合漂移。
- 种子与封存题面/标签只写入本地目录（默认 `D:\MyMuse-work\memory-scale-b\corpus\blind`），不提交 Git；公开仓库只保留协议、评分阈值与脚本。
- 运行示例：`npx tsx scripts/memory-scale-b/blind_protocol.ts --seed <本地随机种子> --out D:/MyMuse-work/memory-scale-b/corpus/blind`

## P2：增量投影与一致性

- 数据库新增表（[db.ts](file:///e:/Deepseek/work/MyMuse/apps/server/src/db.ts)）：
  - `memory_projection`：当前可检索状态（作用域、fact_key、revision、状态、有效期、stale、usable、blocked_by、内容摘要、下一边界）。
  - `memory_dependencies`：`depends` / `suspends` 上下游及版本。
  - `memory_outbox`：与事实变更同事务写入的写入日志，含尝试数、下次时间、租约、去重键。
  - `memory_index_state`：作用域、模型指纹、分块版本、索引代、连续消费水位。
  - `memory_chunks`：事实版本到分块的映射与 `index_id`，同版本去重。
- `Store.transaction` 支持 pg 与 PGlite；`remember` 在同一事务写事实、投影、依赖、待处理消息，失败整体回滚；`erase` 清理投影/分块/日志后重建。
- 增量逻辑：[memory-projection.ts](file:///e:/Deepseek/work/MyMuse/apps/server/src/memory-projection.ts)
  - 级联失效沿反向依赖与暂停关系去重传播，超过上限回退全量重建。
  - 有效期变化按 `next_boundary` 调度，`refreshDueProjections` 处理已越过的边界，读时再由调用方核验数据库时间。
  - 消费者按连续 revision 处理，`FOR UPDATE SKIP LOCKED` 租约领取；失败退避且不推进水位；旧租约不能完成；内容未变只改元数据并复用 `index_id`。
  - `rebuildProjection` 提供全量回填；`reconcileProjection` 与 `snapshot` 对账（事实、依赖、边界、摘要、待处理数）。
- 测试：[memory-projection.test.ts](file:///e:/Deepseek/work/MyMuse/tests/memory-projection.test.ts) 覆盖随机变更对账、幂等/租约/故障注入、有效期边界恢复、物理删除清理。

## 已做的轻量自检与尚未执行

- 已通过：`tests/memory-projection.test.ts` 4 项（随机变更对账、幂等/租约/故障注入、有效期边界、物理删除）。
- 已通过：既有 `memory-vector`、`memory-scale`、`vector-pages` 9 项回归测试。
- 已通过：生成器 400 条 capacity/history 小样自检；盲测协议 600 场景/1800 探针封存自检（仅写入 D 盘临时目录）。
- 尚未执行：10k/100k 正式语料生成、BGE 编码、精确检索对照、pgvector 实例启动、ANN 调参与压测，也未启动任何服务。
- 后续按文档顺序：P1 试跑与 100k 基线报告 → P3 ANN 接入与调参（pgvector 独立实例）→ P4 百万级、P5 稳定性、P6 盲测验收。
