# 分层记忆与交接验收

## 运行路径

对话和委派任务都先读取本会话的四字段交接与当前任务记忆。共享背景进入稳定提示前缀，当前状态随后进入本轮请求。历史正文按当前用户、Agent 和会话隔离，模型可查历史索引，也可用关键词找引用，再分段读原文。普通推理携带索引摘要和最近完整对话轮次。最新一轮保留完整工具调用组，大输入仍可能超过常规上下文预算。归档会话继续支持界面查看，但不能发起查历史的模型动作。

交接 PATCH 对字段分别更新，多个设备提交不同字段时互相保留。后台任务可调用 `checkpoint_handoff` 写入任务自身的进展。它随任务检查点保存，恢复时先读取。这类任务数据与会话中用户可编辑的交接分别保存。任务完成后，配置了 Python Agent Core 时，旁路可对未决结论选择提醒或沉默。业务状态通知仍照常发出。已处理的未决结论以任务和内容去重，侧车暂不可用时由后台维护重试。长期记忆保存来源与状态，任务检查点中的推断不会写入共享背景。

会话推理当前由 `default` Agent 承接。数据库隔离和跨设备更新可以独立验收。所有者可通过任务详情或交接 API 将空闲任务转给已登记的 Agent。接管前检查租约和未决外部动作，恢复后使用接手方的工作区与共享背景。四字段检查点、任务证据和回执保留，原 guest 文件继续保存在原盘。

## 缓存测量

PowerShell，在仓库根目录执行：

```powershell
.\.venv\Scripts\python.exe services/agent_core/benchmarks/cache_eval.py --output D:/MyMuse-work/benchmarks/cache-dry-run.json
.\.venv\Scripts\python.exe services/agent_core/benchmarks/cache_eval.py --turns 8
```

程序用同一份合成的长任务时间线，配对比较完整历史和有最近轮次预算、历史索引及当前交接的提示。它保留固定的标准回答作为回放历史，并交替安排同一轮的请求先后。两组缓存各自用独立的提示标识，避免前一轮实验预热。

干跑只报告请求计划与基于字符长度的输入近似量。上线实测通过已配置的 `DEEPSEEK_API_KEY` 环境变量发送付费请求，并直接读取 DeepSeek 返回的命中、未命中和总输入 token 字段。小样本命令如下：

```powershell
.\.venv\Scripts\python.exe services/agent_core/benchmarks/cache_eval.py --live --turns 8 --model deepseek-chat --max-requests 16 --input-guard 47000 --output D:/MyMuse-work/benchmarks/cache-smoke.json
```

两个限制分别约束请求次数和合成输入的 UTF-8 字节及报文开销。字节上限属于本地防误操作限制。每个请求另有 8 个输出 token 的上限。8 轮只验证响应和计量字段，较长会话才会触发近期历史裁剪。500 轮两组共 1,000 个请求，先用干跑确定上限。报告同时保留完整历史和新策略的数据。宣传中的缓存命中量需要模型实测，合成时间线也需要明确标注，生产负载比较应使用经同意的脱敏任务回放。

2026-11-25 使用该夹具各跑了 500 轮。完整历史和分层方案的输入分别为 19,988,500 和 1,027,905 tokens。分层方案的缓存未命中量有所增加。原始用量见 [500 轮配对实测](verification/2026-11-25/cache-live-500.json)。

## 交接准备时间

用两种难度相近、此前参与者没有接触过的任务做对照。每份材料准备完整的任务日志和经过事先核对的四字段交接。示例任务可以选浏览器表单核对及本地文档修改，两项都应各有已完成操作、实际修改文件、待办和一个有明确证据来源的未决问题。

1. 对照组从任务日志开始。交接组先看到四字段交接，必要时打开相同日志核对。
2. 每位参与者各做两次，每次不同任务，轮换组别和先后。两组都禁用交流和模型摘要，使用相同界面、时钟和结束条件。
3. 从首次显示材料开始计时，到参与者提交已处理内容、已改文件、未完成事项和未决结论为止。提前准备四字段答案，由不知道组别的审查者判分。完成度每项为 0 或 1，失败也保留耗时。
4. 用匿名编号录入 CSV。参与者和场景在两组都覆盖后汇总，用正确试次耗时、全体耗时、正确率和个体内差值一起判断目标。

CSV 表头：

```csv
participant,arm,scenario,order,elapsed_seconds,last_processed_ok,files_changed_ok,unfinished_ok,open_conclusions_ok
```

`arm` 接受 `transcript` 或 `handoff`，`order` 接受 1 或 2。汇总命令如下：

```powershell
.\.venv\Scripts\python.exe services/agent_core/benchmarks/handoff_eval.py D:/MyMuse-work/benchmarks/handoff-observations.csv --output D:/MyMuse-work/benchmarks/handoff.json
```

报告器只汇总实际录入的观测。25 分钟降至 5 分钟属于待测的人因指标。


原稿 3,000 万→600 万缺少同口径报告。现有实验固定 deepseek-chat，使用合成时间线，两组各 500 轮，共 1,000 次真实请求，报告的是总输入 token。缓存命中、未命中各有字段，不能用总输入替代。见 [配对原始结果](verification/2026-11-25/cache-live-500.json)。

## 先导实验材料

提供两类对照任务、四字段交接、计时和盲评的配套材料。首轮应收集匿名参与者的真实记录。见 [交接先导方案](evaluation/laptop/HANDOFF_PILOT_zh.md)。
