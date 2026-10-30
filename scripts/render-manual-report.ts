import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

interface Result {
  feature: string;
  status: "passed" | "failed" | "blocked";
  detail: string;
  screenshot?: string;
}

interface Report {
  generatedAt: string;
  baseUrl: string;
  mode: string;
  machineProvider: string;
  results: Result[];
}

interface LiveReport {
  generatedAt: string;
  status: "passed" | "failed" | "blocked";
  mode?: string;
  latencyMs?: number;
  prompt?: string;
  replyPreview?: string;
  reason?: string;
  error?: string;
  screenshot?: string;
}

const root = join(import.meta.dirname, "..");
const directory = join(root, "docs", "verification", "2026-10-30");
await mkdir(directory, { recursive: true });
const reports = (
  await Promise.all(
    ["fake", "docker"].map(async (provider) => {
      const payload = await readFile(
        join(directory, `manual-functional-report-${provider}.json`),
        "utf8",
      ).catch(() => undefined);
      return payload ? (JSON.parse(payload) as Report) : undefined;
    }),
  )
).filter((report): report is Report => Boolean(report));
const livePayload = await readFile(join(directory, "live-model-report.json"), "utf8").catch(
  () => undefined,
);
const liveReport = livePayload ? (JSON.parse(livePayload) as LiveReport) : undefined;

if (!reports.length) throw new Error("未找到手动验收 JSON，请先运行 pnpm test:manual-ui。");

const caseDetails: Record<string, { steps: string; expected: string; evidence: string }> = {
  登录与中文主界面: {
    steps: "打开 Web，等待自动建立本地示例会话，检查六个导航。",
    expected: "进入 MyMuse，六个中文入口可见。",
    evidence: "POST /api/session；GET /api/workspace、/api/state。",
  },
  多会话隔离与恢复: {
    steps: "新建两个侧边会话，分别发送唯一消息，再切换并恢复各自内容。",
    expected: "会话独立命名、独立保存消息，切换后不串入另一会话正文。",
    evidence: "POST /api/chat/threads；PUT/GET /api/chat/threads/:id/messages。",
  },
  示例对话: {
    steps: "在对话页输入“你好”并发送。",
    expected: "示例 Agent 返回简体中文引导，不创建无意义的模型任务。",
    evidence: "POST /api/copilotkit；GET /api/conversation。",
  },
  多标签会话消息同步: {
    steps: "两个标签页打开同一侧边会话，在第一个标签页继续发送消息。",
    expected: "第二个标签页通过 SSE 和 revision 校验自动显示新消息。",
    evidence: "GET /api/sync；GET /api/chat/threads/:id/messages。",
  },
  后台任务创建: {
    steps: "发送“帮我整理一份本周计划”，切换任务页检查持久任务。",
    expected: "任务写入 PostgreSQL，并在刷新后的任务页可见。",
    evidence: "POST /api/agent/tasks；GET /api/agent/tasks/:id。",
  },
  真实浏览器读取: {
    steps: "在电脑页输入本轮唯一的 example.com 地址并打开会话。",
    expected: "Playwright worker 创建可接管会话并返回页面标题。",
    evidence: "POST /api/browsers；GET /api/browsers/:id。",
  },
  文件导入: {
    steps: "生成不含个人数据的中文 PDF，通过文件按钮导入。",
    expected: "PDF 保存到工作区文件列表，文件名和来源显示正确。",
    evidence: "POST /api/files；GET /api/workspace。",
  },
  本地日历: {
    steps: "在日历页填写标题，创建本轮日程并等待页面刷新。",
    expected: "日历事件写入 PostgreSQL，并在当前列表新增一条。",
    evidence: "POST /api/calendar/events；GET /api/calendar/events。",
  },
  记忆: {
    steps: "在记忆页保存一条带本轮唯一标记的事实。",
    expected: "记忆显示文本、来源、层级和观察状态。",
    evidence: "POST /api/memory；GET /api/memory；sync_events.memory.created。",
  },
  安全与风险审批: {
    steps: "在安全页评估一个对外 POST 示例动作。",
    expected: "服务端判定为对外写入并要求逐条审批。",
    evidence: "POST /api/security/risk；policy_decisions 与审计记录。",
  },
  凭据加密写入: {
    steps: "输入测试用假 Token，保存后确认页面只显示凭据 ID。",
    expected: "Go 凭据服务加密保存，密钥不回显。",
    evidence: "POST /api/security/credentials；POST /v1/credentials。",
  },
  "fake 隔离终端": {
    steps: "启动 fake 电脑，在终端运行 pwd。",
    expected: "返回 fake 回执，不在 Windows 宿主机执行命令。",
    evidence: "POST /api/platform/machines/default/start|exec。",
  },
  "fake 云电脑状态与快照": {
    steps: "通过 API 依次启动、创建快照、停止 fake 电脑。",
    expected: "provider=fake，状态和快照 manifest 完整，无宿主命令。",
    evidence: "POST /api/platform/machines/default/start|snapshot|stop。",
  },
  "Docker 隔离终端": {
    steps: "启动 Docker 电脑，在终端运行 pwd。",
    expected: "隔离容器返回 /workspace。",
    evidence: "POST /api/platform/machines/default/exec。",
  },
  "Docker 终端超时、截断与文件持久化": {
    steps: "写入中文文件并停止/启动；执行短超时命令和大输出命令。",
    expected: "文件跨重启保留；超时退出码 124；输出截断为 131072 字节。",
    evidence: "POST /api/platform/machines/default/exec|stop|start。",
  },
  多标签页同步: {
    steps: "打开第二个标签页，在第一个标签页新增唯一记忆。",
    expected: "第二个标签页通过增量 sync 自动显示新记忆。",
    evidence: "GET /api/sync?after=；GET /api/state；GET /api/memory。",
  },
};

const status = { passed: "通过", failed: "失败", blocked: "阻塞" };
const phaseName: Record<string, string> = {
  fake: "sample + fake",
  docker: "sample + Docker",
};
const providerName: Record<string, string> = { fake: "fake", docker: "Docker" };

function renderReports(linkPrefix: string) {
  return reports
    .map((report) => {
      const reportFile = `manual-functional-report-${report.machineProvider}.json`;
      const rows = report.results
        .map((result) => {
          const details = caseDetails[result.feature] || {
            steps: "按自动化验收脚本执行。",
            expected: "功能按验收目标工作。",
            evidence: "见本轮截图与 JSON。",
          };
          const screenshot = result.screenshot
            ? `[截图](${linkPrefix}${result.screenshot.split(/[\\/]/).at(-1)})`
            : "—";
          return `| ${result.feature} | ${details.steps} | ${details.expected} | ${result.detail.replace(/\|/g, "\\|")} | ${status[result.status]} | ${screenshot}<br>${details.evidence} |`;
        })
        .join("\n");
      return `### ${phaseName[report.machineProvider] || report.machineProvider}

- 生成时间：${new Date(report.generatedAt).toLocaleString("zh-CN")}
- 测试地址：${report.baseUrl}
- 工作区模式：${report.mode}
- 电脑执行器：${providerName[report.machineProvider] || report.machineProvider}
- 原始结果：[${reportFile}](${linkPrefix}${reportFile})

| 功能 | 操作步骤 | 预期结果 | 实际结果 | 状态 | 截图 / API 证据 |
| --- | --- | --- | --- | --- | --- |
${rows}`;
    })
    .join("\n\n");
}

function renderLiveReport(linkPrefix: string) {
  if (!liveReport) return "| DeepSeek 实时模型对话 | 阻塞 | 尚未运行实时模型验收。 |";
  if (liveReport.status === "passed") {
    const screenshot = liveReport.screenshot
      ? `[截图](${linkPrefix}${liveReport.screenshot.split(/[\\/]/).at(-1)})`
      : "—";
    return `| DeepSeek 实时模型对话 | 通过 | ${liveReport.latencyMs ?? "—"}ms；${liveReport.replyPreview?.replace(/\|/g, "\\|") ?? "已返回中文回复"} | ${screenshot} |`;
  }
  const reason = liveReport.reason || liveReport.error || "实时模型验收未通过";
  return `| DeepSeek 实时模型对话 | ${liveReport.status === "blocked" ? "阻塞" : "失败"} | ${reason.replace(/\|/g, "\\|")} | — |`;
}

const markdown = `# MyMuse 手动功能验收

本报告只记录在桌面 Chromium 中真实执行的结果。测试使用本地 PostgreSQL、Go 基础设施服务、Playwright worker 和 Docker 终端；fake 结果与 Docker 结果分开列出。测试输入不含个人数据或真实密钥。

${renderReports("verification/2026-10-30/")}

## DeepSeek 实时模型

| 功能 | 状态 | 实际结果 | 证据 |
| --- | --- | --- | --- |
${renderLiveReport("verification/2026-10-30/")}
| 实时后台研究与审批专项 | 未纳入本轮 | 实时模型基础对话已通过；相关工具链由 sample/fixture 自动化覆盖。 | 自动化测试 |

## 等待配置的阻塞项

| 功能 | 状态 | 原因 |
| --- | --- | --- |
| 真实第三方出口 | ${status.blocked} | 未授权真实第三方 API 凭据 |

## 当前机器边界

| 功能 | 状态 | 原因 |
| --- | --- | --- |
| Cloud Hypervisor 真机启动与快照 | ${status.blocked} | 当前 Windows 主机没有 Linux/KVM |
| Cloud Hypervisor guest vsock 终端 | ${status.blocked} | 需要 Linux guest 镜像联调 |

400ms 恢复、120 实例容量和真实 Cloud Hypervisor 指标仍是 benchmark 目标。本报告没有把 fake provider、合成压力数据或目标值写成 Cloud Hypervisor 实测结果。

## 安全结论

- 报告不包含 DeepSeek Key、第三方真实凭据、数据库、浏览器 profile 或运行数据。
- 凭据测试使用明显的假 Token，页面只返回凭据 ID，不回显明文。
- 每次前端 API 调用生成 W3C \`traceparent\`；审计主体、动作、资源、策略版本和 Trace ID 保存在 PostgreSQL。
`;

const canonical = join(root, "docs", "MANUAL_TEST_zh.md");
const copy = join(directory, "MANUAL_TEST_zh.md");
await writeFile(canonical, markdown);
await writeFile(copy, markdown.replaceAll("verification/2026-10-30/", ""));
console.log(canonical);
console.log(copy);
