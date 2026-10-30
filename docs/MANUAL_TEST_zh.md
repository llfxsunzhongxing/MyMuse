# MyMuse 手动功能验收

本报告只记录在桌面 Chromium 中真实执行的结果。测试使用本地 PostgreSQL、Go 基础设施服务、Playwright worker 和 Docker 终端；fake 结果与 Docker 结果分开列出。测试输入不含个人数据或真实密钥。

### sample + fake

- 生成时间：2026/10/30 17:05:45
- 测试地址：http://127.0.0.1:8081
- 工作区模式：sample
- 电脑执行器：fake
- 原始结果：[manual-functional-report-fake.json](verification/2026-10-30/manual-functional-report-fake.json)

| 功能 | 操作步骤 | 预期结果 | 实际结果 | 状态 | 截图 / API 证据 |
| --- | --- | --- | --- | --- | --- |
| 登录与中文主界面 | 打开 Web，等待自动建立本地示例会话，检查六个导航。 | 进入 MyMuse，六个中文入口可见。 | 自动进入示例会话，六个中文导航存在 | 通过 | [截图](verification/2026-10-30/fake-01-中文主界面.png)<br>POST /api/session；GET /api/workspace、/api/state。 |
| 多会话隔离与恢复 | 新建两个侧边会话，分别发送唯一消息，再切换并恢复各自内容。 | 会话独立命名、独立保存消息，切换后不串入另一会话正文。 | 两个侧边会话自动命名、切换后恢复各自消息，并安全返回主对话 | 通过 | [截图](verification/2026-10-30/fake-02A-多会话.png)<br>POST /api/chat/threads；PUT/GET /api/chat/threads/:id/messages。 |
| 示例对话 | 在对话页输入“你好”并发送。 | 示例 Agent 返回简体中文引导，不创建无意义的模型任务。 | 示例 Agent 返回中文回复 | 通过 | [截图](verification/2026-10-30/fake-02-示例对话.png)<br>POST /api/copilotkit；GET /api/conversation。 |
| 多标签会话消息同步 | 两个标签页打开同一侧边会话，在第一个标签页继续发送消息。 | 第二个标签页通过 SSE 和 revision 校验自动显示新消息。 | 第二个标签页无需刷新即可收到同一会话的新消息 | 通过 | [截图](verification/2026-10-30/fake-02B-多标签会话.png)<br>GET /api/sync；GET /api/chat/threads/:id/messages。 |
| 后台任务创建 | 发送“帮我整理一份本周计划”，切换任务页检查持久任务。 | 任务写入 PostgreSQL，并在刷新后的任务页可见。 | 对话创建了持久任务并显示在任务页 | 通过 | [截图](verification/2026-10-30/fake-03-后台任务.png)<br>POST /api/agent/tasks；GET /api/agent/tasks/:id。 |
| 真实浏览器读取 | 在电脑页输入本轮唯一的 example.com 地址并打开会话。 | Playwright worker 创建可接管会话并返回页面标题。 | Playwright 成功打开 example.com 会话 | 通过 | [截图](verification/2026-10-30/fake-04-浏览器.png)<br>POST /api/browsers；GET /api/browsers/:id。 |
| 文件导入 | 生成不含个人数据的中文 PDF，通过文件按钮导入。 | PDF 保存到工作区文件列表，文件名和来源显示正确。 | 中文测试 PDF 已导入文件列表 | 通过 | [截图](verification/2026-10-30/fake-05-文件.png)<br>POST /api/files；GET /api/workspace。 |
| 本地日历 | 在日历页填写标题，创建本轮日程并等待页面刷新。 | 日历事件写入 PostgreSQL，并在当前列表新增一条。 | 创建并显示本地日程 | 通过 | [截图](verification/2026-10-30/fake-06-日历.png)<br>POST /api/calendar/events；GET /api/calendar/events。 |
| 记忆 | 在记忆页保存一条带本轮唯一标记的事实。 | 记忆显示文本、来源、层级和观察状态。 | 线程记忆与共享背景分别保存，并能按范围筛选 | 通过 | [截图](verification/2026-10-30/fake-07-记忆.png)<br>POST /api/memory；GET /api/memory；sync_events.memory.created。 |
| 安全与风险审批 | 在安全页评估一个对外 POST 示例动作。 | 服务端判定为对外写入并要求逐条审批。 | 对外动作被判定为需要审批 | 通过 | [截图](verification/2026-10-30/fake-08-安全.png)<br>POST /api/security/risk；policy_decisions 与审计记录。 |
| 凭据加密写入 | 输入测试用假 Token，保存后确认页面只显示凭据 ID。 | Go 凭据服务加密保存，密钥不回显。 | Go 服务返回凭据 ID，页面未回显密钥 | 通过 | [截图](verification/2026-10-30/fake-09-凭据.png)<br>POST /api/security/credentials；POST /v1/credentials。 |
| fake 隔离终端 | 启动 fake 电脑，在终端运行 pwd。 | 返回 fake 回执，不在 Windows 宿主机执行命令。 | fake 终端返回模拟回执，未在宿主机执行命令 | 通过 | [截图](verification/2026-10-30/fake-10-隔离终端.png)<br>POST /api/platform/machines/default/start|exec。 |
| fake 云电脑状态与快照 | 通过 API 依次启动、创建快照、停止 fake 电脑。 | provider=fake，状态和快照 manifest 完整，无宿主命令。 | 启动、状态、快照和停止均由 fake provider 返回，未调用宿主命令 | 通过 | [截图](verification/2026-10-30/fake-11-fake云电脑.png)<br>POST /api/platform/machines/default/start|snapshot|stop。 |
| 多标签页同步 | 打开第二个标签页，在第一个标签页新增唯一记忆。 | 第二个标签页通过增量 sync 自动显示新记忆。 | 第二个浏览器标签自动收到新记忆 | 通过 | [截图](verification/2026-10-30/fake-11-多标签同步.png)<br>GET /api/sync?after=；GET /api/state；GET /api/memory。 |

### sample + Docker

- 生成时间：2026/10/30 17:07:39
- 测试地址：http://127.0.0.1:8081
- 工作区模式：sample
- 电脑执行器：Docker
- 原始结果：[manual-functional-report-docker.json](verification/2026-10-30/manual-functional-report-docker.json)

| 功能 | 操作步骤 | 预期结果 | 实际结果 | 状态 | 截图 / API 证据 |
| --- | --- | --- | --- | --- | --- |
| 登录与中文主界面 | 打开 Web，等待自动建立本地示例会话，检查六个导航。 | 进入 MyMuse，六个中文入口可见。 | 自动进入示例会话，六个中文导航存在 | 通过 | [截图](verification/2026-10-30/01-中文主界面.png)<br>POST /api/session；GET /api/workspace、/api/state。 |
| 多会话隔离与恢复 | 新建两个侧边会话，分别发送唯一消息，再切换并恢复各自内容。 | 会话独立命名、独立保存消息，切换后不串入另一会话正文。 | 两个侧边会话自动命名、切换后恢复各自消息，并安全返回主对话 | 通过 | [截图](verification/2026-10-30/02A-多会话.png)<br>POST /api/chat/threads；PUT/GET /api/chat/threads/:id/messages。 |
| 示例对话 | 在对话页输入“你好”并发送。 | 示例 Agent 返回简体中文引导，不创建无意义的模型任务。 | 示例 Agent 返回中文回复 | 通过 | [截图](verification/2026-10-30/02-示例对话.png)<br>POST /api/copilotkit；GET /api/conversation。 |
| 多标签会话消息同步 | 两个标签页打开同一侧边会话，在第一个标签页继续发送消息。 | 第二个标签页通过 SSE 和 revision 校验自动显示新消息。 | 第二个标签页无需刷新即可收到同一会话的新消息 | 通过 | [截图](verification/2026-10-30/02B-多标签会话.png)<br>GET /api/sync；GET /api/chat/threads/:id/messages。 |
| 后台任务创建 | 发送“帮我整理一份本周计划”，切换任务页检查持久任务。 | 任务写入 PostgreSQL，并在刷新后的任务页可见。 | 对话创建了持久任务并显示在任务页 | 通过 | [截图](verification/2026-10-30/03-后台任务.png)<br>POST /api/agent/tasks；GET /api/agent/tasks/:id。 |
| 真实浏览器读取 | 在电脑页输入本轮唯一的 example.com 地址并打开会话。 | Playwright worker 创建可接管会话并返回页面标题。 | Playwright 成功打开 example.com 会话 | 通过 | [截图](verification/2026-10-30/04-浏览器.png)<br>POST /api/browsers；GET /api/browsers/:id。 |
| 文件导入 | 生成不含个人数据的中文 PDF，通过文件按钮导入。 | PDF 保存到工作区文件列表，文件名和来源显示正确。 | 中文测试 PDF 已导入文件列表 | 通过 | [截图](verification/2026-10-30/05-文件.png)<br>POST /api/files；GET /api/workspace。 |
| 本地日历 | 在日历页填写标题，创建本轮日程并等待页面刷新。 | 日历事件写入 PostgreSQL，并在当前列表新增一条。 | 创建并显示本地日程 | 通过 | [截图](verification/2026-10-30/06-日历.png)<br>POST /api/calendar/events；GET /api/calendar/events。 |
| 记忆 | 在记忆页保存一条带本轮唯一标记的事实。 | 记忆显示文本、来源、层级和观察状态。 | 线程记忆与共享背景分别保存，并能按范围筛选 | 通过 | [截图](verification/2026-10-30/07-记忆.png)<br>POST /api/memory；GET /api/memory；sync_events.memory.created。 |
| 安全与风险审批 | 在安全页评估一个对外 POST 示例动作。 | 服务端判定为对外写入并要求逐条审批。 | 对外动作被判定为需要审批 | 通过 | [截图](verification/2026-10-30/08-安全.png)<br>POST /api/security/risk；policy_decisions 与审计记录。 |
| 凭据加密写入 | 输入测试用假 Token，保存后确认页面只显示凭据 ID。 | Go 凭据服务加密保存，密钥不回显。 | Go 服务返回凭据 ID，页面未回显密钥 | 通过 | [截图](verification/2026-10-30/09-凭据.png)<br>POST /api/security/credentials；POST /v1/credentials。 |
| Docker 隔离终端 | 启动 Docker 电脑，在终端运行 pwd。 | 隔离容器返回 /workspace。 | Docker 终端实际返回 /workspace | 通过 | [截图](verification/2026-10-30/10-隔离终端.png)<br>POST /api/platform/machines/default/exec。 |
| Docker 终端超时、截断与文件持久化 | 写入中文文件并停止/启动；执行短超时命令和大输出命令。 | 文件跨重启保留；超时退出码 124；输出截断为 131072 字节。 | 文件跨重启保留；timeout=124；输出截断为 131072 字节 | 通过 | [截图](verification/2026-10-30/10B-Docker终端边界.png)<br>POST /api/platform/machines/default/exec|stop|start。 |
| 多标签页同步 | 打开第二个标签页，在第一个标签页新增唯一记忆。 | 第二个标签页通过增量 sync 自动显示新记忆。 | 第二个浏览器标签自动收到新记忆 | 通过 | [截图](verification/2026-10-30/11-多标签同步.png)<br>GET /api/sync?after=；GET /api/state；GET /api/memory。 |

## DeepSeek 实时模型

| 功能 | 状态 | 实际结果 | 证据 |
| --- | --- | --- | --- |
| DeepSeek 实时模型对话 | 通过 | 2135ms；MyMuse 实时模型验收成功。请求编号 1793351087810 | [截图](verification/2026-10-30/12-live-DeepSeek.png) |
| 实时后台研究与审批专项 | 未纳入本轮 | 实时模型基础对话已通过；相关工具链由 sample/fixture 自动化覆盖。 | 自动化测试 |

## 等待配置的阻塞项

| 功能 | 状态 | 原因 |
| --- | --- | --- |
| 真实第三方出口 | 阻塞 | 未授权真实第三方 API 凭据 |

## 当前机器边界

| 功能 | 状态 | 原因 |
| --- | --- | --- |
| Cloud Hypervisor 真机启动与快照 | 阻塞 | 当前 Windows 主机没有 Linux/KVM |
| Cloud Hypervisor guest vsock 终端 | 阻塞 | 需要 Linux guest 镜像联调 |

400ms 恢复、120 实例容量和真实 Cloud Hypervisor 指标仍是 benchmark 目标。本报告没有把 fake provider、合成压力数据或目标值写成 Cloud Hypervisor 实测结果。

## 安全结论

- 报告不包含 DeepSeek Key、第三方真实凭据、数据库、浏览器 profile 或运行数据。
- 凭据测试使用明显的假 Token，页面只返回凭据 ID，不回显明文。
- 每次前端 API 调用生成 W3C `traceparent`；审计主体、动作、资源、策略版本和 Trace ID 保存在 PostgreSQL。
