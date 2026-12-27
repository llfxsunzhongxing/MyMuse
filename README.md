# MyMuse

MyMuse 是一个面向跨小时个人任务的 Personal Agent 与云电脑平台。首版把对话、浏览器、终端、文件、本地日历、后台任务、分层记忆、多标签页同步、身份归因和风险审批放进同一个桌面 Web 工作区。

项目以一份 MIT 许可的 Personal Agent 代码为起点，运行路径已移除上游 SaaS 项目密钥和第三方遥测依赖；会话、任务和记忆由本地 PostgreSQL 保存。来源与版权归因见 [NOTICE](NOTICE)。

上游为 [CopilotKit/openmuse @ a4944f4c](https://github.com/CopilotKit/openmuse/tree/a4944f4c471d3dc93b8bfc060b5da309b5216ab2)，采用 [MIT 许可](LICENSE)。

## 已实现

- **常驻任务**：持久任务、计划检查、暂停、恢复、取消、重试和 SQL 租约恢复。
- **本地多会话**：固定主对话、新建/切换/重命名/归档/恢复、分页和消息 revision 冲突保护，不依赖云端线程供应商。
- **云电脑**：`fake` 状态演示、Docker 终端，以及 Linux/KVM 上的独立 guest 工作区、Chromium、终端、快照与恢复。
- **浏览器**：Playwright 持久 Chromium、ARIA 快照、稳定 `mN` 元素引用、Canvas/PDF 截图降级。
- **上下文与记忆**：稳定背景、最近状态、按需读取历史原文、四字段交接和后台记忆提醒。
- **身份和归因**：SPIFFE 身份格式、主体/来源/动作/资源/策略版本/Trace ID 审计；支持 SPIFFE mTLS 证书。
- **风险与出口**：只读放行、私有写入合批、对外动作审批、不可逆操作拒绝；污染内容撤销自主外网。
- **凭据治理**：Go 服务使用 AES-256-GCM 保存 API Key/OAuth/Bearer 凭据，并为已审批的 HTTPS 请求签发绑定 Agent、目标、方法、权限范围与正文摘要的 60 秒一次性令牌。
- **任务接管**：所有者可将空闲任务交给已登记的 Agent，保存四字段进度和回执，使用租约及归属版本防止并发执行。
- **同步与观测**：PostgreSQL SSE 增量同步，Node/Go/Python 通过 OpenTelemetry Collector 上报 Trace。

## 架构

```mermaid
flowchart LR
    UI["Web / Mobile"] --> API["BFF · apps/server"]
    API --> Chat["对话"]
    API --> Task["任务与交接"]
    API --> Memory["分层记忆"]
    API --> Risk["风险分类"]
    API --> Cred["凭据与出口审批"]
    API --> DB[("PostgreSQL")]
    DB --> SSE["SSE 增量事件"]
    SSE --> UI
    Chat --> PW["Playwright Worker · ARIA / 截图"]
    Task --> Infra["Go Infra · Cloud Hypervisor / SPIFFE / 凭据 / 出口"]
    Cred --> Infra
    Memory --> Python["Python Agent Core · policy / context / memory"]
    PW --> Tag["不可信输入与污染标签"]
    Tag --> Python
    Python --> Risk
    Risk --> Read["只读放行"]
    Risk --> Local["私有写入合批"]
    Risk --> Review["对外请求逐条审批"]
    Risk --> Deny["不可逆请求拒绝"]
    Review --> Cred
    Tag -->|命中规则时撤销自主权限| Infra
    Infra --> VM["每 Agent 一台 guest · 工作区 / Chromium / 快照"]
    API -. Trace .-> OTel["OpenTelemetry Collector"]
    Infra -. Trace .-> OTel
    Python -. Trace .-> OTel
```

详细接口和边界见 [架构说明](docs/ARCHITECTURE.md)。

## 界面

截图来自 2026-10-30 手动功能验证，采用 fake 或 Docker 模式。

![示例主界面](docs/verification/2026-10-30/fake-01-中文主界面.png)
![浏览器](docs/verification/2026-10-30/fake-04-浏览器.png)
![记忆](docs/verification/2026-10-30/fake-07-记忆.png)
![安全与审批](docs/verification/2026-10-30/fake-08-安全.png)
![Docker 隔离终端](docs/verification/2026-10-30/10-隔离终端.png)

## 快速开始

环境要求为 Node 24、pnpm 11、Python 3.12+ 和 Docker Desktop。完整环境和启动方式见 [安装指南](docs/SETUP.md)、[运行矩阵](docs/RUN_MATRIX.md) 和 [演示索引](docs/DEMO_INDEX.md)。

```Shell
cd E:\Deepseek\work\MyMuse
.\scripts\bootstrap.ps1
pnpm install
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e "services/agent_core[test]"
.\scripts\dev.ps1 -Provider fake
```

打开：

- Web：http://localhost:8081
- API：http://localhost:8787/api/health
- Go 基础设施：http://localhost:8789/health
- Python Agent Core：http://localhost:8792/health

初始化脚本会生成忽略提交的 `.env`，并把数据根目录设为 `E:/Deepseek/work/MyMuse/.data`。不会生成或提交模型密钥。

### 启用 DeepSeek

编辑 `.env`：

```dotenv
DEEPSEEK_API_KEY=
WORKSPACE_MODE=live
AGENT_BACKEND=model
MODEL=openai/deepseek-chat
OPENAI_BASE_URL=https://api.deepseek.com
OPENAI_CHAT_COMPLETIONS=true
```

然后重启 Compose。没有密钥时可保持 `AGENT_BACKEND=sample`，界面、任务、浏览器和基础设施仍可运行。

第三方 API 凭据也可以在 `.env` 中使用 `MYMUSE_CREDENTIAL_SECRET`、`MYMUSE_CREDENTIAL_TARGET` 和 `MYMUSE_CREDENTIAL_KIND` 配置，再重建 `infra` 服务。完整说明见 [docs/SETUP.md](docs/SETUP.md#credential-broker-环境变量)。

## 已知边界

`fake` 只模拟机器生命周期、快照和命令回执，绝不在 Windows 宿主机执行命令。`docker` 使用非 root、只读根文件系统、无网络、无宿主目录挂载的 Linux 容器。Cloud Hypervisor 需要 Linux、`/dev/kvm`、内核、根盘和 `cloud-hypervisor` 二进制，Windows 原生不能启动该 provider。已在 Docker Desktop 的 Linux/WSL2 环境加载 KVM 并进行真机验收。

真实 VM 的启动/恢复参数、验证流程和限制见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 与 [docs/OPERATIONS.md](docs/OPERATIONS.md)。已知问题见 [开发和运行问题记录](docs/ISSUES_zh.md)。

### 记忆检索与行为验证

[方案 B 最新复验](docs/verification/2026-12-27-recall/README.md)对比一万、十万和百万条合成记忆的原问检索。百万库 900 条正例中，目标进入首位的从 370 条增加至 376 条，进入前八的从 431 条增加至 448 条。排除仍需澄清的结果后，首位和前八都为 341 条。另有 300 条负例，未观察到误推荐。用户补充线索后的结果单列。

[独立语义配对与行为回放](docs/verification/2026-12-27-recall/SEMANTICS.md)区分公开留出题和已知回归场景。[并发写入](docs/verification/2026-12-27-recall/WRITES.md)记录锁等待、修复前后的吞吐与延迟。[离线检查](docs/verification/2026-12-27-recall/METHODS.md)可在本地核对归档，无需连接真实账号。

[百万库索引复验](docs/verification/2026-12-27-memory-scale/INDEXED.md)记录了专用库内存调整、事实键索引、完整应用检索和撤回耗时。[内存与 I/O 对照](docs/verification/2026-12-27-memory-scale/README.md)保留定位长等待时的原始结果。可以按[复核说明](docs/verification/2026-12-27-memory-scale/METHODS.md)离线核对汇总，无需数据库、模型密钥或真实账号。

[方案 B 综合验收](docs/verification/2026-12-26-memory-scale/README.md)分别统计十万和百万条合成记忆的直接命中、补充线索后的效果、动作回放与并发写入，保留了历史中断记录。语料建库与故障窗口见[首轮验收](docs/verification/2026-12-25-memory-scale/README.md)。

## 验证

```powershell
pnpm lint
pnpm typecheck
pnpm test
pnpm --dir apps/worker typecheck
pnpm check:ui-zh
go -C services/infra test ./...
.\.venv\Scripts\python.exe -m pytest services/agent_core/tests
```

以 Cloud Hypervisor 为每个 Agent 提供独立内核、独立状态盘与 RAM/磁盘/进程联合快照；双 VM 真机验证隔离、快照恢复与跨 VM 任务接管，控制面按 120 实例/节点设计并完成生命周期回归。

双 VM 功能验收的单次恢复为 4,188 ms。专项恢复各跑 20 次，正常停止 p95 为 1,733.792 ms，异常退出 p95 为 1,091.412 ms，均未达到 400 ms。四台真 VM 通过 30 秒空载并发测试，120 台完整 VM 仍待验收。PostgreSQL 归因覆盖 8,000 条生成动作，并发度 50。Chrome 8/8 是未调用模型的本地脚本回放。风险回归包含 30 条手工场景和 2,400 条合成样例，外部独立标签集待采集。更多结果见 [验收记录](docs/BENCHMARKS.md) 和 [面试数字台账](docs/INTERVIEW_ANSWERS_zh.md)。
