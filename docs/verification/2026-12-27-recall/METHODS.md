# 在 Windows 上分批复核方案 B

[回到本轮结果](README.md) · [开发记录](../../MEMORY_SCALE_B_WORKLOG_zh.md)

## 先看本机余量

测试使用独立数据库和独立子进程。一次只启一组，进程退出后才启动下一组。以下数值针对这台约 16 GiB 内存的 Windows 笔记本和本轮隔离索引，不代表应用部署的最低配置。

| 检查 | 触发条件 | 处理 |
| --- | --- | --- |
| 默认模式启动前的可用物理内存 | 一万低于 2,048 MiB、十万低于 2,560 MiB、百万低于 4,096 MiB | 不启动这一批。参数 `--min-free-mib` 只能提高门槛 |
| 默认模式运行时的可用物理内存 | 采样低于 512 MiB，或连续四次低于 768 MiB | 终止本次合成测试的 Node 和 BGE，保留不完整记录 |
| 共享主机模式启动前 | 可用物理内存低于 512 MiB，或当前进程可提交余量低于 3,072 MiB | 不启动这一批 |
| 共享主机模式运行中 | 物理量低于 192 MiB、连续四次低于 256 MiB 或可提交余量低于 1,536 MiB | 终止这一批并保留记录 |
| 两种模式的子进程工作集 | 两个进程各自物理峰值之和超过 768 MiB | 同样中止，不按部分数据计分 |
| 任务之间 | 上一进程未退出、资源计数回绕或数据库启动期改变 | 不把新旧结果拼在一起 |

本轮最终测试均显式使用 `--shared-host`。它允许系统利用分页，在可用物理内存偏低时继续，并保留紧急中止条件。Windows 的可提交余量取自 `GlobalMemoryStatusEx.ullAvailPageFile`，不能把这个数理解为可用内存条容量。两种模式互斥，不能在同一组的中途切换。默认门槛没有降低，单独认证这套结果时应按 `shared-host-v1` 核对。

模型和 Node 的历史峰值可能出现在不同时刻。它们没有计入容器页缓存、WSL 驻留页或其他程序。计数约每秒采样，越过门槛后才能观察到压力，不能作为系统级硬上限。此前有一次开发批次运行到第 41 题时，BGE 和 Node 峰值仅为 154 和 145 MiB，Windows 可用量却降到了 424 MiB。这是后来提高启动余量的原因。旧版对照和中止的记录按当时的条件单列。

无法满足余量时可以先做不启动模型的报告检查。不需要修改 Docker 的全局配置、关闭其他应用或清空系统缓存。

## 复核方法与使用边界

### 不连接数据库的检查

在仓库根目录打开 PowerShell。开头三条 Python 命令只读公开报告或运行离线单元测试。分批类型检查使用工作区的 TypeScript 和根 tsconfig，每次加载目标模块、递归依赖及声明。检查全部批次应使用同一代码副本，累计目标数等于 `files`，每组 `source` 相同且 `errors` 为 0。根配置不包含手机或 worker 的独立工程。分组检查与一次性运行整仓编译器分开记录。

```powershell
$python = '.\.venv\Scripts\python.exe'
$evidence = 'docs/verification/2026-12-27-recall'
& $python -B scripts/memory-scale-b/verify_recall.py $evidence
& $python -B scripts/memory-scale-b/verify_worker_batches.py "$evidence/million.json" "$evidence/workers.json"
& $python -B -m unittest discover -s scripts/memory-scale-b -p "test_*.py"

$opts = @('--max-old-space-size=520','--experimental-transform-types','scripts/memory-scale-b/typecheck-batch.ts')
$plan = node @opts list 12 | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$plan.total) { throw '无法读取检查计划' }
foreach ($i in 1..$plan.total) {
    node @opts $i 12
    if ($LASTEXITCODE -ne 0) { throw "第 $i 批未完成，先核对内存和错误" }
}
```

离线复核检查数据摘要关联、计数和分母、版本、分组、成对得失、时间窗口、资源计数及故障证据。汇总报告本身无法重建逐条名次，独立重算还需要相应的原始输入和预测。仓库不含向量模型、数据库快照、连接信息或 API 密钥。历史基线另见[上轮容量记录](../2026-12-27-memory-scale/INDEXED.md)。

### 怎样核对两个对照版本

以 `16167141bada9ded82a2b8b946edd15c54cf8de5` 为应用基线。原问对照 `fb0b487` 可在仓库历史中直接查看，它只改动 `benchmarks/memory-scale-b/pg-quality.ts`。中文改写试验使用本地对照提交 `732a7014140d23795ce2fdec6d6b734418b2cc2f`，未向远端推送独立测试分支。要重建这份源码树，在独立的基线副本上只采用 `d2dd64b` 中以下文件的内容，其余文件保持基线版本。

- `benchmarks/memory-scale-b/live_service.py`
- `benchmarks/memory-scale-b/local_budget.py`
- `benchmarks/memory-scale-b/pg-cues.ts`
- `scripts/memory-scale-b/probe-writer-timeout.ts`
- `scripts/memory-scale-b/run_local_probe.py`
- `scripts/memory-scale-b/test_local_probe.py`
- `scripts/memory-scale-b/verify_batches.py`
- `scripts/memory-scale-b/verify_local_probe.py`
- `scripts/memory-scale-b/verify_million.py`

9 个文件的 Git blob ID 已逐一核对。按原有路径与索引模式组合后的 Git 树应为 `45938c8ac4b9e05c67aa2c150909170ae2107f4b`。用 `git rev-parse 'HEAD^{tree}'` 查看已经提交的独立副本即可。不要覆盖自己的主工作区。时间和提交者不同会改变提交号，树和检索摘要仍应相同。

- 对照应用检索摘要为 `0087f2941c845bd6e29448e842131be1c02674c0a5a5659e41addeca991c7c3b`。
- 打开改写题前的冻结版本 `d2dd64b` 检索摘要为 `ed893045786c28c3eb8f4a7ab2e22b9a2047312a4a1cc04a492ec29acada3861`。
- 最终百万版本 `7a3f0f0` 与两档小库复测 `125671b` 的检索摘要均为 `a1439d9f60f3b338bad02021faebf4cbd4be5c32b9ab939777414a5d0df06159`。
- BGE 模型摘要为 `d428de4fa22599a07eb3ed7bea96e9f816b6f3b04940eb61a992e69a7b3bd7fd`。

### 复现实验的前提

仅在已备好的 Windows 合成测试环境执行。需要干净的检出、已安装的项目依赖、隔离的 pgvector、固定版本的本地 BGE、同一套合成语料和精确参照。原实验的 PostgreSQL 16.15、pgvector 0.8.7、Node 24.16.0，回环端口 25489。万、十万、百万档分别用 532、582、548 号原问参照，百万补线索为 549。脚本核验用户、库名、索引、无其他客户端、固定版本和之前验收记录的 PostgreSQL 启动时间。端口相同不足以通过预检。不要用日常库或日常凭据。

### 先跑一万、十万条库

小库数据见[原问、去重与接口结果](SMALL.md)。只核对已提交的小库证据时运行下列命令。它还读取 12 月 25 日的归档来核对题目与精确参照，允许百万报告尚未生成。

```powershell
& $python -B scripts/memory-scale-b/verify_recall.py $evidence --small-only
if ($LASTEXITCODE -ne 0) { throw '请检查原问、题组、测量版本和资源记录' }
```

有专用 Windows 环境时可以使用以下命令复跑。编号只是例子，需换用空闲的连续原问、预补编号和独立的 HTTP 编号。此入口会读取固定测试目录下的参照，并在同一目录新建观测文件。只允许 `10k` 和 `100kv4` 两个小库使用此模式，固定探测 96 个倒排列表、候选预算 128，开启提交唤醒。两次题目评测都完整执行 1,200 条。最后一批向本机接口发请求并在合成库中更新和撤回测试事实。

```powershell
$folder = 'D:\MyMuse-work\memory-scale-b\reports'
$smallJobs = @(
    @{ Size = '10k'; First = 5700; Http = 5702 }
    @{ Size = '100kv4'; First = 5710; Http = 5712 }
)
foreach ($job in $smallJobs) {
    $q = $job.First
    $h = $job.Http
    $cli = @('-B','scripts/memory-scale-b/run_capacity.py',$job.Size,$q,$h,'--shared-host')
    & $python @cli --check
    if ($LASTEXITCODE -ne 0) { throw "参数或参照不符，未执行 $q" }
    & $python @cli
    if ($LASTEXITCODE -ne 0) { throw "验收未完成，保留 $q 的记录" }
    & $python -B scripts/memory-scale-b/score_capacity.py "$folder/quality$q.log" "$folder/quality$($q+1).log" "$folder/http$h.log" --small-workers --out "$folder/regrade$h.json"
    if ($LASTEXITCODE -ne 0) { throw "无法复核 $q" }
}
```

本轮先用 `run_local_probe.py raw` 保留原问和同一启动期的观测，再在同一份干净源码上以同样的参数顺序补测预补和接口。上述 `run_capacity.py --shared-host` 将这三次启动整理到一个入口。共享主机记录与三份本地日志同目录、同前缀，后缀为 `.memory.json`。使用 `--small-workers` 重算原始日志，须与公开的 `small-*.json` 逐字段相同。新运行的时间、摘要和版本会改变，应单独留档。只有已完整通过两次题目评测且保留配套资源记录时，才允许加 `--http-only` 并另选 HTTP 编号。该入口不复核百万六批的启动期连续性。

#### 同一启动期的三批复验

最后一版使用一个新入口，适合能连接既有的实验库、无法调用 Docker 管理接口的场景。小库运行代码为 `125671b`。它和百万档 `7a3f0f0` 的检索源码摘要一致。下面代码在干净的测试目录中运行，`$private` 指向另建的本机日志目录，替换示例编号。使用已经核对的启动记录 4040，每次完整运行原问、预补、HTTP 三批。执行中断时保留整组日志，选新编号从第一批重来。

```powershell
$private = 'D:\MyMuse-work\memory-scale-b\reports-local-small'
New-Item -Path $private -ItemType Directory -ErrorAction Stop | Out-Null
foreach ($job in @(@{ Size='10k'; Id=5900 }, @{ Size='100kv4'; Id=5910 })) {
    $n = $job.Id
    $test = @('-B','scripts/memory-scale-b/run_local_probe.py',4040,$job.Size,'small',$n,$private,'--shared-host')
    & $python @test --check
    if ($LASTEXITCODE -ne 0) { throw "未通过预检 $n" }
    & $python @test
    if ($LASTEXITCODE -ne 0) { throw "保留未完成的测量 $n" }
    & $python -B scripts/memory-scale-b/score_capacity.py "$private/quality$n.log" "$private/quality$($n+1).log" "$private/http$($n+2).log" --small-workers --out "$private/review$n.json"
    if ($LASTEXITCODE -ne 0) { throw "复核失败 $n" }
}
```

`--small-only` 只复核较早的冻结版。完整的 `verify_recall.py` 同时检查两轮四组三批数据，要求使用相同的原始参照、检索参数和题目。每份日志须有独立摘要与运行编号。原问逐题对照与歧义分析用下一节相同的命令，换成新编号并另选输出文件。

#### 万条库的两次接口复查

两次复查都使用原有 5080、5081 的完整问题日志与工作集记录。只重新启动 HTTP 测试进程和嵌入服务，另选 5083、5084 两个编号，不覆盖慢的一轮。运行参数沿用 `run_capacity.py` 的 `--http-only --shared-host`，在同一隔离库按 `run_local_probe.py` 的 `sample` 和 `record_stage` 查询前后计数，未把这些检查挤进计时请求。复核本地原件可用以下步骤。

```powershell
foreach ($n in 5083, 5084) {
    & $python -B scripts/memory-scale-b/score_capacity.py "$private/quality5080.log" "$private/quality5081.log" "$private/http$n.log" --small-workers --out "$private/check-http-$n.json"
    if ($LASTEXITCODE -ne 0) { throw "原始请求或版本不匹配 $n" }
}
```

报告里的 `sourceDigests` 前两项、应用版本、查询摘要须与 `optimized-small-10k.json` 相同。按顺序取每轮的 `httpRun`、最后一个日志摘要、最后一段工作集和 SQL 计数、`http`，对应 `http-10k.json` 的两行记录。完整校验会拒绝重复日志、错误计数、并发样本缺失和运行时间倒置。

#### 同问与重复目标核对

以下命令从固定题库、语料与两版的逐题日志重算。示例按本次原始文件的编号命名，`$private` 需指向本机封存日志的目录，不应提交该目录。原始对照是应用未改的 `fb0b487`，新版是 `d2dd64b`。在其他检出中重新跑出的报告应另存，不可指望原始日志摘要相同。

```powershell
$corpus = 'D:\MyMuse-work\memory-scale-b\corpus'
if (-not $private -or -not (Test-Path -LiteralPath $private -PathType Container)) { throw '请指定原始日志目录' }
$audit = @('-B','scripts/memory-scale-b/audit_raw_ambiguity.py')
& $python @audit $corpus "$folder/quality5003.log" "$private/quality5024.log" --size 10k --out "$private/check-10k.json"
if ($LASTEXITCODE -ne 0) { throw '一万库原文分布复核失败' }
& $python @audit "$corpus/current542" "$folder/quality5002.log" "$private/quality5030.log" --size 100kv4 --out "$private/check-100kv4.json"
if ($LASTEXITCODE -ne 0) { throw '十万库原文分布复核失败' }
```

按作用域、两个时间维度和原文分组。不同目标中有部分相交的键或明显不同的证据条数时，拒绝套用固定列表上界公式。对重复的目标集合保留原始出现次数，同时报告只计第一次观察的去重成绩。时间、目标编号和问题都不写入公开分布。

### 在十万条库验证真实对话路径

应用中限定范围读取分支的触发门槛是 100,000 条。万条库不触发这个分支，对其只报告原问、预补和 HTTP 记录。十万档另跑三套面板。对话使用固定问题与模拟追问答复，通过本机应用接口检查显示证据、重启前后读取、切换会话、拒绝不可信续接与是否有意外动作。另两套以独立的日期和引文验证同日记录，包含没有任何记录的错误日期，以及当天已有同主题记录但没有目标引文的错误日期。全程不读用户日常会话。

在同一份干净检出上先跑完上文十万档的 5710、5711、5712，然后依次执行下列示例。确认记录编号没有使用过。私有目录中已有本次真实运行的原始日志时，只运行最后的重算命令并将参数换成对应编号。

```powershell
$panels = @('dialogue','clues','occupied')
foreach ($i in 0..2) {
    $n = 5720 + $i
    $argsPanel = @('-B','scripts/memory-scale-b/run_clarification.py','100kv4',$panels[$i],$n,'--shared-host')
    & $python @argsPanel --check
    if ($LASTEXITCODE -ne 0) { throw "检查 $n 的环境或编号" }
    & $python @argsPanel
    if ($LASTEXITCODE -ne 0) { throw "第 $n 套未完成，保留原文件" }
}
& $python -B scripts/memory-scale-b/score_small_dialogue.py $folder "$folder/accept5712.json" 5720 5721 5722 --out "$folder/check-turns5720.json"
if ($LASTEXITCODE -ne 0) { throw '对话与日期反例未通过' }
```

若要额外核验两道正确日期仍需确认的题，在同一份检出上另外运行两个面板。只给本机的限定读取方法依次传入确有匹配的编号和一个已确认不存在的编号。诊断发生在原有 300 个请求的计时结束后。原问和日期题只计第一次试验，复跑不增加命中数。

```powershell
& $python -B scripts/memory-scale-b/run_clarification.py 100kv4 clues 5723 --shared-host --review-abstentions
if ($LASTEXITCODE -ne 0) { throw '空日对照核查失败' }
& $python -B scripts/memory-scale-b/run_clarification.py 100kv4 occupied 5724 --shared-host --review-abstentions
if ($LASTEXITCODE -ne 0) { throw '同主题错日核查失败' }
& $python -B scripts/memory-scale-b/score_small_dialogue.py $folder "$folder/accept5712.json" 5720 5721 5722 --reviews 5723 5724 --out "$folder/with-review5720.json"
if ($LASTEXITCODE -ne 0) { throw '诊断重算不一致' }
```

该命令使用同一档的能力报告核对应用版本、后端和检索计划。每套都须有独立的原始摘要与资源记录。与 12 月 26 日已封存面板比较输入摘要和分组可见性，逐项检查不可见目标、错答、漏答、跨会话续接、意外工具调用和 SQL 取消。日期正例中的保留答复要据实报告，不能自动当作检索成功。

### 单独记录索引准备

如果启动时需要把大量 WSL 页面同时换回物理内存，可在全新的六批测量前单独执行下述可选准备。只用于已经核对启动期的专用一百万条合成库。脚本使用发行包自带的 PostgreSQL `pg_prewarm 1.2`。要求库内原先未安装该扩展，且没有其他客户端。先在一个事务内加载它，按每次最多 2,048 页、每页 8 KiB 分段执行 `read`。段间间隔 250 毫秒，低于 640 MiB 时暂停，低于 384 MiB 时中止。到达两分钟或累计 80 次低余量等待也会停止。最后回滚事务，核对扩展仍未安装。不会改问句、事实、索引或容器配置，也不会把页面固定在内存里。

```powershell
& $python -B scripts/memory-scale-b/prime_million.py 4040 5870 --out "$private/prime5870.json"
if ($LASTEXITCODE -ne 0) { throw '准备没有完整结束，请保留本次记录' }
```

准备只读取索引。操作系统仍可能回收已读页，因此不能宣称这些页一直驻留。若执行此步骤，报告里须单列准备时间，不能宣称覆盖了完全冷缓存启动。脚本不会自动重试失败题或续接残缺窗口。

### 百万条库的六批检查

以下示例中的 4040 仅适用于本轮同一次数据库启动。新环境须先独立准备并验收专用库，使用本机真实的资源记录号。另选未使用的测试编号和只保存本次原始输出的目录。预检不会启动模型。六批按顺序单独启动，前一批的进程退出且内存恢复后再执行下一批。首轮预检之后可以只执行所需的下一步。本轮只通过 PostgreSQL 验证既有的容器启动记录，再绑定六份 Windows 工作集日志。需要单独观测容器时，换全新编号，为每一步增加 `--meter`，改用 `verify_batches.py` 生成 `meters.json`。两种证据不能混合，进程记录不能推断容器的 I/O 和 OOM。

```powershell
$reports = 'D:\MyMuse-work\memory-scale-b\reports-local-review'
New-Item -Path $reports -ItemType Directory -ErrorAction Stop | Out-Null
$start = 5600
$probe = @('-B','scripts/memory-scale-b/run_local_probe.py',4040,'1m','six',$start,$reports,'--shared-host')
& $python @probe --step 1 --check
if ($LASTEXITCODE -ne 0) { throw '预检未通过，停止' }
foreach ($i in 1..6) {
    & $python @probe --step $i
    if ($LASTEXITCODE -ne 0) { throw "停止在第 $i 批，保留原始输出" }
}
& $python -B scripts/memory-scale-b/verify_local_probe.py $reports --session 4040 --first $start --out "$reports/million.json"
if ($LASTEXITCODE -ne 0) { throw '六批应用数据核验失败' }
& $python -B scripts/memory-scale-b/verify_worker_batches.py "$reports/million.json" "$reports/workers.json" --raw $reports
```

如果下一批尚未开始，只执行该批的 `--step` 即可。复核默认模式时去掉 `--shared-host`，换用尚未使用的一整组编号。脚本先重算已有的完整结果，检查日志摘要、测量先后、PG 启动时间、索引大小、死锁与计数器是否连续。已经中断并产生部分记录的测试编号不能覆盖使用。保留失败输出并选新编号重新验证。不要拼接两份不完整的名次。

| 要核对的内容 | 脚本与条件 |
| --- | --- |
| 三档原问 | `run_local_probe.py` 的 `raw` 模式或百万六批第一步。使用 `score_raw_pairs.py` 比较同一规模的两份原始日志，再用 `audit_raw_ambiguity.py` 顺序读取固定语料核对候选数量 |
| 中文改写 | `prepare_cues.py` 从固定语料分区，`cue-author.ts` 只用于事先构造问题。预测时使用已封存的问题与 `--cues`，`score_cues.py` 仅在预测完成后配对 |
| 公开语义对照 | `prepare_stale.py` 校验公开版本与文件摘要。用 `score_stale.py`、`score_conflict_panels.py` 和 `score_order.py` 读取已有日志。另用 `verify-review-order.ts` 对开发题拦截请求体，不访问网络 |
| 记忆与行动 | `sealed-replay.ts` 只消费固定输入和已保存的模型结论。用 `score_actions.py --regression` 检查已开放的回归样本，必须使用专用测试数据库与模拟发送端 |
| 直写与排队 | `run_matrix.py --write-pair` 运行隔离热点场景。用 `probe-writer-timeout.ts` 和 `probe-process-writers.ts` 注入准入等待、过期版本及回执竞争，由 `score_hot_writes.py` 单列中断、修复和通过的样本 |

需要生成新模型输出时应另计费用，重新冻结新问题或新标签，禁止把已打开的留出集再作为独立盲测。遇到检索不完整、版本变化或条件不足时保持复核路径。此轮没有在真实账号执行外部动作，也没有进行手机真机验收。

### 单独定位百万库候选 SQL 的执行计划

两份干净的源码副本分别位于 `$beforeTree` 和 `$afterTree`，指向 `681ed65` 与 `7a3f0f0`。运行脚本的当前目录须包含这两个提交。用各自的应用代码和统一的只读脚本，在同一 PostgreSQL 启动期先后跑旧、新、新、旧四次。只取合成问题中的第 0–99 和 300–399 个位置，从零计数，包含先前发现的慢例。每轮 25 道跨范围题提前停止，175 道进入候选查询。为固定候选 SQL 的向量入参，使用 548 号精确近邻日志，最多取 128 个编号。这个实验跳过向量调用，将实际候选查询替换为只读 `EXPLAIN ANALYZE`，不返回正文，不计入准确率、接口延迟或盲测。参数摘要不含实时读取的快照时间，仍检查用户和 Agent。

```powershell
& $python -B scripts/memory-scale-b/profile_lookup.py $beforeTree $afterTree 4040 5920 --out "$private/plan5920.json"
if ($LASTEXITCODE -ne 0) { throw '执行计划复核未完成' }
```

### 复查改写题的运行波动

比较时始终先传入原始主线对照，再传候选。开发组日志顺序是 5314、5313，留出组是 5320、5321，不能按编号排序。计分器识别原始主线检索摘要，传反时停止，不会静默交换新增与丢失。相同版本的重复测量另行比较。

原始冻结复核使用 `d2dd64b`。以下三次回归使用 `7a3f0f0`，沿用已打开的 256 条问题。将 `$locked` 设为本机封存题库目录，`$control` 指向已有的 5320 号对照输出。这一步不调用出题 API。先在固定检出上运行前三批，再切换到包含新版计分脚本的干净目录计分。示例采用绝对路径变量。

```powershell
foreach ($n in 5930..5932) {
    & $python -B scripts/memory-scale-b/run_local_probe.py 4040 1m holdout $n $private --shared-host --cues $locked
    if ($LASTEXITCODE -ne 0) { throw "改写复查中断 $n" }
}
```

```powershell
$logs = @(5930..5932 | ForEach-Object { "$private/cues$_.log" })
& $python -B scripts/memory-scale-b/score_cues.py $locked holdout $control $logs[0] --out "$private/replay5930.json"
if ($LASTEXITCODE -ne 0) { throw '首次复查计分失败' }
& $python -B scripts/memory-scale-b/score_cue_repeats.py $locked "$private/replay5930.json" @logs --out "$private/timing5930.json"
if ($LASTEXITCODE -ne 0) { throw '检查候选顺序、时延和运行环境' }
```

计分器核对实际发出的问题、每一条返回记录的顺序、待确认集合、澄清标志、标签、时间和向量 SQL。若任一轮输出变化，不能标为一致。公开数据只保留汇总和整组摘要。重复测量只反映同一批问题的稳定性。

### 后台写入的四进程与持续窗口

`--process-pair` 在专用 PostgreSQL 中先注入一次队列阻塞，再执行三轮直接写入和三轮后台事务协调，每轮都是四个独立进程。使用同一版本记录四个热写窗口时，加上 `--write-pair --background-writes`。只用 `--write-pair` 会测到早期的进程内排队方案。两种准入路径分开打分。

以下命令只对固定的本地测试容器有效。运行前确认没有其他基准测试连接它，专用盘至少留 16 GiB，应用和脚本没有未提交改动。示例假定编号尚未使用。按顺序运行，这些脚本会给合成库追加数据，不会连接第三方服务。原始输出和错误日志都保留在本机。

```powershell
$matrix = @('-B','scripts/memory-scale-b/run_matrix.py')
& $python @matrix 5802 --process-pair --check
if ($LASTEXITCODE -ne 0) { throw '进程对照预检未通过' }
& $python @matrix 5802 --process-pair
if ($LASTEXITCODE -ne 0) { throw '停止在进程对照，保留记录' }
& $python @matrix 5800 --write-pair --background-writes --check
if ($LASTEXITCODE -ne 0) { throw '持续写入预检未通过' }
& $python @matrix 5800 --write-pair --background-writes
if ($LASTEXITCODE -ne 0) { throw '停止在写入窗口，保留部分输出' }
```

各自的原始日志都存在时，可以仅作离线复核。下面使用上一步的编号。首个文件是故障注入，其余六个前半为直写，后半为事务协调。持续窗口占用同一组编号下的四个不同文件，须为同一版本、同一环境、预热和测量时间足够、窗口不重叠。发生中断时不可补齐残缺窗口或覆盖中断记录，另选编号复验。

```powershell
$files = @('bg-fault5802','bg-direct5803','bg-direct5804','bg-direct5805','bg-parallel5806','bg-parallel5807','bg-parallel5808') |
    ForEach-Object { Join-Path $folder "$_.json" }
& $python -B scripts/memory-scale-b/score_process_pair.py @files --out "$folder/check-process5802.json"
if ($LASTEXITCODE -ne 0) { throw '独立写入和超时探针核对失败' }
& $python @matrix 5800 --write-pair --background-writes --rescore $folder --out "$folder/check-writes5800.json"
if ($LASTEXITCODE -ne 0) { throw '持续写入重算失败' }
```

预热、连接等待、事务锁、版本冲突与作用域隔离分开核对。单项写入的总耗时包含失败请求。P95 无法相加，没有用三个阶段的 P95 之和代替实测的整体 P95。工作负载使用模拟向量响应，不能把这里的吞吐量当成真实 BGE 端到端能力。

### 保留失败对照和修复版

前一节的完整比较要求七个探针全部有完成记录。第 5170 组在第三个持续窗口失败。修复后的四进程试验中，直写对照也有两次未完成。用下面的独立入口汇总这些原始文件，未完成结果仍记为失败。工作区不携带本机测试目录，已提交的 JSON 可以直接通过前文的 `verify_recall.py` 离线复核。

```powershell
if (-not $private -or -not (Test-Path -LiteralPath $private -PathType Container)) { throw '请指定本机封存日志目录' }
$stopped = @('-B','scripts/memory-scale-b/summarize_write_stops.py',$private)
& $python @stopped --prefix 5170 --out "$private/review-interrupted5170.json"
if ($LASTEXITCODE -ne 0) { throw '核对早期两个完整窗口及第三个失败窗口' }
& $python @stopped --probes 5192 5183 5193 5194 5196 5197 5198 --out "$private/review-probes5192.json"
if ($LASTEXITCODE -ne 0) { throw '核对三次直写尝试与事务协调记录' }
& $python @stopped --prefix 5190 --out "$private/review-interrupted5190.json"
if ($LASTEXITCODE -ne 0) { throw '核对分别计数的 48 次失败' }
& $python @matrix 5500 --write-pair --background-writes --only-32 --rescore $private --out "$private/review-writes5500.json"
if ($LASTEXITCODE -ne 0) { throw '核对单独的三十二路事务协调和直写对照' }
```

两个退出进程产生了相同的错误摘要。记录它们的本机运行编号和 Windows 原始文件创建、写入时间，禁止重复计入同一窗口。复制日志会改变创建时间，这部分须用原件核对。汇总不含异常堆栈或内部作用域。主机时间戳是定位信息，不能替代数据库审计。

### 在已有进度行上复现锁等待

`check_watermark.py` 用同一个测试脚本分别加载两个干净目录的应用源码。准备两份带本机依赖的独立检出，将它们的绝对目录分别放在 `$beforeTree` 和 `$afterTree`。这里的两版是 `3de34bb` 和 `681ed65`。运行检查的当前检出需要同时具备两个版本的 Git 对象。用 `--session` 指定上文同一启动期的专用库记录，读库核对地址、账户、库名、版本、启动时间、连接和共享缓冲区，不需要访问 Docker 控制接口。测试会在本地合成库中写入十组随机作用域。锁等待 250 毫秒只在探针自身的写入事务中生效。

```powershell
if (-not $beforeTree -or -not $afterTree) { throw '先指定两份独立检出的目录' }
& $python -B scripts/memory-scale-b/check_watermark.py $beforeTree $afterTree 5860 --session 4040 --out "$private/review-row5860.json"
if ($LASTEXITCODE -ne 0) { throw '确认旧版受阻且新版成功，再检查两边最终状态' }
& $python @matrix 5862 --write-pair --background-writes --only-32 --check
if ($LASTEXITCODE -ne 0) { throw '三十二路单独对照预检未通过' }
& $python @matrix 5862 --write-pair --background-writes --only-32
if ($LASTEXITCODE -ne 0) { throw '本次独立对照未完成' }
```

三十二路独立对照使用单独的结果类型，不能当作八路和三十二路都通过。若要验证完整四个窗口，执行前文未带 `--only-32` 的命令。上述脚本还会比较两次运行的分支版本、时间先后、消费进度和回滚结果。

### 修复后台重读与消费进度锁后重放原问题

`3de34bb` 调整了后台事务中的查询提示复用与超时分类，`681ed65` 又修改了第一版消费进度行的初始化。相对于留出测试冻结版，服务端文件差异限于 `personal.ts`、`memory-write-queue.ts` 和 `memory-projection.ts`。新摘要为 `94b49a290e33bf9e6fbb8715bea9970f611f020365b1cd931cf4070bfccb3244`。在该版本复跑万、十万两档原问，核对每一题的类别、正负归属、三种名次、完整证据、澄清、保留与拒答。应用没有收到这些比较信号。没有在已打开的独立留出集上调参。

下例是当前同一专用数据库启动期下的复测步骤，需先完成上文的固定环境检查。另选两个没有使用过的编号，两个已完全成功的冻结版原问文件须保持原字节。假设已在前文设置 `$private`、`$python`、`$evidence`，并在 `681ed65` 的独立干净检出上执行复测，在当前版本上执行计分。先确认旧文件能对应 `raw-*.json` 中的候选摘要。新执行记录的版本号和时间会随检出变化，留在新的复核文件里。

```powershell
$old = @("$private/quality5024.log","$private/quality5030.log")
$sizes = @('10k','100kv4')
$fresh = @()
foreach ($i in 0..1) {
    $n = 5850 + $i
    $cli = @('-B','scripts/memory-scale-b/run_local_probe.py',4040,$sizes[$i],'raw',$n,$private,'--shared-host')
    & $python @cli --check
    if ($LASTEXITCODE -ne 0) { throw "预检未通过，保留 $n" }
    & $python @cli
    if ($LASTEXITCODE -ne 0) { throw "未完成 $n，保留已有记录" }
    $fresh += "$private/quality$n.log"
}
& $python -B scripts/memory-scale-b/score_plan_refresh.py $evidence @old @fresh --small-only --out "$private/review-ranks5850.json"
if ($LASTEXITCODE -ne 0) { throw '请逐条检查变化与试验版本' }
```

`--small-only` 的结果有独立的类型标识，默认三档校验器会拒收。百万库的完整测量另含候选 SQL 改动，不能充当这一轮写入修复的单变量对照。

对包含候选 SQL 调整的最终两档小库，用相同的冻结原问，增加 `--after-lookup` 并复核不同的源码摘要。计分过程还要求整组摘要、SQL、进程与时间均与已验收的对应批次一致。下例使用本次封存编号，`$private` 指向包含以下四个文件的原始日志目录。

```powershell
$old = @("$private/quality5024.log", "$private/quality5030.log")
$final = @("$private/quality5080.log", "$private/quality5090.log")
& $python -B scripts/memory-scale-b/score_plan_refresh.py $evidence @old @final --small-only --after-lookup --out "$private/review-lookup-ranks.json"
if ($LASTEXITCODE -ne 0) { throw '核对候选查询修复前后的每题排序和确认标志' }
```

重新打分时，先按原问生成器的固定来源核对 1,200 条顺序和八个题组、版本摘要、模型、真实资源日志和 SQL 记录。程序再把每道题的九个公开类型字段按顺序编码，逐行比较并保存整组摘要。单条原文、标签和名次不随代码发布。公开材料能检查摘要是否一致、计数和来源是否互相对应，不能仅凭摘要复原每一道题。

### 单独运行占内存较多的嵌入式库测试

以下命令面向 Node 24.16。在现有环境中，内存增长主要出现在一个进程连续建立多个 PGlite 实例时。按用例结束进程可以释放其 WebAssembly 内存。下列参数只作用于当前测试，不写入 `NODE_OPTIONS`。每条命令都应确认实际执行数量，不能把名称未匹配视为通过。

```powershell
$small = @('--max-old-space-size=156','--optimize-for-size','--wasm-num-compilation-tasks=1',
  '--wasm-lazy-compilation','--liftoff-only','--memory-reducer-favors-memory',
  '--experimental-transform-types','--import','./tests/setup.ts','--test',
  '--test-concurrency=1','--test-isolation=none','--test-reporter=tap')
$cases = @('fact-only writes skip','a grandchild still','independent writes keep',
  'suspension edges in','watermarks stop at','chunk batching preserves',
  'a local chunk','a rolled-back local')
foreach ($case in $cases) {
    node -e 'process.exit(process.availableMemory() < 2048 * 2**20 ? 75 : 0)'
    if ($LASTEXITCODE -ne 0) { throw '先等可用内存恢复到 2 GiB' }
    $result = node @small "--test-name-pattern=^$case" tests/projection-churn.test.ts
    if ($LASTEXITCODE -ne 0 -or $result -notcontains '# tests 1' -or $result -notcontains '# pass 1') {
        $result
        throw "未完整通过 $case"
    }
    Write-Output "通过 $case"
}
```

命令展示分组和启动前检查。文中数值来自另外读取的 Windows 进程工作集计数。老生代限制无法约束 WebAssembly 和 PostgreSQL 的总内存。大型数据库实验另设独立的启动和中止条件，不能从这个例子推断百万档的占用。
