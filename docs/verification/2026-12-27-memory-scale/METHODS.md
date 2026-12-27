# 百万条记忆的复核方法

适用范围是本机的方案 B 合成库。先读[本轮报告](README.md)了解结果。只用标准库就能复核已发布的汇总。若要根据私有日志重新计分，则还需要 D 盘测试资料。

## 一、仅复核已提交的统计

在仓库根目录运行，建议使用 Python 3.13。

```powershell
$report = 'docs/verification/2026-12-27-memory-scale/million.json'
python -B scripts/memory-scale-b/verify_million.py $report
if ($LASTEXITCODE) { throw '汇总复核失败' }
$compare = 'docs/verification/2026-12-27-memory-scale/comparison.json'
python -B scripts/memory-scale-b/verify_million_comparison.py $compare --million $report
if ($LASTEXITCODE) { throw '基线、I/O 对照与正式复验不匹配' }
python -B -m unittest discover -s scripts/memory-scale-b -p 'test_*million*.py'
if ($LASTEXITCODE) { throw '复验脚本单测失败' }
```

检查器会重算各组分母、准确率与门槛，检查每轮六份日志的摘要格式和唯一性、构建版本、检索源码摘要、运行顺序、向量查询数、取消数、资源上限、采样时钟及 PostgreSQL 启动时间。对照检查器另核对调整前后的两组 SQL、模型、题目、索引和内存设置。任一组缺失、样本数不符、读路径放宽 3,500 毫秒限时、运行间复用日志或误用诊断模式都需要调查。离线统计能查出记录间的矛盾，不能单凭摘要证明机器曾实际运行。

有原始日志时，加上 `--raw` 可以重算报告。复核命令不会请求外部模型或访问数据库。

```powershell
$private = 'D:\MyMuse-work\memory-scale-b\reports'
python -B scripts/memory-scale-b/verify_million.py $report --raw $private
if ($LASTEXITCODE) { throw '逐日志重算与报告不一致' }
python -B scripts/memory-scale-b/verify_million_comparison.py $compare --million $report --raw $private
if ($LASTEXITCODE) { throw '对照复核失败' }
```

原始题目、身份、向量、模型、访问凭据、数据库和服务日志不随报告发布。不要把整个测试目录加到 Git。

## 二、核对隔离环境

从 Git 分支 `feat/memory-scale-b` 已安装依赖的仓库根目录执行。需要本地 Node 24、Python 虚拟环境、Docker Desktop 的 Linux 引擎和 D 盘原有合成测试资料。容量测试需要 D 盘至少留有 16 GiB。本次使用以下参数。

| 项目 | 预期值 |
| --- | --- |
| 数据库 | 本机回环地址，端口 25489，数据库 mymuse_capacity1m，用户 mymuse_scale_b |
| 容器及卷 | mymuse-accept-b-434，mymuse_accept_pg434 |
| PostgreSQL 与扩展 | PostgreSQL 16.15，pgvector 0.8.7 |
| 模型 | 本地量化 BGE-small-zh-v1.5，512 维，向量服务仅监听回环地址 |
| 精确参照 | oracle548.json 与 oracle549.json。分别对应原问和预补线索 |
| 数据规模 | 1,001,000 条事实中授权 1,000,000 条，作用域内 1,411,159 个向量块 |
| 实际索引 | memory_bounded_ivf，IVFFlat 1,536 个列表，48 个探测列表，128 个初始候选 |
| 调用方式 | 本机 pgvector、真实 HTTP 和 AG-UI 交互。没有访问日常用户库、手机、邮件或日历 |

```powershell
$env:DOCKER_CONTEXT = 'desktop-linux'
$private = 'D:\MyMuse-work\memory-scale-b\reports'
$python = '.\.venv\Scripts\python.exe'
$container = 'mymuse-accept-b-434'
docker inspect $container --format '{{.State.Status}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}'
if ($LASTEXITCODE) { throw '未找到原验收实例，请勿替换成日常容器' }
docker start $container
if ($LASTEXITCODE) { throw '独立测试库启动失败' }
$ready = $false
foreach ($attempt in 1..15) {
    docker exec $container pg_isready -U mymuse_scale_b -d mymuse_capacity1m -t 2
    if ($LASTEXITCODE -eq 0) {
        $ready = $true
        break
    }
    Start-Sleep -Seconds 1
}
if (-not $ready) { throw '等待 PostgreSQL 就绪超时' }
& $python -B scripts/memory-scale-b/million_fixture.py
if ($LASTEXITCODE) { throw '环境身份或索引不匹配' }
```

脚本默认只读。输出单位中 `limit`、`memorySwap`、`indexBytes`、`sharedBuffers`、`cacheBytes`、`recommended` 都是字节。`memorySwap` 是内存与交换空间之和，与内存上限相等时没有额外交换额度。`cacheBytes` 是采样瞬间文件页减去共享内存的估计，包含同一容器其他文件，不能据此宣称整个索引常驻。

## 三、控制内存并单独复核向量读取

建议值由实测索引大小、共享缓冲区和本机验收额外预留的 512 MiB 相加，向上取整到 256 MiB 的倍数。预留用于投影、堆页、连接和其他进程，属于本机实验选项。该值与真实负载、索引布局及并发有关，不应直接用于生产环境。

先检查脚本输出和宿主机可用内存。只有最初 1,280 MiB、4 核、无交换额度且没有其他客户端的指定容器才允许提升上限。执行 `--fit` 仅调整这个容器，资源已足够则保留原值。不会修改 Docker Desktop 或 WSL 全局配置，不会重建已有索引。

```powershell
& $python -B scripts/memory-scale-b/million_fixture.py --fit
if ($LASTEXITCODE) { throw '请先查看资源检查结果，不能切换到其他数据库' }
```

可选的 I/O 诊断使用独立运行号。对照时在调整前、调整后分别执行一次，两个运行号不能相同。已调整的环境不需要为了验收特意降回低内存。下方编号仅为新的示例，如已有同名文件请选择新号。

```powershell
& $python -B scripts/memory-scale-b/measure_ivf.py 6100
if ($LASTEXITCODE) { throw '索引诊断失败' }
& $python -B scripts/memory-scale-b/measure_ivf.py 6100 --rescore $private
if ($LASTEXITCODE) { throw 'I/O 日志不一致' }
```

固定集合包含此前诊断重试的第 960 号原问（从零计数）及另外 48 条合成查询。BGE 对每题单独编码并校验向量摘要，计时前完成编码。使用只读会话执行原向量 SQL，开启该会话的 `track_io_timing`，取 `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` 顶层计时及数据块计数。执行计划必须出现目标索引，不累加父子节点的重复计时。首轮 49 次与随后三轮 147 次分开报告。取消计入单独计数，成功查询的分位数不包含取消。该小组复用相同问题且未清全局缓存，不能替换整套质量题或真实 HTTP 结果。

本次原配置对照另跑了原问、预补线索和 HTTP，运行号为 4000、4001、4002。若保留了这三份日志及两组 I/O 数据，可以在空闲路径复建对照报告。

```powershell
$control = Join-Path $private 'comparison-4000-4110-4111.json'
& $python -B scripts/memory-scale-b/verify_million_comparison.py $control --raw $private --pack 4000 4110 4111
if ($LASTEXITCODE) { throw '对照数据不完整或目标文件已存在' }
```

## 四、从第 1 题开始整套复验

选取连续六个没有用过的运行号。检索源码、基准和复核脚本保持 Git 提交状态。每组任务使用独立进程，串行执行以避免各组互相抢占缓存。确认测试库没有其他客户端。

```powershell
$first = 6200
& $python -B scripts/memory-scale-b/run_million.py $first --check
if ($LASTEXITCODE) { throw '预检失败' }
& $python -B scripts/memory-scale-b/run_million.py $first
if ($LASTEXITCODE) { throw '保留本次日志，排查后分配新编号重跑' }
$newReport = Join-Path $private "million-$first.json"
& $python -B scripts/memory-scale-b/verify_million.py $newReport --raw $private --pack $first
if ($LASTEXITCODE) { throw '证据或验收条件未满足' }
```

| 编号偏移 | 工作与断言 |
| ---: | --- |
| 0 | 原问 1,200 题。八类各 150，900 个正例、300 个反例。只给原题 |
| 1 | 同题预补线索 1,200 题。单列成绩，不能替代原问 |
| 2 | 真 HTTP 服务。单并发和八并发各 144 次热读，25 次写入或撤回可见性测量，检查越权、旧版本和积压 |
| 3 | 1,200 道连续对话，按允许展示的事实、隐藏层、负例分开。仅收到合法追问时按脚本补日期或编号，另测选择、拒绝和进程重启续问 |
| 4 | 150 组日期和原文正例，配 150 道指定日期没有记录的负例 |
| 5 | 150 组日期和原文正例，配 150 道同主题、该日有其他记录而给定引文不成立的负例 |

查询期间记录真实提交给数据库的向量语句。一条完整业务编号可能直接走精确路径，评分时仍单独执行向量对照。每组质量题的向量调用数必须等于 1,200 加显式扩池次数，对照次数须与直接编号检查次数相同。正式程序不启用诊断重试。SQL 客户端耗时包含本机传输和调度，不能直接当作 PostgreSQL 服务端执行时间。对话重启后的查询单列。

容量沿用原门槛。两组向量 Recall@10 均至少 95%，各组混合 Hit@8 相比对应精确检索的损失不超过 2 个百分点。单并发和八并发 P95 分别不高于 600 和 2,000 毫秒，写入可见 P95 不高于 5,000 毫秒。HTTP 错误、降级、跨域返回、未结写入和旧版本采用必须为零。补充线索不能将未公开内容变成可展示内容。

如需复核数据库进程重启后的表现，先确认容器仍是原来的专用实例、所有阶段都已退出、没有其他客户端使用。只重启这一个容器并等待就绪，换新运行号从第一组重跑。重启数据库不等于清空 Linux 文件缓存。两轮完成后设置 `--pack 6200 6210` 可以合并两个不同运行号的完整记录，目标文件必须是新文件。不要拼接中断时的部分成绩。

## 五、停止与回退

结束后若该实例原本停止且没有其他人使用，可停止专用容器。内存上限不会在容器停止时占用同等物理内存。若要再次复验，可以保留调整后的上限。

```powershell
docker --context desktop-linux stop mymuse-accept-b-434
if ($LASTEXITCODE) { throw '停止失败' }
```

**可选回退**　仅在需要撤销调整、确认是本次修改过的专用容器且已停止时执行。回到低内存会重新面临读盘压力。

```powershell
docker --context desktop-linux update --memory 1280m --memory-swap 1280m mymuse-accept-b-434
if ($LASTEXITCODE) { throw '回退失败' }
docker --context desktop-linux inspect mymuse-accept-b-434 --format '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}'
```
