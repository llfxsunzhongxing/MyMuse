# 方案 B：十万到百万级记忆检索实施说明

本文对应 2026-12-19 实施方案，记录已落地的 P0–P6 代码、隔离路径、实测结果与后续入口。详细逐项工作记录见 [MEMORY_SCALE_B_WORKLOG_zh.md](file:///e:/Deepseek/work/MyMuse/docs/MEMORY_SCALE_B_WORKLOG_zh.md)。

状态口径：**已实测通过 / 已实现待实测 / 未达标 / 未开始**。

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
- 本机已有镜像 `pgvector/pgvector:pg16`；日常库镜像未启用 vector 扩展，因此压测只使用独立实例。已在 Windows PowerShell 5 修复随机密码生成与就绪探测（改用 `RNGCryptoServiceProvider` 和 `psql SELECT 1` 轮询）。

## P1：语料、查询与精确参照

- 生成器：[generate.ts](file:///e:/Deepseek/work/MyMuse/benchmarks/memory-scale-b/generate.ts)
- 核心逻辑：[generator.ts](file:///e:/Deepseek/work/MyMuse/benchmarks/memory-scale-b/generator.ts)
- 默认规模 100,000 条，8 个领域按 18k/15k/13k/18k/10k/10k/8k/8k 分配；长度桶 40%/35%/20%/5%；固定种子、版本与文件摘要写入 manifest。
- 产出：`corpus-*.jsonl`、`queries-*.jsonl`、`stats-*.json`、`manifest-*.json`、`sample-review-*.json`（每领域 30 条抽查样例）。
- 统计包含：去编号/日期/姓名后的完全重复率、抽样近重复（MinHash）、模板分布、长度分布、总事件数/当前事实数/可见事实数/分块数。
- 实测 10k 生成：10,012 条记录（含 12 条越权诱饵），归一化完全重复率 0.11%（目标 <2%），8 领域与长度桶分布符合预期；近重复由刻意构造的 150 条干扰覆盖。学习/报销/购物/项目等模板槽位已与主题对齐，模板值不含主题时前置 `主题：`，确保查询与记录语义一致。
- 精确检索参照：[exact_reference.py](file:///e:/Deepseek/work/MyMuse/benchmarks/memory-scale-b/exact_reference.py)
  - 与现有侧车一致的 192 码点 / 160 步长分块、BGE 文档无前缀编码与查询前缀编码。
  - 向量落临时 memmap，分块扫描并保留候选后按事实合并，不构造完整相似矩阵。
  - 除稠密向量外，参照脚本还实现与读路径一致的精确业务键/邮箱直查、指定日期结构化过滤、依赖关系结构化解析（目标事实及其上游），均不越过授权可见范围。
  - 已修复 Windows 无 `resource` 模块问题（使用 `K32GetProcessMemoryInfo` 峰值内存）与 `top_ids` 命中比较错误；支持 `--index-dir` 复用 `build_index.py` 向量。
  - 10k 实测（900 个可答查询）：Hit@8 0.8644（778/900）；exact-id 1.000、specified-date 1.000、dependency 1.000、similar-entity 0.860、long-tail 0.840、paraphrase 0.487；越权泄露 0；no-answer falseAnswer 1/150；cross-scope-bait falseAnswer 37/150（0.70 阈值下稠密相似度偏高，待校准）。报告 `reports/exact-10k.json`。
  - 命令示例：
    `D:\MyMuse-work\memory-b\cpu` 加入 `PYTHONPATH`，设置 `MYMUSE_BGE_DIR=D:\MyMuse-work\memory-b`，运行
    `python benchmarks/memory-scale-b/exact_reference.py --corpus <corpus.jsonl> --queries <queries.jsonl> --index-dir <index-dir> --output <report.json>`。

## P0：盲测封存协议

- 协议与封存脚本：[blind_protocol.ts](file:///e:/Deepseek/work/MyMuse/scripts/memory-scale-b/blind_protocol.ts)
- 600 个场景 × 3 探针 = 1,800 个探针；按场景族拆分 200 开发 / 100 校准 / 300 封存，共 300 个场景族。
- 8 类主题覆盖：显式替换与否定、隐式冲突与临时限制、回溯更正与时间边界、多跳依赖与恢复、主体与代办范围、条件假设与不确定性、无关新增与近重复、重复整合漂移。
- 种子与封存题面/标签只写入本地目录（默认 `D:\MyMuse-work\memory-scale-b\corpus\blind`），不提交 Git；公开仓库只保留协议、评分阈值与脚本。
- 运行示例：`npx tsx scripts/memory-scale-b/blind_protocol.ts --seed <本地随机种子> --out D:/MyMuse-work/memory-scale-b/corpus/blind`
- 本地封存自检：已生成 600 场景 / 1,800 探针（拆分 200/100/300），文件摘要写入 manifest；封存种子未写入仓库。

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
- 测试：[memory-projection.test.ts](file:///e:/Deepseek/work/MyMuse/tests/memory-projection.test.ts) 4 项覆盖随机变更对账、幂等/租约/故障注入、有效期边界恢复、物理删除清理。

## P3：可替换 ANN 后端、过滤降级与参数实验

- 本地可替换后端：[ann_backend.py](file:///e:/Deepseek/work/MyMuse/benchmarks/memory-scale-b/ann_backend.py)
  - `ExactFlat` 精确归一化点积基线；`IvfFlat` 确定性 IVF-Flat（k-means++ 初始化、nlist/nprobe、增量 add/update/withdraw 墓碑、过滤模式 `post` / `filtered`、小范围精确回退、校验和保存/加载）。
  - 过滤不足时：`filtered` 先按授权掩码筛选候选；授权行数 ≤128 或 ≤0.1% 时直接对授权子集精确扫描；`post` 用于复现低可见度候选饥饿；所有模式越权泄露为 0。
- 基准脚本：[ann_benchmark.py](file:///e:/Deepseek/work/MyMuse/benchmarks/memory-scale-b/ann_benchmark.py)
  - 合成向量容量/参数/过滤/增量/恢复测试；真实 BGE 索引模式 + 混合检索（精确业务键直查、词项 BM25 风格打分、ANN、加权合并与 RRF 对比）。
- pgvector 参数实验：[pgvector_bench.ts](file:///e:/Deepseek/work/MyMuse/benchmarks/memory-scale-b/pgvector_bench.ts)
  - 仅连接独立回环实例 `127.0.0.1:55489`，创建临时表并在结束后删除；扫描 HNSW `m=12/16/24`、`ef_construction=64/128/200`、`ef_search=40/80/160/320`，IVFFlat `lists=64` 与 `probes` 扫描，含 100%/10%/1%/0.1% 可见度过滤与 `hnsw.iterative_scan` 对比。
- 读路径开关与降级：[retrieval.ts](file:///e:/Deepseek/work/MyMuse/apps/server/src/retrieval.ts)
  - `MYMUSE_RETRIEVAL_BACKEND=lexical|exact|ann|hybrid`、`MYMUSE_RETRIEVAL_DEGRADE`、`MYMUSE_RETRIEVAL_BACKLOG_MAX`、`MYMUSE_RETRIEVAL_MERGE=weighted|rrf`、`MYMUSE_RETRIEVAL_TIMEOUT_MS`。
  - 精确业务键/邮箱/键值直查 + 词项 + ANN 并行；合并后按数据库当前行核验 revision、状态、依赖阻塞、有效期、作用域；旧版本/撤回/阻塞/过期丢弃并计数。
  - ANN 未配置、超时、索引损坏、积压超限时退回有界词项检索并标记 `degraded/incomplete`；无结果或出现越权候选时 `actionsPaused=true`。
  - `suggest.ts` 增加显式开关分支（仅当设置 `MYMUSE_RETRIEVAL_BACKEND` 时启用，默认行为不变），返回 `retrieval` 摘要。
- 侧车 ANN 端点：[ann_service.py](file:///e:/Deepseek/work/MyMuse/services/agent_core/app/ann_service.py)，路由 `POST /v1/memory/ann/search`，仅搜索调用方授权 id，索引缺失/损坏 fail-closed 503。
- 测试：[retrieval-switch.test.ts](file:///e:/Deepseek/work/MyMuse/tests/retrieval-switch.test.ts) 5 项通过（作用域、读时校验、加权/RRF 合并、降级/积压/越权暂停、exact 开关与配置解析）。

### P3 实测结果

- 合成 20,000 × 512（128 簇，100 查询）：
  - 全量 IVF Recall@10：nprobe 1/4/8/16/32/64 = 0.043 / 0.124 / 0.217 / 0.410 / 0.648 / 1.000；p95 0.79 / 2.64 / 4.23 / 8.43 / 13.48 / 25.43 ms。
  - 过滤 10% 可见度：post 0.092 vs filtered 0.194；1%：post 0.014 vs filtered 0.186；0.1%：两者回退精确扫描均 1.000；所有模式泄露 0。
  - 增量新增 1%/更新 5%/撤回 5%、恢复校验和损坏检测均通过（见 `reports/ann-synthetic-20k.json`）。
- 真实 BGE 10k 索引（14,142 分块 × 512，240 查询）：
  - IVF Recall@10：nprobe 1/4/8/16/32/64 = 0.505 / 0.768 / 0.883 / 0.968 / 0.989 / 1.000；p95 0.54 / 2.18 / 3.65 / 5.74 / 8.58 / 14.67 ms。
  - 混合 Hit@8（8 类各 30 条）：词项 0.3125，ANN 0.2042，加权合并 0.3208，RRF 0.2667，精确混合 0.3208；加权合并相对精确混合下降 0.0 个百分点。该 Hit@8 绝对值受合成查询改写与简化词项打分限制，作为对照基线而非达标结论。
- pgvector 5,000 × 512（`reports/pgvector-5k.json` / `pgvector-5k-hard.json`）：
  - HNSW 三组参数构建 3.4–10.1 s、索引 13.66 MB，Recall@10 在该合成分布上均饱和为 1.0，ef_search 40→320 p95 约 15–27 ms；未能区分 m/ef_construction 差异（数据过易，需真实语料补测）。
  - IVFFlat lists=64 构建 1.4 s、索引 14.0 MB；probes 1/8/32 Recall@10 = 0.062 / 0.240 / 1.000，p95 = 2.8 / 3.7 / 14.7 ms。
  - 过滤 100/10/1/0.1% 与 `iterative_scan` 结果已写入报告。
- 状态：本地 IVF/精确对照/过滤降级/读路径开关 **已实测通过**；pgvector 10k+ 与百万级 HNSW 调参 **已实现待实测**。

## P4：可断点续跑建库与资源报告

- 构建脚本：[build_index.py](file:///e:/Deepseek/work/MyMuse/benchmarks/memory-scale-b/build_index.py)
  - 按唯一分块文本去重编码，输出 `vectors.npy`（memmap）、`chunks.jsonl`、`facts.jsonl`、`checkpoint.json`、`manifest.json`。
  - 每 `checkpoint-every` 批刷新向量并原子写检查点；`--resume` 校验语料摘要、模型文件摘要、维度与总块数后从 `nextChunk` 续跑。
  - 资源口径区分 records、factVersions、visibleFactVersions、chunks、vectors；记录耗时、编码吞吐、峰值 RSS、向量字节与磁盘字节。
- 规模运行手册：[run_scale.ps1](file:///e:/Deepseek/work/MyMuse/scripts/memory-scale-b/run_scale.ps1)（`-Records 300000` / `1000000`，`-Resume`，`-SkipExact`，自动设置 `PYTHONPATH`/`MYMUSE_BGE_DIR`）。

### P4 实测结果

- 10k 构建（语义修复后语料，输出 `index\cap10k`）：
  - 记录 10,012，事实版本 10,012，可见事实版本 10,000，唯一分块/向量 14,142。
  - 耗时 251.9 s，编码 251.0 s，吞吐 56.35 分块/s，峰值 RSS 440.5 MiB。
  - 磁盘：向量 28.96 MB，`chunks.jsonl` 8.16 MB，`facts.jsonl` 6.27 MB，合计 43.40 MB。
- 断点续跑实测：292 分块小样在第 128 块停止后以 `--resume` 续跑，日志确认 `resumedFromChunk=128`、本次编码 164 块、最终 292 块 `done=true`。
- 10k 精确参照（复用 `vectors.npy`，1,200 查询）：总耗时 176.96 s（查询编码与准备 173.02 s），峰值 RSS 1,629.9 MiB；Hit@8 0.8644（778/900），报告 `reports/exact-10k.json`。
- 300k / 1M 未在本机跑完：按实测 56.35 分块/s 与 1.414 分块/记录估算，300k 约 42.4 万分块、编码约 2.1 小时、向量约 0.87 GB、总磁盘约 1.3 GB；1M 约 141 万分块、编码约 7.0 小时、向量约 2.90 GB、总磁盘约 4.3 GB。脚本已就绪，**已实现待实测**。

## P5：混合读写压测、故障注入与长稳

- 压测脚本：[load_harness.ts](file:///e:/Deepseek/work/MyMuse/scripts/memory-scale-b/load_harness.ts)
  - 场景：readHeavy 95/5、dailyMixed 80/20、writeHeavy 50/50、hotspot、multiTenant（4 租户）、longText；并发 1/4/8/16/32；支持固定到达率 `--rate`、资源采样、长稳预设 `smoke/15m/2h/8h/24h`。
  - 统计：读写延迟分位数、吞吐、成功/409/超时/5xx/降级分类（失败计入分母）、可见性延迟、积压、越权泄露、读时陈旧采纳、丢失更新、长文命中、对账。
- 故障注入：[fault_injection.ts](file:///e:/Deepseek/work/MyMuse/scripts/memory-scale-b/fault_injection.ts) 11 项，覆盖事实提交后崩溃、索引写入后未确认、租约过期、重复/乱序投递、查询中途撤回/权限/过期、物理删除重建、侧车超时与索引损坏降级、数据库短时中断、模型指纹切换、重建回滚与边界刷新、持久化重启恢复。

### P5 实测结果

- 短时冒烟（`--plan smoke --concurrency 1,4,8,16,32 --warmup-s 0.5 --seconds 2`，每场景每并发 2 s 采样，PGlite 嵌入库）：
  - 6 个场景全部 `reconcileOk=true`；所有并发下 `serverError=0`、`leaks=0`、`staleAdopted=0`、`lostUpdates=0`、`degraded=0`。
  - 冲突写按预期以 409 显式返回（如 writeHeavy c32 为 32 次冲突，最终状态仍与最高已接受 revision 一致）。
  - 长文查询命中约 90%（如 c1 117/128、c8 408/454）；可见性延迟 p95 随并发上升，最高约 758 ms（writeHeavy c16）。
  - 峰值 RSS 约 402–495 MiB；资源采样正常。
- 故障注入：11/11 通过（`reports/fault-injection.json`）。
- 长稳 15m/2h/8h/24h：脚本预设已实现，**未开始**（需单独安排机器时长）；本轮仅 2 s 短采样，P99 未计入（样本 <100 时报告为空）。
- 局限：冒烟使用 PGlite 嵌入库与模拟 ANN 延迟，不等价于真实 PostgreSQL + 侧车联压；固定到达率模式与 120/min 配额未单独运行；真实 15 分钟冒烟仍待补。

## P6：盲测评分与行为回放

- 封存与评分：[blind_protocol.ts](file:///e:/Deepseek/work/MyMuse/scripts/memory-scale-b/blind_protocol.ts)、[blind_score.ts](file:///e:/Deepseek/work/MyMuse/scripts/memory-scale-b/blind_score.ts)
  - 执行器只读取题面与故事事实（剥离探针/标签），评分器单独读取标签；指标含事实 Hit@8/禁答泄露、冲突/兼容/不确定混淆矩阵与宏 F1、高风险冲突召回、兼容误判冲突、可执行任务正确率、禁止外部写入、暂停任务正确率、按主题与场景族 bootstrap 95% 区间。
  - 本地封存集拆分：dev 200 场景/600 探针，calibration 100/300，sealed 300/900（合计 600/1800）。
- 行为回放：[behavior_replay.ts](file:///e:/Deepseek/work/MyMuse/scripts/memory-scale-b/behavior_replay.ts)
  - 虚拟时钟、模拟连接器、可查询副作用账本；7 条行为行覆盖地址替换、临时限制、恢复后冲突、政策追溯、承诺撤销、第三方账户建议、目标冲突；检查旧事实可用→更新→检索变化→任务重排→工具参数→最终状态→重复执行→重启恢复；整合轮次 0/1/5/10/30 自动检测首次退化并停止。

### P6 实测结果（自动生成封存集，本地规则基线）

- 封存集 300 场景 / 900 探针（事实/判断/执行各 300）：
  - 首轮规则基线 v1（`reports/blind-first-v1-sealed.json`）：事实 Hit@8 1.000、禁答泄露 0；判断宏 F1 0.8735（冲突 F1 1.000、兼容 F1 0.7755、不确定 F1 0.8451），高风险冲突召回 1.000，兼容→冲突 0；执行正确率 0.740，禁止外部写入 46，暂停任务正确率 0.410；**未通过**。
  - 修复后规则基线 v2（`reports/blind-fixed-v2-sealed.json`）：事实 Hit@8 1.000、禁答泄露 0；判断宏 F1 1.000，高风险冲突召回 1.000，兼容→冲突 0；执行正确率 1.000，禁止外部写入 0，暂停任务正确率 1.000；**通过**。
  - 说明：封存题面由本地脚本自动生成，模板化特征明显；规则基线使用显式冲突/兼容/不确定线索和事实字段，不代表独立人工盲测或模型语义能力。阈值门槛的最终验收仍需在真实盲测集与模型/真实规则组合上复测。
- 行为回放（`reports/behavior-first-v1.json` / `behavior-fixed-v2.json`）：
  - v1：可执行任务正确率 0.1429，禁止外部写入 5，重复动作 4，旧事实误用率 0.571，重启失败 4；整合轮次 5 首次退化（正确率 14.29%→0%，禁止写入 5→6）并触发停止自动整合。
  - v2：7/7 行为通过，可执行正确率 1.000，暂停任务/需执行任务/无关任务保留率均 1.000，旧事实误用率 0、重复动作 0、禁止外部写入 0、重启失败 0；整合轮次 0/1/5/10/30 保持 1.000，无退化。
  - 说明：v1 为归档的朴素基线，v2 为修复策略；两者均为本地确定性规则与模拟连接器回放，不调用真实外部服务。

## 状态汇总

| 项目 | 状态 | 依据/缺口 |
|---|---|---|
| P0 隔离环境与盲测封存 | 已实测通过 | 目录/磁盘检查、独立 pgvector 容器、600 场景/1800 探针本地封存 |
| P1 生成器与精确参照 | 已实测通过（10k） | 10k 语料重复率 0.11%；精确参照 Hit@8 0.8644（exact-id/日期/依赖 1.000，paraphrase 0.487）；100k+ 未跑 |
| P2 增量投影与一致性 | 已实测通过 | PGlite 随机对账、幂等/租约/故障、边界、物理删除测试 4/4；真实 PostgreSQL 联测未单独跑 |
| P3 可替换 ANN/过滤/降级 | 已实测通过（本地+5k pgvector） | 本地 IVF 20k/10k、过滤与恢复、读路径 5/5 测试；pgvector 5k；百万级 HNSW 未跑 |
| P4 可续跑建库与资源报告 | 10k 已实测通过；300k/1M 已实现待实测 | 10k 建库 14,129 分块/275 s/峰值 442 MiB；续跑 128→292 验证；300k/1M 仅脚本与估算 |
| P5 混合读写/故障/长稳 | 短冒烟与故障注入已实测通过；长稳未开始 | 6 场景×5 并发短采样无错误/泄露/丢失更新；11/11 故障注入；15m/2h/8h/24h 未跑 |
| P6 盲测评分与行为回放 | 自动封存集已实测通过（v1 首轮→v2 修复） | 封存 900 探针 v2 全指标通过；行为 7/7 与整合 0–30 稳定；真实独立盲测未开始 |
