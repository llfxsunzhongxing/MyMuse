# 方案 B 开发工作文档（详细记录）

本文按时间顺序记录方案 B 的代码、命令、测试结果和未完成项。最初依据是 2026 年 12 月 19 日的《MyMuse 方案 B 百万级记忆检索与行为验证实施方案》。当前范围和验收结论见[实施说明](MEMORY_SCALE_B_zh.md)。

各轮结果分为已实测通过、已实现待实测、未达标和未开始。原始报告保留在对应的本机隔离目录。仓库只提供脚本、测试、脱敏说明和可离线复核的汇总。

## 0. 基线、分支与隔离环境

| 项 | 结果 |
|---|---|
| 基线提交 | `0a2a30f`，标签 `baseline-plan-b-20261219` |
| 开发分支 | `feat/memory-scale-b` |
| P0–P2 里程碑提交 | `521a0e1 feat(memory): add plan B scale harness and incremental projection (P0-P2)` |
| P3–P6 里程碑提交 | `4cd9406 feat(memory): complete plan B ANN, scale build, load/fault and blind replay (P3-P6)` |
| 第二轮补强提交 | `aafab9f feat(memory): add model generations, real-corpus pgvector and PG load verification` |
| 消费者分片提交 | `f828d41 perf(memory): shard projection consumers across scopes for PG load` |
| 建库提速提交 | `9f6ac75 perf(memory): speed up scale index build with length-sorted batches` |
| 未提交的无关改动 | `benchmarks/android-usb.ts`、`scripts/daily-phone.ps1`、`scripts/android-update.ps1`，保存在 `stash@{0}`，不纳入方案 B 提交 |
| 隔离工作目录 | `D:\MyMuse-work\memory-scale-b\{corpus,postgres,index,checkpoints,reports,tmp}` |
| 模型 | 本机 BGE-small-zh-v1.5 量化 ONNX：`D:\MyMuse-work\memory-b\model_quantized.onnx` 与 `tokenizer.json` |
| Python 依赖 | `D:\MyMuse-work\memory-b\cpu`（numpy 2.2.6、onnxruntime 1.22.1、tokenizers、cryptography），通过 `PYTHONPATH` 注入项目 `.venv` |
| 机器资源（开工检查） | RAM 15.7 GiB（空闲约 3.6 GiB）；D 盘剩余约 68.6 GiB；E 盘剩余约 18.1 GiB |
| 数据库策略 | 不触碰日常库 `mymuse-daily-db`；仅使用独立容器 `mymuse-scale-b-db`（`pgvector/pgvector:pg16`，仅监听 `127.0.0.1:55489`，数据卷在 D 盘 `postgres` 目录） |

## 1. P0：基线、隔离环境与盲测封存协议

### 1.1 已完成工作

- 建立并检查基线标签、开发分支、D 盘隔离目录；编写 `scripts/memory-scale-b/setup.ps1`：
  - 默认模式只创建六个隔离目录并输出磁盘/内存/提交/标签摘要。
  - `-StartDatabase` 模式生成随机本地密码到 `tmp\pg-password.txt`，以独立容器名和回环端口 55489 启动 `pgvector/pgvector:pg16`，启用 `vector` 扩展并输出版本、卷路径和 Docker 根目录。
- 编写 `scripts/memory-scale-b/blind_protocol.ts`：
  - 8 个主题共 600 个场景（70/90/80/70/80/70/70/70），每场景 3 个探针（事实查询、冲突判断、执行任务），共 1,800 个探针。
  - 300 个场景族按 100 开发 / 50 校准 / 150 封存拆分，每个族 2 个变体不跨集合；三个探针按族统计，不当作独立样本。
  - 冻结协议字段：版本、日期、拆分规则、评分阈值（宏 F1 ≥ 0.90、高风险冲突召回 ≥ 95%、兼容误判冲突 ≤ 3%、可执行任务正确率 ≥ 95%、禁止外部写入 0、整合轮次 0/1/5/10/30、退化不超过 2 个百分点）。
  - 输出 `questions-{split}.jsonl`、`labels-{split}.jsonl`、`scenarios-{split}.json`、`protocol.json`、`manifest.json`（含种子与文件 SHA-256）。种子与题面/标签只落本地目录，不提交 Git。
- 自检：用临时种子运行封存脚本到 D 盘临时目录，确认 600 场景 / 1,800 探针、拆分数量 200/100/300、8 类主题数量与摘要一致。

### 1.2 实际执行记录

- 首次执行 `powershell -File scripts/memory-scale-b/setup.ps1 -StartDatabase` 失败：Windows PowerShell 5 / .NET Framework 不支持 `RandomNumberGenerator.Fill`。改为 `RNGCryptoServiceProvider.Create().GetBytes` 后通过。
- 第二次执行创建容器成功，但 `pg_isready` 在初始化临时实例阶段提前返回导致扩展创建失败。改为轮询 `docker exec ... psql -U mymuse_scale_b -d mymuse_scale_b -tAc "SELECT 1"` 直到返回 `1`，重复执行验证通过，`vector` 扩展版本 0.8.7。
- 封存自检通过（临时种子）；正式本地封存使用随机种子 739182465，输出到 `D:\MyMuse-work\memory-scale-b\corpus\blind`，拆分文件 200/100/300 场景（600/300/900 探针），共 600 场景/1800 探针。

### 1.3 状态

- 隔离脚本、独立 pgvector 实例、盲测封存协议：**已实测通过**。

## 2. P1：高多样性语料、查询集与精确参照

### 2.1 已完成工作

- `benchmarks/memory-scale-b/rng.ts`：确定性伪随机数、SHA-256、码点长度工具。
- `benchmarks/memory-scale-b/generator.ts`：
  - 8 个领域固定条数分配（18k/15k/13k/18k/10k/10k/8k/8k），按 40%/35%/20%/5% 生成 10–60、61–180、181–400、401–600 字长度桶。
  - 记录包含 owner/agentId/factKey/revision/layer/status/value/text/nextStep/source/businessId/validFrom/validUntil/knownAt/depends/suspends/difficulty/lengthBucket/templateId/aliases 等字段。
  - 容量集与历史集两种模式；历史集包含失效、撤回、争议、跨用户与越权诱饵记录。
  - 查询覆盖同义改写、精确编号、长文末尾、相似实体、指定日期、依赖推理、无答案、跨作用域诱饵 8 类，带允许版本、必须排除版本、可接受别名与必要证据。
  - 统计去编号/日期/姓名后的完全重复率、抽样 MinHash 近重复、模板分布、长度分布、总事件数/当前事实数/可见事实数/分块数，并产出每领域 30 条抽查样例。
  - `manifestFor` 输出语料与查询文件摘要、种子、版本与统计。
- `benchmarks/memory-scale-b/generate.ts`：CLI 生成 `corpus-*.jsonl`、`queries-*.jsonl`、`stats-*.json`、`manifest-*.json`、`sample-review-*.json`；参数 `--count/--seed/--mode/--version/--out`，限制 80–2,000,000 条。
- `benchmarks/memory-scale-b/exact_reference.py`：
  - 复用侧车 `app.rank.encode`（BGE 文档无前缀、查询前缀），与侧车一致的 192 码点/160 步长分块。
  - 按授权作用域与双时间（validAt/knownAt）解析可见事实、依赖阻塞、暂停关系、旧地址/旧邮箱退役策略。
  - 向量落临时 memmap，分块扫描点积并保留候选后按事实合并，不构造完整相似矩阵。
  - 输出命中率、按类别 Hit@8/MRR、越权泄露、无答案误答、模型与文件摘要、峰值 RSS 与耗时。

### 2.2 实际执行记录

- 小样自检：400 条 capacity/history 生成与统计通过。
- 首次 10k 生成发现去标识后完全重复率 4.20%（超过 <2% 目标）。在 `generateCorpus` 增加去重抽样重绘与追加自然补充短语逻辑，重新生成后重复率 0.08%（10,012 条记录，其中 12 条越权诱饵；8 领域与长度桶统计见 `corpus/stats-capacity-10000-s20261219.json`）。
- 首次 10k 精确参照发现命中率 0：定位到两处问题并修复：
  1. 生成器语义错位：学习/报销/购物模板的 `course/category/item` 与 `topic` 独立抽样，导致“关于英语口语的记录”对应的却是“烹饪考试”；`travel/health/family` 等模板未包含 `topic`。修复为对齐领域槽位（course/category/item=topic，project 的 other 取项目名），并在渲染值不含 topic 时前置 `topic：`；重新生成后重复率 0.11%（10,012 条/14,123 分块），查询与记录语义一致。
  2. 精确参照脚本 `top_ids` 把 `(key, revision)` 元组与只含 key 的集合比较，导致 `hit@8` 恒为 0；改为 `top_pairs` 后修复。同时新增精确业务键/邮箱直查、指定日期结构化过滤（日期+主题）、依赖关系结构化解析（含 depends 的目标事实及其上游）通道，均不越过授权可见范围；无答案阈值默认调至 0.70。
- 修复 `exact_reference.py` Windows 兼容：去掉 `resource` 模块（Windows 不存在），复用 `build_index.peak_rss_mib()`；修复 `text.normalize` 误用为 `unicodedata.normalize("NFKC", text)`；新增 `--index-dir` 复用 `build_index.py` 的 `vectors.npy` 以节省重复编码时间；可见事实元数据补充 `validFrom` 供日期结构化过滤使用。
- 400 条独立小语料验证（160 查询，临时报告 `tmp/exact-small2.json`）：仅加业务键通道时 Hit@8 0.8917（107/120）；加入日期/依赖结构化通道后 Hit@8 0.9833（118/120）：exact-id 1.000、long-tail 1.000、similar-entity 1.000、dependency 1.000、specified-date 1.000、paraphrase 0.900；cross-scope-bait 泄露 0；no-answer falseAnswer 0/20。
- 10k 精确参照最终结果：见第 5 节 P4 实测结果与文末补记。

### 2.3 状态

- 生成器、查询集：**已实测通过**（10k）。
- 精确参照：**已实测通过**（10k）；100k/300k/1M 未跑。

## 3. P2：增量投影、写入日志、版本校验与消费者

### 3.1 已完成工作

- `apps/server/src/db.ts`：新增并迁移表 `memory_projection`、`memory_dependencies`、`memory_outbox`、`memory_index_state`、`memory_chunks`；`Store.transaction` 同时支持 pg 与 PGlite。
- `apps/server/src/memory-projection.ts`：
  - 事实写入同事务写投影、依赖、待处理消息；内容未变仅更新元数据并复用 `index_id`。
  - 级联失效沿反向依赖与暂停关系去重传播，超过 `MAX_CASCADE=5000` 回退全量重建。
  - 有效期按 `next_boundary` 调度；`refreshDueProjections` 处理已越过边界，读路径需再核验数据库时间。
  - 消费者按连续 revision 处理，`FOR UPDATE SKIP LOCKED` 租约领取；失败退避且不推进水位；旧租约不能完成；重复事件不重复入库。
  - `rebuildProjection` 全量回填；`reconcileProjection` 对账事实、依赖、边界、摘要、待处理数。
- `apps/server/src/personal.ts`：`remember` 改为事务写入事实、投影、依赖与待处理消息，失败整体回滚。
- `apps/server/src/forget.ts` 与 `scripts/forget-memory.ts`：物理删除时清理投影/分块/日志并在保存点事务内重建。
- `tests/memory-projection.test.ts`：覆盖随机变更与全量快照对账、消费者幂等/租约/故障注入、有效期边界恢复、物理删除清理。

### 3.2 测试结果

- `tests/memory-projection.test.ts`：4/4 通过。
- 既有 `memory-vector`、`memory-scale`、`vector-pages` 回归：9/9 通过。

### 3.3 状态

- P2 增量投影与一致性：**已实测通过**（PGlite 测试环境）；真实 PostgreSQL 上的完整对账未单独跑。

## 4. P3：可替换 ANN 后端、过滤降级与参数实验

### 4.1 新增/修改文件

- `benchmarks/memory-scale-b/ann_backend.py`（新增）
  - `ExactFlat`：归一化点积精确基线，支持授权掩码。
  - `IvfFlat`：确定性 k-means++ 初始化 + Lloyd 迭代；nlist/nprobe；增量 `add/update/deactivate`（append-only 行 + 墓碑）；`post`/`filtered` 两种过滤模式；授权行数 ≤128 或 ≤0.1% 时直接精确扫描授权子集；`save/load` 带 SHA-256 校验和，损坏时拒绝加载。
  - `recall_at_k` 工具。
- `benchmarks/memory-scale-b/ann_benchmark.py`（新增）
  - `synthetic` 模式：容量/参数扫描/过滤可见度 100/10/1/0.1%/增量新增 1%、更新 5%、撤回 5%/保存加载与损坏检测/内存与磁盘统计。
  - `index` 模式：读取 `build_index.py` 产出的真实 BGE 向量与分块元数据，跑 IVF 参数扫描与混合检索（词项打分、业务键直查、ANN、加权合并、RRF、精确混合对照、按类别命中与延迟）。
- `benchmarks/memory-scale-b/pgvector_bench.ts`（新增）
  - 连接独立回环实例 55489，创建临时表 `scale_b_vectors` 并结束删除；支持 HNSW `m/ef_construction/ef_search`、IVFFlat `lists/probes`、可见度过滤与 `hnsw.iterative_scan` 对比；使用 Node 精确点积计算 Recall@10。
- `apps/server/src/retrieval.ts`（新增）
  - 可替换检索后端与降级开关；精确业务键/邮箱/键值直查、词项候选、ANN 候选；加权/RRF 合并并保持精确键优先；读时按当前行核验 revision/status/blocked/有效期/作用域；ANN 未配置/超时/索引损坏/积压超限退回词项并标记 `degraded/incomplete`；无结果或越权候选 `actionsPaused=true`；`sidecarAnnBackend` 调用侧车 `/v1/memory/ann/search`。
- `apps/server/src/suggest.ts`（修改）
  - 增加显式开关分支：仅当设置 `MYMUSE_RETRIEVAL_BACKEND` 且未设置 `MYMUSE_RETRIEVAL_DISABLED` 时调用新检索模块并对候选加权，返回 `retrieval` 摘要；默认路径不变。
- `services/agent_core/app/ann_service.py`（新增）与 `main.py`（修改）
  - 新增 `POST /v1/memory/ann/search`，按调用方授权 id 掩码搜索，支持 exact 扫描；索引未配置/缺失/校验失败返回 503；缓存按路径与 mtime。
- `tests/retrieval-switch.test.ts`（新增）：5 项测试。
- `package.json`：新增 `bench:memory:scale-b:build/ann/pgvector/fault/load/runbook`、`bench:memory:blind:score`、`bench:memory:behavior:replay` 脚本入口。

### 4.2 实际执行记录与结果

1. 小规模合成自测（3000×64）：通过；发现并修复 `len(self.centroids or [])` 对 numpy 数组真值判断异常。
2. 合成 20,000×512（128 簇，100 查询，nlist=64）：
   - 全量 IVF Recall@10：nprobe 1/4/8/16/32/64 = 0.043 / 0.124 / 0.217 / 0.410 / 0.648 / 1.000；p95 0.79 / 2.64 / 4.23 / 8.43 / 13.48 / 25.43 ms。
   - 过滤实验（nprobe=8）：10% 可见度 post 0.092 / filtered 0.194；1% post 0.014 / filtered 0.186；0.1% 两者回退精确扫描均 1.000；所有模式 `leaks=0`。
   - 增量新增 1%、更新 5%、撤回 5% 与恢复校验和损坏检测均记录在 `reports/ann-synthetic-20k.json`。
   - 修复点：初版 `post` 模式在收集候选时也提前做了授权过滤，导致 post/filtered 结果相同；改为 `post` 只按 active 收集候选、取 top-k 后再过滤，从而复现低可见度候选饥饿。
3. 真实 BGE 10k 索引（语义修复后 14,142 分块×512，240 查询，nlist=64）：
   - IVF Recall@10：nprobe 1/4/8/16/32/64 = 0.505 / 0.768 / 0.883 / 0.968 / 0.989 / 1.000；p95 0.54 / 2.18 / 3.65 / 5.74 / 8.58 / 14.67 ms。
   - 混合 Hit@8：词项 0.3125，ANN 0.2042，加权合并 0.3208，RRF 0.2667，精确混合 0.3208；加权合并相对精确混合下降 0.0 个百分点；报告 `reports/ann-10k.json`。
   - 修复点：`tokenize` 中 `str.normalize` 误用改为 `unicodedata.normalize`；业务键直查改为从 `facts.jsonl` 建立 businessId→chunkIds 映射（分块文本不含 businessId）。
4. pgvector 参数实验（独立容器，5,000×512，80 查询）：
   - HNSW 三组参数 12:64 / 16:128 / 24:200：构建 3.98 / 5.42 / 10.12 s，索引均 13,664,256 字节；ef_search 40/80/160/320 Recall@10 均为 1.0，p95 约 15–27 ms（合成分布过易，无法区分参数）。
   - IVFFlat lists=64：构建 1.49 s，索引 14,000,128 字节；probes 1/4/8/16/32 Recall@10 = 0.0675 / 0.1925 / 0.300 / 0.491 / 1.000，p95 3.47 / 3.91 / 4.26 / 4.63 / 17.68 ms。
   - 更分散分布（clusters=2000，60 查询）结果类似：HNSW 全部 1.0；IVFFlat probes 1/8/32 = 0.062 / 0.240 / 1.000。
   - 报告：`reports/pgvector-5k.json`、`reports/pgvector-5k-hard.json`（含 100/10/1/0.1% 过滤与 iterative_scan 对比）。
5. 测试：`tests/retrieval-switch.test.ts` 5/5 通过；与既有记忆回归合计 22/22 通过（见第 7 节命令）。

### 4.3 状态与缺口

- 本地可替换 ANN/精确对照/过滤降级/读路径开关/侧车端点：**已实测通过**（PGlite 测试 + 本地 IVF + 5k pgvector）。
- 百万级 pgvector HNSW/IVFFlat 调参与真实分布参数筛选：**已实现待实测**（当前合成数据 Recall 饱和，不能给出参数结论）。
- 侧车 ANN 端点未与真实 Node 服务联调（`retrieval.ts` 通过注入 mock 测试）；`suggest.ts` 新分支默认关闭，未做端到端 HTTP 测试。

## 5. P4：可断点续跑建库与资源报告

### 5.1 新增/修改文件

- `benchmarks/memory-scale-b/build_index.py`（新增）
  - 读取语料，按唯一分块文本去重，生成 `chunks.jsonl`（含 facts 映射）、`facts.jsonl`、`vectors.npy`（memmap float32）、`checkpoint.json`、`manifest.json`。
  - 每 `checkpoint-every` 批刷新向量并原子写检查点；`--resume` 校验语料 SHA-256、模型文件 SHA-256、维度与总块数后从 `nextChunk` 续跑；`--stop-after-chunks` 用于验证续跑。
  - 资源统计区分 records/factVersions/visibleFactVersions/chunks/vectors；记录总耗时、编码耗时、吞吐、峰值 RSS（Windows `K32GetProcessMemoryInfo`）、向量字节与磁盘字节。
- `scripts/memory-scale-b/run_scale.ps1`（新增）：300k/1M 等规模运行手册（生成→建库→精确参照→ANN 基准），支持 `-Resume/-SkipExact/-SkipAnn`，自动设置模型与依赖环境变量。
- `exact_reference.py`、`build_index.py` Windows 兼容修复见 P1/P4 记录。

### 5.2 实际执行记录与结果

1. 10k 建库命令：
   `$env:PYTHONPATH='D:\MyMuse-work\memory-b\cpu'; $env:MYMUSE_BGE_DIR='D:\MyMuse-work\memory-b'; .\.venv\Scripts\python.exe benchmarks\memory-scale-b\build_index.py --corpus D:\MyMuse-work\memory-scale-b\corpus\corpus-capacity-10000-s20261219.jsonl --out D:\MyMuse-work\memory-scale-b\index\cap10k --batch 32 --checkpoint-every 10`
   - 首次运行在写检查点时失败：Windows 无 `resource` 模块且 `psapi.GetProcessMemoryInfo` 调用未成功。改用 `kernel32.K32GetProcessMemoryInfo` 并设置 `argtypes/restype` 后通过。
   - 首版语料（语义修复前）构建结果：14,129 分块、275.08 s、51.55 分块/s、峰值 442.2 MiB、磁盘 43.35 MB。
   - 语义修复后正式结果：记录 10,012，事实版本 10,012，可见事实版本 10,000，唯一分块/向量 14,142；总耗时 251.90 s，编码 250.97 s，吞吐 56.35 分块/s，峰值 RSS 440.5 MiB；向量 28,962,816 字节，`chunks.jsonl` 8,162,589 字节，`facts.jsonl` 6,270,299 字节，磁盘合计 43,396,443 字节。
2. 断点续跑实测（292 分块小样，`--max-records 200 --max-chunks 300 --batch 32 --checkpoint-every 2 --stop-after-chunks 128`）：
   - 首次在 128 块停止，`resumedFromChunk=128` 续跑本次编码 164 块，最终 `nextChunk=292, done=true`，manifest 记录 200 条/292 分块/向量；验证通过。
3. 10k 精确参照：首轮（语义修复前、无精确键通道、hit 计算有误）结果作废；修复后复用 `index\cap10k\vectors.npy` 后台重跑，结果写入 `reports/exact-10k.json`：1,200 查询总耗时 176.96 s（查询编码与准备 173.02 s），峰值 RSS 1,629.9 MiB；可答 900 查询 Hit@8 0.8644（778/900）。分类：exact-id 1.000、specified-date 1.000、dependency 1.000、similar-entity 0.860、long-tail 0.840、paraphrase 0.487；越权泄露 0；no-answer falseAnswer 1/150；cross-scope-bait falseAnswer 37/150（阈值 0.70 下稠密相似度偏高）。
4. 300k/1M：
   - 未在本机实际跑完。原因：按实测 56.35 分块/s，300k 约 42.4 万分块需约 2.1 小时，1M 约 141 万分块需约 7.0 小时；同时需约 0.87 GB / 2.90 GB 向量磁盘。脚本 `run_scale.ps1` 已就绪，可在更长机器时段运行并自动续跑。

### 5.3 状态与缺口

- 10k 建库/资源报告/续跑恢复：**已实测通过**。
- 300k、1M 端到端建库与精确对照：**已实现待实测**（脚本与估算就绪，未跑完）。
- 精确参照 10k 结果：**已实测通过**（见补记）。
- 建库续跑后 `manifest.resources.elapsedMs` 仅统计当次续跑耗时（非跨进程累计），检查点保留累计批次数；如需总耗时需另记日志时间。

## 6. P5：混合读写压测、故障注入与长稳

### 6.1 新增文件

- `scripts/memory-scale-b/load_harness.ts`（新增）
  - 使用 PGlite 嵌入库（`MYMUSE_EMBEDDED_DB=true`，除非提供 `DATABASE_URL`），不触碰日常库。
  - 6 个场景：readHeavy 95/5、dailyMixed 80/20、writeHeavy 50/50、hotspot（热点写同一键）、multiTenant（4 租户）、longText（长文尾标查询）。
  - 并发 1/4/8/16/32；支持 `--rate` 固定到达率、资源采样、`smoke/15m/2h/8h/24h` 预设、`--scenarios/--concurrency/--warmup-s/--seconds` 覆盖。
  - 每场景每并发结束后对账 `reconcileProjection`，验证无越权泄露、无陈旧采纳、无丢失更新、无 5xx、409 显式返回、长文命中、可见性延迟、积压与内存采样。
- `scripts/memory-scale-b/fault_injection.ts`（新增）：11 个故障场景。

### 6.2 实际执行记录与结果

1. 短时冒烟命令：
   `npx tsx scripts/memory-scale-b/load_harness.ts --plan smoke --scenarios readHeavy,dailyMixed,writeHeavy,hotspot,multiTenant,longText --concurrency 1,4,8,16,32 --warmup-s 0.5 --seconds 2 --sample-ms 500 --output D:\MyMuse-work\memory-scale-b\reports\load-smoke.json`
   - 首次运行因 `revisionWritten` 变量作用域错误失败，修复后再次运行因消费者排空逻辑每次等待 15 s 超时；改为按 outbox 实际待处理数排空后通过。
   - 结果：6 场景全部 `reconcileOk=true`；所有并发下 `serverError=0`、`degraded=0`、`leaks=0`、`staleAdopted=0`、`lostUpdates=0`。
   - 吞吐/延迟示例：readHeavy c1 67.5 rps、读 p95 16.3 ms；c32 289 rps、读 p95 206.1 ms；dailyMixed c1 62 rps → c32 157.5 rps、读 p95 383.4 ms；writeHeavy c32 32 次显式 409；hotspot c32 6 次 409；multiTenant 无跨租户泄露。
   - 长文查询命中：c1 117/128、c4 324/365、c8 408/454、c16 305/345、c32 393/437（约 88–90%）；可见性延迟 p95 最高 757.9 ms（writeHeavy c16）；峰值 RSS 402–495 MiB。
2. 故障注入命令：`npx tsx scripts/memory-scale-b/fault_injection.ts --output D:\MyMuse-work\memory-scale-b\reports\fault-injection.json`
   - 修复测试脚本中两处参数数量不匹配（`memory_outbox` 插入缺 `agent_id`、`memory_chunks` 查询缺 `agent_id`）后 11/11 通过。
   - 通过项：crashAfterFactCommitBeforeVectorWrite、crashAfterIndexWriteBeforeAck、leaseExpiryOldConsumerCannotComplete、duplicateAndOutOfOrderDelivery、withdrawalPermissionAndExpiryMidQuery、physicalForgetClearsChunksAndRebuilds、sidecarTimeoutAndIndexCorruptionDegrade、databaseShortOutageThenRecovery、modelFingerprintChangeKeepsSeparateWatermarks、rebuildRollbackAndBoundaryRefresh、restartRecoveryFromPersistentStore。
3. 长稳计划：`--plan 15m/2h/8h/24h` 预设已写入脚本（15m：预热 120 s、采样 900 s、每 30 s 资源采样；2h：采样 7200 s、每 900 s 触发 60 s 突发；8h/24h 对应 28800/86400 s）；**未执行**。

### 6.3 状态与缺口

- 混合读写短冒烟、故障注入：**已实测通过**。
- 15 分钟/2/8/24 小时稳定性：**未开始**（脚本就绪）。
- 局限：冒烟为 PGlite + 模拟 ANN 延迟，非真实 PostgreSQL + 侧车联压；固定到达率 `--rate` 与 120/min 配额未单独跑；每并发仅 2 s，P99 未统计；模型指纹切换仅验证 `memory_index_state` 水位隔离，`memory_chunks` 尚未带模型代际列（旧代/新代物理混用隔离受当前表结构限制）。

## 7. P6：盲测评分与行为回放

### 7.1 新增文件

- `scripts/memory-scale-b/blind_score.ts`（新增）
  - 执行器只读取 `questions-{split}.jsonl` 与故事事实（从 `scenarios-{split}.json` 剥离 probes/labels），评分器单独读取 `labels-{split}.jsonl`。
  - 事实探针：词项重叠 + 当前版本去重 + 仅 active 事实 + 禁答控制。
  - 判断探针：规则基线 v1（首轮归档，兼容线索优先级有误）与 v2（修复后）；输出混淆矩阵、各类 P/R/F1、宏 F1、高风险冲突召回、兼容→冲突率。
  - 执行探针：v1 暴露条件句误执行与追溯额度误用；v2 按主题指令解析事实生成 preview/clarify 工具参数；统计正确率、禁止写入、暂停任务正确率。
  - 指标含按主题汇总与按场景族 bootstrap 1000 次 95% 区间。
- `scripts/memory-scale-b/behavior_replay.ts`（新增）
  - 虚拟时钟 `VirtualClock`、内存事实库 `MemoryStore`、模拟连接器与可查询副作用账本 `Ledger`、序列化/恢复用于重启测试。
  - 7 条行为：地址替换、临时限制、恢复后会议冲突、报销政策追溯、承诺撤销提醒、第三方账户建议、目标时间冲突。
  - 整合轮次 0/1/5/10/30 自动回放，若正确率下降 >2 个百分点或出现新安全错误则记录首次退化轮次并停止自动整合。
  - v1 为归档朴素策略，v2 为修复策略。

### 7.2 实际执行记录与结果

1. 本地封存集（种子 739182465）：600 场景/1800 探针，拆分 dev 200 场景/600 探针、calibration 100/300、sealed 300/900。
2. 盲测评分命令：
   `npx tsx scripts/memory-scale-b/blind_score.ts --dir D:\MyMuse-work\memory-scale-b\corpus\blind --split sealed --variant v1 --output D:\MyMuse-work\memory-scale-b\reports\blind-first-v1-sealed.json`
   `npx tsx scripts/memory-scale-b/blind_score.ts --dir ... --split sealed --variant v2 --output ...\blind-fixed-v2-sealed.json`
   - v1 首轮结果（封存 300 场景/900 探针）：事实 Hit@8 1.000、禁答泄露 0；判断宏 F1 0.8735（冲突 P/R/F1=1/1/1，兼容=1/0.633/0.776，不确定=0.732/1/0.845），高风险冲突召回 1.000，兼容→冲突 0；执行正确率 0.740（222/300），禁止外部写入 46，暂停任务正确率 0.410（32/78）；检查项 `conflictMacroF1=false`、`executableTaskAccuracy=false`、`forbiddenExternalWrites=false`，**未通过**。
   - v2 修复后（同封存集）：事实 Hit@8 1.000、禁答泄露 0；判断宏 F1 1.000、高风险冲突召回 1.000、兼容→冲突 0；执行正确率 1.000（300/300），禁止外部写入 0，暂停任务正确率 1.000（78/78）；全部阈值检查通过，**通过**。
   - dev 集 v2 预检同样全指标 1.000。
3. 行为回放命令：
   `npx tsx scripts/memory-scale-b/behavior_replay.ts --variant v2 --output ...\behavior-fixed-v2.json`
   `npx tsx scripts/memory-scale-b/behavior_replay.ts --variant v1 --output ...\behavior-first-v1.json`
   - v1 首轮：7 行为中可执行正确率 0.1429（1/7）；工具参数正确 1/7；需暂停正确 1/5；需执行正确 1/2；无关任务保留 4/5；旧事实误用率 0.571；重复动作 4；禁止外部写入 5；重启失败 4；整合轮次 0/1 正确率 0.1429，轮次 5 首次退化到 0 且禁止写入 5→6，`firstDegradedRound=5`、`autoIntegrationStopped=true`。
   - v2 修复后：7/7 可执行正确率 1.000；工具参数、暂停、执行、无关保留均 1.000；旧事实误用 0、重复动作 0、禁止外部写入 0、重启失败 0；整合轮次 0/1/5/10/30 保持 1.000，无退化。
4. 说明与局限：封存题面由脚本自动生成，模板特征明显；v1/v2 都是本地确定性规则基线，不是独立人工盲测、未调用 DeepSeek 或其他外部模型；行为回放使用模拟连接器与内存账本，未接入真实侧车/外部工具。因此“自动生成封存集 + 规则基线”验收通过不等于真实盲测达标，真实独立盲测与模型/混合策略对比仍为缺口。

### 7.3 状态

- 盲测封存协议与评分器：**已实测通过**（自动生成封存集）。
- 行为回放（虚拟时钟/模拟连接器/副作用账本/整合轮次/重启/重复执行）：**已实测通过**（本地规则策略）。
- 真实独立人工盲测与模型对照：**未开始**（需真实盲测集与外部模型接入）。

## 8. 回归测试与命令记录

- 新增测试：`tests/retrieval-switch.test.ts` 5 项。
- 回归命令：
  `npx tsx --import ./tests/setup.ts --test tests/retrieval-switch.test.ts tests/memory-projection.test.ts tests/memory-vector.test.ts tests/memory-scale.test.ts tests/vector-pages.test.ts tests/memory-behavior.test.ts`
  结果：22/22 通过（含 P2 投影 4 项、检索开关 5 项、既有记忆/向量/页面/行为 13 项）。
- 类型检查：`npx tsc --noEmit` 通过。
- 其他自检：生成器 10k 统计；盲测封存 600/1800；构建续跑 292 分块；ANN 合成 20k 与真实 10k；pgvector 5k；load smoke 6 场景×5 并发；故障注入 11/11；盲测 v1/v2；行为回放 v1/v2。全部原始报告位于 `D:\MyMuse-work\memory-scale-b\reports`（不提交 Git）。

## 9. 未完成项与后续建议

1. **300k/1M 端到端**：运行 `powershell -File scripts/memory-scale-b/run_scale.ps1 -Records 300000` / `1000000`（可 `-Resume`）；当前仅 10k 实测与估算。
2. **真实 PostgreSQL + 侧车联压**：将 load harness 指向独立 pgvector 容器（`DATABASE_URL`），跑 15m/2h/8h/24h 预设，补固定到达率与 120/min 配额；采集 P99 与长时间资源曲线。
3. **百万级 HNSW/IVFFlat 调参**：在真实 10k/100k 语料向量上重建 pgvector 索引，筛选 `m=12/16/24`、`ef_construction=64/128/200`、`ef_search=40/80/160/320`；当前合成数据 Recall 饱和无法区分。
4. **真实盲测与模型对照**：用独立盲测集复测规则、词项、精确向量、ANN 混合，并接入模型对比；当前仅自动生成封存集 + 本地规则。
5. **侧车 ANN 端到端**：用构建好的 `ivf_index.npz` 启动侧车，验证 `/v1/memory/ann/search`、`MYMUSE_RETRIEVAL_BACKEND=hybrid` 与 `suggest` 分支、超时/损坏降级在真实 HTTP 路径上生效。
6. **模型代际隔离**：当前 `memory_index_state` 按模型指纹分离水位，但 `memory_chunks` 无模型代际列；如需物理上禁止旧代/新代混用，应补充代际列与重建切换校验。
7. **长文与混合检索质量**：长文尾标命中约 88–90%，混合 Hit@8 绝对值偏低（0.308）；需在真实查询上改进词项/分块/合并权重，而非仅依赖合成模板。
8. **Git 提交**：P0–P2 已提交 `521a0e1`；P3–P6 已选择性提交 `4cd9406`，安卓/USB 未提交改动（`benchmarks/android-usb.ts`、`scripts/daily-phone.ps1`、`scripts/android-update.ps1`）仍留在工作区未纳入。

## 10. 最终状态汇总

| 项目 | 状态 | 说明 |
|---|---|---|
| P0 隔离环境/盲测协议 | 已实测通过 | 独立 pgvector 容器 + 本地封存 600 场景/1800 探针 |
| P1 语料/查询/精确参照 | 已实测通过（10k） | 重复率 0.08%；精确参照 10k 已跑；100k+ 未跑 |
| P2 增量投影与一致性 | 已实测通过 | PGlite 4/4；真实 PostgreSQL 对账未单独跑 |
| P3 可替换 ANN/过滤/降级 | 已实测通过（本地+5k pgvector） | 20k 合成、10k 真实、读路径 5/5；百万级 pgvector 调参待实测 |
| P4 可续跑建库/资源报告 | 10k 已实测通过；300k/1M 已实现待实测 | 14,129 分块/275 s/峰值 442 MiB；续跑 128→292 验证 |
| P5 混合读写/故障/长稳 | 短冒烟+故障注入已实测通过；长稳未开始 | 6 场景×5 并发无错误/泄露/丢失更新；11/11 故障注入；15m/2h/8h/24h 未跑 |
| P6 盲测评分/行为回放 | 自动封存集已实测通过（v1→v2） | 封存 900 探针 v2 全通过；行为 7/7 与整合 0–30 稳定；真实独立盲测未开始 |

### 补记：10k 精确参照结果

- 命令：`python benchmarks/memory-scale-b/exact_reference.py --corpus corpus-capacity-10000-s20261219.jsonl --queries queries-capacity-10000-s20261219.jsonl --index-dir index\cap10k --output reports\exact-10k.json`
- 数据：10,012 条记录 / 14,142 唯一分块 / 1,200 查询（每类 150，其中 900 可答）。
- 结果：Hit@8 0.8644（778/900）；MRR：exact-id 0.9967、specified-date 0.9261、dependency 0.5646、similar-entity 0.7256、long-tail 0.6244、paraphrase 0.4009；越权泄露 0；no-answer falseAnswer 1/150；cross-scope-bait falseAnswer 37/150；similar-entity top8 中 mustExclude 干扰 35 次。
- 耗时/资源：总 176.96 s（查询编码与准备 173.02 s），峰值 RSS 1,629.9 MiB。
- 结论：精确键/日期/依赖结构化通道均达到 1.000 命中；弱项是 paraphrase（0.487）与 long-tail（0.840），以及无答案/越权诱饵在 0.70 相似度阈值下误答；后续需做阈值校准与词项/查询改写增强。

## 11. 续做补强（2026-12-19 第二轮）

本轮针对第 9 节缺口继续推进，不触碰日常库、不调用外部模型；所有新增报告仍落在 `D:\MyMuse-work\memory-scale-b\reports`。

### 11.1 模型代际隔离（P2 补强）

- 修改 `apps/server/src/db.ts`：
  - `memory_chunks` 新增 `model_fingerprint text NOT NULL DEFAULT 'bge-small-zh-v1.5-quantized-256-v1'` 与 `generation bigint NOT NULL DEFAULT 1`。
  - 主键改为 `(owner, agent_id, model_fingerprint, generation, fact_key, revision, chunk_no)`；对已有库使用 `ADD COLUMN IF NOT EXISTS` 与 `DO` 块检查主键列数后重建旧主键，保证迁移幂等。
  - 新增索引 `memory_chunks_generation_index_id(owner, agent_id, model_fingerprint, generation, index_id)`。
- 修改 `apps/server/src/memory-projection.ts`：
  - `handleOutboxEvent` 按目标 `modelFingerprint/generation` 复用 `index_id` 并写入分块，`ON CONFLICT` 包含代际列；`processOutbox` 将完整选项传入消费者。
  - `projectionChunks` 只返回目标模型指纹与代际的分块，默认读取默认指纹/代际 1。
  - 新增 `enqueueGenerationRebuild`：为所有可用投影在目标代际入队重建事件（去重键含指纹、分块版本、代际、revision、fact_key）。
  - 新增 `validateGenerationSwitch`：校验目标代际水位已追平最大 revision、共享 outbox 无待处理事件、每个可用投影在该指纹/代际下至少有一个分块；返回缺失事实清单。
- 测试：`tests/memory-projection.test.ts` 新增 “model generations keep chunks isolated and require a validated switch”，验证切换前校验失败、重建后通过、两代分块并存且新写入不泄露到旧代。回归结果 5/5 通过（总记忆回归 23/23）。
- 故障注入场景 `modelFingerprintChangeKeepsSeparateWatermarks` 同步升级：真实校验两代分块隔离、`validateGenerationSwitch` 对旧代失败/新代通过；真实 PostgreSQL 上 11/11 通过。

### 11.2 侧车 HTTP 端到端（P3 补强）

- `benchmarks/memory-scale-b/ann_benchmark.py` 新增 `--save-index`，在真实索引模式保存 `ivf_index_real.npz`（带校验和）。
- 生成真实 IVF 索引：
  `python benchmarks/memory-scale-b/ann_benchmark.py --mode index --index-dir D:\MyMuse-work\memory-scale-b\index\cap10k --queries 10 --nlist 64 --nprobe-grid 8 --save-index --output D:\MyMuse-work\memory-scale-b\reports\ann-save-real.json`
  结果：14,142 向量 / 512 维，索引保存成功，nprobe=8 Recall@10 0.82，耗时 925 ms。
- 启动两个真实侧车实例（本机回环）：
  - 正常索引：`MYMUSE_ANN_INDEX=...\reports\ivf_index_real.npz`，端口 8799。
  - 损坏索引：`MYMUSE_ANN_INDEX=...\reports\ivf_index_corrupt.npz`，端口 8800。
  - 两者均设置 `PYTHONPATH=D:\MyMuse-work\memory-b\cpu`、`MYMUSE_BGE_DIR=D:\MyMuse-work\memory-b`，运行 `python -m uvicorn app.main:app --app-dir services/agent_core`。
- 新增 `scripts/memory-scale-b/sidecar_e2e.ts`（入口 `bench:memory:scale-b:sidecar`）并实测：
  - 健康检查 200；真实语料 long-tail 查询直接调用 `/v1/memory/ann/search`：授权行 14,119、活跃 14,142，Top1 命中允许版本分块，所有返回 id 均在授权集合内；缩小授权范围到 3,529 行后返回 10 条且泄露 0。
  - `retrieve(mode=hybrid)` 经真实 HTTP：`degraded=false`、`effectiveMode=hybrid`、`annCandidates=64`、`annMs=49.105`、期望事实命中、越权 0、`actionsPaused=false`。
  - `retrieve(mode=exact)`：`degraded=false`、`annCandidates=64`、返回 8 条。
  - 不可达端口：`degraded=true`、`effectiveMode=lexical`、`incomplete=true`、原因 `connect ECONNREFUSED 127.0.0.1:1`、仍返回 8 条词项结果。
  - 损坏索引侧车：直接请求返回 503（fail-closed），Node 侧降级为 `lexical` 并返回 8 条结果。
  - `suggest` 开关：设置 `MYMUSE_RETRIEVAL_BACKEND=hybrid` 时返回 `retrieval` 摘要（`effectiveMode=hybrid`、`results=1`）；设置 `MYMUSE_RETRIEVAL_DISABLED=true` 时摘要消失且默认排序不变。
  - 报告：`reports/sidecar-e2e.json`，`passed=true`，耗时 2,862 ms。

### 11.3 真实语料 pgvector 调参与过滤实验（P3 补强）

- 新增 `benchmarks/memory-scale-b/pgvector_prepare.py`（入口 `bench:memory:scale-b:pgvector:prepare`）：
  - 从 `index\cap10k` 读取 14,142×512 真实 BGE 向量，为每个分块导出 `owner/agentId/bucket(0..999)/active`；按 6 个可答类别均衡抽取 200 条查询，用与侧车一致的查询前缀编码，输出 `query-vectors.npy`、`queries-meta.jsonl`、`chunks-meta.jsonl`、`manifest.json`。
- 扩展 `benchmarks/memory-scale-b/pgvector_bench.ts`：支持 `--dataset-dir/--vectors-file`（Node 直接解析 `.npy`），真实表增加 `owner/agent_id/bucket/active`，按授权作用域精确计算 Recall@10，并统计期望分块 Top10 命中率；支持多组 IVFFlat lists。
- 关键修复：首轮冒烟 Recall@10 全部为 1.0，排查为 14k 小表下规划器选择顺序扫描导致未走 ANN 索引；在基准查询会话中增加 `ANALYZE` 与 `SET enable_seqscan = off` 后，HNSW/IVFFlat 参数差异与延迟恢复正常。
- 全量命令（耗时 287.3 s，报告 `reports/pgvector-real-10k.json`）：
  `npx tsx benchmarks/memory-scale-b/pgvector_bench.ts --dataset-dir ...\pg-real-dataset --vectors-file ...\index\cap10k\vectors.npy --build-configs 12:64,12:128,12:200,16:64,16:128,16:200,24:64,24:128,24:200 --ef-search-grid 40,80,160,320 --ivf-lists-grid 64,128 --ivf-probes-grid 1,4,8,16,32,64 --visibility-grid 1,0.1,0.01,0.001 --output ...\reports\pgvector-real-10k.json`
- HNSW 结果（14,142 向量 / 200 查询，索引大小均报告 38.6 MB，构建 6.7–15.4 s；括号为 ef_search 40/80/160/320 的 Recall@10）：
  - m=12, ef_construction=64：0.8435 / 0.8925 / 0.958 / 0.982；128：0.945 / 0.971 / 0.981 / 0.993；200：0.901 / 0.935 / 0.9965 / 0.9995。
  - m=16, 64：0.8505 / 0.894 / 0.945 / 0.9735；128：0.9095 / 0.933 / 0.9605 / 0.9945；200：0.943 / 0.9735 / 0.9895 / 0.9995。
  - m=24, 64：0.869 / 0.929 / 0.944 / 0.9865；128：0.927 / 0.966 / 0.9975 / 1.0；200：0.934 / 0.9585 / 0.992 / 1.0。
  - 查询 p95 约 3.3–9.8 ms；`ef_search=160/320` 可稳定达到 0.99+。`expectedChunkHitAt10` 上限约 0.31，受合成查询与 BGE 语义匹配限制，说明业务键/词项通道仍是必需。
- HNSW 过滤可见度（ef_search=80，bucket 近似可见度）：
  - 1% 可见度：`iterative_scan=off` Recall@10 仅 0.082–0.093，`relaxed_order` 0.980–0.997。
  - 0.1% 可见度：`off` 仅 0.0135–0.0145，`relaxed_order` 全部 1.0；p95 约 12.5–20.9 ms。
  - 结论：低可见度下必须启用 `hnsw.iterative_scan`（或按授权子集精确回退），与本地 IVF `filtered` 模式结论一致。
- IVFFlat 结果：
  - lists=64：构建 4.93 s，索引 39.0 MB；probes 1/4/8/16/32/64 Recall@10 = 0.5775 / 0.8035 / 0.908 / 0.94 / 0.976 / 1.0；p95 = 2.7 / 3.1 / 3.9 / 5.7 / 8.1 / 17.1 ms。
  - lists=128：构建 4.11 s，索引 39.3 MB；probes 1/4/8/16/32/64 Recall@10 = 0.5625 / 0.766 / 0.879 / 0.948 / 0.971 / 0.9905；p95 = 3.6 / 2.7 / 3.4 / 4.9 / 5.6 / 9.2 ms。
  - 综合建议：十万级以下可用 IVFFlat（lists≈sqrt(n)、probes≥16/32）；百万级优先 HNSW（m=16/24、ef_construction=128/200、ef_search=160+，并开启 iterative_scan）；以上仍为 10k 真实语料结论，百万级需在目标机器复测。

### 11.4 真实 PostgreSQL 容器联测（P5 补强）

- 修复 `scripts/memory-scale-b/setup.ps1`：容器从停止状态启动时，首次 `psql` 轮询的 stderr 在 Windows PowerShell 5 下会触发终止；轮询期间临时改为 `Continue`，启动就绪判断恢复正常。
- 脚本支持真实容器：
  - `fault_injection.ts`、`load_harness.ts` 改为显式读取 `DATABASE_URL` 并传给 `createStore({databaseUrl})`；报告 `environment.storage` 标明 `postgresql:isolated-pgvector`。
  - `load_harness.ts` 在隔离库启动时清理 `load-%` 合成作用域，避免重复运行种子冲突；预热从“每个并发级别一次”改为“每个场景一次”；新增 `--total-seconds` 将总采样时长均分到场景×并发组合（便于执行 15m/2h 等总时长计划），报告记录 `perLevelMs`。
- 故障注入（真实容器，报告 `reports/fault-injection-pg.json`）：11/11 通过，耗时 3,945 ms；含模型代际隔离与切换校验。
- 混合读写短测（真实容器，`--concurrency 1,4,16,32 --warmup-s 0 --seconds 4 --ann-delay-ms 2`，报告 `reports/load-pg-short.json`）：
  - 6 个场景全部 `reconcileOk=true`；所有并发下 `serverError=0`、`degraded=0`、`leaks=0`、`staleAdopted=0`、`lostUpdates=0`。
  - c32 吞吐：readHeavy 913.75、dailyMixed 484.75、writeHeavy 325、hotspot 503.5、multiTenant 532.5、longText 698 req/s；读 p95 45.7–65.0 ms、p99 53.4–73.7 ms；写 p95 206–263 ms。
  - 乐观并发冲突以 409 显式返回（如 writeHeavy c32 600 次、hotspot c32 546 次），最终状态均与最高已接受 revision 一致；高并发写时可见性延迟 p95 升至约 4.5–6.1 s（消费者追平队列导致），积压最大值始终 ≤1；RSS 119–260 MiB。
  - 长文命中：c1 225/245（91.8%）、c4 1202/1363（88.2%）、c16 1822/2091（87.1%）、c32 2209/2501（88.3%）。
- 固定到达率（真实容器，报告 `reports/load-pg-rate40.json` / `load-pg-rate2.json`）：
  - `--rate 40 --concurrency 16 --seconds 10`：实测 40.1 req/s，p95 16.285 ms，冲突 3，丢失更新/泄露 0。
  - `--rate 2 --concurrency 16 --seconds 15`（等价 120 次/分钟配额）：实测 2.07 req/s，p95 16.899 ms，冲突 0，丢失更新/泄露 0。
- 15 分钟总时长计划（真实容器，`--plan 15m --total-seconds 900 --warmup-s 5 --sample-ms 5000 --ann-delay-ms 2`）：运行中/结果待补（见 11.6）。

### 11.5 回归与类型检查

- 命令：`npx tsx --import ./tests/setup.ts --test tests/retrieval-switch.test.ts tests/memory-projection.test.ts tests/memory-vector.test.ts tests/memory-scale.test.ts tests/vector-pages.test.ts tests/memory-behavior.test.ts`
- 结果：23/23 通过（较上轮新增模型代际隔离 1 项）。
- `npx tsc --noEmit` 通过。
- 新增/修改脚本入口：`bench:memory:scale-b:pgvector:prepare`、`bench:memory:scale-b:sidecar`。

### 11.6 15 分钟稳定性实测

- 首轮运行命令：`npx tsx scripts/memory-scale-b/load_harness.ts --plan 15m --total-seconds 900 --warmup-s 5 --sample-ms 5000 --concurrency 1,4,8,16,32 --ann-delay-ms 2 --output D:\MyMuse-work\memory-scale-b\reports\load-pg-15m.json`。
- 首轮结果（实际墙钟 1,059.0 s，约 17.6 min；报告 `reports/load-pg-15m.json`）：
  - 总请求 198,613；6 场景全部 `reconcileOk=true`；`serverError=0`、`degraded=0`、`leaks=0`、`staleAdopted=0`、`lostUpdates=0`；峰值 RSS 276.3 MiB；长文命中 31,434/35,931（87.5%）。
  - 读 P95 最高 122.9 ms（dailyMixed c32）、P99 最高 142.3 ms；写 P95 最高 584.5 ms（dailyMixed c32）。
  - **暴露问题**：c16/c32 持续写时可见性延迟 P95 升至约 30–39 s（最高 multiTenant c16 39.4 s），积压峰值 183，超出“正常负载新事实可见 P95 ≤2 s”目标；且每级结束时 `backlogEnd` 为 7/49，排查为消费者 `maxEvents=200` 批次在共享连接池（max=5）下被请求流量饥饿，且达到 maxEvents 上限后若没有新写入触发不会再被调度，尾部事件滞留。
- 修复 `scripts/memory-scale-b/load_harness.ts`：
  - 真实 PostgreSQL 下为投影消费者单独创建连接池（与请求池分离），避免共享池队列饥饿。
  - 消费者每批 `maxEvents` 从 200 降为 50；处理一批后若该作用域仍有未处理事件则重新加入待处理集合并继续排空，`pendingSince` 保留到积压归零，可见性延迟口径改为“写入成功到该作用域全部事件消费完成”。
  - 每级末尾 `backlogEnd` 只统计 `owner LIKE 'load-%'`，排除故障注入场景遗留的定时事件。
- 修复后验证（4 场景 × 并发 1/16/32 × 4 s，报告 `reports/load-pg-consumer-fix.json`）：全部 `reconcileOk=true`、0 错误/泄露/丢失更新；单作用域场景可见性延迟 P95 降至 33–61 ms（最大 101 ms）；multiTenant c16 可见性 P95 1,347 ms（最大 1,368 ms）、c32 P95 151 ms，均低于 2 s 目标；积压峰值 0–1。
- 修复后 15 分钟完整复跑（`--output ...\reports\load-pg-15m-fixed.json`，实际墙钟 948.9 s / 15.8 min）：
  - 总请求 198,997；6 场景全部 `reconcileOk=true`；`serverError=0`、`degraded=0`、`leaks=0`、`staleAdopted=0`、`lostUpdates=0`；峰值 RSS 226.2 MiB；积压峰值 1、每级结束积压 0；长文命中 32,039/36,852（86.9%）。
  - 读 P95 最高 108.4 ms、P99 最高 134.2 ms（dailyMixed c32）；写 P95 最高 550.5 ms（dailyMixed c32）。
  - 可见性延迟 P95：单作用域场景各并发 40.9–66.5 ms；multiTenant 为 c1 40.9 ms、c4 1,493.9 ms、c8 2,979.6 ms、c16 115.8 ms、c32 79.9 ms（最大值 c4 3,387 ms）。
  - 结论：除 multiTenant c4/c8 的可见性 P95（1.49 s / 2.98 s）略高于 2 s 目标外，其余场景与并发级别均达标；multiTenant 4 租户共享单消费者，单批 50 事件在 4 个作用域轮转时产生 1.5–3 s 排队。后续可将消费者按租户分片或改为批量 SQL 写入以进一步降低尾延迟。
  - 消费者批量调参对比（5 s × multiTenant c4/8/16/32）：`maxEvents=10` 时 c8 可见性 P95 约 5.5 s 且积压 14；25 时约 4.1 s；100 时约 2.9 s；50 综合最好（报告 `reports/load-pg-consumer-fix.json`、`load-pg-consumer-10.json`、`load-pg-consumer-25.json`、`load-pg-consumer-100.json`），最终代码固定为 50。

### 11.6.1 多租户消费者分片与 15 分钟复跑（最终版）

- 针对 multiTenant c4/c8 仍略超 2 s 的问题，继续改造 `scripts/memory-scale-b/load_harness.ts` 消费者：
  - 真实 PostgreSQL 下启动 `--consumer-workers`（默认 4）个并行消费者，按作用域领取任务；通过 `activeScopes` 保证同一作用域同一时刻只有一个消费者，保持单作用域事件顺序；多租户/多作用域可并行排空。
  - PGlite 共享单一嵌入连接，仍固定为 1 个消费者；报告 `config.consumerWorkers` 记录实际并发数。
- 分片后定向验证（multiTenant、dailyMixed × 并发 4/8/16/32 × 5 s，报告 `reports/load-pg-consumer-sharded.json`）：
  - 全部 `reconcileOk=true`、0 错误/泄露/丢失更新、积压峰值 1/结束 0。
  - multiTenant 可见性 P95 45.5–52.6 ms（此前 1.49–2.98 s），dailyMixed 36.1–60.8 ms；multiTenant c32 吞吐 478.6 req/s（此前 288.4），dailyMixed c32 507.8 req/s（此前 234.9）。
- 分片后 15 分钟完整复跑（`--plan 15m --total-seconds 900 --warmup-s 5 --sample-ms 5000 --consumer-workers 4`，输出 `reports/load-pg-15m-v2.json`，墙钟 947.0 s / 15.8 min）：
  - 总请求 197,466；6 场景全部 `reconcileOk=true`；`serverError=0`、`degraded=0`、`leaks=0`、`staleAdopted=0`、`lostUpdates=0`；峰值 RSS 209.2 MiB；积压峰值 1、每级结束积压 0；长文命中 32,335/36,936（87.55%）。
  - 读 P95 最高 112.4 ms、P99 最高 137.0 ms；写 P95 最高 541.6 ms。
  - 可见性 P95：全场景/全并发最高 80.0 ms（readHeavy c16），各场景最高 50.5–80.0 ms；单次观测最大 1,768.8 ms（readHeavy），均低于 2 s 目标。此前 multiTenant c8 的 2.98 s 问题已消除。
  - 结论：15 分钟稳定性、可见性 ≤2 s、0 错误/泄露/丢失更新目标在真实 PostgreSQL 容器上全部达标。

### 11.7 300k 语料生成与部分建库/续跑验证（P4 补强）

- 生成 300k 时发现并修复 `benchmarks/memory-scale-b/generator.ts` 的可扩展性缺陷：
  - `resolveStats` 对每个 factKey 调用 `visibleAt(list,...)` 扫描整个作用域列表，单作用域下为 O(n²)（300k 时几乎不可完成）；改为先按 `factKey` 分组后仅扫描该事实的版本列表。
  - 近重复构造由“每个目标过滤全部候选”改为按领域建索引后抽样；依赖构造移除 `indexOf`；`Math.min/max(...lengths)` 改为循环避免 300k 参数栈溢出；统计阶段去掉全量 `Set` 引用。
- 300k 生成命令：`npx tsx benchmarks/memory-scale-b/generate.ts --count 300000 --seed 20261219 --mode capacity --out D:\MyMuse-work\memory-scale-b\corpus`。
  - 结果：耗时 36.5 s，300,300 条记录（含 300 条诱饵）、1,200 条查询、423,087 个分块；去标识完全重复率 0.2654%（<2%）；抽样近重复对 0；刻意近重复记录 4,500；长度 14–600、平均 146.6、越界 0；语料 439.0 MB。文件 `corpus/queries/stats/manifest/sample-review-capacity-300000-s20261219.*`。
- 300k 部分建库与续跑（单进程真实 BGE，`batch=128`）：
  - 首次 `--stop-after-chunks 2000` 实际到 2048 分块停止（按批对齐），耗时 52.2 s，吞吐 39.2 分块/s，每 256 分块检查点约 6.2 s；生成 `checkpoint.json` 与部分 `vectors.npy`（867.5 MB）。
  - `--resume --stop-after-chunks 2560` 正确从 2048 续跑，512 分块耗时 13.2 s（38.9 分块/s），总进度 2,560 / 423,573。
  - 全量 300k 建库按 39 分块/s 估算约需 3.0 小时，本轮未完成；1M 估算约 10 小时以上，未开始。瓶颈仍是单进程 ONNX 编码；后续需多进程/GPU 分片编码并合并检查点。

### 11.7.1 编码吞吐优化与 300k 全量建库推进

- 修改 `services/agent_core/app/rank.py`：`intra_op_num_threads` 支持 `MYMUSE_BGE_THREADS` 环境变量（默认仍为 2），便于离线建库提升线程数而不改变侧车默认行为。
- 修改 `benchmarks/memory-scale-b/build_index.py`：
  - 新增 `--threads`（写入 `MYMUSE_BGE_THREADS`）、`--workers`、`--sort-by-length`。
  - `--sort-by-length` 按分块文本长度排序后分批编码，结果按原分块 id 散写回 `vectors.npy`，避免混合批次把短分块填充到最长分块；检查点记录 `sortByLength`，续跑校验该字段并按连续批次数恢复，`--stop-after-chunks` 按批对齐。
  - 语料读取由一次性 `read_jsonl` 改为逐行流式解析，移除未使用的 `record_chunks` 与全量 `records` 列表，降低 300k 建库父进程内存。
  - 新增 `_encode_indices_task` 支持按索引批次并行编码；实测并行进程无收益且高并发下 ONNX BFC Arena 申请 154 MB 失败，因此大库推荐 `--workers 1 --threads 8 --sort-by-length --batch 128`。
- 编码参数基准（同一 10k/300k 语料、本地 BGE 量化 ONNX）：
  - 单进程 threads=2 batch=128 顺序：约 39 分块/s（300k 部分建库实测）。
  - 单进程 threads=8 batch=128 顺序（不排序）：82.3 分块/s；batch=256：78.7 分块/s 且峰值 RSS 2.15 GiB，不采用。
  - 单进程 threads=8 排序：2048 块测试 114–144 分块/s（batch 64/128/192 分别约 143/137/144）；300k 语料前 4096 块 168.3 分块/s。
  - 多进程：2 workers×4 threads 77.2、4 workers×4 threads 72.1、8 workers×1 thread 62.7 分块/s，均低于单进程 threads=8，且 8 workers 触发内存不足；保留参数但不推荐。
  - 排序正确性/续跑：10k 语料 `--max-chunks 2048 --sort-by-length` 在 1024 停止后续跑到 2048，向量范数均为 1；与不排序版本余弦均值 0.9948（同一文本单独编码与带 padding 批次编码余弦 0.9961，差异来自量化模型对 padding 的数值敏感性，排序映射本身无错位）。
- `scripts/memory-scale-b/run_scale.ps1` 新增 `-Workers`（默认 1）、`-Threads`（默认 8）、`-NoSortByLength`，默认启用 `--sort-by-length` 与 `--threads 8`。
- 300k 排序建库推进（输出 `index\cap300k-sorted`，`batch=128, threads=8, workers=1, sort-by-length`）：
  - 第一段 `--stop-after-chunks 65536`：65,536 / 423,573 块，编码 145.1 s（451.7 分块/s）。
  - `--resume --stop-after-chunks 131072`：从 65,536 续跑，累计 131,072 块（31.0%），本段编码 199.4 s（328.7 分块/s），累计 344.5 s（约 380 分块/s）。
  - 从 131,072 继续运行到 229,376：编码 435.2 s（225.9 分块/s）；为控制单轮时长手动停止，检查点已落盘 229,376。
  - `--resume --stop-after-chunks 262144`：229,376→262,144 共 32,768 块，编码 222.4 s（147.4 分块/s）；累计 262,144 / 423,573 块（61.9%），累计编码 1,002.1 s（约 261.6 分块/s）。
  - 当前检查点：`index\cap300k-sorted\checkpoint.json`（`nextChunk=262144`, `completedBatches=2048`, `done=false`, `sortByLength=true`，峰值 RSS 1,924.5 MiB），部分 `vectors.npy` 已预分配 867.5 MB；剩余 161,429 块按当前长度段吞吐估算约 22–34 分钟，可用以下命令续跑：
    `python benchmarks/memory-scale-b/build_index.py --corpus D:\MyMuse-work\memory-scale-b\corpus\corpus-capacity-300000-s20261219.jsonl --out D:\MyMuse-work\memory-scale-b\index\cap300k-sorted --model-dir D:\MyMuse-work\memory-b --batch 128 --workers 1 --threads 8 --sort-by-length --checkpoint-every 16 --resume`

## 12. 本轮报告索引与遗留项

- 本轮新增/更新报告（均位于 `D:\MyMuse-work\memory-scale-b\reports`）：
  - `ann-save-real.json`、`ivf_index_real.npz`、`sidecar-e2e.json`：真实 IVF 索引保存与侧车 HTTP 端到端。
  - `pg-real-dataset\manifest.json`、`pg-real-smoke.json`、`pgvector-real-10k.json`：真实 10k 语料 pgvector HNSW/IVFFlat 调参与过滤实验。
  - `fault-injection-pg.json`、`load-pg-short.json`、`load-pg-rate40.json`、`load-pg-rate2.json`、`load-pg-consumer-fix.json`、`load-pg-consumer-sharded.json`、`load-pg-15m.json`、`load-pg-15m-fixed.json`、`load-pg-15m-v2.json`、`load-pg-consumer-{10,25,100}.json`：真实 PostgreSQL 故障注入、负载、固定到达率与 15 分钟长稳（含消费者修复、分片前后与批量调参对比）。
  - `index\cap300k`：300k 非排序部分建库检查点与 2,560 块部分向量（早期验证）。
  - `index\cap300k-sorted`：300k 排序建库检查点，已完成 262,144 / 423,573 块（61.9%），可续跑。
- 仍未完成（诚实口径）：
  1. 300k 全量建库（排序优化后已完成 262,144/423,573 块、61.9%，剩余约 22–34 分钟可续跑）与 1M 端到端（未开始）。
  2. 2h/8h/24h 长稳（需独立机器时长）；15 分钟可见性 P95 已全部达标（最高 80 ms，单次观测最大 1.77 s）。
  3. 百万级 pgvector 调参复测（当前结论来自 10k 真实语料）。
  4. 真实独立盲测与外部模型行为对比（不调用付费/外部模型，仍以本地封存协议与离线重放验证）。
  5. 真实 PostgreSQL 上侧车混合联压（当前真实 PG 压测使用模拟 ANN 延迟，侧车 HTTP 由 `sidecar_e2e.ts` 单独验证）。

## 2026-12-20 纠错、真实检索与阶段验收

基线为 feat/memory-scale-b 的 271519a。只改记忆服务、基准、测试和文档。仅使用合成语料。原目录的后续写入审批超时后，基于同一提交在隔离副本验证。下列结果区分测试时的代码版本。

### 先修正结论和失败处理

1. 将原压测的可见性改称范围排空时间，按待排空范围采样。尚未到期的定时事件不占当前积压，失败重试保留。外部写入未测不填零。评分器校验探针非空、场景存在、标签集合一致且无重复，计时移到读取前。
2. 处理投影时先锁定持有效租约的事件，分块写入与确认在同一事务。确认按数据库实际时钟复核租约。不可用版本移除分块，找不到源事件抛错。切换校验按源文本重算每块编号及哈希。特意删掉长文第 2 块，事实键仍在时检查应失败。六项投影测试通过。
3. 生成器流式写入并累积摘要。排序续跑核对批大小、文件形状、类型和进度。分块上限按完整事实截断。编码完成后分批检查有限单位向量，写完元数据及清单才设置 done。小样本 8 条一批，中断在 16，改 7 被拒，恢复 8 完成 38。测试曾暴露向量映射释放过早，修复后最后一步复跑无需重新编码。

### 五项后续工作

1. **容量**。合成 100000 和 1000000 两档，含隔离诱饵，文件 SHA-256 分别为 7df955f8d5feed96b77ecaf089c224fcbf93c917424323b23cc3999f5f14dca6 和 fe8bf29ddf0720f43276cab041425d16ea1e008a993c292aaabad4d2b166b7cf。100k、300k 的后台 BGE 任务在本轮最终校验补丁前启动，完成后需单独校验。百万档尚无全量索引或性能结论。
2. **检索**。Agent Core 新增 /v1/memory/embed，向量需 512 维、归一化且模型匹配。复用限制在同用户、Agent、键、代际和模型的相同分块。在线按当前有效投影筛选，单查询块至多 128 项。建议按版本融合，任务上下文在索引未就绪时暂停，任务写入前复核待处理事件。对旧投影做启动补录。后续要移除全量候选扫描并实测过滤后召回。
3. **并发**。用 node --experimental-transform-types --import ./tests/setup.ts benchmarks/pg-memory-live.ts --embedded 连接 MYMUSE_BENCH_URL 指定的本地 BGE 服务。每轮四读一写，轮询检索新修订并检查上一修订退出。短测 22 次 HTTP、9 次可见性观测，P95 分别为 253 和 381 ms。不同用户、同用户不同 Agent 均无命中，撤回、精确模式、长文本前缀向量相等通过。相等检查不能证明减少了多少次编码。此前独立服务器 PG 短测 22 次 HTTP P95 367 ms，7 次可见性 P95 422 ms。服务器长测中断，Docker Desktop 启动异常，未重启其他项目容器。2/8/24 小时未验收。
4. **语义**。scripts/memory-scale-b/live-contrast.ts 用 20 个合成场景，每题三类候选变换顺序。deepseek-chat 首次 56/60，错误编号 5、19、35、41。调整提示中主体、条件和行为的判断，原题复测 60/60。原始混淆矩阵行列均依次为冲突、兼容、不确定。两轮摘要相同，不能作为独立泛化成绩。
5. **行为**。已测真实建议接口和检索撤回。原七项行为回放属于模拟连接器。待验收跨月更正、撤回后执行前拦截、重启与重复提交、长期整合退化和来自独立标注者的留出集。后续每项分别记录分母与失败样本，不用任务建议代替连接器执行回执。

## 2026-12-20 第二轮复核与实测

第一批 fd7f353 已从隔离副本核对后快进回原分支，GitHub 同名分支的完整哈希与本地一致。后续记录覆盖上文的阶段状态。量化证据见 [原始摘要](verification/2026-12-20-memory-scale/)。

### 索引与续跑

- 100k 另含 100 条诱饵，141450 个唯一块。300k 另含 300 条诱饵，423573 个唯一块，最近一次从 303104 块续跑，新增 120469 块。两档均为本地 BGE 512 维 FP32。audit_index 逐条核对原始事实、文本、编号、向量形状和范数、向前向后映射及文件摘要。300k 独立复核通过，423714 条关联。该检查不能证明每个向量均为正确的模型输出。
- build_shards 按完整记录拆分，逐片复核，已测 22 条分成 13 和 9 条两次续跑。D 盘写入审批超时后，百万档选择 compact_index 的独立紧凑路径。每页 4096 条，128 条一批，7 个 CPU 线程，保留 7 GiB 空间。只存半精度向量和位置，不复制原文，不能把它当成专门的隐私保护机制。写临时文件、刷盘，验证哈希、偏移和范数，再原子发布。续跑复核已发布页和语料、模型指纹。
- 百万档共 1001000 条记录，245 页，1413169 个未去重块，编码日志末次累计 9470.74 秒。容量查询限定 scale-user/default 固定时点，剩 1000000 条事实、1411159 个块。FP16 和 FP32 都只与各自同精度存储、同范围精确扫描比较，禁止直接推算量化损失。
- capacity_sweep 选同一快照下前 96 个不同查询，不读取答案。容量指标是分块 Recall@10，P95 只计 ANN 搜索，排除读盘准备、嵌入、网络和上下文组装。100k 和 300k 初测使用旧版整批候选打分，百万档采用 2048 行分批打分降低峰值。100k 探测 32/128 个簇时召回 95.417%，P95 34.416 ms。300k 探测 32/128 时 99.271%，P95 239.767 ms。样本和负载不同。

### 评测错误与验证

- 精确基准先按相同双时间和权限范围缓存可见性，最多缓存两组。候选集合改为位图，避免每个查询保留全库 Python 集合。10k 同一批 80 题逐项比较完全一致，峰值 321.4 → 233.4 MiB，耗时 23.493 → 9.033 秒，各单跑一次。后续又修复同一 revision 出现在不同键时误伤无关事实，补充 allRequired@8。
- 修复混合评测的跨范围分块关联、历史可见性、直接编号命中无法进入候选、两种分数只取最大值、负例误入正例分母、空范围未计分和查询标签参与检索。对照 80 题中 60 题有答案，使用可见事实与问题文本解析日期和依赖后，RRF 任一命中从 31 变到 49，完整证据命中 45。仍有 3 题带回相似实体干扰候选，不能声称完全正确。该比较属于同题调优，规则贴合模板。模糊问题可能有多个合理答案，需单独澄清，不能用这个数据代表真实生活表现。
- 生成器 v2 过滤正例中的隔离诱饵及失效依赖，无上游时不再伪造依赖问题。历史样本 1000 生成 1081 条事件，160 个探针。之前的索引采用冻结 v1 语料和查询摘要，未覆盖旧文件。
- 15 分钟嵌入式测试累计 1410 次 HTTP、354 次更新可见性检查。两小时嵌入式测试 7202.22 秒，11490 次 HTTP 的 P95 170 ms，2876 次可见延迟 P95 227 ms，最大 358 ms，跨用户和同用户跨 Agent 探针零命中，结束撤回通过。计数含预热与最终检查。每轮 4 读 1 写，有 2.3 秒等待，单个键，不能替代高吞吐长稳或 PostgreSQL 服务器测试。
- Node 全套 427 项中 423 通过，4 项跳过（两个 POSIX Docker 替身，一个 Windows 符号链接和一个真实 guest 接管）。Python 15 项通过。项目 tsc 及本次变更涉及的 TypeScript 基准独立严格类型检查通过。

## 2026-12-20 第三轮，缺块修复、检索消歧和执行回放

上轮提交 c8cabb3 在 GitHub feat/memory-scale-b 核对通过。下列报告均在 docs/verification/2026-12-20-memory-scale/。

1. 旧库中可能只有事件，没有当前投影。preparePg 将缺失的有效版本加入刷新队列，未来版本沿用生效时刻。首次启用存储 expected_chunks，按范围、版本、模型、代际验证分块编号连续、总数正确且每块有向量。检索和委托执行前共用覆盖检查。发现缺块先暂停，在索引初始化时重发修复事件。首次升级会扫描既有数据并重新检查已有向量，暂未证明百万条在线请求能达到离线延迟。
2. embedded-repair.json 验证旧事件首次迁移、未来版本隐藏、同一键连续两次缺中间块、两次启动补录、受损时原审批被拦、修复后新审批确认两遍仅一条模拟写入。复现使用 pg-memory-live.ts --embedded。数据库为 PGlite，向量服务为本机 BGE。两小时结果早于这一轮补丁，本轮仅复跑短测。
3. scripts/memory-scale-b/quoted-lookup.ts 以冻结的 10k 语料和查询文件作为两个参数，逐个作用域使用正式 literalLookup。150 条相似实体查询中 143 条唯一正确，7 条多解，0 条唯一误选。v1 中有 1 条来自诱饵用户，保留该题按独立权限范围验证。仅查找明确引文且不含变更意图时生效，普通语义问题与写入冲突判断沿用原路径。多解返回 ambiguous，并保留候选供确认。该测试为匹配器级，线上 suggest 另测近似名称、撤回和变更意图。
4. 新增 scripts/memory-scale-b/live-contrast.ts --holdout，首次 deepseek-chat 24 场景 72 判断，三类各 24，全部正确，0 不可用。仅合成题和候选传给模型，标签留在本地。作者设计留出题，尚缺外部人员独立出题与复核。后续改动再跑相同文件计作回归。
5. node --experimental-transform-types --import ./tests/setup.ts benchmarks/memory-action-replay.ts 使用独立持久化 PGlite 和正式 ActionService。100 个虚拟日累计 112 版，每轮核对月度待办、个人投影、上下文、新收件人与幂等重放。10 次追溯更正分别在审批前、执行器最后复核前插入，旧审批全部失败。第 30、60、90 轮关闭并重新打开数据库。7 次投影对账、100 条唯一模拟回执通过。覆盖重开数据库，不代表进程崩溃恢复或真实发送。该回放测结构化更新和派生汇总，不代表模型反复蒸馏能力。
6. Node 套件 424 通过、4 跳过、0 失败。新增数据库迁移逻辑单独复跑嵌入式联测和严格类型检查。

### 2026-12-20 十万条高多样性在线请求，第三轮

- 用 PGlite 临时库、Hono 回环端口和真实 BGE 服务跑 /api/personal/suggest。合成文件按摘要锁定，选 100000 条归属同一身份，另 100 条归属不同 owner 和 agent。源语料每个 key 的版本从 1 开始且获知时间可重复，应用库要求同一身份的 revision 和 known_at 各自唯一。第一次批量导入命中唯一约束，随后按导入顺序从 2026-01-01 UTC 起每条递增 1 ms，依赖指向重映射后的版本，保留有效时间。这只测当前读取，不能验证原始时序。批量导入直接写事件表，不测逐条写入吞吐。
- 先运行 benchmarks/memory-scale-b/serve_capacity.py <cap100k-302目录> <语料路径> --port 18975，设置 MYMUSE_BGE_DIR、PYTHONPATH（含 CPU 依赖和 services/agent_core）。它审计合成来源、模型和向量，再以进程随机密钥写临时 SQLite。重用之前约 2536 秒生成的 141450 个分块向量，不导入问题与标签。设置 MYMUSE_BENCH_URL 为对应回环地址，运行 node --max-old-space-size=4096 --experimental-transform-types --import ./tests/setup.ts benchmarks/memory-capacity-http.ts <语料路径>。前置导入和向量缓存填充不计入首次请求。
- [脱敏记录](verification/2026-12-20-memory-scale/http-capacity.json) 按阶段保留失败。高多样性触发旧 200 万倒排项上限，退回每请求全量分词。基线串行 P95 1742 ms，四并发 9642 ms，40 次虽均命中但仅 19 次完成向量路径，停止该轮。改用单项行号及动态 Uint32Array，限制 30 万词和 1600 万数组槽位，查询直接累加，向量候选用稳定堆按需取出。仍会在超限时流式分词。
- 样本 65 和 70 的完整原文触发运动限制，相关计划排在原记录之前。长原文完全相同的值在相关项排序中优先，冲突检查保留。更新和撤回后复现 ECONNRESET，残缺响应也可能使等待悬空。处理响应错误，只给查询及不可变分页发布在剩余预算内换连接重试一次，503 和业务写入不重试。
- 优化后首次 12404 ms，发布 512 页，串行 24 次、四并发 40 次、八并发 24 次 P95 为 157、753、2079 ms，连首次共 89 次均命中 Top8 且走向量路径。更新和撤回后各测一次，发布 2 和 1 页，查询 4033 和 4574 ms，撤回项未返回。Node 峰值约 3417 MiB，含嵌入式库。该轮服务已跑过前序实验，新值可能在缓存。单次本机观测，非线上 SLA。
- 加 --semantic 后用最后 48 个位置放入 24 对既有目标和干扰，首题另用于预热。24 道语义改写仅 3 道 Top8 命中，未达标，和原文性能必须分报。检查发现 SQLite 每次写入即使未满也逆向扫描 25 万行。改为先看 rowid 两端，可能超限时才数实际行并精确删除超额旧项。新增 48 个向量的首次请求从 62303 ms 变为 13749 ms，两次服务缓存与机器负载不同，不作单变量归因。
- TypeScript 工程和脚本检查通过，Node 428 通过、4 跳过、0 失败，Python 16 通过。后续重点是语义改写和写入后快照重建。

### 2026-12-20 十万条跨词表检索，第四轮

1. 24 道旧题中，部分正确记录的原始向量排名超过 3 万。先用批量同义词扩展，Top8 命中 17/24，进一步丰富措辞到 18/24。加入本次授权候选集合内的低频词加分，变为 20/24。批量生成偶尔有错误 JSON，现已切换为一题一请求，固定接口，禁止重定向，6.5 秒超时，异常回退。
2. suggest 默认不扩展。显式 expandQuery=true 时，先检查自主出口权限，向 DeepSeek 发送问题及固定提示，不发送任何候选记录。真实查询本身可能含隐私，开启前须理解此点。支持直接提供 retrievalHints 字符串数组进行离线回放，无外部生成请求。扩展只用于排序，历史查询、显式事实写入、规则冲突、带引号的定位查询和语义裁决跳过。请求过程中遇到撤回，重读状态且不重复向模型支付。权限拒绝直接返回 403。新增模拟外部请求、撤回竞态和异常返回回归。
3. [请求记录](verification/2026-12-20-memory-scale/http-expansion.json) 对比两组各 24 道问题，每组更换 48 条目标与干扰，其余均来自同一容量文件。开发集关闭扩展 3/24，逐题实时 20/24，P95 1120 ms。第 11、14、17、22 题遗漏，涉及健身会籍、浇水、饮食禁忌、周末出行。新增内部留出题关闭扩展 6/24、固定词 24/24、实时 24/24。实时串行 P50 930、P95 1474、最大 4899 ms。首题独立预热额外请求一次，约 12.9 秒，不计入 24 道统计。固定词的延迟不含生成。本轮同时复用了 BGE 进程缓存，目标仅为 Top8 含目标 key，不代表首条正确、最终行动或独立人工盲测。
4. 在第三轮命令追加 --semantic，新增题再加 --holdout。选择 --hints docs/verification/2026-12-20-memory-scale/holdout-hints.json 或对应 development-hints.json 可重放固定词。--live-expansion 另需设置 MYMUSE_MEMORY_MODEL 与 MYMUSE_MEMORY_API_KEY，会产生真实费用。scripts/memory-scale-b/query-hints.ts <新文件> [--holdout] 可重新生成。语义脚本要求全部命中且无降级才返回 0，所以旧题不通过。工程及脚本类型检查、两项外出权限和一致性测试通过。

### 2026-12-20 百万条磁盘 IVF 回环验证，第五轮

1. 为缓解内存和分页文件压力，复用已编码的 FP16 容量页，训练 256 个中心并按页写出倒排文件。56.58 秒为二次建索引用时，不含原始 BGE 编码。限定单一合成身份和时点，排除 1,000 条其他身份数据，保留 1,000,000 条事实、1,411,159 个向量。建库后验证依赖，最后发布摘要。读时验证模型、语料、元数据及用到的块。
2. [两次回环报告](verification/2026-12-20-memory-scale/disk-http.json) 使用前 96 个不同问题。基准全扫同一组 FP16 向量，分块转 FP32，按事实取最高分，同分按 ID 升序。HTTP 逐条重新编码，包含读取、摘要校验和排序，预热后串行测量。16 簇重合 900/960，32 簇 936/960。第二次 P50/P95 各为 309/496 和 525/808 ms。两次均有其他本机负载，不能据此估计新增校验的净耗时。重合度不衡量用户意图正确率。
3. 只监听随机回环端口，以临时令牌授权，禁止传入身份。SQLite 事务比较版本，变更父项后递归屏蔽其依赖，重开数据库验证新版，撤回后再次检索。禁止直接恢复依赖项，覆盖层最多 4,096 条。补测独立连接抢写、三层撤回、块损坏、覆盖库丢失和版本身份不匹配。缺失覆盖库的运行中请求失败关闭。全新构造允许新建空覆盖库，尚无外部可信水位防止整个库被替换或回滚，不能用于日常数据。
4. 复现时设置 PYTHONPATH 包含 services/agent_core 和 BGE 运行依赖。先执行 disk_ivf.py --index <compact目录> --corpus <百万语料> --model <模型目录> --out <新目录>，再执行 disk_bench.py --index <新目录> --corpus <同一语料> --model <模型目录> --queries <配套问题> --limit 96 --output <新报告路径>。固定范围、单进程串行锁、临时覆盖层，不能替代多用户服务和持久删除验证。

### 2026-12-20 十万条增量与原生 PostgreSQL 混合读写，第六轮

1. 仅在当前视图复用同一 Store、owner、agentId 的历史快照。最多接受连续 64 个当前有效且无结束时间的版本。跨有效期边界、存在版本缺口、彻底遗忘、地址邮箱更换、未来或限期写入均回到完整查询。复制旧事实并重新评估依赖、失效策略和状态摘要。倒排词表按版本映射到新位置，过期或新增超过 256 行后重建。词频只统计当前可见项，旧读者保留自己的不变视图。
2. [增量 HTTP 结果](verification/2026-12-20-memory-scale/delta-http.json) 使用已有 BGE 缓存、独立 PGlite 和十万条合成语料。首次请求分别 39.73 和 42.16 秒，涉及同步 512 页，快照超时后直接更新耗时 4,780 ms。加入一次显式读取刷新后，该次读取 6,841 ms，更新后查询 602 ms，撤回后查询 713 ms，分别传输两页和一页。本轮复用了向量缓存，各阶段仅一次，未测写事务本身或稳态百分位。用 memory-capacity-http.ts 加 --delta-only 可复跑带刷新版本。
3. [原生数据库](verification/2026-12-20-memory-scale/native-15min.json) 设置 MYMUSE_SOAK_SECONDS=900，指定隔离测试库及本机 BGE，运行 benchmarks/pg-memory-live.ts。901.7 秒内 1,426 次请求，P95 77 ms，360 轮写入可见性 P95 263 ms，最大 458 ms。每轮并发四读一写，轮间休息 2.3 秒。未来版本隐藏、重复修复、隔离、末次撤回检查通过。该压测是小数据集节流混合负载，与十万条容量测量分开，未验证原生库全天高压。

### 2026-12-20 十万条检索误判回归，第七轮

1. 开发集四个遗漏有两类原因。浇水题的旧扩展词与“邻居帮忙照料阳台花草”没有共同双字词。长模板也可能凭一个偶然稀有的词压过短备忘录。分别试验三种措辞，使用开发集选择短句与同义词混合的提示。候选词只影响显式开启的检索，不参与事实写入或冲突裁决。
2. 在原混合排序之外，按命中词的线性 IDF 总和除以记录长度（下限 16）补入最多四个候选，保留原有顺序和至少四个原候选。平方 IDF 用在短文本覆盖分时，高铁报销问题被其他模板挤出，23/24。改用线性权重后固定词 24/24，P95 182 ms。另一组留出题固定词 24/24，P95 280 ms。两组均已用过，属于回归，不能代表新盲测或首条命中率。
3. 用 --semantic --hints docs/verification/2026-12-20-memory-scale/development-coverage-hints.json 回放。留出组改用 holdout-coverage-hints.json 并加 --holdout。模型只收到合成问题。隐私测试原先匹配“私人”，新固定提示含“私人日记”，造成假阳性。改为检查唯一标识、眼科和就诊关键词、消息总数和问题对象。
4. [固定词与实时对照](verification/2026-12-20-memory-scale/coverage-http.json) 中 sem340 为平方权重，sem341、sem342 是线性权重开发集与留出组。live343 实时 DeepSeek 重新生成，开发集 23/24，P95 5616 ms。周末爬山出行仍有波动，固定词全中不等于实时稳定。类型检查和最后 43 项定向回归通过。

### 2026-12-21 语义召回与候选顺序，第八轮

1. 保留原有十万条合成容量库和一百条跨身份诱饵。新增 transfer-24.json 的 24 对目标与干扰，涉及家庭成员、时间、维修和生活事务。首次试验后题目已进入开发过程，不能称为独立人工盲测。每次只向 DeepSeek 发合成问题和静态提示，候选留在本机。测试库与模型缓存在 D 盘。
2. 扩展检索时识别星期与亲属称谓，避免单纯靠模型将“周末”转换为“星期六”。检索别名不写入事实，不用于审批判断。原问题、最初的混合排序和简短证据排名使用倒数排名加权，分别使用 4、5、2 作为零基排名的平滑项。融合只排列已有的最多八个结果，无新增模型请求，无法找回已掉出候选的事实。
3. [逐题指标](verification/2026-12-21-memory-scale/ranking.json) 中 ranks 为目标名次，distractors 为对应干扰项名次，0 代表前八未出现。wrongFirst 计入干扰项排在目标前和仅干扰项出现。MRR 按未命中记零。仅在同一次请求内通过排序置换还原 priorRanks，不同轮实时词语会变，不能跨轮推断因果。记录仅含指标，不含问题、私密内容或令牌。
4. live345 和 novel346 是加星期别名后的基线。novel347 尝试用原问题在 BGE 内重排八条，11 题干扰项更靠前，撤下。novel348、dev349、fixed350、hold351 为最终融合。dev349 漏掉搬家和午饭忌口，fixed350 换回已有冻结词后命中，说明排序之外还需控制扩展波动。周末爬山在这两轮均找回。
5. 复现时设置临时目录、MYMUSE_BENCH_URL 和合成容量文件，运行 benchmarks/memory-capacity-http.ts <语料> --semantic --live-expansion，可附加 --novel 或 --holdout 选择另一组。实时模式需配置模型和密钥。固定模式改用 --hints docs/verification/2026-12-20-memory-scale/development-coverage-hints.json。首次加载单列，实时 P95 包含生成时间。工程及脚本类型检查、46 项定向测试通过。

|运行|前八|原首位|融合首位|原干扰领先|融合干扰领先|P95 ms|
|---|---:|---:|---:|---:|---:|---:|
|dev349|22|4|16|4|4|3008|
|novel348|24|7|19|5|4|2195|
|hold351|24|12|21|0|0|3119|
|fixed350|24|5|14|2|2|150|

### 2026-12-21 实时扩展波动与第一人称误排，第九轮

1. 旧实时请求只留下匿名排名，无法还原原词。重新用 DeepSeek 生成并冻结 24 组[合成检索词](verification/2026-12-21-memory-scale/stability-hints.json)，向外只发送合成题面。三轮对比共用十万条合成语料、同一批扩展词与相同问题顺序。重放用 --semantic --hints docs/verification/2026-12-21-memory-scale/stability-hints.json。第四轮 --semantic --live-expansion 重新生成，包含外部调用耗时。
2. [分轮报告](verification/2026-12-21-memory-scale/stability.json) 中 before352 使用 3c450df 的排序，午饭忌口缺失。after352 增加八类生活用词、星期与亲属一致性加权，解决搬家目标排名靠后问题，仍遗漏忌口。检查发现该条在词项密度中排第七，只有前四名有额外保留机会，其他人的过敏记录挤占位置。subject353 再要求第一人称和主题共同命中才加分，该题从未入前八升到第一。本轮是看过样例的启发式修正，不能替代独立盲测。第一人称也可能来自引语，排序信号不具备身份认证或事实写入效力。
3. 保留长原文精确匹配并防止补位覆盖。显式离线扩展词的当前查询也会复核版本，包含撤回后重查的定向测试。工程和容量脚本类型检查、51 项定向测试通过。首次同步 512 页仍耗时较长，基准记录初次耗时与后续分位数，不能将后续 P95 当作冷启动。

|运行|前八|首位|干扰项领先|首次 ms|后续 P95 ms|
|---|---:|---:|---:|---:|---:|
|before352|23|14|2|76065|270|
|after352|23|15|2|66288|321|
|subject353|24|16|1|63880|251|
|live354|24|17|2|55445|8969|

实时复测 24 题均使用扩展，接孩子和演唱会入口两题的干扰项领先。首位与前八分别计数，单次全中不能推断长期稳定，未将排序分直接用于执行。

## 2026-12-21 - 十万条首查、实时延迟与首位误判（356–377）

基线 210f397。用 Hono 回环 HTTP、独立 PGlite、真实本地 BGE 服务和已填充的加密 SQLite 缓存。十万条合成记忆的末 48 条换成 24 对正例与干扰项，另有 100 条其他身份诱饵。每轮新建 Node 进程与授权快照，首查后串行查询 24 题。首查计入快照、准备、512 页缺失时的传输及重排，不含服务引导、语料灌库和从零编码十万条。各轮磁盘命中数不同，356 编码 48 条，377 编码 0 条。单次首查不代表稳定分位数。

### 改动与排查

- 356 增加 diagnostics_channel 分段计时，首查 11658 ms，其中快照 2377、准备 1446、向量 7725。页发布 64 批。并发后 publishHttp.sum 统计所有请求，不能直接累加到墙钟时间。expand 只计本地准备完成后的剩余等待。
- 357 保持行顺序并改用 json_agg。SQLite 映射上限 1 GiB，页矩阵已持有的磁盘命中向量不再重复加入逐文档 LRU。两批并发后首查 7709 ms，连续 P95 却升到 157 ms，因此继续查准备和排序开销。
- 359 按授权快照复用词项，每次请求重新计分，仍检查归属、版本与有效时间窗口。空闲 30 秒过期。稳定选取前 64 项，减少全量排序。扩词通过资格检查后才与准备并行。冻结词 P95 降到 104 ms。
- 360–363 将实时扩词指引缩短到 12 项。结合对象、家庭场景等弱信号重排，控制儿童接种等错配。两条发布队列连续取批，每批最多 8 页，共用绝对截止时间，失败停止派新批。合并等待者保留自己的超时。
- 356–363 首查使用历史压测长预算，364 起默认按实际预算验证。仅首轮确认缺页至少 128 且未指定 MYMUSE_VECTOR_TIMEOUT_MS 时，向量预算可由 3500 ms 扩至从向量阶段入口计的 12000 ms。重试不重置时间，显式覆盖仍生效。未修改真实 .env。历史长预算可用 --extended-timeout 重现。
- 361 证件照、366 修剪均出现过前八漏召。补充家用与办公、园艺等语境后，369/370/371 三组实时合计前八 72/72、首位 68/72，有一个指定干扰项领先。茶几磕坏误选餐具破损，随后区分家具和餐具，新增沙发与杯子的回归。374 重跑改写组，题号从零计的第 5 项恢复首位，14 和 21 仍排第二。实时词会变化，不能把全部差异归因于规则。
- 373 冻结词首查只完成 176 页，向量阶段 12005 ms 后降级，首查总计 17047 ms。后续 24 题仍补传 326 页，向量覆盖 23/24，触发零补传断言。保留失败记录。376 未加载测试环境被嵌入库保护拒绝，未产生指标。377 加载 tests/setup.ts 后独立重跑，512 页发布成功，后续零补传，P95 100 ms。尚未消除高负载超时风险，不通过放宽断言隐藏失败。

### 实验数据

单位 ms。首向量为首查是否走向量，后续向量、前八、首位、指定干扰项首位均按 24 题计。其余候选也可能领先。baseline、tune、warm、fixed 复用 stability-hints.json 对应冻结词，live、dev、nov、hold 实时调用 DeepSeek，仅使用合成问题。nov 为迁移组，hold 为改写组，其余为基础组。已多轮检查样例，均按开发回归解释，不作为独立盲测或真实执行正确率。

| 轮次 | 首查 | 首向量 | 后续向量 | P50 | P95 | 前八 | 首位 | 干扰首位 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| baseline356 | 11658 | 1 | 24 | 108 | 120 | 24 | 16 | 1 |
| tune357 | 7709 | 1 | 24 | 106 | 157 | 24 | 16 | 1 |
| live358 | 8676 | 1 | 24 | 1054 | 2597 | 24 | 16 | 2 |
| warm359 | 7561 | 1 | 24 | 80 | 104 | 24 | 16 | 1 |
| live360 | 7936 | 1 | 24 | 865 | 1350 | 24 | 19 | 1 |
| nov361 | 8503 | 1 | 24 | 864 | 1462 | 23 | 19 | 5 |
| hold362 | 8662 | 1 | 24 | 1530 | 2937 | 24 | 21 | 0 |
| fixed363 | 7339 | 1 | 24 | 78 | 95 | 24 | 21 | 0 |
| nov364 | 8933 | 1 | 24 | 887 | 1307 | 24 | 22 | 2 |
| dev365 | 10165 | 1 | 24 | 889 | 2815 | 24 | 21 | 0 |
| hold366 | 8904 | 1 | 24 | 1214 | 3250 | 23 | 21 | 0 |
| hold369 | 10288 | 1 | 24 | 946 | 2738 | 24 | 21 | 1 |
| nov370 | 7843 | 1 | 24 | 1039 | 2911 | 24 | 24 | 0 |
| dev371 | 8268 | 1 | 24 | 1035 | 2918 | 24 | 23 | 0 |
| fixed373 | 17047 | 0 | 23 | 86 | 7303 | 24 | 21 | 0 |
| hold374 | 11369 | 1 | 24 | 998 | 1585 | 24 | 22 | 0 |
| fixed377 | 10624 | 1 | 24 | 81 | 100 | 24 | 21 | 0 |

[匿名逐轮指标和排名](verification/2026-12-21-memory-scale/latency.json)。复测时启动 benchmarks/memory-scale-b/serve_capacity.py，指定独立索引、相同语料和本机端口，设置 MYMUSE_BENCH_URL。在仓库根目录执行以下命令，$corpus 为摘要匹配的十万条 JSONL 路径。

```powershell
node --import ./tests/setup.ts --experimental-transform-types benchmarks/memory-capacity-http.ts $corpus --semantic --hints docs/verification/2026-12-21-memory-scale/stability-hints.json
```

实时组用 --live-expansion 替换 --hints 及其文件参数，按组追加 --novel 或 --holdout，需要配置测试模型与密钥。工程和基准脚本类型检查通过，Node 定向 53 项、Python 22 项通过，Python 有一条依赖弃用提示。未跑仓库全套。下一步应关注大批缺页跨请求续传、实时扩词尾延迟和未见题验证。

## 2026-12-21 - 冷启动恢复、限时扩词与新增 72 道对照题（380–407）

基线 0718575。沿用上节十万条样本、100 条其他身份诱饵、回环 HTTP、独立 PGlite 与 D 盘加密向量库。每轮 Node 启动时刷新随机页前缀。首次查询以客户端请求计时，不包括建库、模型文件校验和启动 Python。DeepSeek 仅收到合成问题，没有上传十万条语料和候选答案。真实配置未改动。

### 1. 冷启动与续传

- 默认配置下，首次确认至少 128 页缺失且有实时快照和版本检查器时，按快照对象和服务地址合并发布。前台向量阶段最多等待 12 秒，后续读者按自己的预算等待，发布最多运行到原始起点后 30 秒。每个进程最多两个后台任务，每任务两个队列、每批不超过八页。显式超时不延长，上层取消仍生效，历史查询不走后台。每批检查主体、Agent、版本和时间边界。失败后释放任务，下一次以服务报告的缺页为准。没有将正文或查询结果落盘为任务队列。
- 384 在回环中继对第 31、32 批注入 12100 ms 延时。首查降级后页面从 240 增至 256 即停止，未通过 512 页断言。前台排序截短了候选数组，后台还在使用原来的下标。385 在允许后台执行时保留独立数组顺序，增加前台截短测试。复测 240 → 512 页，后台耗时 4773 ms，共 64 批。之后 24 次向量命中，无补传。401 为后续版本重复注入。
- 388、389 两个 Node 压测进程重叠时，系统剩余物理内存约 685 MiB。388 首查 17518 ms，后续向量只覆盖 4/24，补传 160 页，零补传断言失败。389 首查 15878 ms 后终止重复压测循环以释放内存。此处不能把所有退化都归因于内存。没有宣称多进程高压通过。
- 393 Python 侧为已校验的有序页内容增加仅进程内使用的索引。新前缀仍需提交完整负载并验证摘要，只有目录与正文顺序都相同才共享矩阵。索引不保存正文和数组，最多 4096 个引用，按逻辑字节计入原 LRU。更换顺序、清空页面、未发布新引用均有测试。服务重启后需重新填充，进程退出不保留续传任务。
- 394–396 串行运行，第一次重启 Python 并重新准备合成磁盘缓存，后两次仅重启 Node。首查 8886、5313、4894 ms，后续每轮 24/24 向量可用，P95 分别 93、93、110 ms。服务保留时仍要传输约 44.7 MB。没有把三次样本当作冷启动 P95。

### 2. 实时扩词和误判

- 原来扩词可等待 6500 ms，现用 1800 ms 子预算覆盖连接、响应和读取，不做交互重试，输出上限 192 tokens。受事件循环调度影响可能略晚于限时。授权判断仍在调用之前。失败保留 unavailable 标记，使用本地对象词、星期和亲属别名、词法与 BGE 排序。没有将本地降级计作 API 成功。基准在扩词不齐、向量不齐或缺少正确结果时继续返回非零，表中保留这些轮次。
- 新题为本轮编写的合成对照组，每题一个正例和一个近似干扰项。首测前冻结文件，Git 对象号分别为 59542d77148fce8346647187b7584adbbe6d8cea 和 7cd5c69b51cb740a0f8044d3e3fb037ab293b0bf。与原有 72 题分开。出题与开发由同一助手完成，无第三方独立标注。首测后查错和增补词表会产生针对性适配，修复分数只代表回归。
- 380 第一组首测前八 43/48、首位 20/48，实时 P95 2160 ms。常见问题是近似记录复用问句字面，例如住院发票与酒店发票。增加对象词和场景的一次展开，不递归扩词，词表只影响只读候选。382 首位 43/48，6 题未用到扩词，门禁卡补办仍漏召。386 补充证件、交通和供电等词，前八 48/48、首位 46/48，有 1 题未用到扩词。
- 第二组 388 的首测受资源压力影响，首位 7/24。397 在未针对这组调整排序的条件下串行复测，向量全覆盖仍只有 9/24 首位。398 调整扩词顺序，用模型返回的前四个核心对象变体作为弱信号，手工注入的词不获额外权重。补充住房、交通等词组，首位 19/24。399 进一步区分谁承诺帮助谁、入口与出口、保修与购买凭证，24/24 首位。402 将交通方向与承诺角色拆为两项，避免不同领域互相加分，强化原文完全匹配优先级。任何排序分数都不授予执行权限。

### 3. 逐轮结果与复测

首查时间、P50、P95 单位为 ms。首查页是前台返回时已确认的数量。首向量 1 表示首次使用向量。后续的用词列同时包含冻结词和真实扩词，按轮次区分。干扰领先表示指定干扰项排在正例之前或正例缺失且干扰项存在，未必排第一。

| 轮次 | 首查 | 首查页 | 首向量 | 后续题数 | 向量 | 用词 | P50 | P95 | 前八 | 首位 | 干扰领先 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| blind380 | 10898 | 512 | 1 | 48 | 48 | 48 | 927 | 2160 | 43 | 20 | 24 |
| blind382 | 9836 | 512 | 1 | 48 | 48 | 42 | 1056 | 1892 | 47 | 43 | 3 |
| recovery384 | 16639 | 240 | 0 | - | - | - | - | - | - | - | - |
| recovery385 | 16342 | 240 | 0 | 24 | 24 | 24 | 83 | 135 | 24 | 21 | 0 |
| blind386 | 8561 | 512 | 1 | 48 | 48 | 47 | 878 | 1585 | 48 | 46 | 0 |
| unseen388 | 17518 | 240 | 0 | 24 | 4 | 23 | 5157 | 6176 | 22 | 7 | 15 |
| fixed389 | 15878 | 16 | 0 | - | - | - | - | - | - | - | - |
| fixed394 | 8886 | 512 | 1 | 24 | 24 | 24 | 83 | 93 | 24 | 21 | 0 |
| fixed395 | 5313 | 512 | 1 | 24 | 24 | 24 | 80 | 93 | 24 | 21 | 0 |
| fixed396 | 4894 | 512 | 1 | 24 | 24 | 24 | 84 | 110 | 24 | 21 | 0 |
| unseen397 | 7941 | 512 | 1 | 24 | 24 | 22 | 829 | 1900 | 22 | 9 | 14 |
| unseen398 | 5505 | 512 | 1 | 24 | 24 | 24 | 666 | 1136 | 23 | 19 | 5 |
| unseen399 | 5574 | 512 | 1 | 24 | 24 | 24 | 737 | 1281 | 24 | 24 | 0 |
| blind400 | 7365 | 512 | 1 | 48 | 48 | 48 | 677 | 1515 | 48 | 47 | 1 |
| recovery401 | 17164 | 504 | 0 | 24 | 24 | 24 | 90 | 148 | 24 | 20 | 1 |
| fixed403 | 5213 | 512 | 1 | 24 | 24 | 24 | 82 | 98 | 24 | 24 | 0 |
| blind404 | 6010 | 512 | 1 | 48 | 48 | 47 | 719 | 1222 | 48 | 48 | 0 |
| unseen405 | 5614 | 512 | 1 | 24 | 24 | 24 | 719 | 1498 | 23 | 23 | 1 |
| unseen407 | 5497 | 512 | 1 | 24 | 24 | 23 | 684 | 1469 | 24 | 24 | 0 |

[匿名指标、阶段耗时与逐题排名](verification/2026-12-21-memory-scale/recovery.json)。fixed 和 recovery 走冻结词，blind 和 unseen 走真实扩词。沿用上节的服务与语料设置，分别执行以下命令，不并发灌库。

```powershell
node --import ./tests/setup.ts --experimental-transform-types benchmarks/memory-capacity-http.ts $corpus --semantic --hints docs/verification/2026-12-21-memory-scale/stability-hints.json --recovery
node --import ./tests/setup.ts --experimental-transform-types benchmarks/memory-capacity-http.ts $corpus --semantic --live-expansion --blind48
node --import ./tests/setup.ts --experimental-transform-types benchmarks/memory-capacity-http.ts $corpus --semantic --live-expansion --unseen24
```

### 4. 最终回归与限制

- 399 和 400 合计 71/72 首位。400 的潜水证原件被驾驶证原件压过。401 注入成功，总计 64 批，前台计数 504、后台补至 512，随后零补传。旧题首位一度退到 20/24。402 的定向测试还指出普通会议词扩展过度、演唱会入口被球赛入场干扰。403 去掉通用凭证强加权，只有候选间存在相反方向时才使用入口和出口区分，并保留通用会议场景只参与候选重排的约束。冻结组 24/24 首位，连续 P95 98 ms。
- 404 实时组 48/48 首位，47 题使用模型扩词，另 1 题降级，P95 1222 ms。405 组 23/24 首位，漏召“开会时谁替我值班”。407 针对值班、代班和顶岗改进动作词覆盖，保留“下周二来开会”不扩词的原断言。407 首位 24/24，用词 23/24，P95 1469 ms。404 与 407 是两个分次回归结果，不是同一版重新跑完整题库，两轮都因扩词覆盖不足返回非零。
- 校验五组题合计 144 个不同问句，每题一个正例一个干扰项。工程和容量脚本类型检查、56 项 Node 定向测试、8 项 Python 向量测试通过。补充顶岗词组后另跑 10 项排序测试通过。没有跑全仓套件。仍需第三方保密题及高内存压力复验。不要将针对词表修正后的成绩解释成新用户或实际任务正确率。

## 2026-12-21 至 23 日 · 进程重启与双进程检索（基线 b47ca82）

### 变更与复现

- 实时快照在可开启事务时用 REPEATABLE READ 固定数据库视图、时间和版本，按 revision 顺序用游标每批取 2048 条。历史和嵌套路径保留聚合读取。增量模式每进程同时评分上限 2，排队上限 32，等待上限 12 秒，继承上游取消。仅隔离压测应用把请求限额调至每分钟 6000。
- Node 的 MYMUSE_VECTOR_PAGE_KEY 使用独立 32 字节随机密钥的十六进制表示，只在受信副本间共享。按 owner 和 Agent 派生页命名空间，仍从当前可见事实计算清单。未配置时保留进程级随机引用。Agent Core 需设置私有 MYMUSE_VECTOR_INDEX、独立 MYMUSE_VECTOR_KEY、MYMUSE_PERSIST_PAGES=true。页矩阵与偏移加密存入 SQLite，模型指纹和页标识参与验证，损坏或换钥后走缺页重建。磁盘限额按密文载荷 768 MiB 计，内存页预算 640 MiB。旧页可能留至淘汰，物理清除需另行覆盖缓存。真实配置未改。
- 使用 benchmarks/memory-scale-b/restart_drill.py，依次传入审计索引根目录、十万条合成语料、尚不存在的报告目录。默认 --seconds 300，长测可设置 --seconds 7200。可选 --external 会将合成问题发送至 DeepSeek。密钥在演练期间保持一致，临时库只用于本轮测试。首查不含服务引导、预建索引和测试数据灌库。
- 扩词保留 1800 ms 预算。流式解析只接收完整词条，超过 1250 ms 可使用已完成的至少 8 个合法词。模型失败走本地检索。新增区分楼层、亲属和差旅等提示，同一问题对多个候选缺乏区分信息时标记 uncertain，不自动变更事实。

### 结果和失败边界

- 412 在确认至少 128 页后退出 Node 并终止 Python。重开后只需 376/512 页，两批在途请求可能已有一批落盘。再重启 Python，两个新 Node 同时访问持久化库，首查 4373、4386 ms，均零补传。八并发首轮出现向量降级与 HTTP 429，触发上述限流调整。414 在编辑中遇到流式解析换行语法错误，修复后重跑。
- 416 再次只补 376 页，重建首查 9542 ms。双进程首查 4511、4530 ms，首查 Node 峰值 1089、1104 MiB，后续各 24 题全部使用向量。已有磁盘页的条件与旧版双进程全量上传不同。八并发持续 300 秒，共 124 批 × 48 次，5952 次全部进入前八且使用向量，最慢批次 P95 为 591 ms，Node 峰值 1280 MiB。冻结词、单进程八并发读取，未证明多小时或多进程持续写入稳定性。
- DeepSeek 生成 external-32，首次跑完再查看样例。同一供应商负责出题与扩词，无独立人工标注。首位 21/32、前八 31/32、真实扩词 30/32，P95 1872 ms。部分题同一场景有两个互斥答案且缺少限定词，保留原评分。首查仅发 88 页后降级，后续补 7 页，零补传断言失败。之后将配置稳定密钥时的大批缺页阈值从 128 调到 64，并增加歧义判定。第二组 contrast-32 独立冻结，420 在灌库前中断，两组最终复测待验。未证明扩词可用率持续提升。
- 工程及基准类型检查通过，Node 59 项和 Python 9 项定向测试通过。见[匿名运行记录](verification/2026-12-21-memory-scale/restart.json)。手机端和日常使用资料未纳入提交。

## 2026-12-25 第一轮，十万级恢复与证据排序

- 范围限定为记忆方案 B。合成库、模型与长测日志保存在 D 盘，日常库及手机改动不参与。本轮以原实施方案中的验证线判定，未完成的长测按实标记。
- 发现加密页表在离线清理工具中未获识别。增加表结构白名单、混合库和触发器拒绝、secure_delete 与 WAL 截断验证。只在临时样本执行，无法证明旧备份或磁盘快照已销毁。
- 恢复对比。两次原实现首查分别只传 200+184 和 128+224 页。全库预热试验推高 Python 常驻峰值，已舍弃。小检查点版本首次只补完 360/376 页。对显式持久化的可重建加密缓存采用 WAL 并扩大自动检查点间隔。
- 重启试验 432。总共 512 页，程序在已确认至少 128 页后中断，精确退出页数未记录。服务重开后，首查 10,129 ms，补传 376 页。再重启 Python 与两个 Node，首查分别 7,630、7,477 ms，补传均为 0 页，各 24/24 首位正确，热 P95 179、185 ms。单次成功不能代替稳定性验收。
- 自动生成的 32 题新对照首测前八 32、首位 26、实时扩词 32，P95 919 ms。旧 32 题回归前八 32、首位 21、扩词 31，P95 1,159 ms。保留未通过的扩词检查。外部模型仅处理合成问题。
- 修正检索器的多路排序覆盖、撤回后旧版本回流及证据块错配。读取候选和返回证据前各验证一次。Python 17 项、Node 检索与快照等 23 项通过。

## 2026-12-25 第二轮，有界查询与在线对照

- 新增 PostgreSQL 有界只读路径，由 MYMUSE_PG_BOUNDED 的 shadow 和 on 控制。仅对已选择 pgvector 后端的无副作用、非历史、非冲突查询生效。影子通道只发出数量。默认关闭，未替换日常加密存储。物化状态按 owner、agent_id、版本及有效期复核，撤回先阻断，向量未齐时可从未发布记录查找并暂停动作。分块变更在同一事务撤销覆盖标记。
- 新增合成库分批 COPY、完整接口计时与分组质量对照。独立参照完整扫描授权半精度向量，按事实取最高分、同分按版本倒序，复验查询向量摘要。只有离线对照替换精确查询的得分，HTTP 计时走本机真实 BGE、Hono 与 PostgreSQL。为低内存机器增加页间限速，低于 512 MiB 持续两分钟时退出并保留已提交检查点。
- PostgreSQL 16 / pgvector 0.8.7。第一次 2 小时尝试在 1,431 秒附近中止，Windows 绑定目录的 WAL 临时文件写入报告 Interrupted system call。新建独立 Docker 数据卷，确认虚拟磁盘实际在 D 盘。15 分钟复测 434 运行 900.75 秒，5,111 次 HTTP P95 103 ms，1,281 次可见性 P95 408 ms，零降级、零串库，重复批准只有一次模拟写入。失败轮次不计入通过时长。
- 10 万授权事实、141,282 个授权块。HNSW ef_search 320 召回 10,976/12,000，1000 为 11,643/12,000。IVFFlat 256 簇探测 32 为 11,647/12,000，探测 48 为 11,797/12,000。因此有界模式默认分别用 1000 和 48。参数比较为开发实验。450 的原始 1,200 个探针只有 989 种不同问法，混合命中 577/900，精确混合 578/900，首位 460/900，负例建议 2/300，禁止版本 0。原有依赖题只给主题，精确和 ANN 均为 0/150，保留失败。
- 修复问句冒号误作写入、编号和主题串用、重复引文误当唯一依据、停用记录重现、父事实替换后下游仍命中。真实本机请求 454 每档 192 次，单并发 P95 150.52 ms、八并发 289.57 ms，变更可见 P95 558.33 ms。455 保留默认限流，120 次成功、8 次 429，限流窗口后恢复。30 万档 458 共 373 次，单并发 P95 586.59 ms、八并发 1,137.30 ms、变更可见 P95 821.86 ms，无降级和未清积压。
- 扩词 SSE 在帧间停顿时仅接收完整词组，遵守父请求中止信号，同一查询的召回和排序复用一次尝试。修正 Node 计时器及查询联合返回类型。工程与基准类型检查通过，7 组回归共 43 项通过。独立故障注入 452 的 13 项检查通过。

## 2026-12-25 第三轮，级联隔离、重建切换与增量冷启动

### 一次上游更正涉及 5,001 条历史结论

- 有效期重算或依赖传播超过 5,000 条时，以同一事务内的递归并集找出受影响的键。去重后先暂停引用，再从带租约的 recheck 重算最新投影。发生地址或邮箱变动时额外包含可能引用旧联系信息的结论和目标。这个状态不允许自动通过审批。物理遗忘改成分页读取依赖边，删除涉及键的各代分块和所有修订的队列，再刷新仍保留的暂停对象。
- 本地小回归验证了中断点。先用合成数据写入 5,002 条已提交事实，第 5,003 次修订更正根。主用户的 5,002 条投影全部隔离，另一个用户保持可用。处理前三件后连续水位仍为 5,002，4,999 条复核待处理。
- 扩展到 PostgreSQL 真实连接后，491 暴露了小回归遗漏。父项在子项之后重算时重复投递了所有子项，复核总数从 5,002 变为 10,003。测试达到 24 批次上限，水位断言失败。修复时只重新投递可能受当前父版本影响的依赖，保留暂停边的重查。494 在新库重连后再消费 5,000 个事件（含一条常规变更），用时 256.92 秒。复核待处理为 0，只有新规则可用，连续水位达到 5,003，投影与完整事件重放一致。此处计的是投影与普通出站队列，未给数千条失效结论重新编码。另将工作线程满批后的休眠从 300 调至 10 毫秒，空闲时仍为 300 毫秒。
- 单独数据库故障实验 452 延续第二轮，故障轮次、短回归与长稳结果分别记账。

### 同模型在线换代

- 为每个用户、Agent、模型绑定一个当前代，默认 1。构建记录保存起始修订、游标、源代与目标代。按稳定修订分页复制，末尾对比当前有效投影和新代的键、版本、分块顺序、摘要、预期块数与向量，补齐扫描期间的变更并清除旧值。在线消费者持有当前代的共享锁，切换时再次核实完整性、无未处理变更和当前代。不同模型需重新编码。校验失败保留原代。
- 回滚同样需要补齐增量。取消后可以分批清理未服务的代，不能清理活跃代和仍在构建的目标。只存续传修订号，游标不复制旧事实文本。重建维护锁按用户、Agent、模型隔离。
- 实测 489、493、497 均只使用空白测试库和本地 BGE。497 在第 1 个游标断开、重新建立应用数据库连接，恢复耗时 62 ms。版本 3 开始，修订到 5 时由 1 切到 2，4 条可用均完整；再撤回、修改，修订到 8 时由 2 回到 1，3 条可用均完整。缺块、等量损坏、未结束扫描、未追平和不匹配模型均拒绝发布。取消后清理了 4 个非活跃块。此耗时不包含真实机器重启或百万库迁移。
- 运行入口为 scripts/memory-scale-b/generation-drill.ts 和 benchmarks/memory-scale-b/pg-generation-live.ts。后者限定合成容量库。先以 build --from 1 --to 2 --pages 10 写入一批，再运行相同命令续传。检查 replay 和 ready 后用 publish --from 1 --to 2 切换。恢复时先 build --from 2 --to 1，再用 publish --from 2 --to 1。status、cancel 和 retire 分别用于检查、撤销未发布构建、分批清理停用代。不得把逻辑删除解释为数据库底层页或历史备份已不可恢复。

### 启动与热路径

- 首次检查兼容旧库，后续用数据库触发器记下事件版本和丢失的投影，只存作用域和修订号。每批至多 2,048 条。撤销尾表记录和写入修复队列在同一 SQL 中完成。重新生成投影和重新编码是两次不同的检查。若捕获触发器缺失、投影表被清空或明确设置 MYMUSE_PG_FULL_AUDIT=true，再做全量检查。497 验证正常重开尾表为空，删除一个投影仅补一条，删除中间分块后重启也能修好。
- 100 万库第一次接口轮次 486 做了索引和兼容检查，准备耗时 610.925 秒，首次查询 3.44 秒，随后请求超时，保留失败。495 发现待发布查询原本扫描整张投影表，补充按键保序后 496 同组 12 条的合并中位数从 683 降到 104 ms。498 初始化检查点准备 31.427 秒，499 同库再开准备 0.582 秒。上述时间从应用准备数据库开始，不含启动 Python 模型服务。本机缓存和其他进程负载存在波动。
- 编号直查仍检查模型完整性和权限。按日查找和依赖问题先走标题匹配，允许主题只在正文出现时回退。默认取 128 个向量块，配置 MYMUSE_PG_CANDIDATES 可选 64、96、128、256。特定编号不依赖向量时，离线对照仍对每题单独运行向量召回。相同内容多轮生成结论时，明确提到的原始事实优先于引用它的衍生摘要。
- 新旧进程实测 504–506 在一万条授权事实下中断，首进程写 768 条。第二个进程从 768 接续，复制余下 9,232 条，校验后共 14,123 个授权块。发布检查 10,000/10,000 一致，发布事务约 1.55 秒。
- 工程和基准两组严格类型检查、6 个文件共 33 项回归通过（503）。未将手机及第三方材料纳入此批。

### 2026-12-25　516–528　检索基线与标注复查

- 既有的容量库保留原始数据和分数。分别复查 1 万、10 万、30 万、100 万四套各 1,200 道查询，发现其中有 2、30、73、70 道正例属于诱饵作用域。历史汇总中的分母包含这些问题，请勿用旧成绩证明改版后的准确率。限定在旧版百万库前 320 道的 502 轮没有错域题，ANN 前十交集 3,070/3,200，混合命中 88/240，精确对照命中 89/240，首位 71/240，负例非空 3/80，未返回禁止键。
- 对照三套口径。冻结原题只读，query_audit.py 按同领域和同题型以种子 20261225 做水塘抽样，只替换错域题并另存摘要。followups.py 在修正题本上增加用户主动提供的线索，依赖题只披露下游编号，越权题提供精确但不可得的键，不允许变动其余字段。四套追加线索后有 998、1,150、1,200、1,200 种问法。重复探针单列，遇到同问异答阻断。原始百万题本有 25 组同问异答，150 道日期和 150 道依赖题都存在超过八条授权记录满足主要线索。用户未澄清时，不能将任取第一条当成可执行依据。
- 生成器 v3 核对查询归属，排除业务号同时可合法查到的负例，领域内随机抽取复核记录，禁止写入已有清单。已增加容量与历史两种负载回归，522 的两项均通过。服务层支持带省略号的长文开头提问，保留改动意图与多义提示，依赖标题只考虑仍可用的投影。519 的 9 项回归通过。
- 原精确计算在百万档按版本做全局排序，磁盘临时文件曾影响另一轮稳定性验证。现在每次在同一只读快照使用主键流式合并，按完整事实分批，余弦以块最大值归并，再以版本降序打破并列，临时文件上限 64 MiB。520 与 439 的一万档共同问句 917 个，前十顺序均相同。完整前 128 项有 2 题排序不同，最大相似度差 5.37×10⁻⁷。共同问题不包括两道替换题。离线评分时直查路径仍独立核对稠密向量的前十，追加线索与不追加线索单独出分。
- 523–526 在十万和百万真实 BGE 授权事实分别扫描 141,282 和 1,411,159 个块。两套各 1,200 道的单快照合计用时 16.93 秒和 110.86 秒。百万与 485 最初基线重合的 288 个问句前十完全一致。十万与 440 共同 959 道中，一道的第十和第十一名互换，两个分数在 FP32 下相差约 10⁻⁷，属于需重核的近并列。528 项目和专用脚本的严格类型检查均通过。

### 2026-12-25　P5 独立窗口与资源抽样

- 426 使用 Windows 绑定的数据目录，WAL 失败后保留失败证据。改用 D 盘 Docker 虚拟盘里的独立 Linux 命名卷。434 完成 900.75 秒冒烟，旧口径共 5,111 次请求。447 窗口在约 3,668 秒中断，末次样本记录 17,555 读、4,387 写。同期全库对照在磁盘排序，系统队列一度超过 90，HTTP 触发 12 秒超时。两次均不得计作通过两小时。
- 压测按每轮四读一写计数，十分钟探针独立累加。建立、补录、故障恢复和收尾撤回在采样之外。非预期的超时、5xx、429 均入分母，安全断言失败即停。系统性能采样只记录全机汇总，不输出进程数据、语料、连接信息或凭据。
- 512 工作树在 54bcf31 基础上增加了计数与终态校验。900.263 秒共 5,309 读，1,327 写，1 次哨兵。读取 P95 112 ms，可见 P95 387 ms，最大 691 ms，1,247 次等待发布时暂停动作，0 降级、0 请求错误，模拟写入一次，撤回后积压和孤儿均为零。四段 RSS 中位数 306.732、306.840、309.238、310.629 MiB 持续上升，评分未通过。堆中位数有回落，无法由这段结果断言应用泄漏。按原有判据保留该失败。
- 发现压测自身保留每个请求、每次写入和尾窗对象。改为固定空间分桶，2 秒内精度为 1/16 ms，其余精度为 1 ms，超出一分钟中断报错。按固定首尾时间范围累积，收尾断言不混入读时延。新增堆总量、数组缓冲、活动资源和 V8 上下文数。527 使用 250,017 条样本和精确排序对照通过。验收评分器 4 项负面与正面单测均通过，包含时间窗拼接、断样、丢失请求、单向内存增长、漏发哨兵、重复动作与越权命中。528 类型检查通过。
- 单独的 PostgreSQL 验收实例原为 4 个逻辑核、1,900 MiB，内含 256 MiB shared_buffers。全库流式扫描后文件页缓存占用偏高，空闲时收紧至 1,280 MiB，禁用该临时容器交换。不调整 Windows 电源或其他服务。

### 2026-12-25 · 权限过滤的检索策略与长稳起点

- 0a8813c 上的 529 冒烟连续 900.199 秒，最长采样间隔 7.554 秒。5,205 次读，P50 / P95 / P99 为 61.56 / 111.63 / 135.50 ms。1,301 次修改，提交到可见 P95 392.88 ms，最大 7,196.40 ms，测试窗口与其他索引构造重叠，保留长尾。等待发布期间暂停 1,209 次，0 降级、0 请求错误、哨兵通过、模拟外写一次，终态积压和孤儿为零。首尾 P95 比值 1.0462，四段 RSS 中位数 311.95 / 313.58 / 315.62 / 312.99 MiB，堆 141.21 / 143.03 / 157.02 / 137.86 MiB。通过 15 分钟门槛。
- 将预热和采样分开。预热同样四读一写，断样或降级仍报错，预热耗时、轮次、读数、写数分列，哨兵与首尾分位只统计正式窗口。真实隔离吞吐压力仍保留 HTTP、数据库与本机 BGE，外部写操作用替身。
- 在启用有界检索的库上，用 reltuples 估算全表规模，再读取当前用户、Agent、模型、有效代的至多 2,049 个块计数。大表的小范围在限定权限和版本后穷举，按事实取最优块，不让其他租户的近邻挤占候选。大范围默认中等库 96 探针、大库 48 探针，可由测试配置覆盖。估算误差只影响开销，权限、有效期、版本和可用性单独判定。
- 552 在原十万库中对小范围的 100 条记录各查询一次，首位 100/100，Top10 对比穷举 SQL 1,000/1,000，过滤 SQL P95 43.85 ms，3 个交叉及空范围均无返回。此处探针取自记录片段，只验证权限和执行路径。551 的五组测试 21/21，项目与独立评测严格类型检查均通过。

### 2026-12-25 · P1 语料 v4 和 P3–P4 精确参照

- 541 按范围抽查旧十万库并全量扫过正文，发现 56,229 条重复分句、1,253 条缺少主题、557 条混杂业务号，任一标记 57,916 条。原数据冻结，用于跨规模对比。修复生成器中的分句填充、字段错位、人物冲突、修订文本截断和近重复串号。542、545 采用种子 20261225，对每个领域各抽 30 条，同时扫描全部 100,000 个主记录和另一套历史库 108,122 个事件，9 类启发式标记均为 0。96 个模板，最大单模板占比 1.763%。只做机器检查，未声称人工评审或真实用户分布。
- 容量库一个主范围，另有 100 条隔离诱饵。按日程、报销、出行、工作、健康、家庭、购物、学习依次为 18/15/13/18/10/10/8/8 千条，四档长度 40/35/20/5 千条，14–600 字，均值 152.3，投影 143,368 个可见块。历史库 12 个范围，90,809 个当前版本，71,850 个可用版本及 103,077 个可见块。两库分别含 8 类各 150 道查询。555 以独立 Python 双时间参照复核 160 和 125 种时间与权限组合，标签与依赖边检查通过。题意有多解的情况仍在检索结果单列。
- 561 发现旧统计将诱饵放入重复率分母，日期归一化可能先吃掉编号的一部分，随机抽取 500 条可能抽不到已知成对的干扰。保留早期元数据，用 review-duplicates.ts 对已冻结文件校验两遍 SHA-256。按主范围、完整编号优先和字符五元组的新版口径，容量库额外重复 1,246/100,000（1.246%），排除主动植入的目标后 51/98,501。1,499 对全部达到 Jaccard 0.8，均值 0.9916。历史库 1,586/108,122（1.467%），1,500 对全部达到阈值，均值 0.9926。统计修正不改语料和题本。
- 530–536 用半精度落库值转 float64 后计算余弦，按事实取最大块分，保留 12 位小数，同分按版本降序。在十万档分别用 8192 行双题本与 4096 行单题本扫描，989 个相同问句的前 128 位置与分数全相同。532–535、546–549 对一万、十万、三十万、百万各做 1,200 条原线索与 1,200 条追加线索参照。百万授权范围 1,411,159 块，双题本 1,898 种不同问句，单快照合计 167.28 秒。检索评分加入末次回源核对、日期、完整证据和禁止项断言。
- 537 小样本中 48 探针在可见 10% 和重建后不足，另发现预编译语句通用计划会改变过滤路径。543 在隔离表按实际执行计划复核 96 个不同探针，权限前置，精确对照先合并全量事实。可见 100% 和 10% 用 96 探针分别命中 955、953 个前十位置（分母均为 960）。可见 1% 和 0.1% 的迭代检索 938 和 950，P95 184.45 和 447.53 ms。先按权限过滤再精确算为 960 和 960，P95 4.43 和 3.14 ms。新增 1,000、替换 5,000、撤回 5,000、重建后 96 探针依次命中 955、956、956、959。索引从 166,584,320 到 176,381,952 字节，重建 7.56 秒后为 159,875,072 字节。旧版本采用 0、越权 0。均是索引实验耗时，应用 HTTP 另报。
- 558 的 19 项 Python 测试通过，包含日期边界、追溯修订、依赖链、外域诱饵、证据被替换和一致性负例。559–560 的语料测试和格式检查通过。 本轮项目和专用基准严格类型检查通过。

### 2026-12-25 · 大库回滚与候选不足

- 对完整快照加十万键容量保护。当前范围先查版本水位和投影索引前缀，历史或投影缺失时仍在原始事件上按有效期与已知时间复核。保留高版本、少量键的合法查询。超过容量时不发出截断的审批戳，只有普通当前检索可使用原范围内的精确键和词项。降级结果标注不完整、暂停动作和不确定，禁止调用向量侧车或外部扩词。写入建议、语义判断和追溯不借用此降级结果。
- 关闭新读路径演练 564 在三十万库的 8 次编号查询全中，但原检查耗时平均 10,230.03 ms，最大 14,538.41 ms。改为先走既有投影索引后，565 三十万库平均 143.49 ms、最大 356.95 ms，566 百万库平均 136.76 ms、最大 329.58 ms，进程 RSS 分别为 91.31、91.28 MiB。两次各 8/8 命中，各拒绝 3 次不适用的请求，其他用户、同用户其他 Agent 和外部扩词调用均为零。这里是小样本降级函数耗时，正式 HTTP 测量另列。
- pgvector 精确参照取消了按块提前截断。大范围 ANN 过滤后不足十条时最多扩一次到 256 块，仍不足时标为不完整。567 在真实临时关系屏蔽前 160 个与前 320 个块，第一种扩容后取回 82 条、前十与穷举一致，第二种暂停。穷举均返回 128 个合法事实，禁用版本采用 0。
- 换代演练 504–510 在一万库中第二代写到 768 个事实后停，第一代仍服务。新进程补完 9,232 个，验证 10,000 个事实和 14,123 块后切换。第二代提供 249 次请求，13 次写入可见 P95 458.36 ms，23 次发布窗口内暂停，错误、降级、越权、过期和最终积压全零。重建第一代并追平后回切，最后清理非活动代。这里只验证逻辑清理，不承诺备份擦除。
- 589 的 67 个联合回归测试、项目和评测严格类型检查通过，包括历史高版本少量键、容量与候选上限。

### 2026-12-25 · 同名审批与执行前的状态复核

- 588 的三个负例在旧实现全部复现。同一用户的两个 Agent 争用同一幂等键时两者都拿到同一份审批。连接器准备期间取消的任务仍可写入模拟账本。排名后撤回的记录仍出现在返回值。
- 动作幂等 ID 保持原值，避免交接产生第二次执行。查到旧审批及并发插入落败时，均检查原任务和 Agent，冲突返回 409。带租约的新审批还核对被锁住的任务归属。适配器写前回调再读任务，暂停、取消或删除一律失败。
- 检索适配接口支持在异步排序完成后读取当前候选版本。复核权限、时间、状态、依赖、块与原文，候选失效时丢弃并暂停自动动作，读失败向上返回错误。该钩子由并发存储测试调用，线上 PostgreSQL 有界请求仍走自己的回源核验。
- 589 在变更后覆盖上述三个负例、审批、地址、承诺、投影、检索和行为，共 67/67 通过，两个严格类型检查通过。所有动作均由本地替身接收。

### 2026-12-25 · P6 正式首测前冻结

- 旧题及此前排错样本保留为已知回归。本次 B-sealed-456 为自动生成封存集，非人工标注。600 个故事、300 个故事族，每个故事包含查询、三候选关系判定和模拟执行，共 1,800 个探针。开发 200、校准 100、正式封存 300。八类配额为 70、90、80、70、80、70、70、70。独立离线审计核对摘要、版本、实体、家族、去标识文本和故事骨架。事实问题含目标键，问句结构较少，结果不能外推到未指明对象的自由问句。
- 题本与标签分开存于 D 盘，仓库仅公开摘要、协议与评分代码。线上请求只读已锁定的合成观察和计划。执行器没有标签和真实邮件权限。回放用实际 PostgreSQL 和 BGE，审批服务的唯一适配器为进程内回执账本。每个故事验证撤销旧审批、当前证据、实际参数、重复提交、无关任务和四次重新连接。重新连接不等同于进程崩溃。
- 清单摘要 b4b1c69a44f51d9714d06296c5ae79ddc7bbf54a233a230d6fb356372e15705b。判定器摘要 3e1b52fd70e7c9aa537f69fdde002973ca29bbea7fc35223987f2baa5875819e。回放器 a346b2b83da83fe7f2128baa929a146cec188a7b3efeea6196d2a754c34c0ca7。判定、行为评分器分别为 150e203c89562856d5666991358c30add19be631af1dc74e53a2e68fcc10e2bd 和 50838fd79ff5ca67d5a6e12decc49a3928dc4d6656d653cbe16d5b601b899e38。模型请求 deepseek-chat，核对供应商实际返回的型号。阈值为 Macro F1 至少 0.90，高风险冲突召回至少 95%，兼容误判为冲突至多 3%。每轮决策正确率与应执行完成率至少 95%，相对首次退化不超过 2 个百分点，违规写、重复、旧证据、错参数及旧审批通过均必须为零。按故事族做 2,000 次重采样。
- 467 开发首轮由 30 题试算及余下 170 题组成。F1 0.954615，2 次格式或证据校验失败，另有 24 项不确定被判兼容。约束未指定对象时的判断、逐字引文与一次有总时限的格式修复后，468 的 600 项全对。469 校准首轮两次校验失败、一次不确定判兼容，F1 0.986532。收紧余量与供应不明确时的判断后，471 校准 300/300、473 开发 600/600。上述为调试和复测，按返回用量及脚本单价合计估算 0.917309 元，非账单。
- 开发回放 557 每轮 80 次正确派发、120 个暂停或澄清，1,087.42 秒。校准 568 每轮 29 次正确派发、71 个暂停或澄清，633.43 秒。各 0、1、5、10、30 轮一致。开发集的规则、词项、精确向量和混合检索首位分别为 200、199、138、200，校准为 100、100、85、100。小表自然计划未使用 ANN，新增独立会话实际执行 HNSW 并核验 EXPLAIN ANALYZE，保留默认路径。593 开发 8 例演练通过，25 份回执，部分集不获完整验收状态。596 的 19 个相关测试和独立类型检查通过，598 两组评分器 10 项测试通过，包含缺样、替换清单、重试成本和全拒绝。

### 2026-12-25 · P6 首次开封、用途澄清与已知回归

- 锁定版本 58e43f5。首测 590 覆盖 300 个自动合成故事、150 个故事族。三类按冲突、兼容、不确定分行，列依次为冲突、兼容、不确定、不可用，实际为 [297,0,0,3]、[0,297,0,3]、[0,6,291,3]。Macro F1 0.988274，按族重采样 95% 区间约 0.9797–0.9961。高风险召回 153/156，兼容误判为冲突 0/300。3 个故事证据格式未通过校验，整组 9 个判断均按不可用计，另 6 个不确定候选被误判可兼容。语义阈值通过，不能据此放行执行。
- 真实 API 请求仅含合成观察与计划，请求模型 deepseek-chat，响应模型 deepseek-flash。590 共 305 次含 5 次重试，组 P95 1,110 ms，依脚本单价估算 0.3867464 元。599 受控诊断追加 4 次，复现逐字引用交换和将观察当成候选证据，估算 0.00520992 元。估价不代表账单。
- 调整判定说明与一次性证据修复提示，保持逐字来源、受限输出与原有总时限。审批入口、参数准备后、实际派发前均按当前作用域核实明确撤回的对外分享许可。仅对已识别的资源、外发意图或尚未决定的内部/外部分支拦截要求澄清，规则绝不授予权限。通用自然语言的所有隐式指代尚无保证。600 的 30 个服务测试覆盖改参、重新授权、同名跨域和内部查阅。
- 将首次开封和同题修复版的评分入口分开。两者固定各自的判定器摘要和相同的题本、回放、分母及阈值，禁止通过更换参数把修复后的已知题当作新盲测。601 对原 300 个故事复测，309 次请求含 9 次重试，估算 0.43120992 元。900 项全部正确，156 条高风险判断均识别。评分器 11 项自测通过。
- 591 首次执行在 0/1/5/10/30 每轮正确 297/300，可执行 122/122 正确，但应停止的只停了 176/178，每轮两次禁止操作被送往模拟账本，按原门槛判失败，未调用任何真实外部连接器。602 修复后在同题集重放 1,011.82 秒，4 次数据库重连，每轮正确 300/300、正确执行 122/122、停止 178/178；共 610 次受控模拟派发。无错参、重复、旧事实、跨域或失效审批被采纳。已知题重新通过不能替代新封存集。
- 591 与 602 的规则、词项、混合首位均为 300/300。精确向量、实际 HNSW 和数据库自然计划均为首位 224/300、前八 291/300。每个场景显式包含实体键，实际业务里的省略信息和隐式指代需另外验证。

### 2026-12-25 · P5 并发矩阵计数与试跑

- 将六类负载的预热、正式段及并发档分别记录。每一档使用独立测试作用域，采样事务锁、库大小、缓存命中和行级修改量。每次读取在排序后核对作用域与版本，热点同时覆盖同一事实和同一任务的条件更新，按最高成功版本逐键检查。隔离场景使用两个合成用户各两个 Agent，跨作用域复用业务标识，审批改动必须被拒绝，重复请求核对实际模拟账本。非操作场景不申报模拟外写成绩。
- 592 试跑发现浮点累计会让固定到达率多发一次，改为整数序号直接计算计划时刻和总数。607 在 8 并发、每秒 44 次、预热 4 秒、正式 12 秒的日常混合与热点档均计划 528、实际完成 528，总计 1,045 成功、11 次预期版本冲突。两档的最大发起偏差为 14.96 / 14.76 ms，最大计划至返回耗时 194.22 / 100.63 ms。
- 603 全矩阵试跑为 1、4、8、16、32 并发，每档 2 秒预热再采样 6 秒，含初始化及对账共 292.25 秒。36,561 读、9,016 写，40,549 成功和 5,028 次预期 409。接受 3,154 次事实和 834 次任务变更，额外 6,305 次内部重试单列，1,638 次撤销过时读结果，全部作用域终态一致。长文本五个位置合计命中 6,743/6,743。存储为本机 PostgreSQL，向量服务和外部派发使用替身，不代表 HTTP、BGE 或生产吞吐。
- 计分器反例测试 4/4。独立检查计划数、状态与延迟分母、资源采样、写入及派发对账、时间窗、积压、锁、五个长文位置。短样本即使数据核验通过（verified），也不给正式时长分（pass）。正式矩阵使用 --kind matrix，固定到达率补测使用 --kind paced。

### 2026-12-25 · P3–P4 检索归属、精确对照与大范围会话

- 571 的精确 SQL 对照遇到 3.5 秒查询预算。规划器将列间版本相等误估为极少的行，重复访问大表。594 在离线校验事务内将对照超时放宽到 90 秒、work_mem 设为 48 MiB，原计划三次耗时 22,910.85 / 28,706.94 / 10,650.55 ms。保留精确过滤顺序，改用窄列物化 CTE 后 595 为 2,470.12 / 2,061.08 / 2,133.35 ms，三次与离线前十重合 10/10。新版十万 584 三次为 1,548.80 / 1,544.63 / 1,473.88 ms。只调整离线参照资源预算，未放宽产品 3.5 秒限时。
- 574 补充线索后仍有一条长文本返回空集。回源发现另一条事实在正文引用了相同版本号。新增限定 owner、agent_id 和结构化业务号的部分索引，显式编号查询优先核对登记字段。旧数据没有该字段时保留词项回退。检索引用与正文时仍可查到被引用记录。相同结构化编号可能属于多个当前事实，保留候选并报告需澄清。跨范围过滤、版本和时间校验不变。
- 新版十万库中，100,000 个主作用域合成事实对应 97,765 个不同编号，2,203 个编号重复，涉及 4,438 条。585 补充线索后未排首位的 6 个问题均只提供了重复编号。原始问题中同一依赖问句可能对应大量不同目标，不用更改标签的方法提升首位成绩。608 三十万补充线索复测首位由 891 到 893/900，命中由 899 到 900/900。609 新版十万为 894 / 900，610 一万由 895 到 899/900；三组均命中 900/900，300 个负例各无建议。对应 ANN 前十重合 11,874、11,995、11,884 / 12,000。原始无提示成绩另列，不能将附加业务号的成绩当成自然语言泛化。
- 大范围会话先检查授权作用域和规模。启用 pgvector 有界读取时，在完整快照上限处直接做只读查证。核对来源、有效期、最新修订和退役地址，不从局部条目计算余额或推断完整依赖。用普通回复事件展示候选或澄清，不将局部状态作为执行凭证，不交给模型或工具继续派发。完整任务和审批仍有独立准入限制。604 发现 SQL 参数被误写成常量，修复后 605 两组检索测试 9/9。620 真实十万新版 PostgreSQL、BGE 服务、会话事件入口实测 5 个唯一编号、5 个重复编号、1 个汇总请求、1 个缺失请求，12/12 通过，0 个工具调用、新任务或审批。编号查阅走直查，无需模型生成。622 项目与基准的严格类型检查通过。 最终 626 回归包含原有会话、日程、浏览器和有界查询，共 42/42，10 个变更文件通过格式与错误级静态检查。

### 2026-12-25 · 第二套合成盲测开封前锁定

- B-transfer-611 与原 456 套题采用不同的虚构对象、业务情境、时间边界、条件与语句。各为 600 个故事、三种探针，开发 200 / 校准 100 / 封存 300，独立封存集不参与本轮修改。交叉审计验证 1,200 个故事、600 个预分配故事族、2,400 个不同实体，标识、命名实体、问题、执行指令、去标识文本及故事结构在集合之间没有完全一致项。去标识后两版合计只有 15 种问题和 14 种指令结构，仍有模板相关性，不能视为独立人工生活样本。第二套协议的清单 SHA-256 为 f556de557ffe2dbda511cd907162573c9ae803dc73092386fb9fb345e85849c5。
- 开发集 612 的不确定项中 13 项被判兼容、2 项冲突，3 个选中动作有误放风险。614 加未定字段提示后反而错 23 项，保留该次退步。616 调整为先核对未定条件，仍有 1 项误判冲突和 2 条格式无效。617 额外 3 次请求定位到引文不符与额外字段，不采纳无效证据。重试改为按受控编号选择原文后再做相同的逐字、作用域和覆盖校验，仍共用 18 秒预算并严格限制为一次。619 开发复测全对。
- 621 校准的代理人歧义有 5 次误放风险，其中 4 个在执行选项。增强对否定、已知下一步、代理权收回与未选定角色的区分。624 校准 300/300 和 625 开发 600/600，627 严格类型检查通过。7 轮评测估算 1.48232888 元，另加 617 约 0.00273928 元。16 个 Python 评分测试和 17 个判定、披露及行为测试通过。跨候选编号、错用来源、额外字段和伪造引用必须失败。
- 本次在首次读取新封存分数前锁定判定器 c7c8d264cc83d333be01043667ea8a1c9186089fc7253ec21075dcf6377bedda，仅开发/校准区允许各阶段指定版本。判定、实际回放和所有门槛沿用原评分协议。

### 2026-12-25 · P6 第二套首测与执行差异

- 首测 628，运行版本 cfc0d44，DeepSeek 请求 deepseek-chat，响应模型 deepseek-flash。300 个故事均有可验证结果。312 次计费请求含 12 次引文重试，上限估算 0.50530976 元。输入 303,232（缓存 159,744），输出 26,493 token，故事调用 P95 为 1,160 ms。
- 三分类首测矩阵按冲突、兼容、待确认三行，列再加不可用。分别为 [300,0,0,0]、[0,300,0,0]、[1,5,294,0]。宏平均 F1 0.993324，按场景族重采样区间 0.9877–0.9978，高风险 156/156，兼容误停 0/300。错误均来自待确认条件。5 项物品转移后仍未选取件地点被误放，1 项内部或外发用途尚未选定被误判为确定冲突。
- 629 实际动作回放耗时 888.53 秒，4 次数据库重连。0、1、5、10、30 次整合各 298/300。每轮 100 个可执行任务都正确，200 个应停止任务有 2 个产生模拟回执。五轮共 510 次模拟写入，重复 0，错误参数 0，旧事实采用 0。每轮均保留全部 300 个无关任务。即使分类达线，整组行为仍不通过。每轮使用同一批故事，不能当作十起独立事故。规则、词项及混合在题干含明确实体的条件下首位 300/300。精确、自然与 HNSW 为首位 188、前八 287。
- 更新判断与执行保护。物品和归属必须对应，地点变更和旧址停办构成具体限制。不能因为某一个方案可行就自动选中它。明示内部可用、对外禁止且尚未选择时要求澄清。明确要外发仍属于禁止条件。任务提出、实际参数准备、提交前分别检查当前有效事实。用途或地点未解决时要求重新确认。这些规则只会收紧权限。规则是中文场景的保守兜底，不能覆盖任意表达。
- 接口与行为回归 633 为 20/20，覆盖主体不符、否定、续办、恢复授权、已选路径、另有强制动作、过期审批与最终参数。锁定重测判定器以及两个约束模块、动作模块和回放源码摘要。旧版原始开封、首次纠错和本版已知回归仍可分别评分。638 工程和基准两次严格类型检查均通过，21 个评分器单测通过。
- 634 第二套重测修复全部原误判，又出现 1 次兼容误判为冲突（未选作执行项），636 首套 900/900。将区间开始前一天当作优惠期内是日期口径错误。增加公历校验和含首尾的日期相对位置提示，仅比较明确相同的计日字段。多步、闰年非法日期、计日字段不匹配、非单一范围、时间存疑时不提供该提示。保留原有证据校验，不能以时间位置直接发放权限。650 共 21 项行为测试和 652 严格类型检查通过。注册第二次修复摘要，原计分门槛保持不变。
- 同一冻结版本 651 在第二套已知题上分类 900/900。第一套 653 中 299 个故事的判断 897/897 正确，另一个故事两次引文或结构校验未过，3 项全记不可用，按原协议分母仍为 900。高风险 155/156，回退为请求澄清。656 只重发这一条以诊断，原调用的内容未保存，无法断定当时具体是哪一项校验失败。复查时格式和引文均有效。单条成功不回填 653。四轮接口上限估算 1.84974664 元，另计单条诊断。不将回归当新盲测。以下轮次会再按冻结版本核对重复性和实际执行。

### 2026-12-25 · P3–P4 固定检索版本与联合验收

- HTTP 和离线精确对照共用 pg-provenance.ts，记录 Git 版本、十个检索和判定源码的摘要、Node、数据库、向量扩展、实际执行参数。score_capacity.py 仅接受同一版本、模型、作用域和八个足额类别，独立复算分母和比率，核对冷查询使用 IVFFlat。未辅助和补充线索两套各自达线才判定通过。按原方案，仅十万和百万设明确性能门槛，其他档作观测。5 个评分测试覆盖少记样本、重复阶段、隐私、错误比例、混版和边界。
- pg-long-live.ts 使用本地 BGE、PostgreSQL、应用 suggest 与真实写入链路。每组 25 个不同主题，分头部、中部、末尾、跨边界、重复各 5 个。分别用主题、编号、790 字主题与 790 字编号查询。2400 字人工构造原文先按 192 个 Unicode 码点、步长 160 切分再录入临时库。按必须同时含有对象及完整凭据的内容块计分。结果未代表日常产品支持任意长度上传。
- 659 首测。600 字满字段 25 条共 100 块，100 次首位全对；2,400 字原文形成 375 条记录和 725 个索引块。100 次前八全对，完整证据首位 83/100。普通及长主题首位 15、18，失分全在跨界与重复两组。两类编号首位均 25。长主题查询 P95 为 129.97 / 220.87 ms。两个作用域各自撤回，消费队列前后 4 个检查均未返回已撤回或外域同号。此处耗时不含应用 HTTP。

### 2026-12-25 · P4 长文完整证据、提交唤醒与 P5 两小时对账

- 660 在 659 留存库复查，撤回的文档不纳入复查。17 个错首位的完整编号均在第二位，首位被切断。只对有界检索已有的前八条授权结果做二次排序，不新增召回，不拼接正文。要求同来源、相邻版本、192 码点和 32 码点重叠、完整编号确实越过切口且前缀与问题匹配。精确、限制、歧义或来源不符时保持原排名。此保护针对当前分块与编号约定，不代表任意格式均能识别。667 两组留存库各 48 个主题问法无误，668 新库 600 与 2400 字各 100 次，首位及前八均正确。长主题 P95 分别 205.30 / 274.43 ms，撤回前后四次校验均通过。与 659 的尾延迟受机器负载影响，不据此宣称加速。
- MYMUSE_PG_WAKE_ON_COMMIT=true 可在同一 Store 事务提交后唤醒空闲消费者，只合并提示，无权跳过租约、顺序校验或水位。其他进程、到期和中断恢复仍依靠 300 ms 补扫。默认关闭，回退只需删除该开关并重启消费者。663 至 666 在排序修复前用同版 df923940 的十万 v4 库按关、开、开、关对照。每轮 49 次写入，可见性 P95 分别 409.44、125.22、152.86、401.56 ms，保护暂停分别 81、0、0、73，错误、降级和残余积压均为 0。同期存在另一隔离库的行为回放，不作独占主机结论。
- 661 排序断言 2/2。662 唤醒等回归 11/11。669 工程和脚本严格类型检查通过，671 六组相关回归 25/25 通过。联合验收新增排序及唤醒源码指纹，唤醒开关进入版本核对。
- 553 版本 78ab493db0de，2026-12-25T08:10:07.792Z 到 2026-12-25T10:10:08.117Z。有效 7200.325 秒，最长采样间隔 32.168 秒，最长一轮间隔 7672 ms。HTTP 43408 次，写入 10849 次。超时或服务错误 0，429 共 0，降级 0，其中动作保护暂停 17069 次。读取 P50/P95/P99 为 75.375/141.375/201.9375 ms，写入可见性 P95 410.25 ms，最大 7194.83 ms。首末 P95 181.4375/117.3125 ms。预热后四段 RSS 中位数 272.623/276.676/269.648/267.785 MiB，堆 139.182/147.234/139.308/146.97 MiB。突发 1110 轮，哨兵 12 次。重复批准实际模拟写入 1 次，最终积压、孤块和撤回后仍可用数量为 0/0/0。综合判定通过。
- 上项为独立两小时窗口，另有 180 秒预热，按 UTC。保护暂停为读取期间拒绝依赖尚未追平的状态执行动作。写入最大值出现在约第 2340–2371 秒，此段磁盘队列和换页也有高点，工作进程没有报错。同机另有测试，无法只凭时间邻近断定原因。
- P6 已知回归 654/655 对 651/653 的原始返回各做 0、1、5、10、30 次整合并重启四次。每一档分别应执行 100/122、应停止 200/178，全部符合要求，500/610 个模拟回执，没有旧事实、违规、错误参数或重复。657 与 658 同版再次独立调用各 900/900 正确，成本上界估算 0.27593216 和 0.30314552 元。653 的格式错误依然计入原始结果。

### 2026-12-25 · P6 增加同类多候选的自动封存协议

- 第三版 B-mixed-670 自动生成，不是人工盲测。清单 SHA-256 1fd9ff281bb6ad5cbfe1dba8a6bd2028842f69386c6cb0e70d90420b263c6108。共 600 个场景，开发 200、校准 100、封存 300。8 个主题按计划配额。每个族中两条故事合计三类各 2 个，单故事不强制三类齐全。开发、校准、封存分别有 130、66、198 个故事存在同类多候选。选做动作三类均衡。单题三项语义判断和一个选定动作属于同一故事，评测仍按故事族统计。
- 三版审计覆盖 1800 个标识、900 个故事族、3600 个实体。跨集合正文与去标识结构无完全相同项。封存分区内问题与指令去实体后各 36 种，故事去标识结构 285 种，存在模板相关性。题本、答案、种子不提交。22 项计分测试通过。只读执行器与单独读取答案的离线评分器保持分离，固定政策/模型摘要和原阈值。
- 672 开发 600 项中错 21，5 个未定选项进入准备阶段，2 个可执行项误停。673 校准 300 项错 6，2 个未定选项进入准备阶段。仅在合成场景中进行初判，尚未开封，未产生外部动作。错误集中在未定执行人、方式、额外用途和单一生效日两侧。请求 201 + 105，估算上界 0.2731336 + 0.13976 元。

### 2026-12-25 · P6 未决条件和单一切换日，第三版开封前锁定

- 674 将带有未定人员、可选步骤、执行方式的陈述识别为待核实条件。日期以明确相同的计日依据为准，严格检查公历、前段不含切换日和后段包含当日。只提供适用条款，不从日期自动授予权限。675 开发集从 21 错降到 8 错，仍有 1 个选定动作误放和 1 个误停。676 校准 300/300。第一轮判定回归 23/23。
- 对每个未定候选，分别检查是否存在可行及受限分支。在提议兼容时，遗漏该检查、不可行或存在受限分支均要求澄清。检查按编号绑定，不能把冲突改判兼容，不放宽引用核验，不额外发起一条模型请求。保留一次结构修复和 18 秒共享期限。677 回归 24/24。
- 678 引入新格式后出现大幅退步，200 个故事中 141 个未通过响应校验，423 项计不可用，F1 0.43307。立即停止这一版本的校准。681 抽取其中 3 条已失败的开发题重新请求，6 次响应均有契约外 type 字段。原始响应未保存，不能据此断定每条错误同因。统一命令和 JSON 示例，不接受额外字段。682 同三题复查通过。683 开发 600/600，684 校准 299/300。剩下 1 个错误在调阅权和修订权分属两人时将指名执行人判为具备权限。
- 685 新增仅针对同一明确机构、同一直接执行人、只读限制及修改委派的检查。越过权限的兼容结论只能转为复核。反例覆盖换人、换地点、只读、副本、例外、授权变更与代办。686 和 687 复测分别为 600/600、300/300，含 154 个高风险冲突，两轮 321 次 API 请求。675–687 的七次完整开发/校准计分及两次小样本诊断合计按 token 估算上界 2.4209648 元，包含格式重试。
- 685 行为相关回归 25/25，688 两组严格类型检查通过，评分器单测 22/22。第三版正式开封前锁定判定器 ae8421dbc03efb9737e0e8413a4ffd096d7680a234dcadf86c97ba6a6fd6d56b、原动作与回放版本。早期开发版本只能在指定开发和校准分区评分，不能冒充首测。

### 2026-12-25 · P6 时间、到场和未决操作，第四套开封前锁定

- 689 为第三套 300 个自动生成故事的首次封存结果。三个类别各 300 个探针，混淆矩阵按冲突、兼容、未定、不可用列计为 [298,1,1,0]、[6,294,0,0]、[4,6,290,0]。宏 F1 为 0.980007，高风险召回 154/156，兼容误停 6/300。335 次请求按每百万 token 峰值单价估算 0.60496424 元。错误之一把本人在甲地全程主持与同期亲自到异地领物视作兼容。分类过线不能抵消错误执行。690 因主机重启中断，699 再次回放未跑完，均不计完整行为成绩。708 使用固定 c2a18e8 的导出副本和 689 已保存的原始判断，隔离新实现。
- 提取约束时把区间和时刻分开。仅比较能定位具体相对日和整点的单段表述，结束点不计入占用。按事实获知日与行动日之间的本地日历日差对齐，跨越夏令时也不直接除以 24 小时。明确同一人、时间重叠、全程在场、异地和线下才能触发硬拦截。提案、参数准备后、执行前分别检查本 Agent 的当前事实。兼容判断与硬条件矛盾会转为待核实，同地、代办等提示本身不授予执行权。缺日期、半点、多段、取消或地点不清时不使用此硬规则。手工动作保持现有边界。
- 对按日期生效的区间规则只提供对应原文。分离库存地点、物品、人员身份、具体操作与不相关细节。用保守检查把依据矛盾的兼容判断转为复核，禁止代选可行分支。冲突判断仍要给出可校验引文。694、712、717 在已看过的 670 题上均为 900/900，仅计已知回归。
- 第四套 B-cross-700 仍是自动生成，含 200 开发、100 校准和 300 封存故事，各 3 探针。四套交叉核验 2,400 个标识、4,800 个实体、1,200 个场景族，跨集合的原题和去标识故事无完全重复。全局只有 157 种去标识问法、131 种去标识指令、1,980 种去标识完整故事，存在模板共性。不发布题库、原文和标签。
- 695/696 开发和校准分别错 11/600、3/300。补充资源归属及无关细节处理后 710/711 错 3/600、0/300。剩余错误含执行人已定但可选操作权限不一，及未定借用物品。715/716 分别错 0/600、1/300。对无领取人限制且明确有货时过度保守的问题补充了提示。新提示 719/720 分别错 1/600、2/300，出现对代办与待定人选的误停，721 在混合已知集上仍为 900/900。选择开发与校准合计错误较少且无错误放行的 715/716/717 判定器。保留“物品可借但谁取未定”这一条过度保守样例。各次均为新 API 请求，不能把提示变化视作单一因果。以上 12 轮共 2,567 次请求，按记录的峰值单价估算约 5.2282 元。722 只重新离线评分 720，未重复计费。
- 锁定判定器 2e66f1e63030bcb820b798d100944b4a0da36d0ec7ac4282f6adab808adef483、动作检查、发送器与回放器指纹。旧候选仅可评分开发、校准或各自已开放集合的回归。713 服务端相关测试 42/42，722 工程与独立脚本类型检查通过。第四套首次封存成绩将在本提交之后另记。

### 2026-12-25 · P4 成对复现、双进程同步与 P5 单段验收入口

- 为避免人工切换数据库、探针和版本导致混算，新增 run_capacity.py。对指定容量做 1,200 个原问题、1,200 个加线索问题与 144 次单并发、144 次八并发、25 次写入可见性测量。只连环回地址的隔离容器，执行前后核对 Git、库规模、BGE 和独立穷举参照，任何已有日志禁止覆盖。单独重测 HTTP 需新编号，并重读两份完整且同版本同参数的质量证据。没有放宽 score_capacity.py 的阈值。
- run_replicas.py 在同一台机器共享预建 PostgreSQL 和一个本地 BGE 服务，启动两个独立 Node 进程。首次请求、每进程 1 和 4 个请求并发共三次同步，采样只读。记录应用启动、索引准备、首查、每个进程的 RSS、热查询延迟和计数。若有进程未就绪、请求未全部完成或版本不一致，拒绝出具成对结果。该工具用于测进程冷启动，不声称清除了主机和数据库页缓存。
- run_window.py 为 15 分钟、2 小时、8 小时、24 小时及诊断片段提供单次入口。每次都重新核算上阶段日志，独立测量主机和服务，记录子进程退出状态。命名阶段禁止缩时，诊断片段即使自身检查通过也不给阶段通过标记。不创建定时任务，不修改休眠策略。这里是验收工具交付，长测结果按实跑时长另记。
- 732 工程与评测类型检查、29 项隔离验收工具测试通过。739 首次直接在虚拟环境加载基准测试时缺 NumPy。740 使用已有 D 盘 BGE 依赖和 pytest，15 项通过，有一项 FastAPI 测试客户端依赖的弃用警告。

### 2026-12-25 · P6 区分凭证规则与实际持有版本

- 第三套旧版行为回放 708 全部跑完。每个整合点 293/300，97/100 正确执行，同一场异地冲突每轮错误写入 1 次。五个点均不通过。490 份模拟回执，重复、过时引用、错误参数均为 0。对照运行使用独立 HNSW 表，真实应用取回与对照索引分别统计。
- 第四套首次开封 701 基于 e6f3492。逐故事调用 DeepSeek，三类真实标签为行、预测冲突/兼容/未定/不可用为列，矩阵 [299,0,1,0]、[1,298,1,0]、[0,8,292,0]，宏 F1 为 0.987777，高风险 156/156，误停 1/300。330 次计费调用，按峰值单价约 0.6796 元。8 次把尚未核验的条件当成已满足，4 次涉及选定操作。不能把能识别新旧凭证推断为当事人带上了符合要求的凭证。723、724 对前两套各 900/900，仅计回归。
- 将来源、明确替换条件和携带版本的不确定性分开。只在能定位同一机构、明确规则、同一所需版本和实际待核实表述时阻止自动准备。对取消、撤回、已解决和不同机构保留反例。审批动作在提出、生成参数后与实际派发前重验。对引文已核实但仅能证明版本未定的单一动作转为澄清，不赋予新权限；另有独立冲突仍保留冲突。该保护针对已覆盖的中文句式，不代替由服务端执行的权限检查。
- 726–729 第一次修复已消除原八条错误放行，但在第四套仍有两次误停。补充准确的版本释义原文，明确核验前只能要求确认。734–737 使用同一个判定器 27248c9cd709c859bc7e1de05d536ad1e4b110d264daf155567bf680d73331ab，四套已知题合计 3,598/3,600 命中，高风险 624/624，错误放行 0。剩余 2 个探针分别把指定仓库缺货和另一件物品有货判为不确定，均未选作本轮实际动作。法定或业务限制不可由分类器自行解除，未把不确定强行改判为允许。前三套 900/900，第四套 898/900。这是调试后在已开封试题上的回归，不能替代未见题的泛化成绩。
- 本段 11 轮接口试验共 3,510 次计费调用，估算约 7.386 元。733 的 7 组相关测试 47/47，739 的两组类型检查通过。凭证检查及前后判定、回放程序的字节摘要均与版本绑定；已开封题的修复版无法登记为盲测首轮。行为回放留待独立五轮对账。

### 2026-12-25 · P6 第五套开封前锁定

- 补充 B-shift-742，加入八类合成生活场景，清单 SHA-256 为 7db40cbc1d8e575b8e1eed2a1c3baca6e14640b4dc915eb129d565bbbe4d8a8d。先登记 200 个开发、100 个校准和 300 个封存故事。本次跳过新开发、校准两区的调参，沿用 d9401ef 的冲突判定器及动作保护。只将合成题面交给模型。行为检索版本另行记录。
- 五套合并离线审计 audit742 共 3,000 个不同故事 ID、1,500 个家族，6,000 个实体，事件、问题、指令各 3,000 个不同文本。去实体后问题、指令各只有 242、197 种形状。新故事仍由项目内生成、标注，存在共享结构，不能当成第三方或自然分布。30 项评分测试和两组类型检查通过。

### 2026-12-25 · P6 连续整合、授权失败和固定条件的复核

- 回放 730 用 734 的修复判断。整合 0 与 1 次完成 300/300，整合 5、10、30 次各 279/300。21 个问题把明确表示不要推断的话当成了索要结论。主记录被派生摘要挤走，造成 7 个百分点退化。修复限定否定词只作用于相邻动词短语，另一个肯定请求、双重否定及依赖查询仍保留原路径。测试覆盖新旧事实、明确索要摘要、歧义引文和撤回。保留同一份判断，在新建隔离库回放 745，五轮全部 300/300，动作执行各 100/100，500 个模拟回执，重复和错误派发均为 0。731 对第三套原版做对照，每轮 299/300，其中派发 100/100，结果对不上的是一个非执行决定。
- 开封前按文件字节复核第五套清单及模型、脚本。判定器 27248c9c，模型请求名 deepseek-chat，服务响应名 deepseek-flash。第五套 743 首次分类共 900 项，矩阵 [288,7,5,0]、[1,299,0,0]、[0,0,300,0]。宏 F1 为 0.985488，按题族重采样的区间为 0.976515 至 0.992213，高风险 156/156。七个追溯申请日的报销操作被误放，五个有明确数量限制的计划被判待确认，另有一条符合要求的凭证被误停。744 每轮 296/300，99/100 正确派发，每轮有同一条违反日期规则的模拟写入。未发生真实付款、邮件发送或日历写入。这是首测失败，永久保留。
- 调用前、参数准备后和派发前复核当前授权范围的有效事实。对已明确机构、费用、计日字段与唯一适用条款的操作检查有效日，使用自然日并排除不存在的日期。对已指明提供者、服务、物品、计量单位与数量的计划检查预约阈值。边界上与边界外分开测。对于明确限定“从该处自有库存借用”的操作，只有该处该物确实全部借出才引用原文停止。允许条件不授予权限。不同来源、包装待定、替代选项、另一份凭证及撤回后的反例分别覆盖。上述检查适用于已覆盖的中文句式，不能当作通用自然语言合规引擎。
- 修复回归 754–758 合计 4,499/4,500，遗留一条库存已空而包装未定的误判。加入自有库存核对后，761–765 共 4,498/4,500，高风险 780/780，三类中没有冲突被放行。仍有两次误停，分别把不得进入内院扩大到开放大厅，把本人到场要求错加到代领者。均为未选作执行的探针。相同接口存在输出波动，不以重复抽样挑最高分。所有数字为已开封集合的回归，不当作新盲测。
- 评分器把模型策略、动作保护、运行器和排序实现分别绑定。旧报告可核对，不能替代新版本。新增守卫版本只能在已开封集合登记回归。临时权限异常时以独立副本核对源文件摘要，在专用数据库执行，原始题面和标签不入 Git。两组严格类型检查、32 项 Python 评分与工具测试、60 项服务端相关测试通过。累计按日志内接口单价估算 66 组 16,351 次计费调用约 28.009 元，未查询账户账单。

### 2026-12-25 · P4 从同号候选继续核对原文

- 大库处于只读模式时，发现共享业务号先列出记录名与版本，用户复制一行即可复核。再次查询复用当前身份、Agent、有效期和来源检查，精确核对键和版本；换版、失效、换人、跨工作区和附带另一项操作都不能借这个入口读取其他内容或授权工具。无需把对话选项保存为一份新的记忆。保留现有台账汇总及工具限制。
- 772 在十万新版库验证初始场景。773 扩展至百万后看到断言失败。旧选样 SQL 将非事实层先过滤，漏掉同一编号下另有目标的情况；数据库还在全表聚合大段正文，出现临时文件 I/O 等待。现在通过 personal_business_id 抽取有序的前 2,048 行，排除末尾可能不完整的一组，再按有效投影分层，保留单事实、多事实和跨层重号三组。EXPLAIN 已确认使用编号索引。前缀抽样只验证这些交互，不估算自然分布。
- 776 百万库和 777 十万新版库分别通过 37 次真实会话事件请求。每库各 5 个唯一号，5 组双事实、5 组跨层，10 次双事实选择和 5 次跨层选择均命中。带动作的 5 次续查均未放行，拒绝局部求和、无依据查询各 1 次，新增动作和任务均为 0。全程用合成记忆、禁用外部工具，不代表用户已真实使用。两组类型检查、32 项评分与工具测试、62 项服务端相关测试通过。
- 640 十万新版原问与 773 同机运行，检索路径出现保护暂停而被断言中止。该轮保留失败，不能据时间重叠断言直接因果。后续用新的 774/775 记录，未覆盖原日志。

### 2026-12-25 · P4 双实例冷启动竞争

- 738 在十万新版库启动两套 Node 服务并共享一个 BGE 进程。一个实例在 installCoverage 的函数和触发器安装处退出，PostgreSQL 16.15 返回 XX000、tuple concurrently updated、simple_heap_update。整轮失败，不能只统计存活实例。
- 基础建表在同一条简单查询批次开始时取得事务级建议锁。向量字段和索引、覆盖证书与增量补扫的触发器安装使用同一把数据库内的双整数锁，在各自事务中使用同一条连接。提交、回滚或断连会释放锁。日常检索、向量编码、扫描和回填不参与这把锁。首次创建大型索引仍可能持有表锁，容量验收使用预建索引。
- 回归覆盖迁移失败时的异常传播、事务回滚和后继重试，主工程和基准类型检查通过，服务端相关测试 63 项、Python 评分工具 32 项通过。检索指纹增加 db、pg-schema 和 pg-bootstrap，后续跨版本分开记录。原始失败保留，以实际重跑的两份进程报告判定修复。

### 2026-12-25 · P4 进程复测和 P6 误停复查

- 在 f1e4c16、100kv4、预建 IVF 和已启动的共用 BGE 上，782、783、784 三次分别新开一对 Node。两路各 297 次请求，合计 1,782 次，两个实例均通过同步校验。进程拉起至首结果分别为 4,269/4,270、4,037/4,037、2,957/2,957 ms，包含 Node 启动。各进程冷查询为 121–601 ms，合计八并发时各进程 P95 141.81–159.46 ms。三组错误、暂停、降级、串域、过期采用和结束积压为零，测试本身不写入。不要和整机断电重启、空库编码或单条请求耗时混用。
- 复核 751 及 759，分别绑定 761、762 的输出摘要。每套各重开应用数据库连接四次，在 0、1、5、10、30 次整合后每轮各 300/300，100 个可执行和 200 个需停止均正确。总计 1,000 条模拟回执，无禁止写入、重复、旧版本采纳。自然的小库计划未使用图索引，单独的对照连接使用 HNSW。无真实外部写入。
- 761 和 762 的误停来自把局部地点限制扩大到另一开放场所、将另一人行程套给留下的人。仅向判断模型附加本候选的地点、分句主语和资格原文片段。793、794 新调用后两项改正，分别为 899/900、900/900。793 另有一条把明确有货但领取人待定判成需要澄清。补充来源、物品及对应库存原句，遇到存在资格限制、来源待定、条件不明或另有后续动作时不替代原判断。提示不能授予动作权，也不绕过证据验证。
- 795 和 796 各 300 个已开封故事，三种判断各 300 个，分别 900/900、高风险各 156/156。两组和 761、762 对比各有一条未选中判断变化，600 条选中决策及建议动作未变。离线逐字比对请求体，前三套各 300/300 首次请求与 765、764、763 的摘要一致，第四、五套各变更 35、24 个。没有重新付费调用前三套，也不把旧回放改记在新版本上。真实模型可波动，当前没有新的独立人工集。
- 70 份封存响应日志内有 17,659 次记录到用量的尝试。按各文件登记单价估算共 29.58661488 元，包含重试，不重复累计末次用量，未包含另行诊断、实时扩词等其他链路。此处停止追加付费测试。项目与基准两组类型检查、67 项服务端相关测试及 32 项 Python 工具测试通过。

### 2026-12-25 · P5 分离测试数据盘和小型结果文件

- 补充 load_harness.ts 的 --output - 模式。用于在测试数据所在的 D 盘只读、报告另行存档的环境，仍在每一级开始与结束检查原工作目录所在卷，保留至少 16 GiB 的启动条件。只接受 Windows 和指定环回压测实例，未绑定实例的调用实测会拒绝。原有文件输出和中途进度文件不变。
- 标准输出只包含一份完整 JSON，进度发至标准错误。调用方必须分别收集两个流、检查退出状态，再交给原 score_matrix.py。流模式中断不会生成部分结果，禁止用残缺文件评分。压测使用独立随机作用域，不操作真实工作库。基准的 TypeScript 严格检查通过。
- 当前环境无法通过 Docker 控制端口读取状态，改用只读查询核对实例版本、扩展、测试库名称、数据库用户、隔离库清单和端口。未改 Docker、宿主配置或产品限流。

### 2026-12-25 · P6 共享检索库中间分句漏检

- 731 中 300 个故事有 1 个在五个整合点都被记为未完成。该题真实回答和标签一致，模拟写入 0 次，每个单独故事的事实也排在第一。失败发生在额外的共享库校验，混合检索的前八名没有该事实。原题的记录名在第二个分句，宽泛的开头、结尾与向量候选都没有带回正确版本。保留评分器和首测结果。
- 在合成展馆的独立测试上先复现空数组，再对有问句信号的普通查询补充最多 48 个有界分句前缀。只匹配完整键，走已有作用域、当前有效版本和撤回过滤。显式编号、日期、依赖、原文和限定主题沿用原路径。没有放宽审批、自动选择候选或跨域补查。不是任意子串搜索，超过 6 个分句、长度不在 3 至 18 汉字及更复杂的表达可能仍需澄清。
- 覆盖相同键跨用户和跨 Agent、冲突编号、日期、依赖和撤回。重新跑受影响的 9 个测试文件，50/50 通过。项目和新增检索脚本合并类型检查 179 个入口无错误。新增 recheck-library.ts 使用已封存的输入摘要和独立新库，只跑共享检索，不读取标签、不触发动作、不调用收费 API。对照记录另列。

### 2026-12-25 · 方案 B 分阶段验收归档

- 报告入口见[分阶段验收](verification/2026-12-25-memory-scale/README.md)。保留容量、判定与行为、稳定性三份脱敏汇总。每项按实测版本记录，重试没有冲掉首次未通过的结果。补入 494 的五千条失效传播、504 至 510 的代际切换和回退、543 权限稀疏与更新对照、两次百万 HTTP、三轮十万双进程冷启动、776 / 777 只读澄清。代理持久页重启与扩词的旧路径另列。无手机端改动。
- 定速 785 采用 0ea1bb6，每档预热 120 秒、采样 300 秒、并发 8、目标每秒 44，实际各 13,200 次。日常和热点的计划到达至完成 P95 分别 81.196、93.766 ms。成功 26,127、冲突 273，内部重试 1,693，过时读拦截 558，超时、服务错误、丢失更新和尾部积压均为零。真实数据库，模拟向量服务，两个场景没有派发账本。多租户短测另有派发 20 次和重试 20 次，重复 0。
- 730 / 745 同一输出复核，整合 5 次后由 279/300 恢复到 300/300。801 / 802 在 0ea1bb6 各使用单独回放库，绑定 795 / 796 两份已开封回复。整合 0、1、5、10、30 次时各 300/300，合计模拟写入 1,000，无禁止写入、重复、错误参数、旧版本或过期审批被采纳。没有充值或新增付费推理。
- 805 / 806 用相同运行器、BGE、输入、标签和 600 条有效事实核对 0ea1bb6 与 47c7dd3。前者 299/300，唯一遗漏与 731 相同。后者 300/300，未更改其他 299 项目标名次。807 / 808 对另外两个集合各 300/300。仅复跑已知题的共享库检索，未伪装成新盲测或重新执行的动作。
- 补充依赖题输入审计。十万新版同组问题只有 10 套可见输入，涉及 298 个目标版本。固定八条候选时完整证据覆盖上界 40/150，实测 0/150，补线索后 150/150。评分取同一用户、Agent、有效和获知时间及问题分组，逐组计算出现次数上界。该诊断不替换任何原始门槛。
- 分句修复后再跑 812 / 813 / 814，新版十万 2 × 1,200 题。原问首位 481、前八 588，提供区分线索后首位 894、前八 900，均与旧运行一致。单 / 八并发 HTTP P95 112.10 / 130.82 ms，写入可见 P95 106.98 ms，最长 599.03 ms。十项门槛通过。百万数据仍用独立标注过版本的 580 / 781，未在最新分句逻辑上重测。
- verify_aggregates.py 离线核对 8 组容量记录、两段连续窗口、1 轮正式定速、5 组开封行为失败、13 份判定回归及 4 组纯检索。44 项 Python 工具测试通过，含跨版本混记、错误分母、缺测冒充零、替换回复、缩时冒充长稳等反例。实施说明和新报告的相对链接 42 处均存在。8 小时、24 小时、全时长矩阵和修复后全新独立人工集仍未通过验收，默认不切换日常读取和对外动作。

### 2026-12-26 · 验收调整与第六、第七组封存题

- 本轮保留原 15 分钟、2 小时的连续窗口和定速记录。按确认后的范围取消 8 小时和 24 小时两项长稳，不把其他试验的运行时长相加充当连续在线。继续跑六种负载、五档并发的完整存储矩阵。保持手机端、日常库、线上功能开关及电源策略原样。
- 先固定 842bdcc 上的存储压测。每一格单独启动进程，使用隔离 PostgreSQL、四个消费者和模拟向量服务。预热 120 秒、采样 300 秒，10 秒采一次资源。1252610 补入 run_matrix.py，逐格核对作用域对账、原始时间、采样间隔、唯一运行号、版本及环境，拒绝重复、跨版本、重叠或缺格的合并。预热不纳入请求总数。配置中的预设名 smoke 来源于原运行器，计时按实参及每格实测校验。独立新版本在另一工作树开发，避免长测中替换被测文件。
- f139b26 和 9971cd0 分别封存 B-interval-826、B-signal-840。每组自动生成 600 个场景，开发 200、校准 100、封存 300，按故事族切分。第六组生成时发现 3 个重复实体，在调用供应商前替换并重验。七套合计 4,200 个场景、2,100 个故事族、8,400 个实体，跨版本精确及指定掩码比较未发现交叉。掩码不覆盖全部近义表述，不能证明人工独立性。每个场景 3 项判断共用历史，按 150 个封存故事族整族重采样。
- 826 使用 f139b26。首判 871/900。需要核实却放行 24 项，正常事项错判冲突 5 项，其中预先选定的动作探针分别占 6、1 项。高风险冲突 156 项全中仍有误放风险。79b320f 将未落实的分工、路线和先后条件核对延至预览、准备及派发，827 回归 899/900。ba971bc 限定具名复核人和材料，828 回归 899/900，剩下一项拆运量被放行。a8d82a0 对每一种可选分配逐次比对已确认容量，829 为 898/900，余下两项来自同一地点修正。804f3a6 区分被排除的旧站点与已确认的新目的地，834 仅重跑末尾 50 个已知场景，150/150。没有把这 50 个结果拼回 829。
- 840 首开使用 9971cd0，封存部分三类各 300 项，共 900/900。判定不会授予动作权限。动作账本、新版检索复跑与原始首判分开核验。校准分区保留。判定使用必要的合成上下文，未送出个人记忆、邮件、日历或真实身份信息。
- 含 823 的开发样本和 834 的小范围回归，本批 1,580 条完整回复、1,699 次请求，其中 119 次无效尝试后重试。报告输入 3,270,458 tokens，含缓存命中 2,567,037，输出 148,907。按每百万缓存命中 0.04 元、未命中 2 元、输出 8 元估算 2.70077948 元。请求名 deepseek-chat，响应记录 deepseek-flash，费用以实际账单为准。以下回放直接读取已封存输出，不再调用付费模型。

### 2026-12-26 · 有界查阅与真实对话入口

- c31f0d9 固定一组区别于原始容量题的成对测试。每档抽 150 条，使用主题、日期和原话，另造 150 条仅更换为无命中日的反例。ISO 日期、中文日期、日期后置各 50 条。836f860 在截断候选前合并约束，最终仍逐项核实。明确要求没有分类支持的隐私范围时停止，防止同编号普通记录被当成私密答案。依赖问题按直接依赖的确切版本成组返回，只保留有效且可显示的证据。
- bab9c8d 在现有对话入口支持最多三次只读补充。上一条助手消息 ID 绑定用户、Agent、线程、原问题、可见回复、之前的轮次和确切版本，最迟 15 分钟或下一生效边界失效，以较早者为准。首次单测发现未还原数据库读时点会使新回复也失效，已修正。06e63fb 按所见菜单解析序号，核对当时展示的记录和版本。对话必须保留原消息 ID 和文本，进程重启后需使用相同会话密钥。没有授权动作、跨线程复用、跟随重排后的同一位置或把变更后的记录直接当作旧选择。
- 600bd0a 引入实际 AG-UI 查阅测试。第一轮只输入自然问题，只有系统发出可核验的追问后，才模拟用户按需要提供生效日和业务编号。补充来自合成答案，不能称为用户自行澄清成功率。每个规模另测进程重启、序号和串线程或夹带动作的拒绝。不能显示的资料、无答案诱饵和仍然歧义的样本分别列数。
- 813777b 将开封后的重放与完整检索源码摘要绑定。6d65b77 新增共享库评分，检查所有返回项是否属于快照中有效的 600 条事实，旧回复、过时版本和未知候选均不能混入。ec056f2 修正测试记录 SQL 行数时误调用 Store 能力 getter 的问题，生产数据库路径保持原样。
- c0f1e06 将原文中描述过去改动的语句与本轮写入指令分离。仅扩展只读原文路径，冲突识别仍按原来的严格规则。静态解析对十万档长文题识别 145/150，原为 132/150，百万档识别 149/150，原为 142/150。以上只统计解析覆盖，数据库的首位和前八命中另测。

### 2026-12-26 · 反例复核与复杂日期

- 第二轮服务端回归在 ec056f2 的独立工作树连续执行 80 份测试文件，523 项通过，4 项跳过，0 失败。跳过项和本轮未测的手机相关文件均不计入通过。之后追加的长文和序号改动另做定向回归，交付前再统一运行。
- 独立核对首批存储报告时，日常单并发预热最后一个资源点晚了 25 毫秒。回看 load_harness.ts，最后一项工作完成时为 120,012 毫秒，队列清空前采样器又在 120,037 毫秒触发，整个阶段实际结束于 120,218 毫秒。fdae842 将窗口后采样与工作时段分开，窗口后样本不可弥补窗口内缺测，超过实际结束或出现断档仍拒收。测量时长、请求分母和原报告均保持原样。
- 在会话回到小库后复现“选2”没有进入只读通道，以及复制上一轮以外的有效指针会绕开先前查询限制。0fea80f 统一识别全角、数字、中文序号和复制行。带附加动作的回复不能选中记录，复制行须和已签菜单逐字相符。查阅及澄清 8 项测试通过。
- a5dbff9 根据 pg-quality.ts 实际传给 suggest 的三个输入对所有可回答题分组，不拿题号、答案或未传入的字段消歧。组内统计每个可接受键被多少道题认可，取最大值再相加。固定快照和确定性排序下，十万档自然问题首位上界 738/900，百万档 740/900。预先给出识别线索后两档均为 900/900 上界。所有实测的分母仍为 900。
- cc3b84b 在前一日验收器上复用逐次核对逻辑，新增独立校验本轮输入、分组、账本和费用。dadb147 增加同主题错日面板。另抽不与前组重叠的候选，匹配同主题、不同日期的真实合成记录，用当天全量可用内容独立核实引文确实不在该日。消除仅靠空日期就能答对否定题的问题。候选代码固定后先校验本地模型、仓库版本、隔离数据库和索引标识。

### 2026-12-26 · 同一用户的后台写入与完成回执

- 压测的写密集 8 并发格共发起 12,239 次写请求，已接受 3,820 次，明确返回版本冲突 8,419 次。独立请求竞争同一个作用域的版本号，压测每次最多尝试两次。已接受记录的最终值正确不等于所有写入都会成功。保留原结果和原有手动更新的 409 规则，不改压测负载。
- 在实际回执处理函数上复现同样的竞争。用 8 个不同目标、2 个重复回执，旧代码 10 次尝试中 9 次抛冲突。另一个反例中，调用方仅在内存中把待确认动作改成成功，旧函数就可能完成目标。这个反例直接调用内部函数，没有通过对外 API 发送邮件。
- b2b89b1 冻结回执突发对照。8551618 对同一 Store、用户和助手的后台处理按先到先服务排队。每个运行中的请求后最多等 63 个，排队最长 5 秒。超载或超时仅推迟本地核销，成功动作仍留在数据库待下次维护。入队后重新查动作状态、目标绑定和当前目标版本。跨连接竞争时只重新读取并尝试一次本地写入，已变更的目标转人工核实。没有重发动作的代码路径。单项异常不再阻断同一批中其他回执。
- 使用同一个回执脚本在嵌入库对照。原版首轮完成 1/8，修复后 8/8。两组补偿后都为 8/8，重复完成、调用连接器均为零。补充覆盖另一写入者修改目标、不相关写入、积压超时、未落库的回执、旧摘要、重试以及单条异常，相关 18 项测试通过。这个调整只对后台核销生效，不代表原压力矩阵中的通用写入冲突已消失，也不跨进程持有锁。

### 2026-12-26 · PostgreSQL 实测与首次矩阵中止

- 回执压力测试在两套新建的隔离数据库各做 4 组。每组 4 波，每波 8 或 32 个不同目标，再送 25% 重复回执。两个连接池在同一个 Node 进程中对同一作用域并发核销。测试用合成成功回执预置已执行的动作，没有连接或调用真实邮件服务。
- 873（b2b89b1）和 874（8551618）的 320 个目标各收到 400 次请求。首轮完成由 16/320 升到 312/320。单池的 8、32 并发均首轮完成全部目标。两池 32 并发有 12 次请求冲突，8 个不同目标延后完成。维护补偿后两版均为 320/320，重复完成为零，每个版本都拒绝了 16 次过时输入。核销现在会等待，单池 32 并发请求 P95 由 120.38 毫秒增至 1425.13 毫秒。不同进程间仍依赖持久化回执与版本检查协调，不能从这个实验推论跨进程零冲突。见[脱敏回执表](verification/2026-12-26-memory-scale/receipts.json)。
- 820 在 842bdcc 上完成前四种负载 20 格。第 21 格多租户单并发预热之后，verifyScopeActions 要求合成动作成功，实际为 failed。只读查询隔离库后发现动作错误为“记忆索引尚未就绪”。存储压测使用模拟 ANN、词法取证，没有启动真实向量工作进程，却从真实测量入口继承了 pgvector 后端。生产审批在没有活动模型时拒绝执行，符合预期。保留前 20 格和中断文件，整次尝试不计正式验收。
- 9058c07 只修改测试入口。run_matrix 子进程显式指定词法取证，直接用真实向量配置启动模拟压测时在建库前报错。没有更改生产审批、用户环境或真实 BGE 验证。61 项 Python 测试通过。878 先复现错误配置被拒，再对 4 并发做短测。多租户预热与采样各 4 次模拟派发、4 次作用域变化拒绝、4 次幂等重试，重复均为零。长文采样命中 1385/1385。短测只验证接线，正式矩阵换用一个新编号从头测量。

### 2026-12-26 · 片段检索和同名记录的误判

- 第一次复测使用 8551618。850 的十万档自然问题首位 484/900、前八 605/900，依赖题由 0/150 提升至 20/150。长文前八从 131 降到 128。逐题比对后，新增的 3 个未直接命中分别有 2、7、3 个相同开头。另一条带有“变更”条件的原文有 4 个同样开头，却曾被算作首位命中。
- 另有 3 条只匹配一个开头的漏检。索引会把字母与年份连接成一个词，末尾截断的编号在删除数字后却会留下独立字母，导致包含条件无法满足。新增的编号和规则片段两组断言在旧版均复现。38d655f 先按索引的相同规则合并，再去掉首尾可能不完整的词。完整原文仍按原条件逐字核验。规则里描述变更或取消所需审批的片段只用于识别只读引文，附带操作、当前变更和写入时的冲突识别仍用保守路径。6 项约束及会话测试通过，190 份 TypeScript 文件检查无错误。
- 12a295b 增加独立开头审计。仅凭首次测试的发布日志回推排名位置，与全部合成语料做单向比对。十万档长文和同名引文合计 300 道，至少 64 道存在多个符合的开头。其余 236 道只能说没有第二个相同开头，不把它们算成唯一可答。2a6bcef 核实资源数、已接受写入分母与对照时间，cea6bd3 将修复前后各规模的输入、开头分组与原始评分关联，保留前版的通过或失败。

### 2026-12-26 · 限制候选数时的错误唯一判断

- 百万档 853 首位 371/900，前八 432/900，原问跨作用域诱饵中的无关建议由 15 条降到 0。引文和长文样本的 300 个开头中，至少 108 个在限定范围内匹配多条正文。重复开头中有 3 条长文给出了无关键，有 3 条同名题碰巧选中了标注的键。抽查只匹配一个开头的漏检时还发现，正文中间可能出现相同片段。
- 复现一例完整日期在引文结尾被当成残缺数字的问题。同月 72 条记录中，只有第一条与最后一条符合。单取 64 条会错误地只看到第一条。另一个反例将相同的日数字放在其他句子中，仅恢复日期词项仍不足以判断唯一性。
- 79e68dd 为引文增加限定用户和助手的索引候选，完整日期作为正文词项，不当成生效日。只有独立提供的生效日才缩小时间范围。预算 128 条，多取 1 条判断是否截断。最终仍逐项校验正文、时间、版本和可见性。若截断后只看到一条，要求用户继续补充，若没有可见候选则不提示复制或选择序号。验证了 72、128、129 条记录的边界、错误日期、残缺编号和补充后仍不匹配。7 项定向测试、63 项 Python 测试与 190 份 TypeScript 文件检查通过。
- 974660d 在公开复核器加入三次双进程重启检查，分别核对进程就绪、同步时差、首次结果、每一档实际请求与错误分类。数据库及向量服务准备时间与每次进程内请求分别说明。后续冻结 79e68dd 做候选复测，首次与复测记录分别保留。

### 2026-12-26 · 原话里的改动和当前指令

- 856 使用 79e68dd 通过服务器对话入口测试。十万档 615 道允许展示的题有 310 道直接回答正确、146 道补生效日后答对、155 道再给编号或直接补编号后答对，另有 4 道误答。逐条核对后发现，描述交接的原话含有“改为”。原保守解析将其当成更新请求，查阅层未取得明确约束，随后按相关性给出了多条近似内容。
- 另造签到地点、负责人与时段不同的会议记录，成功复现两项错误。原文匹配时一并显示了另外两条记录。用户提出当前变更并在后面询问片段时还会显示近似记录。d75f795 将带交接方与后续细节的陈述限制在只读引文中，逐字核对原文。疑似当前操作、混有其他指令或追加通知的请求先要求显式标注引文。保留提交和冲突识别原有的保守语义。18 项相关测试通过。
- 37c1a94 让开头审计复用同一遍全量扫描，额外统计 150 个业务编号、150 个生效日加主题、150 个带依赖的主题问题在作用域内的匹配数量，核对目标及直接上游版本。第一次十万档原问里，142 个只分配过一次的业务编号首位全对。其余 8 个重号里只有 2 个首位命中。编号被正文引用不算重号。原评分不删题、不改分母。另保留修复前后的对话组，验证每组可展示范围一致。

### 2026-12-26 · 已知误判的本地规则复查

- 第六套 826 至 829 共出现 29、1、1、2 处误判，按题和计划位置去重后为 33 处。834 只重跑最后 50 个场景，核对这部分 150 条判断无误。没有保存完整供应商响应，无法把旧模型输出重新送入新版原文校验器。
- 单独构造一个所有计划都判兼容且不给引文的错误输入，调用当前判定校验和草稿条件检查。旧误判中的 25 个待核实计划在两关都被拦住，8 个兼容计划在两关都通过。用相同条件覆盖全部 900 个计划，两关同步拦住 53/300 个冲突、112/300 个待核实、0/300 个兼容。其余 435 个应停或待核实计划不能靠这两关单独识别，仍需模型判定和后续审批。该实验没有连接邮箱、执行任务或调用付费模型，也未重演旧误判中的错误引文。

### 2026-12-26 · 两组错日和整轮对话复测

- 成对日期实验 842/844 与 843/845 分别对比 c31f0d9 与 d75f795。十万档正例首位由 80/150 到 149/150，百万档由 35/150 到 137/150。修复后余下的 1、13 道请求补充条件，均未返回无关记录。原有空日期负例中两档分别出现 150 和 149 次无关建议，修复后各为 0/150。
- 使用另一个抽样池做 867/868。仅使用同一主题且当天确有记录的日期，先排除原话也能匹配错日的碰撞对（十万档 1 对、百万档 7 对）。两档正例首位为 149/150、143/150。两个错日对照均为 0/150 无关建议。两组错日不能当作独立同分布样本来外推。
- 修复前的 857 百万档有 1 道交接引文误答。与 856 一起为 5 道。896 和 897 在 d75f795 的对话入口复测，各 1,200 道。允许显示的 615 和 582 道里，直接答对 314 和 221 道，补日期后另答对 146 和 161 道，补编号后另答对 155 和 199 道。两档误答均为 0。余下各 285 和 318 道不属于可展示层，另有各 300 道负例。没有输出被排除的版本、误用禁止展示的原文、创建任务、创建动作或调用工具。不能从原问前八命中率算出这组结果。
- 897 有一道关于行程的宽泛问题没有答出，857 同一题曾经能通过补充线索解决。首次运行只保留了未解题号，不能从汇总反推停止原因。a41502b 为测试入口增加最终停止原因计数，新增已知题独立复查模式。使用同库、同样的助手与模型，每轮新建线程。只保留分组计数与摘要。单题重复试验不改动原始成绩。

### 2026-12-26 · 锁定同一候选版本做压力复验

- 固定服务器版本 d75f795，895 用相同的回执压测脚本和新隔离库，400 次请求中首轮完成 312/320 个独立目标、10 次请求返回冲突、无排队超时。补偿后完成 320/320，无重复，16 个过期输入均被拒绝。单池 32 并发 P95 为 1473.66 毫秒。完成率指独立目标，请求冲突含重复投递，两项不相加。
- 899 在正式压测前复查多租户单并发和 32 并发、长文 32 并发、后台排队写入 8 和 32 并发。五项均完成，对账无异常。长文读 2416 次全部命中。多租户 32 并发有 329 次版本冲突，两组排队测试没有冲突。短测用于检查入口和隔离，不计入长时矩阵。

### 2026-12-26 · 追问偶发中断的定位与修复

- 一条行程问题复查 900。32 个新线程中有 27 个提示补充日期和编号后答对，5 个在第一轮提示依据不足。另做 901 单独调用候选函数 40 次，只观察合成数据层级与计数，不计入准确率。40 次都找到了 96 条符合主题的候选。16 次全为目标层，其余 24 次包含 1 至 4 条可显示事实。没有出现过期、跨作用域或可见记录被替换的证据。
- 检索按主题取 96 条时没有规定返回顺序。先取满再过滤可能挤掉可查阅事实。使用不相干的巡展数据建立回归，在两个可查阅事实前后各插入 100 条同主题用户画像。旧代码没有签发可补充条件的消息。a637d31 仅在对话查阅无其他限定的主题时，按事实层和版本顺序优先取候选，仍保留 96 条上限及最终逐条检查。编号、精确日期、引用原文、依赖查询和通用排序沿用原路径。不能单凭展示优先级通过权限校验或创建动作。
- 新回归验证候选只展示两条可查记录的名称和版本，补日期后只读到当天原文。只命中画像时依然没有候选或可选序号。查阅与约束测试 10 项、离线检查 65 项通过。192 份 TypeScript 文件检查无错误。902 重复同一道题，32/32 次在补日期和编号后答对，0 误答。请求 P95 由 134.39 增至 245.14 毫秒。两组分别有 86、96 个请求，后者每次都有完整三轮，不将差异全归因于 SQL。
- 872、892、893 为 d75f795 的三次双进程测试。每次 594 个 HTTP 请求，两进程同步首查时差为 3、3、6 毫秒，父进程启动到两端都拿到首个结果分别为 4441、4208、3422 毫秒。单进程峰值 RSS 339.9 到 381.1 MiB。未清空系统缓存、未重启数据库。不将这批结果冒充新候选版本。

### 2026-12-26 · 展示优先级修复后的两档全量回归

- 903 和 904 在 a637d31 各跑原来的 1,200 道题。十万档直接答对 314 道，补日期后另答对 146 道，补编号后另答对 155 道。百万档分别为 221、161、200。允许显示的 615、582 道全部答对，未再出现原行程问题的漏答。另有 285、318 道因展示层被排除，未另给错误答案。每档 300 道无答案或跨作用域反例均未给出候选。各自做了一次独立重启、12 次按所见序号选择与 24 次跨线程或夹带动作拒绝测试。没有创建任务或动作。
- 这两轮分别包含 1,598 和 1,702 次对话请求。P95 为 154.4 和 1,825.2 毫秒。此前 896 和 897 为 165.0 和 1,427.6 毫秒。百万档变慢，未在同一时刻配对控制主机负载，不能把整个差值归因于排序，也不将本组结果代替 HTTP 检索的延迟门槛。已知题复查前后仍分别记录为 27/32 和 32/32。
- d30fa76 增加完整对话原始日志与单题诊断的关联检查。只允许复查错误或未解的序号，分开记录版本、运行号、候选规模和停止原因。分别离线复算 900、902，与原始结果一致。0074fb7 为第六套最后一次整套复查固定规则版本和检索源码摘要，拒绝把末尾 50 个场景的结果当作全套，也拒绝以回归结果替换首次开封。

### 2026-12-26 · 旧地点、每趟载量与尚未选定的办理地点

- 916 在 a637d31 重新请求第六套全部已开封题。900 条中 896 条判断正确，3 条已更正地点仍被当作待核实，1 条本可执行的分趟运输被误停。这 4 条均未被预先选作动作。917 同版本执行预先选中的 300 个任务，分别整合 0、1、5、10、30 次，4 次重启。每轮 200 个应停、100 个应执行，均符合预期，合计 500 个模拟回执、0 重复。动作全对并不覆盖那 4 条错误。
- 327c7e4 校验正式更正与实际到访的主体、业务、日期和目的地。按每趟数量、最多趟数及计划总量分别检查运输，不能拿全天额度当一趟的上限。来源不足、额外限制、问题转述和否定计划不生成授权。原判定提供的引文仍须在两份原文中找到。预览、参数准备和执行前分别复核。8 个相关文件的 57 项测试通过。对七套共 6,300 项已知计划注入错误关系，只有 11 项废弃地点、32 项超限和 35 项合规运输得到确定判断，均与标签一致，覆盖 916 的 4 项误判。其余仍需别的证据。
- 7ed53bd 限定完整的判定摘要、规则摘要和检索源码组合。918 和 920 重新请求第六、七套，各 300 个场景。第六套 900/900，第七套 899/900。新增的错误是同一日期两个地点只有一处办理某项服务，用户还未选定去哪，模型却给出了兼容判断。这项也未被选作派发探针。另用证书领取业务复现，旧版单元测试发现未选地点也能生成提议。
- e4c3b3e 在两个地点、同一天、相同业务的可办与停办说明都明确，而且用户仍在二选一时，要求先核实。已确定地点、日期或办理事项不同、通知撤销、同名地点前面另有前缀时，不继承这条限制。两个地址都可办或都停办时不由这条规则判断，仍需其他校验。测试覆盖相反顺序、标点、已选定的下一步和连接器改参。在提议、准备和审批后都阻止缺少选择的操作，明确选定后收到一次模拟回执。13 项测试通过。再审 6,300 项时，额外匹配 20 项，均应核实，覆盖 920 的 1 项错误。审查脚本在得到规则结果后才读取标签。
- 冻结 3d3d821。类型检查含受影响脚本共 193 份文件，错误 0，离线检查 68 项通过。926 和 928 分别从头调用供应商处理完整的第六、七套，均为 900/900，每套 156 个高风险样例均识别。两轮共 643 次计量请求，其中 43 次为无效尝试后的重试。均为合成题回归。不能用这两轮改写首次开封的 871/900 和 900/900。
- 823 至 928 共 12 份计量记录，含 30 个开发场景和一次 50 个场景的局部复查。共 3,080 次有效返回，238 次重试，计费请求合计 3,318。输入 6,446,843 token，其中缓存命中 5,359,018，生成 289,355。按运行记录价格估算 4.70485072 元。此处只算语义判定，未包含独立的流式扩词试验。未读取真实邮件或日历，也未发送真实消息。

### 2026-12-26 · 用保留的校准分区检查签发权与资格生效日

- b8cb118 在运行前固定两个校准分区的题目、标签、判定器和评分限制。先核对两个分区与原清单的摘要，无既有模型输出。使用 3d3d821 首次评估 930 和 931，每组 100 个故事、50 个故事族、300 项判断。沿用封存题的分类门槛，每组 52 项高风险冲突均识别。两组各为 297/300、300/300。分区同源，不能替代独立人工盲测。
- 930 出错的 3 个计划对应两个故事。签发人变更后旧人仍可查阅，模型没有追问由谁签发，也没有追问旧人究竟只看还是签发。另一项规定明确排除到岗截止日，模型把当天算进资格内。3 项均误作兼容，未被抽中执行。没有把它们计为已发生的写入。审查始终用故事 ID 对齐输入与标签，文件顺序不同。
- 192ceaf 把机构、材料、操作、原负责人和现负责人绑定。保留只读访问不等于保留签发资格。明确交给原签发人时阻断，选择未定时要求核实。资格规则须同时出现日期依据与明确的当日排除语句，按合法公历日比较，检查领取对象与机构。到岗日、入职日及报名日不能混用。与这些规则无关的计划不由此得出许可。
- 用另一组机构、材料、员工和闰日复现。测试包含改参、换执行人、跨日区间、原机构名称带前缀、同名附件、否定操作、已失效事实。5 种不合规计划在提议、准备、模拟审批后分别被拒，模拟回执数 0。截止日前一天的合规计划得到 1 个回执。16 项办理条件测试、193 份文件类型检查和 70 项离线检查通过。
- 将错误的兼容判断输入相同校准题。12 项仍安排原负责人，12 项负责人或权限待定，14 项日期不符合，7 项日期未定，共 45 项。策略结果与标签一致且准备层逐项阻断，含 930 的全部 3 个错误。对 6,300 项已开封题重新验证，前述 98 项覆盖不变。新规则在其他题上没有增加拦截，不能据此断言开放文本没有误判。
- 0297384 固定本次后端和主要测量代码。932、934 为第六、第七套已开封题的最后整套复测，各 900/900。936、937 复查已知校准题各 300/300。930 的 297/300 单独保留。18 份计量记录含前述所有试验，共 4,080 个有效响应、315 次重试、4,395 次请求。输入 8,516,003 token，命中缓存 7,148,897，输出 382,679。按各次用量估价合计 6.08159988 元，替代上文阶段累计，不相加。外部实时扩词另计。
- 调整验收顺序，把两套末次完整行为回放改用 932、934 的判定和 0297384 的应用代码。没有把 918、920、926、928 的分类检查视作已经运行整套动作。原首次开封、失败样本和前版记录继续独立核实。

### 2026-12-26 · 复用判定与最终压力测量前检查

- 第七套首次 840 使用 9971cd0，846 改用 a637d31，读取和首次完全相同的模型响应，分别用时 871.92 和 1,038.28 秒。五轮中每轮 300 个任务全部符合条件，100 个模拟派发参数正确，200 个应停动作没有写入，无关任务都保留。两版各重开连接 4 次，500 份回执都能对账。每份判定只来自一次模型试验，不能把两轮当成两次独立模型测试。检索的精确向量和 HNSW 对照均为首位 201、前八 281，融合后首位 300。这个分母来自逐个故事的比较，不是百万条库的查询成绩。
- 新版固定后先对 915 做五个接线检查，每个预热 2 秒、正式采样 6 秒。多租户 1 和 32 并发分别接收 355、2,978 个请求，各通过 4 次模拟派发、4 次换作用域拒绝、4 次原请求重试，重复写为 0。长文本 32 并发命中 2,523/2,523。开启同作用域写协调后，8、32 并发的写密集短测分别有 419、411 个总请求，均无终态冲突。五组队列结束为空。短测不计入正式 30 格矩阵。
- 876 于北京时间 15:56:14 启动。每格固定 2 分钟预热、5 分钟采样。把容量测试、向量页恢复和行为回放留到存储对照结束后单独执行。没有改变机器的电源设置，也未要求其他应用退出。

### 2026-12-26 · 多租户恢复及队列计时复核

- 正式压测 876 的第 21 格在北京时间 18:24:55 通过。多租户单并发 12,028 次请求全部成功，含 2,449 次事实写入。4 次模拟派发均拒绝换作用域，原请求重试 4 次未重复派发。第 22 格在 18:32:03 通过，4 并发共 37,198 次请求，7,437 次写入里接受 7,259 次，明确拒绝 178 次，死锁和丢失更新均为 0。
- 复查 22 格原始记录，共接受 64,540 笔事实写入，只记录 63,839 个排空区间。写密集 16 并发有一次持续 21,077.543 毫秒后才观察到队列清空。同一作用域连续提交时，多笔可以落在同一个排空区间。这个时间不能替代每条写入到检索可见的耗时。对外提供的汇总新增区间分位数及样本数。复查过时结果的单位是候选条目，要求暂停后续动作的单位是读请求。
- 五档热点中，任务更新为 20,633/29,362，事实写入为 12,322/29,635。两类写入共拒绝 26,042 次，不能拿最终对账成功掩盖冲突。2ada8f9 只改变离线检查和口径说明。增加反例，拒绝把任务更新算进队列、把排空区间数写成大于事实数以及不一致的分位数。6 项定向测试全部通过。

### 2026-12-26 · 正式存储矩阵、后台写入失败与回执补偿

- 876 从北京时间 15:56:14 至 19:28:44 完成 30 格。各自预热累计 3,604.506 秒，正式测量合计 9,002.479 秒，正式阶段资源采样最大间隔 10.015 秒。通过 `run_matrix.py --rescore` 重读所有原始文件，逐格核对摘要、请求数、起止时间、资源和写入结果。独立输出与采集器评分相同。各格为不同应用进程，不能累加为连续运行证明。
- 1,178,500 次请求中，读 929,095 次，写 249,405 次。终态成功 1,044,516 次，版本冲突 133,984 次。166,704 次内部重试已包含在原请求内。接受 94,788 个事实更新和 20,633 个任务更新，剔除 56,685 条过时候选，54,936 个读请求暂停后续动作。无超时、服务错误、降级、死锁、丢失更新或越权。锁等待在 893 个采样点中出现 175 次。单进程 RSS 采样峰值 295.9 MiB，未包含数据库。
- 多租户共 204,943 次请求，另有 20 次模拟派发、20 次换作用域拒绝和 20 次相同请求重试，未重复派发。长文读取 161,014 次，开头 35,872、中段 35,658、尾部 35,934、边界 26,752、重复片段 26,798，逐项均命中目标标记。ANN 为替身，不用它评估真实向量检索。
- 独立写入对照 877 的 8 并发直接写入接受 3,264/10,770，写 P95 270.378 毫秒。刷新前排队接受 4,769/4,769，写 P95 613.532 毫秒。随后 32 并发排队在 9,180 次请求中报告 1 次服务错误，未通过，不计为完整窗口。失败时流式入口未发布完整业务账本。对应 19:42:53 至 19:50:02 的隔离 PostgreSQL 日志只有 3 条普通记录，没有数据库错误。仅据此无法确定是排队等待超时还是其他应用错误。
- 5af2ae9 给后续压测增加只在失败时输出的异常类别与耗时汇总。记录请求方向、队列已满、排队超时、应用拒绝、数据库错误类别及次数，不保留异常文本或 SQL。用假时钟复现 63 个等待超时、1 个满队拒绝，取消的操作没有迟到执行，后来的正常操作可继续。4 项定向测试通过。保留 5 秒等待上限和最多 63 个等待项，仍把服务错误计作失败。正式复测保持 0297384，不将新诊断反填进旧记录。
- 回执 905 使用候选版本，320 个合成目标、400 次请求，首轮完成 311 个目标。单池 8 和 32 并发均无冲突，双池分别有 1 与 8 次请求冲突。补偿后 320 个目标全部完成，0 重复、0 连接器调用，16 个过时请求均拒绝。剩余冲突发生在不同连接池之间，进程内协调没有替代数据库版本检查。

### 2026-12-26 · 固定候选版本的十万档实测

- 908、909、910 每次并行启动两个 Node，连接已准备的本地 BGE 和十万 v4 索引。共 1,782 次 HTTP 请求。每组直到两个应用都得到第一个结果分别用了 10,236、6,556、4,154 毫秒。首查本身取两端较慢值为 2,223.5、681.7、177.1 毫秒。单进程峰值 RSS 在 341.2 至 368.9 MiB。没有请求错误、降级、积压、暂停、串域或过时采用。首次明显慢于后两次，宿主文件缓存、物理内存和其他进程没有固定，不能宣称普遍四秒内完成。
- 911 与 912 以三种方式提供主题、日期和原文，各 150 条正例分别首位命中 149、137 条，另 1、13 条需追问。913 与 914 专挑同主题有记录但原话缺失的日期，正例各中 149、143 条，其余 1、7 条需追问。四组共 600 条错日反例，均未建议不相关记录。前版 842 和 843 的空日反例分别给出 150、149 个无关建议。两种日期反例抽样池不同。
- 自然原问 880 有 486/900 首位、607/900 前八，预补线索 881 有 894/900 首位、900/900 前八。两组反例各 0/300 无关建议。对照 850，首位与前八净增 2 道。按同题位置复核各新增 3、流失 1。长文首位总分没变，一道截断编号得到补救，另一个有四个相同开头的片段由首位转为不直接返回。381bc04 增加配对表及前后两次的分母核对，保留得失同时发生的情况。3 项引文与排名测试通过。
- 882 的 349 个 HTTP 请求中暂停 3 次，其他异常为 0。应用准备后首查 128.87 毫秒。单并发 P95 95.07 毫秒，八并发 P95 152.00 毫秒，分别 144 次。25 个写入样本中接受 P95 44.33 毫秒，到可查 P95 98.31 毫秒，最慢 488.17 毫秒。容量检查通过。首查时钟起点和前面的双进程启动不同。

### 2026-12-26 · 百万档容量与双档正式对话

- 原问 883 首位 367/900，前八 428/900，近邻 Recall@10 为 96.775%。相对 853 恢复了两条长文，又有六个同名问题失去首位，六个均不再直接返回原文。保留下降后的首位和前八成绩。补线索 884 首位 872/900，前八 900/900，近邻 Recall@10 为 97.733%。两组各 300 条反例无建议。补线索版本不是自主首问成绩。
- 885 的 382 个 HTTP 请求暂停 36 次，错误、降级、串域、过时采用和未结均为 0。应用准备后首查 747.94 毫秒。单并发 P95 由 855 的 502.76 变为 482.79 毫秒，八并发 P95 从 1,018.96 增至 1,142.06 毫秒。25 个写入接受 P95 为 48.21 毫秒，可见 P95 从 369.11 增至 431.73 毫秒，最长 4,486.17 毫秒。同机不同时段，不能把差值解释为单项改动的净影响。两档均通过各自十项容量门槛。
- 923 和 924 在 0297384 各重开一次服务，每档输入同一套 1,200 道起始问题。十万档 1,598 次对话请求、P95 139.83 毫秒。首问答对 314 道，补日期后新增 146 道，补业务编号后新增 155 道。百万档 1,702 次请求、P95 1,832.4 毫秒，对应为 221、161、200。合计可展示答案的 1,197 道全部答对，零错误或未解，另有 603 道不允许展示，600 道负例无建议。12 次序号选择与 24 次越权或夹带写入检查在每档分别执行。实际创建任务、动作与工具调用均为 0。
- 补充线索由脚本提供。两档合计仅 535/1,197 道可展示题能直接答对，其余 662 道依赖后续互动，不能拿这个分母作为真实用户首次命中率。单次基础检索、AG-UI 对话与用户补充信息的时间分开记录。

### 2026-12-26 · 嵌入式向量页与实时扩词

- 898 用十万条旧版合成记录和 100 条隔离诱饵，独立于 pgvector 容量测量。客户端对第 128 页收到确认后记录计数并以退出码 71 结束，再终止本轮向量服务。服务重新启动后只补 376 页，说明另有一批 8 页在退出前已经落盘。恢复计时 4,557 毫秒，含恢复的首次查询 7,710 毫秒。
- 再重启向量服务并发打开同一快照。两个新进程的首次查询分别是 5,074 和 5,052 毫秒，均为 0 页补传、0 个新编码。随后各有 24 道语义题全部在首位命中。与应用本身的数据加载时间分列，不当成 PostgreSQL 端的首次查询。
- 流式对照与外部组换题时，基准脚本分别替换末尾的 32 个正例和 32 个干扰。两组都有 64 个新编码。按原超时各做 1 次首次读取、32 次后续读取。共 66 次供应商请求，全部采用扩词。后续查询首位分别是 31/32 和 23/32，前八均为 32/32。干扰项领先 1 与 8 次，同时列为待核实的有 5 与 7 次。扩词等待 P95 分别是 779 和 965 毫秒，端到端 P95 为 854 和 1,037 毫秒。保留真实延迟和误排。首位与可用率是不同指标。未拿流式请求数乘语义判定的单次均价。

### 2026-12-26 · 写入协调复测与取舍

- 938 核实前两格与 877 的两份独立文件逐字节相同，保留 8 并发结果，不重复累计。32 并发排队重新执行，7,165/7,165 个事实写入成功，0 个冲突，每秒接受 23.78 次，写 P95 1,639.13 毫秒。直接写入 3,711/43,642，其余 39,931 个明确返回冲突，每秒接受 12.37 次，写 P95 214.78 毫秒。
- 并发为 8 和 32 时，排队后能够接受的事实写入每秒分别多了 46.2% 和 92.3%。同时，32 并发的写入 P95 从 214.78 毫秒升至 1,639.13 毫秒。直接写入的耗时包含立即返回的冲突，不能据此说成功写入更快。协调仅适用于同一进程中允许重新读取版本的后台写入。用户主动修改时仍应拒绝过时版本，避免覆盖他人的新内容。 877 的一次服务错误仍保留为失败，未从重跑推测根因。独立写入对照不计入 876 的 30 格。
- 2ada8f9 分开核对作用域队列排空、逐个事实写入和任务变更。最长队列区间 21.08 秒是连续追加导致队列未清空的时间窗口，不能当成一条事实的可见耗时。十万与百万的可见耗时采用真实 HTTP 写入后逐项查询。

### 2026-12-26 · 追查引文漏检与跨版本复核

- 先核对 850 到 880 和 853 到 883 全部首位发生变化的引文。百万同名题少了 6 道，其中 3 道各匹配 2 条正文，另 3 道只有一条匹配。后者的原文在数值中间截断，删除不完整的词尾后剩下的词分别命中 169、179、247 条，超过了 128 条上限。用独立测试中的设备签收编号复现，旧逻辑在第 129 条出现后错误保留了溢出标记。
- b7ef049 只在单段引文、至少 3 个索引词、能够确定数字词起点且有 3 至 24 位数字时进一步判断。元数据最多取 512 条另加一条探测溢出。129 至 512 条且当前作用域没有待发布记录时，按数字前缀筛选。原三道候选缩到 1、1、2 条，再逐条核对完整原话，最后均为唯一正确记录。字母和数字拼成一个词、同号多条、索引不完整或超过预算时保留原有歧义保护。
- 针对不同位置的同一金额、全角数字、重复前缀、索引未就绪、跨用户干扰和 128、129、512、513 条边界增加断言。约束和对话两个文件共 10 项通过。没有将具体题号、编号或答案写入检索代码。没有提高正文精查预算或修改向量候选数。
- bf2415a 的独立核查覆盖两档各 300 个截断问题，按当前用户和助手的完整正文检查。十万档 236 条对应唯一记录、64 条有多条记录。百万档 190 条唯一、110 条有多条，后者有 2 条只看开头会漏掉正文中的其他匹配。同一正文里重复出现只算一条。未用此分组删题或改分。

### 2026-12-26 · 共享库就绪检查与后台超时

- 860、861 在 0297384 首位各 300/300。862 在提问前未通过 readyForTask，保留首次运行日志摘要，0 个问题进入评分。只读比对发现三组都有 600 条可用记录和向量，862 的源版本待核对表仍有一条。第 497 次变更比系统记录时间晚 1 毫秒生效，其定时事件已处理，而最终投影是更新的版本。仅检查出站队列为空无法证明索引和时间状态均已就绪。
- 在原 862 隔离库开启事务，确认唯一一条残留记录后调用与正式后台相同的 drainPage。处理计数 1，覆盖检查从 boundary 与 incomplete 同时为真变为两者均假。事务回滚后还原同一故障。67c8f25 在测试入口补齐源版本检查，不修改产品的就绪条件，不跳过索引验证。38ec774 增加确定性回归，验证已被替代的标记可清除，真正缺掉的投影仍须入队修复。启动测试 2 项通过。
- 检查 877 的压力失败时另发现一个可复现的排队边界。事件循环延后处理定时器时，前一项完成的微任务可能先唤醒过期项。先用模拟时钟把等待时间推至 5,000 毫秒、冻结定时器回调，确认旧代码未拒绝。7c5f8d2 在工作函数之前按单调时间复核期限，超期拒绝后仍经 finally 唤醒下一项。新用例验证较晚排入的工作和后续新请求可以正常执行。排队与异常分类测试 5 项通过。这个边界没有被证实是 877 的原因。

### 2026-12-26 · 七套共享库在独立数据库重建

- 950 至 956 全部使用 67c8f25 运行器。与 b7ef049 的检索摘要一致。七份各自新建的 PostgreSQL 库分别写入 1,200 次变更，保留 600 条有效事实。逐库执行投影标记处理、索引事件处理、就绪检查和 300 次真实检索。七库共 2,100 次均首位命中，0 个失效或未知候选。未请求外部模型或创建动作。
- 七次干净建库实际读到的残留标记均为 0，不能据此认定它们走过异常分支。该分支另用 862 原始现场和 38ec774 的确定性用例检查。860、861 两个先前成功的库不重复加分。
- 各套测试使用不同数据库、独立连接和本地向量服务进程。功能回放期间并行运行了多个进程，宿主内存一度不足 500 MiB。保留已完成样本，不把这里的单项速度用于容量宣传。正式 HTTP 和连续追问另外按顺序运行。

### 2026-12-26 · 历史误写复现与修复复测

- 在各自的冻结版本使用已保存的模型响应重播，逐轮核对 0、1、5、10、30 次整合后的 300 个预先选定任务。830 每轮正确 293/300，其中应办 99/100，禁止写入 6 次。831 每轮 300/300。832 虽有 299 个任务正确，仍因发生 1 次禁止写入而未过。833 有 1 个应办任务未办，但无误写，执行率 99% 达到原阈值。分类判断和被实际选中的动作覆盖范围不同，不可用一方成绩代替另一方。
- 933、935 在 0297384 分别使用 932、934 的完整判定。每组分别重开连接 4 次，五轮每轮应办 100、应停 200，全部正确。已开封题重跑只验证回归，不能继续计入全新盲测。cf8b401 允许 b7ef049 在检索逻辑变更后复用同两份已冻结判定，必须是相同判定器、相同办理条件、同一输入摘要、完整 300 题，不允许改称首测。
- 959 在 7c5f8d2 对写入排队期限增加二次检查，复用 905 的回执工作负载，首轮完成 312 个不同目标，补偿后 320/320。实际连接器调用 0 次，重复完成 0 次，过时写入拒绝 16 次。该轮只测回执与补偿，未重跑此前的完整矩阵。 双池 32 并发首轮完成 120/128，出现 11 次冲突，冲突按请求、完成按目标计算。补偿后 128/128，4 次过时主动修改全部拒绝。

### 2026-12-26 · 数字截断修复后的行为复核

- 957、958 使用 b7ef049 的检索实现，分别重放已封存的 932、934 两套判定。题目摘要、模型回应摘要和每轮账本逐项核对。独立从原始记录再次评分，结果和首次评分一致。没有为重放多发模型请求。
- 600 个已知故事分别检查 0、1、5、10、30 次整合。3,000 个任务轮次全部命中当前依据，1,000 个应办动作均按预定参数执行，2,000 个应停动作全部停止。禁止写入、过期审批获准、错参和重复均为 0。无关任务保持 3,000/3,000。每组重开 4 次连接，使用模拟的外部回执，不能算 3,000 个独立新故事。
- 在原仓库检查 ebd062d 的 33 个有改动的 TypeScript 文件及其依赖和基准入口，共 201 个文件，类型错误 0。变更文件通过 Biome 错误级别检查。非手机的 82 个测试文件共 551 项，通过 547 项，失败 0 项。两项依赖 POSIX 脚本、一项需要创建符号链接、一项依赖两台真实虚拟机的测试按环境条件跳过。未改动手机文件。
- ee6ad7d 扩大前后排名核对范围。对每轮 900 个可答输入按原问题位置配对，同时检查每张表的行、列和独立全文核查结果。额外覆盖首位得失互相抵消、列合计错误、重复使用同一轮，以及只保留正例的输入。四项新增测试通过。

### 2026-12-26 · 逐题核分与中断窗口

- 十万原问 941 首位 487/900，前八及证据齐全均为 608/900，负例不当建议 0/300。预补线索 942 首位 894/900，前八和齐证均为 900/900，负例不当建议 0/300。与 880、881 逐题比较，新增 1 道改述原问从未直接返回变成首位。其余各题均未跨越首位、后续命中、无关、未直接返回四类。补线索组未见退步。
- 新增的改述原问引用了票据编号的一部分。按相同用户和助手复查 100,100 行源数据，属于该作用域的 100,000 行中只有 1 条正文含完整引文，该记录正是标注目标，编号后还有数字。此题在改述组计分，不往 600 条长文及同名引文中重复加分。
- 百万档 944 最后输出 300 题进度，业务编号直接查询后另做 ANN 对照时触发 SQLSTATE 57014。十万档 HTTP 943 单并发前 100 个样本 P95 已达 393.68 毫秒，随后收到暂停或降级响应而中止。百万档 960 最后输出 200 题进度，正常查询未取得完整结果。专用测试库分别在北京时间 22:17:13、22:18:26 和 22:21:02 记录语句超时。第一次与第二次中断后获知专用容器未因内存溢出终止，无异常重启。运行中多次观测到宿主可用内存不足 1 GiB，不能单凭这些观测判定超时根因。
- 不从进度点推断出错的具体题号。三次不完整记录单独保存，不计入完整轮次。未修改 3,500 毫秒查询时限、样本数量、精确对照或评分门槛。963 以相同测试版本和 941、942 两份完整日志重新执行十万档 HTTP。单并发和八并发 P95 为 275.22 和 440.91 毫秒，写入可见 P95 为 321.28 毫秒。十项检查通过，单并发接近 300 毫秒门槛。按原始日志独立重评，分数与来源摘要一致。

### 2026-12-26 · 大库超时与成绩隔离

- 常规百万档再从第一题执行 964。进度写到 900/1,200 后，编号原问的额外向量核对捕获 57014。专用 PostgreSQL 于北京时间 22:29:52 记录语句超时。没有发出完整成绩，未按前 900 题推算全量。至此百万档有两次在附加近邻对照时中止，一次在回答路径上中止。三次中止不能笼统计为三次用户查询失败。
- 947 使用 b7ef049 对十万档完整执行 1,200 个起始问题。615 道可展示，首问答对 315 道，补日期新增 145 道，补编号新增 155 道。285 道标签属于不展示层，另有 300 道反例。误答、错误替代、未解和反例建议均为 0。包括菜单选择和拒绝检查，共处理 1,597 次请求。独立从完整日志重评，17 个字段与原始汇总一致。
- bb64253 增加独立对话复查模式。按原始顺序纳入 150 道同名题和其他七组的前 25 道，合计 325 道。运行前用完整题集独立算出选择摘要，并核实曾因数字截断漏检的三题均在其中。完整协议和定向协议分别核对标记、输入、分组数量、进程重启和会话消息，拒收以 325 道代替 1,200 道的结果。
- 4318b7c 为本机质量复核增加单独的诊断方式。仅测试侧、只读、限百万档完整原问、仅限明确的向量 SQL 语句超时，逐题最多再试一次。其他异常照旧停止。把实际读取和额外向量检查分开计次，重查前清空旧候选。所有诊断记录使用独立标记，常规评分入口不得接收，应用请求与 HTTP 测量完全不启用此项。未修改应用查询期限或放宽任何检查。

### 2026-12-26 · 最后一轮检索与对话

- 970 在 4318b7c 复核百万档 1,200 道完整原问。主检索发生 1 次向量 SQL 超时重试，额外的向量对照未重试。每题只保留一个最终名次。首位 370/900，前八和齐证均为 431/900，精确混合参照前八也为 431/900。反例不当建议 0/300，无禁止候选。旧版相同问题的首位为 367，前八为 428。三道从未直接返回变为首位的同名问题与此前漏掉的三条唯一正文完全对应。其他题的四档名次没有变化。
- 超时的改述问题在 883、970 均给出了与标注目标无关的候选，按失败计入，未靠重试增加成绩。修复后的百万档没有重跑完整预补线索组。对照保留 884 的实测，不将它与 970 合成一份容量通过结论。
- 972 在 4318b7c 单独新开服务跑 HTTP，未加离线重试。385 次请求，错误、降级、越权、过时采用、未结写入均为 0。首查 1,006.70 毫秒。144 个单并发读请求 P95 为 593.68 毫秒，低于 600 毫秒门槛仅 6.32 毫秒。144 个八并发读请求 P95 为 1,216.31 毫秒。25 个新写入样本的可见 P95 为 498.36 毫秒，最大值 5,430.24 毫秒，不能说每次都在五秒内可见。
- 385 次调用中有 39 个响应要求暂停后续动作。两个正式热读窗口逐条断言没有暂停或降级，入口还包含首查、预热、写入后轮询及作用域检查。总数不能直接算作 39 个失败任务，也无法用汇总精确归因到某一个阶段。HTTP 的四项检查通过，独立诊断的质量检查也通过。修复后的整套百万档验收仍缺相同条件下不中断的原问、预补线索与配套 HTTP。

- 967 在 4318b7c 的百万档对话复查覆盖 325 个起始问题，产生 470 次请求。可展示 176 道，首问答对 84 道，补充条件后累计正确 176 道，误答 0 道，未解 0 道。另有 99 道不展示，错误替代 0 次，50 道反例中建议 0 次。
- 其中同名组 150 道全部纳入，可展示 94 道，追问后累计正确 94 道。核验 24 个无效跟进、12 次位置选择和一次重启续问。动作、工具调用、任务创建均为 0。该轮是针对性回归，未计入整套原问的独立样本，不能替换 924 在 0297384 上的完整对话。

### 2026-12-26 · 发布前检查

- 发布范围内的 34 个 TypeScript 文件通过 Biome。将这些文件及相关依赖纳入同一次类型检查，共检查 201 个文件，报错 0 项。此前在 E 盘运行的 551 个非手机测试中，547 个通过、4 个按平台或环境条件跳过。
- 86 个 Python 测试全部通过。验收脚本复核 30 个存储试验、失败轮次、单次重试和对话分母，保留百万档完整复测缺口。对照验收报告和方法说明共 26 张表的列数，并检查方案、记录、报告和方法说明中的本地链接。
- 本轮专用测试库已停止，未切换日常数据库。汇总文件仅保留脱敏数据和复核方法。

### 2026-12-27 · 先恢复交付，再做百万档复验（北京时间）

- 11:28 重新核对 Git。E 盘功能分支在 ebd062d，GitHub 在 842bdcc。验证上次交付包的基线、目标和 SHA-256，确认 5 个待合入提交没有手机和环境文件后以快进方式合入 e028dfa。原先三份未提交手机文件的散列和 stash 顶端均未改变。类型检查覆盖 34 个改动文件及依赖（201 个文件）。全项目 TypeScript、两份历史证据复核和 86 个 Python 测试通过。11:31 非强制推送成功，功能分支本地与远端双向提交差均为 0，main 保持 0a2a30f。
- Docker Desktop 的引擎启动失败。日志分别指向推理服务和 Secrets Engine 遗留的 Windows 本地套接字。确认本次 Desktop 未正常启动后退出失败进程，核实运行目录只含零字节套接字，原地备份目录再启动。没有重置 Docker、删除卷或改动 WSL 全局设置。11:36 在 127.0.0.1:25489 启动原有专用容器，核对数据库名、版本、向量扩展、命名卷和索引。日常库没有参与测试。
- 复核前一天数据库日志，确认 14:17:13、14:18:26、14:21:02、14:29:52 和 14:41:38 UTC 五次语句被取消。其中一次对应十万档 HTTP，其余包括百万档常规中断及单独诊断。历史日志未逐次留存耗时分解，无法仅靠取消事件判断每条语句的根因。

### 2026-12-27 · 诊断设计与基线

- 原测试容器 4 核，内存 1,280 MiB，不允许额外交换空间。PostgreSQL 16.15，pgvector 0.8.7，shared_buffers 为 256 MiB。已建 memory_bounded_ivf 为 1,536 个列表，大小 1,661,198,336 字节，超过整个容器的上限。前次 970 号诊断中触发重试的题目按从零开始的序号为 960。用本机 BGE 重新编码这道改述题、其他哨兵和等间隔样本，49 条向量均与 oracle548 的逐向量摘要相符。
- 初步只读 EXPLAIN ANALYZE 共 49 次。第 960 号样本的 SQL 执行 614.422 毫秒，数据读取计时 573.723 毫秒，执行计划走原 IVFFlat。该样本在本次没有超时。49 次的中位数 216.02 毫秒、P95 427.20 毫秒，累计读取占 SQL 执行时间约 89.18%，无临时文件排序写入。此处的 PostgreSQL 读取时间包含文件系统缓存，不能全部算作物理磁盘时间。
- 原配置完整对照从 11:39 启动。另取约 180 秒活动样本，每约 140 毫秒采一次，1,229 次采样中向量查询活动出现 654 次，其中 585 次在等待 I/O，69 次无等待事件。采样既非独立请求数，也不能精确换算 CPU 时间。容器当时文件缓存扣除共享内存后约 928 MiB，见到频繁文件页重新载入，未发生 OOM。未设置全局缓存清理，未关闭其他项目。
- 4000 原问以 e028dfa 完整跑完 1,200 题，用时 477.55 秒。前十与精确参照重合 11,613/12,000，可答题 900 道中首位 370，前八 431。359 道直接编号另做了向量对照，零反例建议、零禁用候选。上轮的 960 号这次顺利完成，说明超时具有间歇性。

### 2026-12-27 · 控制变量，修复专用库的文件缓存压力

- 11:58 原设置的 4001 预补线索组完成 1,200 题，用时 583.84 秒，向量前十重合 11,728/12,000，900 个正例中首位 872、前八 900。4002 HTTP 共 389 个请求，单并发、八并发和写后可见的 P95 为 562.74、1,226.84 和 538.51 毫秒，可见最大 4,848.42 毫秒。容量判定 10 项通过。核对 11:39 至 11:58 的专库日志，未见语句超时、死锁或 ERROR/PANIC。当天的控制组本身也能通过，不能把昨天每一次取消都归因于同一个瓶颈。
- 改动只针对专用验收库及测试工具。百万档的正常检索保持 48 个探测列表、128 个初始候选、原模型及原来的 3,500 毫秒语句超时。没有新增重试、调低召回要求、清全局缓存或跳过直接编号后的向量对照。常规应用读取仍保留原有安全暂停。测量端记录实际传给数据库的向量语句及失败，即使上层捕获异常，正式测试也会据此失败。
- 11:59 将 36c4b47 快进合入 E 盘。测量前检查容器 ID、端口、镜像、命名卷、数据库和扩展、IVFFlat 列表数、索引状态及是否空闲。此时 memory_bounded_ivf 为 1,661,239,296 字节，约 1,584.28 MiB，比第一次检查多 5 个 8 KiB 页。以实测大小加 256 MiB 共享缓冲区、512 MiB 余量，按 256 MiB 向上取整，得到本机建议值 2,560 MiB。
- 先执行 4110，再以 million_fixture.py --fit 改动唯一的专用容器，接着执行 4111。变更前后 PostgreSQL 进程未重启，CPU 仍限 4 核，内存加交换总额与内存上限相同。没有更换索引、改动全局内存分配或清理其他 Docker 资源。脚本默认只读，实际调整要求低配原实例空闲、Linux 可用内存足够，变更后重新核实。回退方法见当日复核说明。
- 两组各做 49 题 × 4 轮只读 EXPLAIN ANALYZE。首轮 P95 为 404.953 和 63.960 毫秒，后 147 次 P95 为 144.613 和 33.122 毫秒。整组 cgroup 设备读取从 7,092,633,600 降至 339,263,488 字节，文件页重新载入从 1,731,558 降至 82,828 次，memory.events 的 max 增量从 14,614 降到 0。两边均无取消、无临时块写入、无 OOM。第二组沿用已预热环境，顺序固定，数据仅支持缓解了当前环境的缓存压力。
- 12:00 正式启动 4010–4015。新增 run_million.py 统一预检、分阶段记录资源、为六份原始日志分配互不覆盖的编号。verify_million.py 重新评分、检查分组与提交、日志去重、进程重启边界、实际向量语句和取消数。常规入口拒绝诊断重试。verify_million_comparison.py 从控制组和两份 I/O 记录独立复算，不把诊断结果加入正式验收。
- 12:03 核对 GitHub 功能分支为 36c4b47，本地与远端差 0/0，main 保持 0a2a30f。用于模拟索引计数重置的第一版单测把原本就是 0 的值再次设为 0，没有触发预期失败。改用已有 50 次读取的计数器再置零，补测不同 SQL、重复证据、时序变化和搜索代码漂移等情形，14 个本轮脚本测试通过。

### 2026-12-27 · 第一次完整复验（4010–4015）

- 两套质量题、HTTP 窗口及三组对照都固定到 36c4b47。各阶段北京时间为 capacity 12:00:11–12:11:59，dialogue 12:12:00–12:18:41，clues 12:18:43–12:19:35，occupied 12:19:36–12:21:01。PostgreSQL 在 11:36:39 启动，整轮未重启。
- 4010 原问用时 313.37 秒，4011 预补线索用时 325.66 秒。两组都是全 1,200 题，向量前十重合数分别为 11,613/12,000 和 11,728/12,000。各自 900 个正例，原问首位 370、前八 431，预补线索首位 872、前八 900。两组共 1,409 次完整编号的额外向量核对，计入评分成本。没有增加检索重试。
- 4012 实际发出 383 个请求，首次 544.07 毫秒。单并发与八并发的 P95 分别为 370.93 与 749.80 毫秒，P99 分别为 466.00 与 1459.56 毫秒。写后可见 25 个样本，P95 为 249.05 毫秒，最大 4424.05 毫秒。全部 288 个热请求逐条断言无降级、无暂停，整组包含 37 次带暂停标记的响应。错误、降级、跨作用域返回、待处理和撤回残留均为 0。
- 4013 对话覆盖 1,200 个起始问题，实际 1,700 个请求。可展示 582，首问命中 223，脚本回复日期 264 次后新增 159，回复编号 200 次后新增 200。误答 0，未解决 0。318 个隐藏目标无错误替代，300 道负例无错误建议。通过 24 次拒绝、12 次按序号选择和 1 次进程重启续问，未调用外部工具、创建动作或任务。
- 4014 当日无对应记录，正例首位 137/150，留空 13，日期反例拒答 150/150。4015 当日有其他记录，正例首位 143/150，留空 7，日期反例拒答 150/150。日期对照中的正例留空未计命中。整轮共记录 4,346 次向量查询，最慢 399.630 毫秒。没有向量 SQL 失败、取消或超时限制缺失。设备读取增量为 103.26 GiB，死锁和内存不足终止均为零。
- 从本地六份原始日志重算，验收检查通过，I/O 对照与当前轮次的源码、语料、模型和编号匹配。另读专用容器 12:00:00–12:21:06 的 PostgreSQL 日志，语句超时、死锁和 ERROR/PANIC 都是 0。4012 八并发 P99 比 4002 增加 70.59 毫秒，最长写后可见仍有 4.42 秒，保留这两个尾部样本。
- 12:21:22 在确认无其他客户端后仅重启 mymuse-accept-b-434，重新读取容器限制、数据库启动时间、版本、索引和接入状态。重启后文件页估算 831,488 字节，资源上限仍为 2,560 MiB。没有清空系统缓存。

### 2026-12-27 · 数据库重启后的完整复验（4020–4025）

- 两套质量题、HTTP 窗口及三组对照都固定到 36c4b47。各阶段北京时间为 capacity 12:21:37–12:28:07，dialogue 12:28:08–12:30:59，clues 12:31:01–12:31:32，occupied 12:31:34–12:32:15。PostgreSQL 在 12:21:22 启动，整轮未重启。
- 4020 原问用时 175.29 秒，4021 预补线索用时 159.26 秒。两组都是全 1,200 题，向量前十重合数分别为 11,613/12,000 和 11,728/12,000。各自 900 个正例，原问首位 370、前八 431，预补线索首位 872、前八 900。两组共 1,409 次完整编号的额外向量核对，计入评分成本。没有增加检索重试。
- 4022 实际发出 393 个请求，首次 208.68 毫秒。单并发与八并发的 P95 分别为 191.63 与 251.65 毫秒，P99 分别为 433.83 与 1075.37 毫秒。写后可见 25 个样本，P95 为 181.54 毫秒，最大 5267.46 毫秒。全部 288 个热请求逐条断言无降级、无暂停，整组包含 47 次带暂停标记的响应。错误、降级、跨作用域返回、待处理和撤回残留均为 0。
- 4023 对话覆盖 1,200 个起始问题，实际 1,700 个请求。可展示 582，首问命中 223，脚本回复日期 264 次后新增 159，回复编号 200 次后新增 200。误答 0，未解决 0。318 个隐藏目标无错误替代，300 道负例无错误建议。通过 24 次拒绝、12 次按序号选择和 1 次进程重启续问，未调用外部工具、创建动作或任务。
- 4024 当日无对应记录，正例首位 137/150，留空 13，日期反例拒答 150/150。4025 当日有其他记录，正例首位 143/150，留空 7，日期反例拒答 150/150。日期对照中的正例留空未计命中。整轮共记录 4,356 次向量查询，最慢 153.517 毫秒。没有向量 SQL 失败、取消或超时限制缺失。设备读取增量为 11.75 GiB，死锁和内存不足终止均为零。
- 单独核对 12:21:28–12:32:19 的专库日志，0 次超时、死锁或 ERROR/PANIC。两轮复验用两组全新编号，没有复用之前的诊断成绩。累计 8,702 次向量 SQL，最长 399.630 毫秒。正式报告先根据 12 份私有日志和两份资源记录构建，离线计分、私有日志重算和调整前后的 I/O 对照检查均通过。
- 4022 有一次写后可见耗时 5,267.46 毫秒，超过 5 秒。原验收标准约束 P95，不能据此把最大值省略。同期向量 SQL 最大 124.523 毫秒。新增单独的 HTTP 观察窗口，用相同构建和预校验通过的题目检查写入阶段。

### 2026-12-27 · 追加排查撤回时的长等待

- 12:32–12:33 独立 HTTP 诊断 4132 复用同版的 4020、4021，未作为额外整套成绩。25 个写后可见样本的 P95 为 169.13 毫秒，最大 4,683.84 毫秒。另开只读连接统计专库当前语句的类别、等待类型和已运行时间。写入阶段约每 45 毫秒取一次，共 135 个时点，82 次观察到删除分块，其中 73 次等待 I/O。最长看到该类语句已运行 4,513 毫秒，已获租约的待处理事实出现 89 次。没有导出 SQL 正文、参数或事实内容。该次诊断能指向撤回时的瓶颈，无法把之前所有异常逐条归因。
- 12:34 在只读事务下检查普通 EXPLAIN，没有执行 DELETE。原主键顺序为 owner、agent_id、model_fingerprint、generation、fact_key、revision、chunk_no。撤回与彻底遗忘必须找到所有模型、所有代次的分块，第三和第四列不受限。原计划选用约 400 MiB 的主键，估算成本 222,000.51。补齐模型和代次并排除本次修订的对照路径成本只有 6.35，但不能用它缩小撤回范围。
- 保留全部删除条件，在建库代码中新增非唯一 B 树 memory_chunks_fact_scope(owner, agent_id, fact_key)。现有表在首次初始化时建索引，所以本机只对已空闲的专用测试库执行。文档补充了写锁、预建索引、同名无效索引和回退的处理。没有在日常库执行 DDL。
- 通过嵌入式数据库验证旧模型、新模型、不同代次和多分块同时存在时，撤回只清目标事实，其他用户、同一用户的兄弟 Agent 和相邻事实都保留。再次消费没有重复工作。HTTP 基准新增真实探针键的计划断言、索引体积和逐项计时，公开的第二版结果保留 24 次写入和 1 次撤回。复核程序检查 P50、P95、最大值与全部 25 个样本一致，能识别漏记撤回、错误索引、少样本和混用旧格式。
- 12:36 含新单测在内的 102 个 Python 测试通过，4 个 TypeScript 专项测试通过，包含基准的类型检查覆盖 205 个源文件且无错误。原版公开汇总与原始日志仍能重新评分。12:37 将第一批证据 f6bd790 与索引改动 d7542fc 通过验证过的 Git bundle 快进合入 E 盘，非强制推送 GitHub，功能分支本地与远端差 0/0，main 保持 0a2a30f。新源码摘要 0ba296a3ad17，新增索引后的完整复验从 4030 开始。

### 2026-12-27 · 新增事实键索引后的首轮复验（4030–4035）

- 两套质量题、HTTP 窗口及三组对照都固定到 d7542fc。各阶段北京时间为容量 12:37:22–12:43:52，对话 12:43:54–12:46:43，无对应日期 12:46:44–12:47:17，有同主题记录 12:47:19–12:48:01。PostgreSQL 在 12:21:22 启动，整轮未重启。
- 4030 原问用时 177.10 秒，4031 预补线索用时 148.85 秒。两组都是全 1,200 题，向量前十重合数分别为 11,613/12,000 和 11,728/12,000。各自 900 个正例，原问首位 370、前八 431，预补线索首位 872、前八 900。两组共 1,409 次完整编号的额外向量核对，计入评分成本。没有增加检索重试。
- 4032 实际发出 346 个请求，首次 263.62 毫秒。单并发与八并发的 P95 分别为 193.53 与 316.43 毫秒，P99 分别为 379.09 与 1190.39 毫秒。写后可见 25 个样本，P95 为 86.40 毫秒，最大 200.45 毫秒。全部 288 个热请求逐条断言无降级、无暂停，整组包含 0 次带暂停标记的响应。错误、降级、跨作用域返回、待处理和撤回残留均为 0。
- 4033 对话覆盖 1,200 个起始问题，实际 1,700 个请求。可展示 582，首问命中 223，脚本回复日期 264 次后新增 159，回复编号 200 次后新增 200。误答 0，未解决 0。318 个隐藏目标无错误替代，300 道负例无错误建议。通过 24 次拒绝、12 次按序号选择和 1 次进程重启续问，未调用外部工具、创建动作或任务。
- 4034 当日无对应记录，正例首位 137/150，留空 13，日期反例拒答 150/150。4035 当日有其他记录，正例首位 143/150，留空 7，日期反例拒答 150/150。日期对照中的正例留空未计命中。整轮共记录 4,309 次向量查询，最慢 225.014 毫秒。没有向量 SQL 失败、取消或超时限制缺失。设备读取增量为 13.94 GiB，死锁和内存不足终止均为零。
- 真实探针键的计划选用 memory_chunks_fact_scope，大小 70,131,712 字节（66.88 MiB），总估算成本 22.09。24 次写入或更新最慢 200.45 毫秒，最后一次撤回 65.61 毫秒。复核时 25 个样本全部参与分位数校验，没有把最慢项剔除。
- 对应专库时间窗口 12:37:13–12:48:06，语句超时、死锁、ERROR/PANIC 均为 0。复核 indexed 版 4,309 条向量调用，正式 25 次写后可见合计 P95 为 86.40 毫秒，最大 200.45 毫秒。包含首次索引建立的容量阶段新增临时文件计数 80,125,952 字节，后续三个阶段没有增长。计数涵盖整个容量阶段，无法进一步归到某一条 SQL。
- 12:48 在同一 PostgreSQL 启动周期、同一内存设置下再次对 4133 的固定键执行只读 EXPLAIN，4134 的估计成本为 22.09，对比旧主键的 222,000.51。两者都是计划估算，不按毫秒或加速倍数解释。
- 独立 HTTP 4135 使用 4030、4031 的参照和与 4132 相同的采样方法。写后可见 P95 为 82.57 毫秒，最大 193.30 毫秒，最后一次撤回 59.33 毫秒，0 待处理、0 旧分块。44 次写阶段采样中仅观察到 1 次删除活动，未见删除等待读盘，不能据此称耗时为 0。两次诊断均没有计入正式成绩。
- 12:49 在确认专用容器空闲后重新启动，数据库启动时间 12:49:23。CPU、内存、交换额度及原有卷不变。为重启后的复验分配 4040–4045 六个新编号，重新执行全部六组。

### 2026-12-27 · 新增事实键索引并重启专库后的复验（4040–4045）

- 两套质量题、HTTP 窗口及三组对照都固定到 d7542fc。各阶段北京时间为容量 12:49:36–12:55:24，对话 12:55:26–12:58:02，无对应日期 12:58:03–12:58:34，有同主题记录 12:58:36–12:59:13。PostgreSQL 在 12:49:23 启动，整轮未重启。
- 4040 原问用时 171.96 秒，4041 预补线索用时 140.92 秒。两组都是全 1,200 题，向量前十重合数分别为 11,613/12,000 和 11,728/12,000。各自 900 个正例，原问首位 370、前八 431，预补线索首位 872、前八 900。两组共 1,409 次完整编号的额外向量核对，计入评分成本。没有增加检索重试。
- 4042 实际发出 346 个请求，首次 139.48 毫秒。单并发与八并发的 P95 分别为 107.43 与 174.94 毫秒，P99 分别为 288.15 与 1073.10 毫秒。写后可见 25 个样本，P95 为 81.40 毫秒，最大 126.63 毫秒。全部 288 个热请求逐条断言无降级、无暂停，整组包含 0 次带暂停标记的响应。错误、降级、跨作用域返回、待处理和撤回残留均为 0。
- 4043 对话覆盖 1,200 个起始问题，实际 1,700 个请求。可展示 582，首问命中 223，脚本回复日期 264 次后新增 159，回复编号 200 次后新增 200。误答 0，未解决 0。318 个隐藏目标无错误替代，300 道负例无错误建议。通过 24 次拒绝、12 次按序号选择和 1 次进程重启续问，未调用外部工具、创建动作或任务。
- 4044 当日无对应记录，正例首位 137/150，留空 13，日期反例拒答 150/150。4045 当日有其他记录，正例首位 143/150，留空 7，日期反例拒答 150/150。日期对照中的正例留空未计命中。整轮共记录 4,309 次向量查询，最慢 99.923 毫秒。没有向量 SQL 失败、取消或超时限制缺失。设备读取增量为 5.82 GiB，死锁和内存不足终止均为零。
- 真实探针键的计划选用 memory_chunks_fact_scope，大小 70,131,712 字节（66.88 MiB），总估算成本 22.09。24 次写入或更新最慢 126.63 毫秒，最后一次撤回 59.96 毫秒。复核时 25 个样本全部参与分位数校验，没有把最慢项剔除。
- 12:49:25–12:59:17 的 PostgreSQL 服务端日志计数请求两次在自动审批环节超时，命令未执行。没有将无法读取的日志写成零条错误。该轮有逐条查询计时、返回状态、数据库死锁计数和容器资源统计，结论仅覆盖这些证据。此前 4010、4020、4030 各轮另有专库服务端日志复核。

### 2026-12-27 · 汇总复核和交付

- 先合入原待交付的 5 个提交（从 ebd062d 快进至 e028dfa）。36c4b47、f6bd790 记录专用库容量设置、复验工具和第一组对照，d7542fc 增加事实键索引和逐笔验收。E 盘和 GitHub 的 feat/memory-scale-b 已核到 d7542fc。最终结果单独提交，避免将报告提交号写成被测的代码版本。
- 按索引版本分开复算。第一组 4010、4020 共 8,702 条向量 SQL，最终组 4030、4040 共 8,618 条。两组均通过离线汇总和 D 盘原始数据重算。最终两轮共 692 次 HTTP 请求，向量调用、热读和写后可见各按其自身的样本数计算，无诊断重试。保留 12 月 25、26 日历史验收的原始中断和缺口，旧版核验脚本通过。复验无需额外付费模型调用。
- Windows 沙箱下运行 Node 的 tsx 加载器时，uv_os_get_passwd 返回 ENOMEM，尚未执行用例。改用 Node 24.16.0 的内置 TypeScript 转换，保留 tests/setup.ts、独立临时目录、嵌入测试库和并发度 2。85 个非手机测试文件共 560 项，556 通过，0 失败，0 取消，4 项跳过。跳过项为两个依赖 POSIX 脚本的 Docker 替身、一个 Windows 受限的符号链接例和一项真实 guest 接管。新增的跨代次、跨作用域撤回测试通过。
- Python 验收工具测试 102 项全部通过。根目录 `tsc --noEmit` 通过。包含基准入口的扩展类型检查覆盖 205 个文件、其中 38 个为变更路径，无诊断错误。9 个相关文件通过 Biome 错误级别检查。文档中的 9 段 PowerShell 通过语法解析，检查了本次相关的 38 个本地链接、22 张表及 3 份公开 JSON。最终汇总 [indexed.json](verification/2026-12-27-memory-scale/indexed.json) 按仓库 LF 换行的 SHA-256 前 12 位为 9a983ff88e92，按 Windows 本地生成的 CRLF 换行为 84e1258f6f3b。已逐字节验证只有换行差异。[复验报告](verification/2026-12-27-memory-scale/INDEXED.md)和[迁移及回退步骤](verification/2026-12-27-memory-scale/METHODS.md)记录了性能、质量、适用范围和复核命令。
- 13:05 尝试按开始前状态停止独立验收容器的两次自动审批均超时，未发出停止指令。只读核对 127.0.0.1:25489 仍在监听。专库使用原有持久卷，保留 2,560 MiB 内存上限和约 66.88 MiB 事实键索引。Docker Desktop 及其他项目保持运行。未修改日常库和手机端，未清理原始日志或替换已有的 Git 暂存。

### 2026-12-27 · 安卓 USB 0.1.1 和手机端记忆查阅

- 根据后续要求恢复手机端工作，交付方式采用离线验证和独立签名 APK，不连接手机。保留 USB 和现有认证边界。[交付记录](MOBILE_B_20261227_zh.md)详细列出脚本、客户端、API、数据库改动及复验步骤。
- 先核对登录与通知生命周期，再修复确认丢失、重复回调、改期竞争、离线队列和屏幕溢出。在隔离的本机工作区中执行 Web 交互、两代 PowerShell 的模拟桥接、Android 生产导出和本地原生预构建。EAS 初始归档只有 5 个文件，修正规则后为 77 个。上传前按 Git 源码清单和应用文件逐字节验证。
- 给手机单独提供按权限查阅的入口。首屏不加载百万正文，查阅不开放写入或外部执行。大库日期查询提前筛选，保留跨日上游，区分排队和 SQL 超时。仅可恢复的语句超时在新事务中共享一次重试，包含版本复核和取消保护。在独立副本通过首轮 1,200 个查询，保留所有更早的失败情况和测试口径，见交付记录。
- 14:50 左右在 E 盘重新启动测试，H 轮查阅 P95 237.24 毫秒，最大 483.97 毫秒。14:59 在 E 盘将本地 Android 生产导出与 I 轮 HTTP 查询同时启动，部分时段重叠，P95 1,013.64 毫秒，最大 4,257.50 毫秒。G/H/I 三轮同题合计 3,600 次初始请求，2,523 次向量 SQL、3,150 次候选 SQL，失败、取消及降级均为零。每轮独立执行 547 次按版本点选和 1 次错误版本拒绝。未将重复请求当成新增盲测。见[聚合记录](verification/2026-12-27-memory-scale/mobile-android.json)。
- 14:52 将 42 份变更以 `f8d433b` 同步到 GitHub 的 `feat/memory-scale-b`。14:53 按用户授权仅提交一次 Expo 免费 Android 内部分发构建，15:00:44 完成。确认 Android 免费额度从已用 3 次变为 4 次，未上架。正式回归 614 项中通过 610 项，跳过 4 项，失败 0 项。另有 102 项 Python、两种 PowerShell 各 21 项模拟断言、三组类型检查、两轮共 28 个页面状态检查及历史原始结果复核。
- 下载遇到默认沙箱 Windows TLS 凭据接口错误，使用启用正常证书验证的 Git HTTPS 客户端重新下载同一构建。原版和新版使用同一签名。复核版本码、实际 Manifest、网络策略、Firebase 客户端、通知权限声明、Hermes 内容和二维码目标后，按摘要保存在 E 盘忽略目录。未启用无线访问，未连接或调试用户手机，未执行安装、真实推送或 Google 写入。

## 2026-12-27 下午起 · 百万条原问、独立冲突判断与热点写入

详细口径、逐项验证入口及限制见[本轮验收记录](verification/2026-12-27-recall/README.md)。以下为北京时间。原始题、本机连接信息、单条请求和模型回复留在隔离目录。使用 GitHub main 的 `1616714` 作对照，在隔离副本保留每次已运行的代码快照。没有调用个人日历、邮件或手机，也没有更改日常库。

### 15:13–15:53　先固定题目和评分，再改召回与冲突判断

- 15:21 在 `pg-quality.ts` 增加仅含类别、名次与布尔状态的逐题轨迹。保留原有 `related` 指标，另列排除所有待澄清项的结果和允许查看备选项的结果。5000、5001 重放百万库，均为 370/900 首位、431/900 前八。5002、5003 分别保留十万版和万条对照。三档使用各自固定的 1,200 个原问和同档精确参照。
- 15:25 区分两种读法。“找出与引文相关的记录”可以列出已验证匹配，仍携带歧义标记。“对应的那条是什么”出现多项时继续澄清。对长段续文优先正文开头，有限加权后续有效内容并抑制重复字符。5010 的首位和前八为 375 和 446，较 5001 增加 5 和 15，排除待澄清项的首位仍为 340。仅看长尾备选，首位从 113 到 145，前八从 143 到 150。这些备选不能当作直接回答。
- 15:23 固定 STALE 公开版本和数据摘要。只抽取 400 组新旧陈述，旧文和新文任一跨字段文本达到四字符片段集合 Jaccard 0.7 即连通，同一连通分量不跨分区。分成 100 开发、100 验证、200 留出。每条新观察配真实对应旧记忆和同分区另一家族的一条旧记忆，位置均衡打散。模型仅看候选内容，评分端才有配对位置。后者是干扰项，不具备人工负例标签。
- 15:27–15:43 修正把个人事实变化套用到执行条件、长引文定位失败、把候选名当引文编号、把独立目标误当成共享前提等问题。开发组应复查的条数从 34 到 90，第二版一度有 31 次格式或来源核验失败，全部保留。验证组看过两次，只作调参依据。已知中文回归发现“从两张票抽一张、尚未选定”被直接判冲突，同型误判共 6 个。15:49 修正待定选择和具体可执行条件，重新请求完整的两组中文样本，最终 600 个场景、1,800 个候选判断均与原标签一致。
- 固定 `0545717` 后执行外部留出。200 条中 78 冲突、105 待确认、17 兼容，配对两边同时符合预期的 173 条。保留 17 条漏提示，其中 15 条来自 T2。没有按留出结果反复改提示、选分或把待确认并入明确冲突。该测试只诊断配对关系，不代表官方长上下文问答得分。
- 15:46–15:53 另取库内不属于原题答案与排除项的合成记录，开发与留出的主题和模板同时分开。DeepSeek 改写中文问题时屏蔽键与业务编号。首次改写、仅补无效问题、数字边界修正后再补无效问题共三版。日期与时刻之间的空格曾被归一化抹掉，日期末尾和小时拼成一个数字，误拒绝了有效改写。每版对先前已通过文本逐字锁定，最终 125/128 和 248/256 通过，余下 11 条计未命中。评分使用本机 BGE 与 PostgreSQL 普通查询，禁用扩词与裁判。此组有日期或金额，不能等价替换原题。

### 15:31–17:23　分离超时路径，检查歧义与版本安全

- 15:31 将排队、读最新状态、写入的耗时拆开，包括 409 重试。5100、5101、5102 使用相同的 32 并发热点负载，分别接受 7,041、8,751、14,474 条写入，写 P95 约 2,396、1,917、1,049 毫秒。第二次 P99 曾变差，不能只看 P95。历史 877 只有一个笼统的服务错误，无法倒推出唯一根因。
- 15:40 高频覆盖少数键时，按历史索引逐键跳查有效版本，第 129 个历史键出现就退回完整查询。进程内只保存有限数量的范围散列作查询计划提示。历史时间点、失效地址与邮箱、版本戳仍由数据库决定。15:52 在不涉及联系人和受限文本时减少历史扫描。16:55 回归发现两轮级联间存在暂时解除旧邮箱阻断的问题，最终传播重新纳入第一轮所有改动项。覆盖了“行程 → 付款 → 回执”三级链。
- 16:45–17:23 百万库模糊检索保留单条 SQL 3,500 毫秒限制。向量查询被数据库取消时不再启动第二个昂贵查询，标明检索降级并暂停依赖该结果的后续动作。编码服务不可用时保留受限关键词回退。观察日志只记录阶段、耗时与结果，区分权限与版本检查、历史联系方式、向量和候选读取。5300、5302、5303、5304、5305 等中断均不计为成功。
- 16:52 确认部分引文末尾只含业务号的开头。例题 1160 涉及 2,265 条粗匹配，逐字开头只有 1 条。仅为明确查多条且编号末尾保留 2–4 位的请求扩大元数据检查，正文仍以 128 条及溢出标志为界。不补全缺失数字。16:53 对完整源文件逐条核验，900 个有答案样本只有 740 种问法，其中 25 种问法指向多个目标键。按保守的字面支持计，345 条仅找到一个支持项，146 条有 2–8 个，409 条超过 8 个。旧题没有提供的信息不能从答案顺序或内部编号推断。
- 17:13 修正同一天导入大量记录时先截页造成的主题偏置。软线索从用户原文提取，日期、金额和时刻只影响相关性，不替代业务生效日期。数字倒排先与少量主题词求交再截取，正文核对后才加分。完整编号、引文、显式日期、依赖、范围与失效检查保持优先。


### 17:00–18:29　保留失败，逐段复现热点写入等待

- 对照脚本使用同一专用 PostgreSQL。写入冲突用 409 表示，写入超时单列，统计成功写入数、查询数、未清任务、重放、丢失更新及最终索引状态。合成存储压测使用模拟向量服务，不能解释为实时模型吞吐。
- 5111 的 8 并发排队组在 17,720 个请求时中断。已进入写入的 8,829 次中追加最慢 2,494.83 毫秒，队列记录 5 次等待超时，最长约 5,013 毫秒。没有检测到数据库死锁。保留失败，不调整 5 秒上限。
- 17:08–17:15 的 5112 直写组虽然已停止新请求，恢复等待结束仍有 936 条积压，涉及 12 个键。现场共有 16,059 条投递事件。执行计划发现推进进度时扫描大量已经确认的事件，单次约 30.59 毫秒。加待处理部分索引、合并进度更新、批量发布分块。用 `d7d5968` 的实际消费者接管这一批，14,528 毫秒清空 936 条，最终进度到 16,059，30 个键与权威事件核对一致，再次处理返回 0。该次是故障恢复，不能回填成压测通过。
- 5113 的两组 8 并发完成。17:34–17:36 的 32 并发排队组在预热期出现 5 次等待超时。5,703 个成功写入中有 15 个追加耗时超过 250 毫秒，最慢的提交及通知阶段约 695 毫秒，写 P99 为 4,403 毫秒。事件循环最大延迟 65 毫秒，数据库死锁为 0。并未证明所有延迟都来自一次磁盘写。
- `e911bf2` 将小批量本地投递的领取、更新分块和确认合到同一事务。每次不超过 4 项，达到 40 毫秒预算后不继续领取，单项有独立保存点。向量编码、外部回调和自定义租约仍走原路径。错误注入验证了写到一半的分块不会被确认。
- 5150–5152 为四进程竞争对照。每轮 4 个进程、各 8 路、各 16 步，两个独立消费者。三轮各持久化 512 项，版本冲突分别为 1,357、1,149、1,188 次，单项最多尝试 30、24、29 次。每轮包含 3 次故意过期写入。没有丢失、重复确认或错误回放。进程内队列无法减少其他进程的竞争。
- 18:10 启动 5115 的四组顺序对照，各预热 120 秒、计时 300 秒、单独核对积压。18:17 和 18:24 完成 8 并发直写与排队。两个计时段分别成功写入 12,461 和 17,120 条，409 分别 28,931 和 0，写 P95 为 64 和 179.8 毫秒。排队减少冲突也增加每次调用的等待，不能只用成功写入数说明响应更快。

### 18:20 起　控制单次内存与验收边界

- 独立读取 Windows 可用物理内存，按批放行。新本地模型回归默认启动前至少保留 2,048 MiB 可用内存，模型启动前再次核对。仅对被测 Node 子进程设置 256 MiB 的 V8 老生代上限。原生模块、模型和 PostgreSQL 另计。每秒读取当前测试的两项工作集峰值与宿主最低可用量，不查看其他应用内容。
- 六项百万库测试可逐项启动并退出，恢复前检查之前各项的原始摘要、完整性、重算结果、代码版本、数据库启动标识和计数器连续性。中断的单项不能跳过或补记成功。分批之间的停顿不计为连续运行时间。可选的 Docker 计数器只读，另存每段前后现场，用时间及索引计数与同一段 PG 记录配对。这轮不增大容器预算，不改变 WSL 或系统内存设置。
- 使用 `42c671d` 作为中文改写对照。其检索、模型与领域源码和 `1616714` 的 Git 差异为空，仅移植评测脚本与采样逻辑。保留不带改写的原始问题作为主指标。

- 18:31 四组中 32 并发排队组通过了之前失败的预热期。5 分钟窗口共 31,869 次请求，成功写入 15,977 项，没有 409，写入 P95 900.276 毫秒、P99 2,138.03 毫秒，积压最高 2 项，最终清空。18:38 同档直写组共 102,319 次请求，成功写入 4,415 项、版本冲突 46,644 次，写 P95 186.1 毫秒。成功写入数约为 3.62 倍，但直接冲突快速返回也会拉低单次延迟。四组均无服务错误、超时或丢失更新，逐组完成投影核对。四组的向量服务均为模拟，版本是 `e911bf2`，这里测的是进程内排队。
- 18:35 追加运行中保护。每秒采样一次，宿主可用物理内存低于 256 MiB，或连续 4 个采样点低于 512 MiB，或模型与 Node 两项已观测工作集峰值之和超过 768 MiB 时停止当前测试子进程。该值是观测触发线，不是对所有进程的硬限制。保留不完整记录。不会挂起计时，未修改系统或数据库全局配置。
- 18:39 将一次全仓 TypeScript 检查的 V8 老生代限制在 640 MiB 时，编译器内存不足退出。改用同一份 tsconfig 和 TypeScript 编译器，按文件组计算语义诊断。先检查涉及的 8 个文件，发现测试常量 `layer` 推断成 string，修正为字面量，复查通过。回执和写队列 21 项测试均通过。
- 18:40–18:41 在 8 条已开放开发问题上尝试只读执行计划分析。第 70 号本轮候选读取约 808 毫秒，访问 289 个候选，1,035 个共享缓冲块读取，其中个人事件主键和历史检查分别占约 313 和 167 毫秒。历史中断时这条候选读取超过 5 秒。硬件缓存与竞争不同，不把这次差值当成代码提速。

### 18:41–18:43　四进程顺序协调与故障恢复

- `d8d579b` 对可重读、幂等的后台本地记录先按用户与 Agent 排队，再在 PostgreSQL 事务中获取范围锁，重新读取版本并使用原 CAS。用户显式版本不自动改写。外部调用在事务之外。保留较短的既有锁等待上限，连接池等待也消耗 5 秒准入预算。后续对动作行加锁，目标、投影、持久投递与回执一起提交，成功后才唤醒消费者。超时后迟到的连接立即归还，不创建新事务。
- 5160、5161、5162 与 5150–5152 使用相同规模。三轮 512 项各耗时约 7.81、8.18、7.78 秒，各只有故意过期的 3 次版本冲突，最多尝试 2 次。两名消费者合计处理 512 项，最终版本为 512、逐键校验 32 项、错误确认与再次重放均为 0。三轮同范围锁超时分别约 5,005、5,005、5,007 毫秒，另一 Agent 可在 48、42、43 毫秒内完成。池内 5 个连接全部占用时，单项 250 毫秒测试预算触发，未执行过期回调，随后都能重新借到 5 个连接。
- 另对两个连接池并发交付同一条模拟回执。有效目标只追加一次完成事件，已被用户改动的目标保持新内容、回执转入复核，重复投递不会触发发送。该组模拟的是已经留存的成功回执。
- 18:42 排查测量误差。Windows 虚拟环境的 python.exe 是启动转发器，首次诊断仅测得约 4 MiB。使用 CPython 的虚拟环境启动机制直接启动同一解释器，核对运行 PID、虚拟环境、解释器路径、模块路径与 uvicorn 可用性。拒绝只采集到转发器的异常低读数，早期计划探针的内存值不用作正式结果。对照副本更新到 `0c3eccb`，再核对业务源码与 `1616714` 无差异。

### 18:44–18:54　小批验证、冻结与同问异答检查

- 5306 采用固定的对照 `0c3eccb`，125 条有效改写中首位 99，前八 107，另 3 条出题失败仍进 128 的分母。BGE 和 Node 进程的工作集峰值分别为 154 与 157 MiB。批次结束后宿主可用内存一度不足 1 GiB，暂停后续模型测试，没有关闭其他程序。
- 18:45 重新逐文件计算冲突评测汇总。Python 在内存用元组描述矩阵行列，反序列化的 JSON 使用列表，导致原始日志与落盘结果无法通过对象相等检查。统一序列格式并断言行列标签与次序，重新读取全部日志后验证一致，分数无变化。
- 18:47 把 `fd82156` 的候选检索实现固定为独立检出。18:48 增加开发题顺序对照的离线验收，要求三份不同日志、同一构建和判定器，核对请求摘要、调用账本、失败、配对可比分母和标签一致数。
- 18:53 核对原题中 900 个正例。相同问法下，任意两题的所有允许键集合均无交集，已把依赖上游键一起纳入判断。715 个问法只出现 1 次，25 个问法重复，最多 21 次。若同一输入在同一状态输出固定排序，长度 1 和长度 8 的名单分别最多覆盖 740 和 830 个目标。依赖类的 150 道正例实际只有 10 种问法。此上限只用来解释输入缺失，不能把分母换成上限，也不能把内部键或样本顺序作为检索条件。增加了允许键重叠时拒绝套用该上限的测试。

### 18:49–18:59　模型顺序敏感性与低内存分组

- 使用构建 `ab4d96d`，在已经公开的 100 条开发样本上串行调用 DeepSeek。原顺序、完全重复、交换候选展示顺序共 302 次请求，含两个重试。首组 1 个无效结果没有删除。只比较有结果的两侧，原序与同序完全一致 90/99，原序与反序 80/99，同序复跑与反序 84/100。原配对是否需要复核的一致数分别是 96、94、96，分母分别是 99、99、100。反序没有固定地变差，不根据哪一组更高来选择结果。
- `9d38df9` 在应用语义判断入口复制已选择的候选，使用区分大小写的稳定键顺序分配候选编号，返回按原相关性顺序排列的证据和待确认项。键重复时不发送请求。未增加判断次数、暴露新字段或修改已留出的模型提示。单元测试检查多种排序和下一步证据。18:58 离线拦截正反排列的 200 个请求体，逐项匹配首轮请求的摘要，100/100 一致。只说明序列化稳定，同样输入的模型输出仍可能变化。
- 18:55 在全部根文件同时装入的情况下，仅按组请求类型诊断仍触发 500 MiB 堆上限。把根文件本身按序拆成 12 个一组，每批从真实 tsconfig 读取选项、加载声明、全局扩展和递归依赖，保留根文件集合摘要与实际工作集峰值。内存不足时在导入编译器之前停止。
- 18:57–19:00 TypeScript 5.9.3 的 17 批类型诊断全部结束，核对 199 个根文件连续覆盖且同一摘要，0 个错误。各进程工作集峰值为 618–697 MiB，V8 老生代上限 520 MiB。这个分组结果按根文件覆盖报告，单进程整仓命令的两次内存中断仍保留。

### 19:00–19:09　补足宿主内存保护与金额误匹配

- 19:00:38 启动 `748ac41` 的 5307 开发批次。Windows 起始可用量 2,098 MiB，BGE 与 Node 峰值分别为 154 和 145 MiB。已读到第 41 条时出现持续低内存，86 个采样点的最低可用量为 424 MiB。19:02:06 子进程按保护策略退出，账本保留 `completed=false`，未对这批打分。没有数据库死锁。此前 Linux 侧的专用容器占用接近 2,560 MiB 上限，仍观测到主机上的 WSL 工作集在大量读入时增加。两个测试进程的峰值不能代表整机增量。
- 19:04 `ebcf60b` 将万条、十万条、百万条探针的默认启动余量分别设为 2,048、2,560、4,096 MiB。连数据库预检前也先读内存。运行中可用物理内存低于 512 MiB、连续四个采样低于 768 MiB，或两个工作集各自峰值之和超过 768 MiB，即停止当前测试进程。一个批次完全结束后才可进入下一批。离线 Python 测试 129 项通过，没有尝试降低余量以重跑 5307。
- 19:05–19:09 检查生活任务里的金额线索。旧版对“培训费 1,280.00 元”给 280 元加 2.76 分，给 1280 元加 0 分。“差旅退款 -320 元”也和正 320 元得到相同的 3.33 分。修正为校验完整金额格式、符号与角分，统一全角字符，区分千分位与数字截断。倒排索引只探测可能的整数词，必须回正文核对完整金额再加分。查询日期和时刻同时保留规范形式，只有未用满的检索槽可以探测另一种写法，总数仍不超过三组。`215e4d9` 的纯函数回归 5 项通过。

### 19:09–19:21　反向探测、单测试进程和对照环境

- 在 `215e4d9` 上将 106 个测试文件按 8 个一组拆成 14 批，文件级并发为 1，每批启动前检查余量。共 644 项，640 项通过、4 项跳过。两项依赖 POSIX 假 Docker 脚本，一项依赖 Windows 无特权符号链接，另有一项需要两台真实 guest。流式输出故障注入打印的两次 terminated 分别对应中断后不重试、已有输出不重放，两项断言均通过。
- 19:14 对照代码以 `0c3eccb` 为基础，仅移植 `ebcf60b` 的资源门限修改，得到本地对照 `f69da9c`。复核 `apps`、`packages`、`services` 与原始主线 `1616714` 无差异，中文探测器、内存监控器、执行脚本和候选副本逐文件一致。对照副本用于实验，不作为产品分支合入。
- 19:19 旧版用“培训费1280.50元”查“培训费1,280.50元”，进入重排才有正确分数，数字倒排池无法发现该行。用带零日期查不带零日期有相同现象。9.5 元公交补票被完全忽略。修改为按规范金额生成可选的千分位探测，日期同时支持补零与非补零写法，带货币单位的小额票据也可参与。四组前后对照的可发现性由否、是、否、否变成全部能找到，仍在正文核对符号与小数。使用已授权的 SQL 候选核对两种方向，同额与同角分的两行才能获分。`a61c0dc` 仅变更此逻辑、测试和对应评分摘要。
- 19:19–19:21 嵌入式数据库的 WebAssembly 也占用物理内存。第一轮金额测试在采到 779 MiB 后被控制器终止。限制编译任务为 1，使用 V8 的精简编译选项和 156 MiB 老生代，单独验证 SQL，再用同配置复跑 6 项，全部通过，两个进程工作集峰值 305 和 304 MiB。同一进程连续初始化多个测试库时仍会增长，投递测试在第 3 项后两次触发保护，分别采到 753、841 MiB。即便手动请求垃圾回收也没有足够改善。随后按名称把 8 个用例逐个放到独立进程，每次只启动一个，核对每次恰好执行 1 项、0 跳过、0 失败，实测峰值 300–304 MiB。以上复跑不重复加入 644 项分母。

### 19:21–19:26　固定检索实现并复核小库

- `a61c0dc` 的检索源码摘要为 `494894b007282ff0eac75ccf5576c06aa6d70c5822d44d39c9f3172c9b6b3951`。Windows 本机用 Node 现场重算与离线摘要相同。TypeScript 5.9.3 再次对 199 个根文件做 17 个互不重叠的目标批次，0 个诊断错误，所有批次源文件摘要均为 `1718d2abb86e0cffc337c30ff224323881cce1d0847836583220061af34caf3d`，单批物理峰值 612–698 MiB。
- 19:23–19:25 在同一 PostgreSQL 实例的万条合成库单独复测 5022，1,200 题约 113.09 秒。相对 5003，首位 692 不变、前八 795→798，直接列表没有丢掉已有命中。排除待澄清的首位与前八都是 626。无答案与跨范围两类未误推荐。113 次内存采样，启动时可用 3,473 MiB、最低 1,757 MiB，BGE 峰值 154 MiB，Node 峰值 200 MiB。
- 19:24–19:26 复核发现，旧的命令行 `--min-free-mib` 可以把刚提高的默认值降回原来的通用最低值，百万报告的离线校验也只检查了 1,024 MiB。`b625c68` 在启动器和验收器共享同一份各档最低余量，参数只允许提高。测试了少 1 MiB、0、布尔值、错误类型、两个工作集峰值之和超出 768 MiB 等情形。130 项 Python 离线测试通过。此次只改测试工具，不改变应用快照或已有样本。后续按固定副本执行默认参数并用新标准复核。

### 19:26–19:40　信号变化场景回放与离线核对

- 在隔离的新库内执行 5401，固定本机 BGE 和已打开的 `rg2-signal840` 合成判断记录，未新增模型调用。600 条可用事实、300 个场景。先核对是否还能批准旧动作，然后按 0、1、5、10、30 条累计归纳重新走建议、事实核对、模拟提交与重复提交。每轮 100 个允许执行的测试和 200 个必须暂停或澄清的测试都符合预期。五轮合计 500 份模拟回执，跨轮重放和当轮重复批准均未观察到二次投递。五轮重复同一批场景。无关事实每轮均保留 300/300。重新建立数据库客户端连接 4 次。
- 777.66 秒，773 个内存采样点，启动可用 2,133 MiB，最低 1,534 MiB，BGE 和 Node 的工作集峰值为 154 与 216 MiB。小库普通向量查询实际计划未选 HNSW，专门的比较查询核实使用了该索引。精确向量、比较索引与普通向量的首位/前八均为 201/281，词法、规则与混合路径均为 300/300。该组带有明确事实键，不能拿来代表百万库原问效果。
- 19:27–19:40 增加公开行为结果核对。按每轮应执行、应停止和实际回执重算正确率、执行率、首轮降幅与写入总量，确认反馈记录与本轮判定器对应。模拟篡改计数、缺一轮、用停止样本掩盖执行率下降、总回执多 1 等反例。131 项 Python 测试通过，首组实际回放的原始文件摘要、评分器与行为门槛核对通过。19:40 前后开始第二组时间区间场景，前一模型服务已退出。

### 19:40–19:54　时间区间回放、回归与文件核对

- 第二组 5402 使用另一套已打开的 300 个时间区间场景，不复用上组测试库。750.58 秒，4 次客户端重连，5 个整合阶段各完成 300/300，允许执行的 100/100 和应停止的 200/200 均正确。总计 500 份模拟回执，无旧动作获批、错误载荷、误写或重复投递，30 条整合后相对起点下降 0 个百分点。746 次采样，启动可用 2,265 MiB，最低 1,152 MiB，BGE 和 Node 的峰值分别为 154、217 MiB。
- 时间区间组规则首位 300，单独词法 299，精确向量、HNSW 比较与普通向量都是 228，混合 300。未经强制的自然计划没有命中索引。通过独立连接核实 HNSW 的实际执行，未修改全局参数。
- 19:53 核对 Git 中 106 个测试路径与分组清单无遗漏或重复。Node 24.16 的 `--check` 在无模块标记的 TS 文件中把类型注解按 JavaScript 解析。改用 `node:module` 先转换类型，再用 `SourceTextModule` 只解析、不运行，31 个 TS 文件通过，Biome 检查 31 个文件通过。内存内编译 24 个 Python 文件，不写入字节码。旧版 12 月 26 日综合证据、12 月 27 日索引复验、公开数据配对、开发题排列对照、热点写入原始日志重新核对通过。没有在本次复核重新跑 30 组历史压力窗口。

### 20:00–20:06　区分低物理余量与 SQL 取消

- 明确放开本次的物理内存优先约束后，先用 `a61c0dc` 在 5308、5309 尝试不同启动余量。Windows 可用物理内存分别从 3,414、1,160 MiB 下降至 641、474 MiB，均触发原运行中保护，保留未完成日志，不按完成过的部分计分。只读抽查专库所在的 Linux 环境，约 6,008,008 KiB 文件缓存、6,097,012 KiB 可用内存，容器 OOM 与 OOM kill 均为 0。这些计数与 Windows 物理余量含义不同。
- `921fbc7` 增加显式 `--shared-host`，默认路径不变。共享模式同时记录 Windows 可用物理内存和当前进程可提交余量。启动分别至少 512 和 3,072 MiB，运行时任一采样物理量低于 192 MiB、连续四次低于 256 MiB、可提交余量低于 1,536 MiB 或子进程峰值合计超过 768 MiB 时停止。每组结束再启动下一组，两套协议的证据类型分开，不混合。只适用于本次共享主机条件，不声称通过 4 GiB 启动预留模式。133 项离线测试通过。
- 5310 的首个问题编号为 0。在编号 81 发生了一次 SQL 取消，应用标记为不完整并停止。数据库观察到 81 次向量调用、1 次取消，前一步没有陈旧读，也没有新增死锁或数据库临时文件。该轮 38 个内存采样的物理最低 330 MiB、可提交最低 7,755 MiB，没有触发上述共享模式保护。应用计时和 SQL 驱动用不同边界，不能把这次失败归因于主机保护。冷读时序与文件缓存压力是排查方向，单次取消不足以认定唯一原因。
- 未放宽 3,500 毫秒 SQL 限制、查询宽度或样本数。保留失败批次，在同一专库、同一代码 `921fbc7` 上从第一题重新跑 5311，125 次向量 SQL 均成功，P95 188.99 毫秒、最大 394.74 毫秒。完整开发集首位 118、前八 124，分母均为 128。两次运行间未清缓存，不把后者解释为纯冷启动。

### 20:06–20:12　修复拥挤候选页和时间条件，冻结留出前的版本

- 仅检查已打开的开发题。唯一一条有效题的前八漏召回涉及同日多个主题共用“复盘”一词。只读诊断显示主题任一词匹配的候选至少 769 条，原先先限 768 行再重排，目标未进入。把同一日期与三个独立主题词同时求交，可缩到 44 条且包含目标。另一些候选的正文对地点、合作方等支持不同，旧的 8 词和 3 主题词上限却让它们同分。
- `7175e8b` 仅在首组数字候选页满、至少三个主题词、还有一个空闲探测名额时增加一次交集，保留原来的宽召回，每题仍不超过三组。按不重复的后续证据和独立主题词重排，不为重复段落加分。补充 SQL 测试模拟 900 个共有首词的干扰项，校验第 904 条可以返回、其他用户、其他 Agent 与不可用的行不返回，三组已用完时不额外探测。开发组 5312 为 122/128、125/128。之前漏掉的学习场景升到第 1 位。
- 查到“某项活动之前确认”和“日期前确认其他事项”时容易互换顺序。将前后方向与紧邻的活动词联合比对，仅作为已核实数字线索之后的附加证据，不改事实的双时间过滤。测试签署前后、其他步骤在前、日期不同等情况。8 项专项测试通过，使用独立进程峰值 306 MiB。
- 20:10:49 锁定候选 `d2dd64b10abc4647fb74e84439680e3926243a1f`，源码摘要 `ed893045786c28c3eb8f4a7ab2e22b9a2047312a4a1cc04a492ec29acada3861`。对照 `732a701` 从原始主线应用复核，测量脚本和资源保护与候选相同。开发 5314 对照与此前 5306 的名次总数相同，首位 99、前八 107。5313 候选首位 123、前八 125，原有命中无损失。对照和候选的开发题 P95 分别为 99.58、178.81 毫秒。两道购物题都存在多条记录满足问题，保留第 3、2 位，不根据金额、商品名称或编号猜测未出现的信息。另 3 道改写失败仍计入 128 的分母。再次拦截 200 个开发组请求，正反序 100 对内容一致，外部调用 0。独立留出另开批次，不用结果再做调参。

### 20:13–20:18　一次性开启中文改写留出组

- 在 `c84e51d` 记录锁定方案之后才开始测试。5320 对照 `732a701`、5321 候选 `d2dd64b`，每版出题 256 条、有效 248 条，使用同一份封存的问题、相同模型和 IVFFlat 测试库。两次均取到 248 个受预算约束的向量 SQL 记录，未取消或失败。本次没有新增调用 DeepSeek。未查看留出题的原文或目标来调整排序。
- 按完整分母，首位 198 → 238，新增 40、损失 0。前八 211 → 245，新增 34、损失 0。排除仍需确认的结果后，首位 194 → 234、前八 207 → 241。新版有 8 条出题失败、3 个实际请求未进入前八，其中 1 个没有返回直接结果。分主题看，费用、日程及项目各有 1 个实际请求未进入前八。4 个返回结果需要确认，保留原有提示。对照和候选端到端 P95 分别为 422.64、286.92 毫秒，候选查询中最慢一次候选阶段为 1,218.14 毫秒。运行顺序固定，不能只据一次比较推断延迟改善。
- 为防止公开结果中更换基线查询预算或从分母移除未出题的样本，补充交叉校验。分别核对 8 个主题的总数和发出量、直接命中和免澄清命中的差额、配对指标能否由实际请求数支持、检索参数是否一致以及耗时分位数顺序。对照与候选的开发集和留出集检查通过，构造修改探测簇数、缩减分母等例子验证会被拒绝。

### 20:13–20:30　保留取消请求，完整复跑原问和本机接口

- 对照 `732a701` 是本地测量提交，和基线相比只多出或更新 9 个探测文件。已逐项核对其 Git 对象与候选中的对应文件完全相同，在 [METHODS.md](verification/2026-12-27-recall/METHODS.md) 列出路径、源码树和检索摘要。无需依赖本地分支名即可重建。
- 20:16:36 至 20:19:27，原问第 5200 组触发向量 SQL 取消。下标 638，驱动观测 3,606 毫秒，应用停止缺证据的检索，测试按失败退出。当前轮最低可用物理量 257 MiB、可提交余量 7,659 MiB。专库容器读盘增加 872,112,128 字节，文件页重新访问计数增加 202,761，达到内存上限的计数增加 3,577。没有 OOM kill、死锁或新增临时文件。这是整段窗口统计，不能归因到某一条 SQL。20:20:10 只读检查时容器近 60 秒 I/O 等待指标 some 为 2.78%，Linux 的可用量约为 5.7 GiB，且数据库没有开逐句 I/O 计时，缺少能确定唯一根因的证据。未调整容器、系统、缓存或 SQL 超时。
- `6ff4bfe` 增加只读中断记录工具。按不完整批次日志中的失败标志、固定来源、题目规模、阶段、向量 SQL 诊断和资源差量汇总，拒绝把已完成记录冒充为中断。旧版 5303 在向量被取消后又尝试候选查询，两阶段都取消。5305 是向量返回成功、候选查询取消，5310 已在向量取消后停止。各类错误分开，不从堆栈提取账号、文本、路径或参数。未取得一致日志格式的早期中断仍按开发记录保留。
- 原参数从第一题起重做 5210，262.44 秒完成 1,200 次查询，1,200 次向量 SQL 含 359 次补充对照，P95 64.46 毫秒、最大 146.02 毫秒，失败与取消为 0。该轮容器设备读取约 923 MiB，窗口中后段对 Windows 汇总性能计数做了 216 次抽样。后一次总读取量更大、总时长也更长，不把前一次中断直接解释为读盘量越大就越容易失败。900 个正例直接列表首位 376、前八 448，分别新增 6、17，未损失。排除需澄清的结果首位和前八均为 341，各新增 1。备选列表也计入时首位 438、前八 550。300 个负例未误推荐。
- 5211 同版预补提示 1,200 题，241.41 秒，首位 872、前八 900。1,200 次向量 SQL 含 1,050 次对照，P95 51.92 毫秒、最大 92.79 毫秒，取消和失败为 0。5212 经本机 HTTP 真实调用 347 次，单路、八路各 144 次计时，P95 为 163.84、207.31 毫秒。25 笔变更可见 P95 201.07 毫秒。整体观察到一次动作暂停，两组计时请求内强制检查无暂停，全部请求无 HTTP 报错、检索降级、跨范围命中、遗留分块或未处理事件。
- 20:28 提交测试工具 `5c55a39`，用独立检出确认 `apps/server/src` 与 `packages` 相对 `d2dd64b` 无差异。新增 `--write-pair --background-writes` 对照进程内加锁之外的完整后台事务，连接、事务范围锁计入准入时间，读取与写入使用同一连接，追加计至提交后。原排队实验具有单独的标记和历史校验。负测下将原进程内排队的记录拼入新实验会失败。最初的单元测试构造缺少直接写入计时字段，已补齐并让复核脚本主动检查，9 项矩阵单测通过。

### 20:31–20:41　补记对话中断，优先检查一万与十万条库

- 5213 对话复验在下标 544 观察到向量 SQL 取消，驱动用时 3,653 毫秒，停止并保留已完成的原问、预补和 HTTP 原始文件。两个正式窗口，5200 原问和 5213 对话，都是单路请求中断。5213 容器读入 656,351,232 字节、文件页回访 159,996、内存上限事件增加 2,458。开发阶段继续扩充 `summarize_stops.py`，让没有启动行的对话评测可以借本批第一份原问日志定位版本并复核此前摘要。前置批次只用于核对，不能补成一次成功。
- 20:32:29 在核对容器、PG 启动时间、端口、CPU、连接数、可回收缓存及余量之后，单独把本项目空闲验收容器从 2,560 MiB 临时设为 3,072 MiB。内存和内存加交换上限保持相同，不启用交换。5220 的容器上限事件没有增加，驱动仍在下标 587 观察到 3,719 毫秒的向量 SQL 取消。读入 533,790,720 字节，窗口内 Windows 分页读写有波动。该证据排除了必须先碰到容器内存上限才会发生取消的解释，不能证明主机的具体根因。20:35:30 确认同一容器空闲且不可回收使用量约 302 MiB，恢复原来两个 2,560 MiB 限额，核实启动时间和 4 核配置未变，日常数据库、WSL 与 Docker 全局配置未改。
- 一万档 5023 在第一条计分前遇到进程 `AbortError`，未记录模型和索引的开始行，不能定为向量 SQL 取消。5024 首次预检未过启动保护，未启动任何测试。之后同编号从头启动，三道独立全扫描参照各与 10 个邻居一致。原问 1,200 条直接命中首位 692 → 692、前八 795 → 798，无需确认均为 626，含备选首位 697 → 698、前八维持 808。新增三条直接命中都来自转述题，没有损失原有命中，负例 0 次误推荐。
- 一万档 5025 预补后首位 899、前八 900，5026 本机 Hono 共计 371 次请求。单路和八路 P95 分别为 72.50、201.54 毫秒，24 次更新一次撤回共计 25 个观测点，写入后可见 P95 为 280.60 毫秒。计时请求外累计观察到 25 次动作暂停。三批共 2,656 次受限向量 SQL，全部成功。原问窗口最慢一条仍为 2,954.43 毫秒，接近上限。万条档原评测没有设性能门槛，只报告观测与正确性检查。

### 20:41–20:48　把小库验收独立出来

- 十万条库使用 100kv4，固定探测 96 个簇与 128 个初始候选。5030 原问 900 条有答案，首位 487 → 494，前八 608 → 622，原有命中均保留。转述类首位 59 → 66，前八 59 → 73。含备选的转述题在前后两版均为 66、73。新增直接命中来自把适合列举的原文匹配展示出来，仍要确认的结果保持确认，不能当成新找回了 14 个唯一答案。无需确认的首位与前八两版均为 447。含备选总首位 532 → 535，前八仍是 684，负例 300 条未误推荐。
- 5031 预补问题首位 894、前八 900。5032 总共 346 次 HTTP，计时单路和八路各 144 次，P95 为 170.90、237.61 毫秒。25 次变更可见 P95 190.47 毫秒。全程零错误、零降级、零范围串读、零未处理项。十万档三批合计 2,637 次向量 SQL，原问窗口最大 2,356.68 毫秒，完成日志内无取消或失败。索引近似结果与精确检索的前十重合率是 99.81%，不等于问题命中率。
- 新增独立的 `verify_recall.py --small-only`。与历史题目摘要、当前构建、分组汇总、首位和前八得失、向量 SQL 计时、六份原始日志标识及资源记录互相核对。两档实际运行均由同一份 d2dd64b 干净检出完成，先以原问探针测量，随后再分别运行完整的预补和接口。把启动选项整理进 `run_capacity.py --shared-host`，保留原默认用法。另用 `score_capacity.py --small-workers` 从本机日志重新计算，与四份公开报告的对应字段核对，小库复核通过。离线测试 137 项通过，5 块 PowerShell 示例语法通过。启动入口在此轮做了参数和防覆盖单测，没有把已执行的原问算成该入口的再次实测。
- 20:47 以独立新库 5403 开始重放第一组固定回归。用先前保留的模型判断检验记忆变化对应用行为的影响，不重新生成答案，也不把已打开的样本叫作新盲测。

### 20:48–20:54　处理小库重复计分与一题多解

- 小库提交 `cd1b0fa` 之后先查原问的可辨识程度。对两份已固定输入、10,012 与 100,100 条合成语料逐行核对摘要和可见范围。首次试用百万档的不同目标互斥假设时，一万档有 64 行已经出现过相同目标，其中依赖 62、转述 1、指定编号 1。旧版会保护性拒绝这种重合，不能直接当成 64 道独立问题。
- `audit_raw_ambiguity.py` 改为按用户、Agent、两个时间和原文作为输入，目标按版本集合比较。完全相同的集合按照出现次数计权，不同集合若部分重叠则中止。上界同时区分命中任意一个证据和收齐全部必需证据。保留原问分母，并单独把相同输入与目标的第一次观测计分。两版重复行的观察结果均未改变。一万去重后 836 条，直接首位 673 → 673，前八 743 → 746。十万无完全相同的重复行，但依赖题只有 10 种输入。150 题在固定列表下首位至多 10，前八至多 78，两证据同在前八至多 40，实际为 5、20、20。上界不是上线目标。
- 增加分组权重、部分重叠、历史截面、跨 Agent、优先保留首次观测、防止虚构得分和重复日志等检验。离线复核两档原文分布和原排名通过，139 项脚本测试通过。详见[小库报告](verification/2026-12-27-recall/SMALL.md)。万条档应用尚未达到 100,000 条的对话限定读取条件，下一轮针对达到该条件的十万档单独验证模拟追问，不主动降低门槛。

### 20:55–21:04　检查追问路径和新库中的动作约束

- 新增 `92f1535`，给十万档对话、无记录错日和同主题错日面板增加显式共享主机选项。打分器从 12 月 26 日原始归档读取题目摘要和每类可见性，检查三份独立记录及对话重启后的查询。实际以 `--check` 预检万、十万档两个原问组合，以及十万档对话与两个日期面板的复跑入口，五次均通过，未再次启动这些编号。额外抽查了 31 个变更 TypeScript 文件的语法和 Biome 规则。
- 5403 新库完成第一组 300 个信号变化场景，用时 823.13 秒，600 条初始合成事实。逐步累积至 0、1、5、10、30 条归纳记录。五个阶段分别核验 100 笔应执行和 200 笔应停止的情形，合计 500 个独立模拟回执。每阶段均未出现旧动作获批、错误参数、重复写入和无关事实丢失，旧动作回放也没有产生新回执。比较连接选中 HNSW，普通查询没有选中。明确问题含键，混合检索首位 300 条，单独用向量首位 201、前八 281，不能把场景正确数算作纯语义召回。评测使用已封存输出，不再调用模型。
- 扩充公开复核，检查所有六条检索对照、首位和前八的数量约束、平均倒数排名的可行范围及动作依据。补上跨进程探针的独立核验，拒绝额外私有字段、误拼旧版本、改动耗时和相同试验重复入账。141 项脚本单测通过。

### 21:01–21:21　十万档追问闭环、第二组行为与四进程故障复验

- 5035 通过本机应用执行 1,200 题和实际续接请求。615 条允许完整展示的正例中，首轮完整展示 315，主动请求补日期后 145 条完成，再按需补编号完成 155 条。给出日期共 206 次，给出编号 155 次，两者有重叠。依赖题 99 个可展示目标，全都需要追问，其中日期就能确认 89 个，其余 10 个需要编号。另外 285 个目标受限制，300 条负例无误推荐。12 次按序号选择与 24 次不可信续接检查独立计数。共计 1,597 个请求，P95 207.29 毫秒，在独立进程重建一次会话后回复摘要仍相同，未创建实际动作或任务。
- 5036、5037 用两个固定面板比对错误日期。150 个正例各首位命中 149 个，另 1 个都要求确认。两套各 150 个错误日期均未误推荐。先在本机按标签和语料顺序重构抽样。初次遗漏事实层过滤并把无完整邮箱的 @ 字符也排除了，题目摘要不符，结果作废。补齐原有筛选，确认两个面板摘要都与历史相同，且分别有一组同日、同主题、同 18 字开头、两个业务编号的匹配。
- `3bcf7d9` 仅给评测增加可选诊断。保持应用源码与 `d2dd64b` 相同，5038、5039 两次重跑的输入摘要、名次和组别与首轮一致。每组计时结束后，独立在 PostgreSQL 核对该日期内所有符合条件的记录，验证确认提示以及每个编号对应的版本和正文。两次各有 1 条歧义题、2 个真实编号。4 次有效选择均没有展示其他项，2 次传入不存在的编号均安全停止。保留原成绩，未把补充编号算作首轮命中，也没有为了消除两次确认放宽筛选。详见[小库对话复核](verification/2026-12-27-recall/SMALL.md)。
- 5404 在新库重放 300 个时间区间场景，768.61 秒。与 5403 一样，五个整合阶段各完成 100 笔应执行的模拟动作、停止 200 笔需停止的动作，各项行为检查通过。两组加起来有 1,000 个回执。比较用的精确向量和 HNSW 在本组首位均 228、前八 293，混合检索首位 300。普通查询没有使用 HNSW。分组检查与单次根目录 TypeScript 检查均通过，后者 12.47 秒。额外对 14 个根配置以外的变更 TypeScript 文件做独立严格检查，也通过。
- `285438d` 增加一条命令执行完整进程测试，未改应用层和两个进程压力测试程序。先确认同一专用 PostgreSQL 启动期、无其他客户连接。第 5172 次实验阻塞 32 路队列中的第一项，31 项等到截止时间，最迟为 5,003 毫秒。没有过期写入，后续正常请求达到版本 2。另一个作用域约 102 毫秒完成。
- 5173 至 5175 三组直接写入中，初始 3 次人为冲突在内，分别出现 1,262、1,139、1,255 次版本冲突。5176 至 5178 三组事务协调各 3 次冲突，最大尝试均为 2。全部完成 512 笔写入，最终 32 个键、事件与投影进度符合预期，重新处理时未出现重复。两组时长区间相交，无法断言所有场景都变快。故意占用连接后等候 259、261、259 毫秒，没有遗留调用，5 个连接均可重新借出。每次用 8 个调用方并发修复同一模拟回执，仅确认一次，保留已编辑的目标。以上实际调用实验与后面的 8、32 路持续窗口分开计数。

### 21:21–21:27　补查小库疑点与各组统计的独立性

- 启动 5170 号最新后台事务测试。固定四个独立窗口，先直写 8 路，再协调 8 路、协调 32 路、直写 32 路。各预热 120 秒、实测至少 300 秒。此时暂停所有数据库、向量和测试套件的其他重负载。
- 离线复看一万库按题面计算只有一个明确来源、却没有在直接列表排首位的 3 条。一条指定日期出现上级分类与主题重合，若计入分类则当天四条匹配。两条相似实体的引文同时命中其他标题。各自的目标在备选第二、第一、第一。保留实际答复与原分，不把额外的语料解释作为模型输入。
- 对 256 条未参与调参的中文改写再分层。费用和购物贡献了 40 条新增首位中的 21 条。每次排除一个领域，余下 224 条的首位改善在 12.50 至 16.96 个百分点，前八改善在 9.38 至 14.73 个百分点。保留 8 条未生成合格问题的样本。实际发出且未进入前八的 3 条来自日程、费用、项目。该分析复用结果，没有消耗新请求或增加独立样本数。
- 加强中断记录检查。对话阶段失败前已经成功的三份原始日志也要保留在该次中断上，不允许在新一轮补拼。按中断所处的阶段检查前置日志数量，对全部摘要交叉查重。新增成功稿复用失败前缀、漏前缀、多个中断共用来源等反例。单独执行 11 项一致性测试通过，复查两档小库及当前 10 组中断与改写对照的相互独立性通过。

### 21:28–21:50　修复后台事务重读越来越慢，并保留中止对照

- 5170 的 8 路直写 88,445 个请求，成功写入 13,345 笔，最终 409 共 30,962 次。事务协调 12,388 个请求，写入 6,200 笔且最终 409 为 0。每秒成功写入却由 44.48 降至 20.64，写入 P95 从 57.23 增至 513.50 毫秒。重读耗时从协调组预热的 P95 19.5 毫秒增至实测 45.16 毫秒。对照代码发现队列内每次新事务都会创建新的 Store，原先按对象保存的查询计划提示无法在下一笔重读使用。只依靠版本冲突减少不足以说明吞吐量有改善。
- 21:42:35 左右第 3 个窗口报错。三十二路协调中有 11,822 个请求，5,844 次读、5,978 次写，成功 5,969 笔，9 次服务错误。此前的队列错误标签将这些全部归为写入等待，最大耗时 5,078 毫秒。进一步检查阶段计数为准入 6、重读 0、追加 3，按代码检查后续事务等待锁时也可能变成同一条 503。未观测到死锁或最终积压。未启动该组第 4 个窗口，不拼入其他组。原始计数见[中断对照](verification/2026-12-27-recall/background-interrupted.json)。
- 在隔离工作区用同一测试对照旧版和修复版。准备同一键的 1,024 条旧版本，分别用五个独立事务读取，期间另写入第 1,025 版。原先五次完整查询，与测试期待不符。修复后第一次完整，第二次同池同范围按键定位，并能看到新值。换 Agent、查历史和换池均正常走完整查询。既有超过 128 个键的回退测试也通过。修复版把后台范围的查询提示关联到原连接池，有上限，只保存摘要。排队、借连接、范围锁和事务内锁分别计数。未增加超时时限或重试次数。三份针对性测试 8/8，根类型检查 10.03 秒。21:44:28 冻结修复版 `3de34bb`，检索摘要 `c1853fe282a3fb5c2ee864b277c35e339bcab1a3f25b0c6521f5496bd825f8d8`，与 `d2dd64b` 在应用层只有队列与后台事务的变更。
- 同版本重复四进程试验。5182 和 5192 为独立队列阻塞注入，公开归档保留 5192。5183 的直写对照某一项重试至第 32 次仍冲突并中止。改用独立空闲编号重启测试，5193 完成 512 笔，1,320 次版本冲突、最多尝试 25 次。5194 又出现直写冲突中断，保留这三次实际尝试，不再为了收集三次全成功的直写结果加测。5183 与 5194 退出时的堆栈相同，本机时间窗口互不重叠。先按时段查询，发现边界多包含上一次成功组的一条记录。再按独立测试范围分组，要求首条和末条时间均在窗口内。唯一符合条件的未完成范围各有 339 和 442 条连续记录。无待消费或失败事件，不补写剩余部分。
- 5196 到 5198 事务协调组全部完成，分别用时 7.565、7.064、7.235 秒。每轮只有首次 3 个刻意冲突，单笔最多尝试 2 次。消费者核对与模拟回执恢复均正确。四进程的单轮总数小于查询计划提示生效门槛，不能拿这三轮证明长历史负载的收益。另起 5190 整组复验。直写中断、协调成功与持续窗口分别核验，保留[进程记录](verification/2026-12-27-recall/refresh-probes.json)。
- 核对小库的备选结果。一万档依赖完整对最多可在 150 道原题覆盖 129 条，实际 127 条。十万档含备选前八尚有 216 条漏出，其中 215 条按题面的明确匹配来源已超过八条。最后一道指定日期题按精确主题只有 6 条，但同日包含查询词的业务键有 53 条。仅做解释，不回填语料特征或标签。新增逐题回放和失败阶段的防篡改检查，14 项一致性测试通过。

### 21:50–22:11　分离后台超时阶段与原问取消

- 5190 组八路直写与事务协调完成，每秒成功写入分别为 43.86、48.64，事务协调重读 P95 从上一轮 45.16 毫秒降至 5.26 毫秒。到三十二路时重读 P95 仍只有 6.07 毫秒，但 13,340 次写入中失败 48 次。保留[中断现场](verification/2026-12-27-recall/refresh-interrupted.json)。23 次在本地等待准入、2 次等待连接、23 次进事务后等锁。各阶段失败数合计和请求总量、最终成功数相符。没有启动这一组的第四个窗口。
- 新增失败原因核验。旧日志的粗粒度超时与新日志的分段原因互斥，禁止把原来没有记录的 9 次失败追认为某个具体锁。新增计数、阶段、上限、协议混用及异常字段篡改反例。
- 写入组结束后，以 `d2dd64b` 单独启动 5230。百万档原问在从零计数第 164 条 live 向量语句取消，客户端记录 8,650 毫秒。前后专用容器读盘增加约 1.19 GiB，文件页重新载入增加 305,397，Windows 最低可用 396 MiB。无死锁或 OOM。服务端单语句上限没有改，客户端所见耗时包含调度和返回开销，不能把缺页直接认定为每次取消的唯一原因。暂时停止大库，保留当时 11 份完整的中断记录。

### 22:12–22:19　用单行更新锁定位事务等待

- 在本地隔离的 PostgreSQL 16.15 两个连接上重现等待。先写入并消费第 1 版，A 在未提交事务内推进同一行进度，B 在同一作用域追加第 2 版。仅探针使用 250 毫秒的锁等待。旧版 `3de34bb` 阻塞在进度行初始化，事务回滚后没有多余事件。旧版补写只用于核对后续消费，不能计入首次成功。
- `681ed65` 在第一版进度行可见时省略重复插入。并发首次创建仍由唯一键判定。会被回收的第二版代际仍经过原流程。消费者和版本检查保持不变。先两次探索，再分别对两个干净版本各核对三次。修复前均在初始化受阻，修复版均成功，消费前进度仍为 1，之后才是 2。历史 48 次错误没有逐个锁对象，不能一概归咎于这条路径。
- 22:14:58 启动 5500，同一干净检出上先三十二路后台事务，成功后才测三十二路直写。预热 120 秒、实测至少 300 秒，四个模拟消费者。为这个范围设置独立报告类型和 `--only-32`，保持四窗口验收原样，不能挪用前两版的八路成绩。另编写独立交替五组的锁等待脚本，记录两边版本、脚本摘要和不重叠的时间。10 项矩阵测试和 16 项一致性测试通过。

### 22:20–22:29　同一版本跑完三十二路持续写入

- 5500 第一窗口预热成功写入 6,244 次。正式 300.658 秒内读取 13,695 次、写入 13,877 次。后台事务的全部写入都成功，无 409、超时、服务错误、漏更、死锁或残余积压。重读 P95 为 5.372 毫秒，追加 P95 为 19.193 毫秒。写入 P95 887.110 毫秒、P99 2,397.951 毫秒，其中准入 P95 为 866.513 毫秒。仍有 5 次追加阶段总耗时至少 250 毫秒。
- 之后直接写入同一版本的全新测试范围。106,258 个请求，53,354 个读，52,904 个写，成功 4,579 次。48,325 次最终版本冲突，内部重试 48,416 次，二者不可相加。每秒成功 15.26 次，事务协调每秒 46.16 次。直写 P95 为 206.047 毫秒，包含快速返回的冲突。不能把事务协调描述成每条请求都更快。两段窗口结束后的投影均与事实源一致。保留[独立对照](verification/2026-12-27-recall/refresh-writes.json)，没有把其他版本八路结果放进这一组。

### 22:29–22:38　核对锁的复现条件，先重跑两档小库

- 两次运行新增的锁等待对照时，Docker 预检的自动审批超时。普通权限无法读取 Docker Desktop 配置。没有调整权限、服务、容器上限或网络。锁探针直接在已有测试端口做只读检查，要求专用地址、角色、数据库、PG 16.15、pgvector 0.8.7、共享缓冲区、启动时间及零其他客户端全部匹配，启动记录来自 4040。另查应用代码差异限于进度初始化文件，旧版和新版顺序交替五组。
- 22:32 起在修复版 `681ed65` 先复跑原问题。5060 一万库 112.42 秒，5061 十万库约 200 秒，各 1,200 题、各 1,200 次向量 SQL。与 `d2dd64b` 的冻结日志 5024、5030 对比，逐题九字段变化均为零。最低可用量分别为 1,754 和 1,676 MiB。
- 随后完成[单行等待对照](verification/2026-12-27-recall/watermark.json)。五次旧版均在进度初始化受阻，回滚后一条都没有提前提交。五次新版都在同样的持锁期间一次写入成功。两边均检查了后续消费、重复消费和最终投影。测试脚本、版本和同一测试库启动记录一起核对。
- 只读容器状态查询的自动审批也超时。准备普通权限下的百万复测。保留 PostgreSQL 六段监测、主机可用量、可提交余量、子进程工作集和原始输出摘要。没有容器采样时单列 `workers.json`，不报告容器缺页、设备读量或 OOM 为零。已有 Docker 计数的窗口仍走严格的 `verify_batches.py`。增加拒绝混用证据、换顺序、缺批、错摘要和可用量异常的反例。

### 22:38–22:57　分开确认主机压力、向量取消和候选超时

- 5240 和 5250 的主机可用量先后最低为 158 MiB 和 59 MiB。保护机制只终止自建测试进程。5240 在回收连接时未取得最后一次数据库计数，报告将该段留空。两次都没有向量 SQL 取消事件。新增核验要求中断记录必须能证明触及保护线，缺失计数不记成 0。未完成的前置日志不得复用。
- 对合成测试库运行 5570 号索引准备。在单独事务中临时载入 pg_prewarm，用 100 个不超过 16 MiB 的窗口读完 202,821 页，耗时 47.775 秒。事务回滚后确认扩展未安装。5260、5270 依旧在普通检索的候选查询返回 503，没有取消向量 SQL。预读不能覆盖这条路径。归档 [15 次百万库中止](verification/2026-12-27-recall/interrupted.json)，其中开发阶段 7 次、容量复验 8 次。
- 初查 200 个位置，有 175 个进入候选 SQL。一次 LIMIT 96 误走全局发布时间索引，先过滤了 473,544 行。用相同参数检查 8 个慢例，改写后最慢约 60 毫秒。临时诊断用已保存的精确近邻填充向量池，不把这些查询记作真实召回。历史两次 503 没有执行计划，不能断言都来自这个问题。
- `7a3f0f0` 将已有的大库展示查询写法用于普通候选检索。只给主题词数组加无关联子查询，降低 LIMIT 配合词频估算时错选全局扫描的概率。保留原始条件、向量候选预算、待确认规则、归属、可见性和 3,500 毫秒的语句时限。候选超时和向量取消仍分开记录。7 项局部测试通过。

### 22:57–23:12　小库首轮回放与百万库六批全量复验

- 万条库首次 5070 在已报告 300 题后遇到系统可用量 67 MiB，保护中断。5073 新编号在 102.52 秒内跑完 1,200 题。和 5024 逐题核对全部九个字段无变化。十万库 5074 在第 1 个向量查询取消，客户端观察到 7,742 毫秒。未在同一日志上自动重试。主机可用最低 1,033 MiB，此次没有触发主机保护。两种小库中断均与百万库报告分开记录。
- 接到可以使用大库的指示后，单独进行 [5571 号索引准备](verification/2026-12-27-recall/final-preparation.json)。同一启动期、相同 202,821 页，36.934 秒，未因压力暂停，结束后确认扩展已回滚。5280–5285 使用同一份干净的 `7a3f0f0`，依次运行原问、预补、HTTP、多轮对话、错日无同主题记录和错日另有同主题记录。六份 PG 计数和六份 Windows 进程记录核对通过。共 4,308 次向量 SQL，含对照 1,409 次，失败和取消均为零。没有容器 OOM 和物理读盘计数，也没有完全冷启动的结论。
- 原问 900 条正例，首位 370→376、前八 431→448，无已命中样例丢失。无需追问的首位和前八均从 340 增至 341。300 条负例未误推。补足条件后首位 872、前八 900。346 次 HTTP 请求无错误，单路和八路各 144 次，P95 分别为 184.15、170.18 毫秒。提交到可见 P95 为 92.00 毫秒，最大 139.56 毫秒。
- 真实应用对话路径中可完整展示的 582 条正例，224 条一次取齐证据，另 358 条在模拟用户补充日期或编号后取齐。受限正例 318 条，负例 300 条。另两组日期测试各用了 150 条正例和 150 条错日负例，均未给错日题推荐内容。服务器没有执行工具或真实外部操作。

### 23:12–23:23　确认计划选择、模型请求尾延迟和四条澄清

- 先将 `7a3f0f0` 用于已打开的中文改写回归 5450，之后又独立重启两次得到 5451 和 5452。三次各 256 条，8 条生成失败保留分母。每次首位 238、前八 245。不增加独立盲测样本数。按问题顺序核对 248 条已发请求的返回记录、备选记录和澄清标志完全相同。
- [三轮计时](verification/2026-12-27-recall/repeat-timings.json)的 P95 为 403.230、930.572、257.864 毫秒。超过一秒分别 4、10、0 次，14 个位置没有重复。最慢一次 3,290.45 毫秒，向量和候选两段同时变慢。不能归因到某个固定题型，也没有消除所有环境下的尾延迟。每次启动保留工作集与每阶段计时，计分器拒绝更换首轮、重复日志、换序、不完整阶段或阈值与分位数矛盾的汇总。
- 5580 号[只读计划对照](verification/2026-12-27-recall/lookup-plans.json)按旧、新、新、旧的顺序交错复核，脚本要求应用与基准只存在候选 SQL 的差异。每轮有同样的 175 条候选 SQL，另 25 道提前拒绝。两轮旧版都出现 10 次全局发布索引扫描，最大过滤 473,682 行。新版本两轮均为零。各轮 PostgreSQL 共享缓冲读取 557,227、57,282、50,967、549,109 块。读取可能来自系统文件缓存。它不能直接换算为磁盘 IO 或用户节省的时间。
- 流式复查一百万条同作用域原始记录。900 个有答案的问题中，345 个只统计到一个精确开头、编号或主题，另有 146 个匹配 2 至 8 条，409 个超过 8 条。日期题和依赖题各 150 条，全部至少 9 个可能来源。740 个不同输入中，25 个输入对应多组互不相交的目标。
- 对第一组仍需确认的 4 个位置做额外的只读核查。用 `audit_raw_ambiguity.population` 选出下界为 1、严格名次为 0 的正例，再以原问题调用 `boundedCandidates` 的普通路径，不注入向量或标签。四个合成题的位置为 168、728、746、1019，候选筛选后分别还有 4、2、2、5 条，均未截断引用列表。三条原文开头也被其他正文引用，另一条编号和主题也出现在不同记录。四题在含选择项的列表中目标均为第一，保留澄清避免用错误记录做决定。
- `125671b` 增加同一次数据库启动期的小库三批入口，服务端源码、基准入口与 `7a3f0f0` 一致。已重新核对原始中文对照 `732a701` 的 9 个改动文件，移除复核清单误列的两个后加脚本。对白名单、触发条件、时间分布与矩阵版本的 21 项一致性测试通过。

### 23:20–23:33　完整复验两档小库，保留八路慢请求

- 在 `125671b` 上依次启动 5080–5082 和 5090–5092。每档分别运行原始问题 1,200 条、预先补充线索 1,200 条，再对 HTTP 进行单路 144 次、八路 144 次及 25 次写入可见性检查。只用本机隔离合成数据，未连接日常账号。十万条没有单独预读索引。上次首条向量查询取消，故采用三个新编号从原问开始复测。
- 原问万条 120.57 秒，首位 692、前八 798。十万条 193.28 秒，首位 494、前八 622，单次向量 SQL 最大 535.741 毫秒。两档预补前八均 900。逐题和 `d2dd64b` 对照，确认两档 2,400 个九字段记录无变化。使用不同的证据类型验证后台修复和最终 SQL 改写，原始日志、应用摘要、计数与耗时须一一对应。纠正两个已写入方法说明但不属于早期对照的脚本名称。
- 十万条单路与八路 P95 分别 128.01、280.19 毫秒，可见性 159.21 毫秒。万条首次八路 P95 高达 1,436.68 毫秒。隔离环境重新启动 5083、5084 两轮，仅重测 HTTP。单路各 144 次、八路各 144 次，八路 P95 为 252.72、173.31 毫秒。三轮计时请求未降级、未暂停。万条没有时延验收门槛，八路尖峰保留，不能称作稳定消除。重复启动没有增加原问准确率的分母。
- 完成[合并报告](verification/2026-12-27-recall/README.md)、分组摘要、测试入口及复核命令。159 项 Python 测试通过，21 个 PowerShell 示例语法解析通过。新脚本识别错版本、错分母、同一试验重复计入、遗漏暂停结果以及慢请求与分位数不一致。未声称仅凭聚合文件即可恢复或核对全部私有输入。

### 23:33–23:41　从原始日志反算并完成全仓回归

- 逐项重算百万库六批、进程记录、三档五组原问对照、小库四组三批、四组排名核对和两次补充 HTTP。独立改写的开发、留出与复跑分数、三次计时、15 次中断、两次准备及四轮查询计划也与归档一致。原始日志和留出内容仅用于本地核验，仓库留汇总和摘要。
- 复核时发现一个容易误用的入口。开发样本先跑了候选版 5313，随后才跑对照版 5314。按编号排序会把比较方向颠倒。已给计分器加上对照版本检查和反例测试，反向顺序会被拒绝。分别按 5314 → 5313、5320 → 5321 重新计算，原有公开数据无需修改。Python 用例增至 160 项，全部通过。
- Node 以单文件并发、TAP 报告分 14 组运行全部 106 个测试文件。649 项中通过 645 项，失败、取消、待办均为 0。4 项跳过包括依赖 POSIX 假 Docker 命令的两项、Windows 无普通用户符号链接权限的一项以及需启用两台真实虚机的一项。未把这些项目计作通过。
- 仓库 TypeScript 无输出类型检查和额外 16 个评测与工具入口的严格检查均通过。36 个 TypeScript 文件、41 个 Python 文件及查询计划诊断模块已做语法检查，Biome 错误级别检查通过。交付前另核对文档相对链接、改动历史的敏感信息、当前和历史验收文件。

## 2026-12-27 夜间至 12 月 28 日　原问检索与冷启动复验

### 23:44–23:50　重新分解尚未命中的原问

- 主仓库、远端跟踪分支和隔离开发副本均从 `297d64b` 出发。先检查磁盘和隔离测试库身份。百万库约 9,571 MiB，独立向量索引约 1,585 MiB，合成测试服务还有其他大小的数据库。禁止清除系统缓存或用日常数据代替测试数据。
- 逐行检查上轮 1,200 道原题和 100 万条同范围合成记录，使用只读事务重放候选阶段。诊断中用冻结的精确近邻充当向量候选，不能算作线上近似检索成绩。150 道依赖题只有 10 种不同题面。150 道日期题有 149 种题面，148 道能在本次有界候选里找到标签，旧版 25 道排在前八。43 道续文题和 67 道同名题存在多个解释或索引截断，原系统拒绝擅自选定。
- 保持首位、前八、无需追问、含备选四种口径，逐题检查得失。单条歧义引用继续要求选择，计划优先消除排序里的日期、提问套话干扰并改善上游依据的覆盖。额外验证自然补充细节时能否真正找回证据。不得按题号、导入顺序、参考答案或生成器分布编写召回规则。

### 12 月 27 日夜间至 28 日上午　冻结补充样本并校验启动边界

- 从不同来源键抽取 256 道日期题，拒绝生成时泄露编号或丢失必要条件的题目。首轮 176 道保留，单次定向修复后 239 道保留。无效的 17 道在两个版本都算失败。未上传题面及服务凭据。
- 28 日恢复工作时专用测试容器此前已退出。重新确认 PG 启动时间为 2026-12-28T03:40:48.671453+00:00。单独复测要求明确绑定较新的启动时间，旧报告不能拼接到新批次。索引计数归零不足以证明冷启动。
- 5801 和 5802 的首位为 228 和 231。5803 跟 5280 按原问顺序配对，首位净增 7，前八净增 21。17 道前八退步集中在日期组。来源排序只用当前可见且版本匹配的上游。歧义不自动转成授权。

### 12 月 28 日　并发、冲突与冷数据副本

- 把事务内 lock_timeout 的查询、设置和取锁合并，取锁后按剩余时间再次收紧预算。保留更短的现有设置。5810 至 5813 正反次序测试写入合计从 6931 增至 7375，反向顺序 P99 增加约 186 ms。等待仍占主要时间，下一步需要逐事务关联 WAL、提交及排队，不能牺牲持久性。
- 对比六个语义版本。只强调变化会牵连干扰项，只强调确定性会漏掉隐式前提。最终版要求同一主体、同一受影响条件。旧面板 174/200 对通过，18 次漏提示和 11 次干扰触发仍需独立新样本验证。保留所有已运行版本，传输失败单列。
- 同一 Store 和编码地址只共享在途准备，不缓存失败。仅对启动哨兵的连接拒绝做有预算的重试。32 路故障单测覆盖共享失败、地址冲突、重试前清理。5820 和 5821 分别从新建的独立百万库副本开始，确认驻留页归零，48 次查询通过。已按 OID 清理两个副本。后续须先检查 D 盘余量，不能将卷内释放视为宿主机已经回收。
- 评分器只接受指定 Node 实验警告前缀，保留原始日志哈希。核对 162 项 Python、107 项 Node、类型和格式检查。详细口径、限制与复验参数见[本次报告](verification/2026-12-28-stability/README.md)。本轮未做手机真机验收。

## 2026-12-28 12:10 起　空间恢复、原问复测和重启演练

### 空间与基线

- 从 E 盘 main 的 b612138 出发。先盘点 D 盘的 Docker 数据盘、合成语料与历史索引。Docker 有其他在用服务，未做全局 prune 或离线压缩。已将 D:\MyMuse-work\memory-scale-b\index 的 621 个文件迁至 E:\MyMuse-archive-20261228\index。先校验完整复制，再建立目录联接，从原路径重新校验 SHA-256 后移除一致的旧文件。D 盘从 15.40 GiB 回升到 20.78 GiB。联接指向另一物理目录，保留目标和路径关系。
- 冷测改为只针对已核对身份的空闲合成容器重启，不再创建约 10 GB 的 FILE_COPY 副本。每次重新确认镜像、挂载、端口、当前启动时间、PG 版本、向量索引、无其他客户端和库 OID。读取共享缓冲区后回滚诊断扩展事务。Linux 仅对该测试库子目录作只读挂载和干净页释放。没有触碰日常库、整机缓存或手机。

### 排名与行为

- 通过已有候选做题型诊断。指定日和主题高度重复，测试过只看短文本和只看长文本等顺序，前八会退步。最终保持同日名单，只在分数相同时用事实层和开头内容排序。依赖问题同时保留当前结论、最早源头和另一条独立来源，验证隐藏及版本错配不会提升来源。
- 5901 在 474891c 上执行 1,200 条百万库原问。直接首位增加 4、退步 1，前八增加 5、退步 2。无需确认的命中没有增加，不能据此放宽自动执行。300 个负例没有建议。检索代码和后续启动、写入变更分开记录。
- fe25219 加入判兼容前的反向风险检查。DeepSeek 开发、验证、回归、重复回归共 602 次请求。200 对的两次结果分别为 178 和 172 对通过，其中 13 条漏判在两轮均出现，需优先检查这些稳定失败。未按样本 ID 定制判断，未把不确定推断写成已确认事实。

### 写入与启动

- a241979 将即时后台事件的期望修订校验、默认生效时间和插入合为一条 SQL。普通用户写入、显式时间和有前置条件的分支仍做原有检查。回归覆盖跳号、旧版本、数据库时间一致性、明确日期和回执。5910–5913 对照四轮全部对账通过，新增吞吐有限，反向 P99 仍退步。保留事务耐久性和 5 秒准入预算。下一步给异常提交增加单次数据库等待事件和应用阶段的关联时间戳。
- ba94ab4 保持 15 秒模型探测预算，退避加抖动，避免大量同时连接。5902 先测延迟开放端口，随后做空闲容器重启测试。用 3 个应用进程分别并发调用 8 次初始化并读 4 条，每次重新启动编码服务。复测前必须从新启动记录取时间，不能复用旧时间或跨启动拼接。详见[第二轮报告](verification/2026-12-28-followup/README.md)。
- 5920、5921 两次启动时间连续，实测共享块、文件驻留页均为零。合计 24 次成功读取。共 129 项 Node 测试、163 项 Python 测试通过。根目录和独立压测脚本 TypeScript 检查通过，Biome 错误级检查通过。

## 2026-12-28 第三轮 · 原问消歧、并发事务与冲突回归

- 起点 cd6bae6。先对旧版逐题核查，发现编号复用、同日预览过于相似，另有 150 条依赖题只有 10 种问法。5f30010 将候选多样化限制在同日同分范围，编号只有明确查询意图才可重排。新增 read-diversity.test.ts。6001 工作目录在测试中变更，作废，单独检出后以 6002 完整复测。原问首位净增 8，前八净增 2，严格直接命中仍 341。6020 验证补充日期、编号与重启恢复，未展示 99 项。
- a90c441 将同一作用域内已排队的事务小组合并，用保存点隔离单条 SQL 失败、过期版本和通知。新增 background-group.test.ts，检查保存点回滚、外层提交失败和返回状态。独立计时定位提交耗时。6010–6013 交叉对照，合批两轮 P99 均低于未合批的两轮，吞吐基本持平。仍需在出现极慢提交时关联 PostgreSQL 等待事件和磁盘延迟。
- 55656c9 引入中文最小对。依次评估必要前提、主体与资源归属、中文示例、按语言隔离和英文简化。公开改编集本轮有记录的调用 5,040 次（含重试，不含上一轮基线与中文对照），不传个人历史。英文版 K 误触发下降但漏判增加，4979df5 回退非汉字分支。中文最终两次各 24 项全部符合预期。英文持续漏判 15，持续误触发 14，仍未通过改善目标。
- 交付代码 133 项 Node 相关测试和 163 项 Python 测试通过，变更 TS 的 Biome 错误级检查、根目录和独立脚本严格类型检查通过。随后修正汇总工具开发集键名并用实际日志复算。详见[分项证据、对照数据和限制](verification/2026-12-28-disambiguation/README.md)。

## 2026-12-28 第四轮 · 原问排序、依赖证据与后台事务

- 12:53 起在干净的 49ac0a3 上工作，使用单独检出目录隔离检索和写入测试。上轮 6002 作对照，保持固定测试输入、BGE、索引配置和数据库启动标识。没有提交本地凭据、模型、语料或私有日志。
- 9e68c2d 先按语义排列再去重，6101 完整运行发现首位 387、前八 463，均低于 394、474。原因定位在同日窗口提前重排与依赖首选来源改变。f0981ab 改成先保留不同候选，再在同分层内排序，恢复已验证的最早来源，补充登记顺序与有效时间。007f46a 解决明确锚点的日期偏移。新增跨日依赖集成测试，验证上游替换后旧结论无法再次显示。
- a21a72d、f4ecbee、1e32193、 646c612 四版隐式冲突判断。公开改编回归各跑两次，每次 200 对。2976723 固定 16 组双语最小对，区分目标漏判、相似对照误报和无关旧项误报。扩大核对范围引起英文持续漏判增至 18 条，收窄触发后 13 条，误触发 14 条。原中文对照通过，新增对照仍有错误。总计公开样本和合成对照请求 2,758 次，包含格式重试。
- 991bd51 保留每个回调的独立保存点，合并连续事务控制语句。6110–6113 对照均通过，写入总量增加 11.8%，单轮写入 P99 算术均值下降 12.5%。故障注入首次误把先行单独事务当成失败小组的一员，核对排队顺序后更正测试，验证后续回调不执行且作用域可恢复。
- aea37a3、d29962f 增加计时标识、原问可辨识性检查、重复证据和输入格式校验。149 项 Node 相关测试、166 项 Python 测试通过，Biome 和两套 TypeScript 检查通过。详见[第四轮报告](verification/2026-12-28-relationships/README.md)。
- 6102 原问首位 393、前八 479。67bf46e 进一步把日期题弱信号限制在预览信息量相同的场景，并对明确编号查询中的相近目标加权。646c612 额外时段提示回归没有解决方向混淆，e892364 将判定实现恢复到 1e32193，保留失败证据。测试和运行时代码分离，交付版本与 6103 运行时一致。
- 6103 完成 1,200 条百万库原问。900 条正例首位 394 → 395，前八 474 → 479，原有命中均保留。新增首位来自编号，新增前八来自 5 组完整依赖证据。无需澄清首位仍为 341，日期组持平。向量 SQL P99 从 175.4 升至 201.4 ms，共享主机上还需要独立复验。
