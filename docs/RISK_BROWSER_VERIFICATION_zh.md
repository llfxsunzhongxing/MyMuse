# 风险与浏览器验收

## 风险策略

Python 风险服务和 TypeScript 回退策略输出相同的四档策略、复核等级、作用范围、影响对象数和可逆性。只读允许，私有写允许并标记为批量审计，外部动作需逐条批准。发生内容污染时拒绝对外动作。不可逆或影响未知的修改会被拒绝，并以 `double` 标记所需的强化审批等级。当前执行路径没有解除这一拒绝的强化审批流程。

`risk-scenarios-v1.json` 保存 30 条按场景独立编写标签的样例。标签同时记录预期决策与审批等级，涵盖邮件、日历、文件、浏览器、凭据、批量操作和受污染上下文。另保留原有 2,400 条生成样例。统计中的正例为应该批准或拒绝的动作，误拦截率为原本应放行却被标记为批准或拒绝的比例。报告分别记录两组样本量、混淆矩阵、标签差异和数据集摘要。

在 Windows 11、Python 3.13.9 上，30 条样例的决策和审批等级均与预期一致，15 条应干预、15 条应放行。2,400 条生成样例中，1,673 条应干预、727 条应放行，均通过。两组样例都只测量已经提供风险标志和影响信息后的策略行为。真实动作上的标志识别、独立标注与 98.1% 召回率 / 4.7% 误拦截率目标仍待验收。

## 浏览器

对话与后台任务的网页读取工具可选传入查询。浏览器工作器用查询优先返回长页深处的文字和控件，控件引用在当前文档的 DOM 重排中保持稳定，在页面导航后失效。无语义控件的 Canvas 和 PDF 使用工作器现有的截图接口。交互回放由确定性脚本驱动，并逐项检查最终状态。

Windows 11 上使用 Playwright 驱动 Chrome 157.0.8103.79，8 项本地页面回放全部通过，包含 6 项长页任务。覆盖页尾控件、表单输入与提交、深处文本、ARIA 标签导航、DOM 重排后引用保持、重开后恢复浏览器状态，以及 Canvas 和 PDF 截图。用固定 `cl100k_base` 分词器计数，6 个长页初始页面正文中位数为 12,433.5 tokens，12 次压缩观察结果中位数为 372 tokens。运行时的 450 tokens 预算采用字符数估算。回放没有调用模型，真实站点和模型自主执行的 96.2% 成功率目标仍待验收。

## 本机复现

PowerShell 示例将报告、浏览器临时配置和分词器放在 D 盘。Windows 默认尝试使用已安装的 Google Chrome，也可将 `CHROME_PATH` 指向其他可用的 Chromium。其他环境可用 `PLAYWRIGHT_BROWSERS_PATH` 放置由 Playwright 安装的配套浏览器。网页夹具通过本地代理提供，不会访问外部站点。

```powershell
New-Item -ItemType Directory -Force 'D:/MyMuse-work/reports', 'D:/MyMuse-work/tmp' | Out-Null
$env:MYMUSE_BENCH_OUTPUT = 'D:/MyMuse-work/reports'
$env:TEMP = 'D:/MyMuse-work/tmp'
$env:TMP = $env:TEMP
.venv/Scripts/python.exe services/agent_core/benchmarks/risk_eval.py --strict

$env:npm_config_cache = 'D:/MyMuse-work/npm-cache'
npm install --prefix 'D:/MyMuse-work/bench-tools' --save-exact js-tiktoken@1.0.21
$env:MYMUSE_BENCH_TOKENIZER_PREFIX = 'D:/MyMuse-work/bench-tools'
pnpm bench:page-context
```

可省略分词器安装并清除 `MYMUSE_BENCH_TOKENIZER_PREFIX`，此时报告会标注字符数近似口径。输出为 `risk-eval.json` 和 `page-context.json`。浏览器基准为每条任务记录结果和观察次数，并在任一断言失败时返回非零退出码。

已有浏览器 Docker 镜像时，可从当前仓库根目录运行 Chromium 生命周期测试。以下命令使用镜像已有浏览器和依赖，挂载当前工作区的源码及测试，并关闭容器的外部网络。

```powershell
$root = (Get-Location).Path
docker run --rm --pull never --network none --init `
  --mount "type=bind,source=$root/apps/worker/src,target=/app/src,readonly" `
  --mount "type=bind,source=$root/apps/worker/tests,target=/app/tests,readonly" `
  --entrypoint node mymuse-browser:latest --experimental-strip-types --test tests/lifecycle.test.ts
```
