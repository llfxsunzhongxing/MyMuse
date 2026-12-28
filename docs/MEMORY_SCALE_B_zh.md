# 方案 B：十万到百万级记忆检索实施说明

最新结果见[12 月 28 日第四轮语义排序和排队优化](verification/2026-12-28-relationships/README.md)。6103 完成 1,200 条百万库原问。900 条正例首位 394 → 395，前八 474 → 479，原有命中均保留。新增首位来自编号，新增前八来自 5 组完整依赖证据。无需澄清首位仍为 341，日期组持平。向量 SQL P99 从 175.4 升至 201.4 ms，共享主机上还需要独立复验。

前一轮见[12 月 28 日第三轮消歧与写入对照](verification/2026-12-28-disambiguation/README.md)。百万库 900 正例首位 394，前八 474，严格直接命中 341。合批降低写入 P99，英文冲突漏判和误触发仍未稳定改善。

前一轮见[12 月 28 日第二轮复验](verification/2026-12-28-followup/README.md)。900 个正例首位 386，前八 472，无需澄清 341。专用合成数据库重启并验证共享缓存和 Linux 文件驻留页归零后，三个应用进程初始化和读取通过。尾延迟与冲突提示仍有波动。

第一轮见[12 月 28 日百万库复验](verification/2026-12-28-stability/README.md)。900 条原问正例中首位 383，前八 469，无需澄清 341。两份冷数据副本各通过 24 次读取。隐式冲突仍有漏判，反向写入对照的尾延迟退步。

上一轮见[12 月 27 日原问检索、语义盲测和并发复验](verification/2026-12-27-recall/README.md)。先完成一万和十万条两档，前八命中分别由 795 到 798、608 到 622。两档无需追问的命中数不变。百万库沿用每版相同的 1,200 条原问。900 条有答案的问题中，首位从 370 变为 376，前八从 431 变为 448。排除需确认的记录后，百万档首位从 340 变为 341。独立改写留出组首位 238/256、前八 245/256，保留出题失败。不把用户补充条件后的命中并入原问。

**语义与动作**　外部公开配对留出 200 组，173 组同时识别需复查的旧陈述并正确放过干扰项。明确冲突 78 条、待确认 105 条、漏提示 17 条。这个配对实验和已打开的两组中文行为回放分开报告。

**并发与资源**　前两轮 32 路后台事务持续写入各遇到 9 次和 48 次失败。修复后单独复测 32 路，直写和后台事务协调每秒完成 15.26 和 46.16 次写入，写入 P95 为 206.05 和 887.11 毫秒。独立进度行对照、四进程结果和[失败记录](verification/2026-12-27-recall/WRITES.md)分开统计。本轮分批检索显式采用共享主机模式，启动前可用物理内存至少 512 MiB、可提交余量至少 3,072 MiB。默认预留要求未变，见[测量条件](verification/2026-12-27-recall/METHODS.md)。

在仓库根目录运行 `python -B scripts/memory-scale-b/verify_recall.py docs/verification/2026-12-27-recall` 可离线检查本轮汇总。详见[开发记录](MEMORY_SCALE_B_WORKLOG_zh.md)。

## 前一轮基线与复验

历史结果见[12 月 27 日百万档索引复验](verification/2026-12-27-memory-scale/INDEXED.md)、[复核与回退说明](verification/2026-12-27-memory-scale/METHODS.md)和[逐轮开发记录](MEMORY_SCALE_B_WORKLOG_zh.md)。[12 月 26 日综合验收](verification/2026-12-26-memory-scale/README.md)保留十万档、语义和行为、30 组读写负载及历史中断。[12 月 25 日验收](verification/2026-12-25-memory-scale/README.md)记录语料建库、历史故障注入、短时连续窗口和前五组封存证据。

**此前的百万档进度**　12 月 26 日修复数字截断后，三轮常规复测中断。12 月 27 日保持向量 SQL 的 3,500 毫秒时限和原查询宽度，按实测索引大小调整专用容器内存。[第一阶段](verification/2026-12-27-memory-scale/README.md)完成两轮全量复验，另发现按事实键批量撤回分块时有长等待。新增 B 树索引后，当时的版本 d7542fc 又完成两轮，其中一轮先重启专用 PostgreSQL。共 8,618 次向量 SQL，没有失败或取消。写后可见最大值分别为 200.45 和 126.63 毫秒。各组原问前八命中仍为 431/900，预补线索为 900/900。历史中断、诊断和正式结果分开记账。

**适用范围**　十万档在一次中断后完整复测通过。六类负载、五档并发共 30 组存储试验沿用 12 月 26 日记录。此前 15 分钟和 2 小时结果保留，按确认范围取消 8 小时、24 小时长稳验收。没有改动手机端、日常库、默认权限或系统电源设置。原问、预先补充条件、交互追问、合成行为回放分别计分。上线前仍需独立真实数据和实际使用反馈，保留默认关闭与影子读取选项。

在仓库根目录运行 `python -B scripts/memory-scale-b/verify_million.py docs/verification/2026-12-27-memory-scale/indexed.json` 可离线复核该轮的百万档。历史报告仍可使用 `python -B scripts/memory-scale-b/verify_followup.py docs/verification/2026-12-26-memory-scale` 检查，输出中的百万档缺口反映的是当日进度。

以下记录 2026-12-19 原实施方案和 12 月 20 日前后的分阶段进展。旧版端口、命令、未完成项及测试结论仅用于追溯。

状态口径：**已实测通过 / 已实现待实测 / 未达标 / 未开始**。

## 基线与回滚

- 基线提交：`0a2a30f`，标签 `baseline-plan-b-20261219`
- 开发分支：`feat/memory-scale-b`
- 开发前未提交的安卓/USB 改动按备份说明 `pre-plan-b WIP android usb/daily phone` 查找，stash 序号可能变化，仍保留在工作区，不随本次提交。
- 回滚到基线：`git switch --detach baseline-plan-b-20261219`；回滚本次开发提交：`git revert <commit>`。

## 隔离目录与临时数据库

- 工作目录：`D:\MyMuse-work\memory-scale-b\{corpus,postgres,index,checkpoints,reports,tmp}`
- 准备目录与检查资源：`powershell -File scripts/memory-scale-b/setup.ps1`
- 创建独立 pgvector 实例（仅监听 `127.0.0.1:55489`，密码写入 `tmp\pg-password.txt`，不触碰日常库）：
  `powershell -File scripts/memory-scale-b/setup.ps1 -StartDatabase`
- 本机已有镜像 `pgvector/pgvector:pg16`；日常库镜像未启用 vector 扩展，因此压测只使用独立实例。已在 Windows PowerShell 5 修复随机密码生成与就绪探测（改用 `RNGCryptoServiceProvider` 和 `psql SELECT 1` 轮询）。

## P1：语料、查询与精确参照

- 生成器：[generate.ts](../benchmarks/memory-scale-b/generate.ts)
- 核心逻辑：[generator.ts](../benchmarks/memory-scale-b/generator.ts)
- 默认规模 100,000 条，8 个领域按 18k/15k/13k/18k/10k/10k/8k/8k 分配；长度桶 40%/35%/20%/5%；固定种子、版本与文件摘要写入 manifest。
- 产出：`corpus-*.jsonl`、`queries-*.jsonl`、`stats-*.json`、`manifest-*.json`、`sample-review-*.json`（每领域 30 条抽查样例）。
- 统计包含：去编号/日期/姓名后的完全重复率、抽样近重复（MinHash）、模板分布、长度分布、总事件数/当前事实数/可见事实数/分块数。
- 实测 10k 生成：10,012 条记录（含 12 条越权诱饵），归一化完全重复率 0.11%（目标 <2%），8 领域与长度桶分布符合预期；近重复由刻意构造的 150 条干扰覆盖。学习/报销/购物/项目等模板槽位已与主题对齐，模板值不含主题时前置 `主题：`，确保查询与记录语义一致。
- 精确检索参照：[exact_reference.py](../benchmarks/memory-scale-b/exact_reference.py)
  - 与现有侧车一致的 192 码点 / 160 步长分块、BGE 文档无前缀编码与查询前缀编码。
  - 向量落临时 memmap，分块扫描并保留候选后按事实合并，不构造完整相似矩阵。
  - 除稠密向量外，参照脚本还实现与读路径一致的精确业务键/邮箱直查、指定日期结构化过滤、依赖关系结构化解析（目标事实及其上游），均不越过授权可见范围。
  - 已修复 Windows 无 `resource` 模块问题（使用 `K32GetProcessMemoryInfo` 峰值内存）与 `top_ids` 命中比较错误；支持 `--index-dir` 复用 `build_index.py` 向量。
  - 10k 实测（900 个可答查询）：Hit@8 0.8644（778/900）；exact-id 1.000、specified-date 1.000、dependency 1.000、similar-entity 0.860、long-tail 0.840、paraphrase 0.487；越权泄露 0；no-answer falseAnswer 1/150；cross-scope-bait falseAnswer 37/150（0.70 阈值下稠密相似度偏高，待校准）。报告 `reports/exact-10k.json`。
  - 命令示例：
    `D:\MyMuse-work\memory-b\cpu` 加入 `PYTHONPATH`，设置 `MYMUSE_BGE_DIR=D:\MyMuse-work\memory-b`，运行
    `python benchmarks/memory-scale-b/exact_reference.py --corpus <corpus.jsonl> --queries <queries.jsonl> --index-dir <index-dir> --output <report.json>`。

## P0：盲测封存协议

- 协议与封存脚本：[blind_protocol.ts](../scripts/memory-scale-b/blind_protocol.ts)
- 600 个场景 × 3 探针 = 1,800 个探针；按场景族拆分 200 开发 / 100 校准 / 300 封存，共 300 个场景族。
- 8 类主题覆盖：显式替换与否定、隐式冲突与临时限制、回溯更正与时间边界、多跳依赖与恢复、主体与代办范围、条件假设与不确定性、无关新增与近重复、重复整合漂移。
- 种子与封存题面/标签只写入本地目录（默认 `D:\MyMuse-work\memory-scale-b\corpus\blind`），不提交 Git；公开仓库只保留协议、评分阈值与脚本。
- 运行示例：`npx tsx scripts/memory-scale-b/blind_protocol.ts --seed <本地随机种子> --out D:/MyMuse-work/memory-scale-b/corpus/blind`
- 本地封存自检：已生成 600 场景 / 1,800 探针（拆分 200/100/300），文件摘要写入 manifest；封存种子未写入仓库。

## P2：增量投影与一致性

- 数据库新增表（[db.ts](../apps/server/src/db.ts)）：
  - `memory_projection`：当前可检索状态（作用域、fact_key、revision、状态、有效期、stale、usable、blocked_by、内容摘要、下一边界）。
  - `memory_dependencies`：`depends` / `suspends` 上下游及版本。
  - `memory_outbox`：与事实变更同事务写入的写入日志，含尝试数、下次时间、租约、去重键。
  - `memory_index_state`：作用域、模型指纹、分块版本、索引代、连续消费水位。
  - `memory_chunks`：事实版本到分块的映射与 `index_id`，同版本去重；按 `model_fingerprint` 与 `generation` 物理隔离不同模型代际（主键包含代际列，已有库自动迁移）。
- `Store.transaction` 支持 pg 与 PGlite；`remember` 在同一事务写事实、投影、依赖、待处理消息，失败整体回滚；`erase` 清理投影/分块/日志后重建。
- 增量逻辑：[memory-projection.ts](../apps/server/src/memory-projection.ts)
  - 级联失效沿反向依赖与暂停关系去重传播，超过上限回退全量重建。
  - 有效期变化按 `next_boundary` 调度，`refreshDueProjections` 处理已越过的边界，读时再由调用方核验数据库时间。
  - 消费者按连续 revision 处理，`FOR UPDATE SKIP LOCKED` 租约领取；失败退避且不推进水位；旧租约不能完成；内容未变只改元数据并复用 `index_id`。
  - `rebuildProjection` 提供全量回填；`reconcileProjection` 与 `snapshot` 对账（事实、依赖、边界、摘要、待处理数）。
  - `enqueueGenerationRebuild` 为新模型代际入队全量重建事件；`validateGenerationSwitch` 校验水位追平、outbox 无积压、所有可用投影在目标代际均有分块后才允许切换读取。
- 测试：[memory-projection.test.ts](../tests/memory-projection.test.ts) 5 项覆盖随机变更对账、幂等/租约/故障注入、有效期边界恢复、物理删除清理、模型代际隔离与切换校验。

## P3：可替换 ANN 后端、过滤降级与参数实验

- 本地可替换后端：[ann_backend.py](../benchmarks/memory-scale-b/ann_backend.py)
  - `ExactFlat` 精确归一化点积基线；`IvfFlat` 确定性 IVF-Flat（k-means++ 初始化、nlist/nprobe、增量 add/update/withdraw 墓碑、过滤模式 `post` / `filtered`、小范围精确回退、校验和保存/加载）。
  - 过滤不足时：`filtered` 先按授权掩码筛选候选；授权行数 ≤128 或 ≤0.1% 时直接对授权子集精确扫描；`post` 用于复现低可见度候选饥饿；所有模式越权泄露为 0。
- 基准脚本：[ann_benchmark.py](../benchmarks/memory-scale-b/ann_benchmark.py)
  - 合成向量容量/参数/过滤/增量/恢复测试；真实 BGE 索引模式 + 混合检索（精确业务键直查、词项 BM25 风格打分、ANN、加权合并与 RRF 对比）。
- pgvector 参数实验：[pgvector_bench.ts](../benchmarks/memory-scale-b/pgvector_bench.ts)
  - 仅连接独立回环实例 `127.0.0.1:55489`，创建临时表并在结束后删除；扫描 HNSW `m=12/16/24`、`ef_construction=64/128/200`、`ef_search=40/80/160/320`，IVFFlat `lists=64/128` 与 `probes` 扫描，含 100%/10%/1%/0.1% 可见度过滤与 `hnsw.iterative_scan` 对比。
  - 支持 `--dataset-dir/--vectors-file` 加载真实语料向量（[pgvector_prepare.py](../benchmarks/memory-scale-b/pgvector_prepare.py) 导出分块作用域元数据、查询向量与期望分块），按 owner/agent 授权作用域精确计算 Recall@10 与期望分块命中率。
- 读路径开关与降级：[retrieval.ts](../apps/server/src/retrieval.ts)
  - `MYMUSE_RETRIEVAL_BACKEND=lexical|exact|ann|hybrid`、`MYMUSE_RETRIEVAL_DEGRADE`、`MYMUSE_RETRIEVAL_BACKLOG_MAX`、`MYMUSE_RETRIEVAL_MERGE=weighted|rrf`、`MYMUSE_RETRIEVAL_TIMEOUT_MS`。
  - 精确业务键/邮箱/键值直查 + 词项 + ANN 并行；合并后按数据库当前行核验 revision、状态、依赖阻塞、有效期、作用域；旧版本/撤回/阻塞/过期丢弃并计数。
  - ANN 未配置、超时、索引损坏、积压超限时退回有界词项检索并标记 `degraded/incomplete`；无结果或出现越权候选时 `actionsPaused=true`。
  - `suggest.ts` 增加显式开关分支（仅当设置 `MYMUSE_RETRIEVAL_BACKEND` 时启用，默认行为不变），返回 `retrieval` 摘要。
- 侧车 ANN 端点：[ann_service.py](../services/agent_core/app/ann_service.py)，路由 `POST /v1/memory/ann/search`，仅搜索调用方授权 id，索引缺失/损坏 fail-closed 503。
- 侧车端到端：[sidecar_e2e.ts](../scripts/memory-scale-b/sidecar_e2e.ts) 使用真实 BGE 索引 `ivf_index_real.npz`（`ann_benchmark.py --save-index` 生成）启动真实侧车，验证直接检索、缩小授权、`retrieve` hybrid/exact、不可达/损坏索引降级与 `suggest` 开关；报告 `reports/sidecar-e2e.json` 通过。
- 测试：[retrieval-switch.test.ts](../tests/retrieval-switch.test.ts) 5 项通过（作用域、读时校验、加权/RRF 合并、降级/积压/越权暂停、exact 开关与配置解析）。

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
- 真实语料 pgvector 10k（14,142×512，200 查询，`reports/pgvector-real-10k.json`，耗时 287.3 s）：
  - HNSW 9 组参数（m=12/16/24 × ef_construction=64/128/200）构建 6.7–15.4 s；ef_search 40/80/160/320 下 Recall@10 约 0.84–0.94 / 0.89–0.97 / 0.94–0.997 / 0.97–1.0；推荐 m=16/24、ef_construction=128/200、ef_search≥160，p95 约 3.3–9.8 ms。
  - 过滤可见度：1% 可见度下 `iterative_scan=off` Recall@10 仅 0.082–0.093，`relaxed_order` 0.980–0.997；0.1% 可见度下 `off` 仅 0.014，`relaxed_order` 为 1.0（p95 12.5–20.9 ms）。
  - IVFFlat lists=64：probes 1/4/8/16/32/64 Recall@10 = 0.578/0.804/0.908/0.94/0.976/1.0，p95 2.7–17.1 ms；lists=128：0.563/0.766/0.879/0.948/0.971/0.991，p95 2.7–9.2 ms。
  - 期望分块 Top10 命中率上限约 0.31，说明真实语义检索仍需精确业务键/词项混合通道。
- 状态：本地 IVF/精确对照/过滤降级/读路径开关/侧车 HTTP 端到端/真实语料 pgvector 10k 调参 **已实测通过**；百万级 HNSW 复测 **未开始**（需目标机器与更长建库时间）。

## P4：可断点续跑建库与资源报告

- 构建脚本：[build_index.py](../benchmarks/memory-scale-b/build_index.py)
  - 按唯一分块文本去重编码，输出 `vectors.npy`（memmap）、`chunks.jsonl`、`facts.jsonl`、`checkpoint.json`、`manifest.json`。
  - 每 `checkpoint-every` 批刷新向量并原子写检查点；`--resume` 校验语料摘要、模型文件摘要、维度与总块数后从 `nextChunk` 续跑。
  - 资源口径区分 records、factVersions、visibleFactVersions、chunks、vectors；记录耗时、编码吞吐、峰值 RSS、向量字节与磁盘字节。
- 规模运行手册：[run_scale.ps1](../scripts/memory-scale-b/run_scale.ps1)（`-Records 300000` / `1000000`，`-Resume`，`-SkipExact`，自动设置 `PYTHONPATH`/`MYMUSE_BGE_DIR`；默认 `-Threads 8 -Workers 1` 并启用 `--sort-by-length`，可用 `-NoSortByLength` 关闭）。
- 大库编码优化：`build_index.py` 支持 `--sort-by-length`（按分块长度分批，减少 padding 浪费，向量散写回原 id，检查点记录排序标记并可续跑）、`--threads`（`MYMUSE_BGE_THREADS`）与 `--workers`；语料改为流式读取。实测 300k 排序建库前 13.1 万块累计约 380 分块/s（单进程 threads=8），明显高于不排序单进程约 39–82 分块/s；多进程无收益且内存不足，不推荐。

### P4 实测结果

- 10k 构建（语义修复后语料，输出 `index\cap10k`）：
  - 记录 10,012，事实版本 10,012，可见事实版本 10,000，唯一分块/向量 14,142。
  - 耗时 251.9 s，编码 251.0 s，吞吐 56.35 分块/s，峰值 RSS 440.5 MiB。
  - 磁盘：向量 28.96 MB，`chunks.jsonl` 8.16 MB，`facts.jsonl` 6.27 MB，合计 43.40 MB。
- 断点续跑实测：292 分块小样在第 128 块停止后以 `--resume` 续跑，日志确认 `resumedFromChunk=128`、本次编码 164 块、最终 292 块 `done=true`。
- 10k 精确参照（复用 `vectors.npy`，1,200 查询）：总耗时 176.96 s（查询编码与准备 173.02 s），峰值 RSS 1,629.9 MiB；Hit@8 0.8644（778/900），报告 `reports/exact-10k.json`。
- 300k 语料生成（修复生成器 O(n²) 统计与近重复/依赖抽样后）：耗时 36.5 s，300,300 条记录、1,200 条查询、423,087 个分块，去标识完全重复率 0.2654%，长度 14–600，语料 439.0 MB。
- 300k 部分建库与续跑（真实 BGE）：非排序 `batch=128` 首跑停在 2048 块（52.2 s、39.2 分块/s），续跑到 2560 验证通过；改用排序编码（`--sort-by-length --threads 8 --batch 128 --workers 1`）后推进到 **262,144 / 423,573 块（61.9%）**，累计编码约 1,002 s（约 261.6 分块/s，前 13.1 万块约 380 分块/s），检查点 `index\cap300k-sorted\checkpoint.json` 可续跑，剩余约 22–34 分钟；全量尚未完成，1M 未开始。

## P5：混合读写压测、故障注入与长稳

- 压测脚本：[load_harness.ts](../scripts/memory-scale-b/load_harness.ts)
  - 场景：readHeavy 95/5、dailyMixed 80/20、writeHeavy 50/50、hotspot、multiTenant（4 租户）、longText；并发 1/4/8/16/32；支持固定到达率 `--rate`、资源采样、长稳预设 `smoke/15m/2h/8h/24h` 与 `--total-seconds`（将总采样时长均分到场景×并发组合）。
  - 传入 `DATABASE_URL` 时连接独立真实 pgvector 容器并清理 `load-%` 合成作用域；未设置时使用 PGlite。预热每个场景执行一次。
  - 真实 PostgreSQL 下消费者使用独立连接池并按作用域并行（`--consumer-workers`，默认 4），同一作用域保持单消费者顺序；PGlite 固定 1 消费者。
  - 统计：读写延迟分位数、吞吐、成功/409/超时/5xx/降级分类（失败计入分母）、可见性延迟、积压、越权泄露、读时陈旧采纳、丢失更新、长文命中、对账。
- 故障注入：[fault_injection.ts](../scripts/memory-scale-b/fault_injection.ts) 11 项，覆盖事实提交后崩溃、索引写入后未确认、租约过期、重复/乱序投递、查询中途撤回/权限/过期、物理删除重建、侧车超时与索引损坏降级、数据库短时中断、模型指纹切换与代际校验、重建回滚与边界刷新、持久化重启恢复。

### P5 实测结果

- 短时冒烟（`--plan smoke --concurrency 1,4,8,16,32 --warmup-s 0.5 --seconds 2`，每场景每并发 2 s 采样，PGlite 嵌入库）：
  - 6 个场景全部 `reconcileOk=true`；所有并发下 `serverError=0`、`leaks=0`、`staleAdopted=0`、`lostUpdates=0`、`degraded=0`。
  - 冲突写按预期以 409 显式返回（如 writeHeavy c32 为 32 次冲突，最终状态仍与最高已接受 revision 一致）。
  - 长文查询命中约 90%（如 c1 117/128、c8 408/454）；可见性延迟 p95 随并发上升，最高约 758 ms（writeHeavy c16）。
  - 峰值 RSS 约 402–495 MiB；资源采样正常。
- 故障注入：11/11 通过（`reports/fault-injection.json`）；真实 PostgreSQL 容器上 11/11 通过（`reports/fault-injection-pg.json`，3,945 ms）。
- 真实 PostgreSQL 容器混合读写短测（6 场景 × 并发 1/4/16/32 × 4 s，`reports/load-pg-short.json`）：
  - 全部 `reconcileOk=true`，`serverError=0`、`degraded=0`、`leaks=0`、`staleAdopted=0`、`lostUpdates=0`；c32 吞吐 325–913.75 req/s，读 p95 45.7–65.0 ms、p99 53.4–73.7 ms，写 p95 206–263 ms。
  - 高并发写下 409 冲突显式返回（writeHeavy c32 600 次），可见性延迟 p95 约 4.5–6.1 s，积压最大 ≤1；长文命中约 87–92%；RSS 119–260 MiB。
- 固定到达率：40 req/s × 10 s 实测 40.1 req/s、p95 16.3 ms、冲突 3；2 req/s（120 次/分钟配额）× 15 s 实测 2.07 req/s、p95 16.9 ms、冲突 0；均无丢失更新/泄露。
- 长稳 15m（最终版）：使用 `--plan 15m --total-seconds 900 --warmup-s 5 --consumer-workers 4` 在真实容器运行 6 场景 × 5 并发（墙钟 947.0 s，`reports/load-pg-15m-v2.json`）：
  - 197,466 次请求，全部 `reconcileOk=true`，0 错误/降级/泄露/陈旧采纳/丢失更新；峰值 RSS 209.2 MiB，积压峰值 1/结束 0；长文命中 87.55%；读 P95 最高 112.4 ms、P99 最高 137.0 ms、写 P95 最高 541.6 ms。
  - 可见性 P95：全场景/全并发最高 80.0 ms（各场景最高 50.5–80.0 ms），单次观测最大 1,768.8 ms，均低于 2 s 目标。修复历程：首轮共享连接池饥饿导致 30–39 s → 独立消费者池 + 逐批排空后 multiTenant c8 仍为 2.98 s → 按作用域并行的 4 消费者分片后降至 53.5 ms 以内（详见工作文档 11.6/11.6.1）；2h/8h/24h **未开始**。
- 局限：压测使用模拟 ANN 延迟而非真实侧车联压（侧车 HTTP 已由 `sidecar_e2e.ts` 单独端到端验证）；真实 PostgreSQL 上未做真实侧车混合压测。

## P6：盲测评分与行为回放

- 封存与评分：[blind_protocol.ts](../scripts/memory-scale-b/blind_protocol.ts)、[blind_score.ts](../scripts/memory-scale-b/blind_score.ts)
  - 执行器只读取题面与故事事实（剥离探针/标签），评分器单独读取标签；指标含事实 Hit@8/禁答泄露、冲突/兼容/不确定混淆矩阵与宏 F1、高风险冲突召回、兼容误判冲突、可执行任务正确率、禁止外部写入、暂停任务正确率、按主题与场景族 bootstrap 95% 区间。
  - 本地封存集拆分：dev 200 场景/600 探针，calibration 100/300，sealed 300/900（合计 600/1800）。
- 行为回放：[behavior_replay.ts](../scripts/memory-scale-b/behavior_replay.ts)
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

## 2026-12-20 修订与上线限制

本轮变更和原始计数见 [开发记录](MEMORY_SCALE_B_WORKLOG_zh.md) 与 [脱敏结果](verification/2026-12-20-memory-scale/)。

- 原 P3 的独立数值 ID 侧车实验无法证明客户端的事实版本可命中。改用 PostgreSQL、pgvector 0.8+ 和 Agent Core。数据库需预装 vector 扩展，配置 MYMUSE_BGE_DIR、数据库连接、Agent Core 地址和 MYMUSE_RETRIEVAL_BACKEND=pgvector，首次启动会建向量列、HNSW 索引并补发缺失版本，先在隔离库验证。已有表建索引可能阻塞写入。后端 exact 关闭本事务索引扫描用于排查。ann、hybrid 目前均选择同一 PG 路径，建议接口仍合并本地词法分数。取消后端变量并重启可恢复默认路径，不删除数据库。
- 原 P5 测量包含模拟 ANN 和小范围数据。队列清空耗时不能代替写入后查询新版本的可见延迟。没有真实连接器写入证据时重复外部写入数留空。当前仍存在全量快照、按范围检查缺失事实和单事件事务内编码开销。不得按小样本延迟估算百万条线上吞吐。
- P6 规则回放、同题模型复测、新增留出集和独立人工标注须分别报告。场景生成者知道答案，不满足独立人工双盲要求。

## 原始状态汇总（修订前，保留供对照）

| 项目 | 状态 | 依据/缺口 |
|---|---|---|
| P0 隔离环境与盲测封存 | 已实测通过 | 目录/磁盘检查、独立 pgvector 容器、600 场景/1800 探针本地封存 |
| P1 生成器与精确参照 | 已实测通过（10k） | 10k 语料重复率 0.11%；精确参照 Hit@8 0.8644（exact-id/日期/依赖 1.000，paraphrase 0.487）；100k+ 未跑 |
| P2 增量投影与一致性 | 已实测通过 | PGlite 测试 5/5（含模型代际隔离与切换校验）；真实 PostgreSQL 故障注入与负载对账通过 |
| P3 可替换 ANN/过滤/降级 | 已实测通过（本地+真实 10k pgvector+侧车 HTTP） | 本地 IVF 20k/10k、过滤与恢复、读路径 5/5；pgvector 真实 10k 九组 HNSW 与 IVFFlat 扫描；侧车 HTTP 端到端通过；百万级未复测 |
| P4 可续跑建库与资源报告 | 10k 端到端通过；300k 生成通过、排序建库推进到 61.9% 可续跑；全量 300k/1M 未完成 | 10k 建库 14,142 分块/251.9 s/峰值 440.5 MiB；300k 生成 36.5 s/423,087 分块；排序编码后累计 262,144/423,573 块（累计约 262 分块/s），剩余约 22–34 分钟；1M 未跑 |
| P5 混合读写/故障/长稳 | 真实 PostgreSQL 短测/故障注入/固定速率/15m 全部达标 | 6 场景×4 并发无错误/泄露/丢失更新；故障注入 PGlite 与真实 PG 均 11/11；15m 197,466 请求 0 错误，可见性 P95 全场景最高 80 ms（单次最大 1.77 s）；2h/8h/24h 未跑 |
| P6 盲测评分与行为回放 | 自动封存集已实测通过（v1 首轮→v2 修复） | 封存 900 探针 v2 全指标通过；行为 7/7 与整合 0–30 稳定；真实独立盲测未开始 |

## 新验收数据（2026-12-20）

百万容量实测使用本地 BGE，FP16 存储，查询打分使用 FP32。固定有效快照下共 1411159 个授权块，96 个不同问题与同库精确排序比较。全部配置均未触发精确回退。报告见 [百万档](verification/2026-12-20-memory-scale/sweep-1m.json)。这些是检索内核指标，回答是否正确另测。

| 探测簇数 / 256 | 分块 Recall@10 | 搜索 P95 毫秒 |
|---|---:|---:|
| 8 | 90.625% | 110.746 |
| 16 | 95.104% | 188.264 |
| 32 | 97.500% | 312.468 |
| 64 | 99.687% | 595.571 |

复跑时使用原语料和查询清单，核对摘要。先设置 MYMUSE_BGE_DIR 和 Python 依赖目录，在 benchmarks/memory-scale-b 下运行 compact_index.py，传入 --corpus、--out、--records 4096、--batch 128。capacity_sweep.py 的 --index 指向相同目录，另传 --corpus、--queries、--output、--limit 96、--nlist 256、--probes 8,16,32,64。FP32 档可用 build_index.py 建库再运行 audit_index.py。compact_index、build_shards 和 build_index 三种目录不可互换，分片目录只支持逐片审计。

两小时小范围嵌入式长测通过，服务器长稳、百万级在线端到端、独立人工盲测和真实连接器跨月连续使用待验收。详见[第二轮记录](MEMORY_SCALE_B_WORKLOG_zh.md)。

### 12 月 20 日补充验收

独立磁盘 IVF 回环服务已在百万条合成事实上验证查询、改写、级联撤回和重开。32 簇的事实级 Recall@10 为 97.5%。[复现说明和边界](MEMORY_SCALE_B_WORKLOG_zh.md)区分了精确近邻重合率、语义命中率和行为正确率。正式 Hono 与多租户 PostgreSQL 全链路的百万规模仍待验收。
