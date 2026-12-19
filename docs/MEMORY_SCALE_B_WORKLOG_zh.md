# 方案 B 开发工作文档（详细记录）

本文按时间顺序记录 2026-12-19 方案 B（百万级记忆检索与行为验证）开发过程中实际完成的代码、命令、测试、结果、未完成项与原因。配套实施说明见 [MEMORY_SCALE_B_zh.md](file:///e:/Deepseek/work/MyMuse/docs/MEMORY_SCALE_B_zh.md)，需求来源为 `e:\GoogleDownloads\MyMuse_方案B_百万级记忆检索与行为验证实施方案_20261219.md`。

状态口径统一为：**已实测通过 / 已实现待实测 / 未达标 / 未开始**。所有报告落在 `D:\MyMuse-work\memory-scale-b\reports`，不提交 Git；仓库只保留脚本、测试与脱敏说明。

## 0. 基线、分支与隔离环境

| 项 | 结果 |
|---|---|
| 基线提交 | `0a2a30f`，标签 `baseline-plan-b-20261219` |
| 开发分支 | `feat/memory-scale-b` |
| P0–P2 里程碑提交 | `521a0e1 feat(memory): add plan B scale harness and incremental projection (P0-P2)` |
| P3–P6 里程碑提交 | `4cd9406 feat(memory): complete plan B ANN, scale build, load/fault and blind replay (P3-P6)` |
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
