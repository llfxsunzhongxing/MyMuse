# MyMuse

MyMuse 是一个面向跨小时个人任务的 Personal Agent 与云电脑平台。首版把对话、浏览器、终端、文件、本地日历、后台任务、分层记忆、多标签页同步、身份归因和风险审批放进同一个桌面 Web 工作区。

项目以一份 MIT 许可的 Personal Agent 代码为起点，运行路径已移除上游 SaaS 项目密钥和第三方遥测依赖；会话、任务和记忆由本地 PostgreSQL 保存。来源与版权归因见 [NOTICE](NOTICE)。

## 已实现

- **常驻任务**：持久任务、计划检查、暂停、恢复、取消、重试和 SQL 租约恢复。
- **双模云电脑**：`fake` 完整状态演示、严格 Docker 终端，以及 Linux/KVM 上的 Cloud Hypervisor 适配器。
- **浏览器**：Playwright 持久 Chromium、ARIA 快照、稳定 `mN` 元素引用、Canvas/PDF 截图降级。
- **上下文与记忆**：背景/任务/历史三层记忆，四字段 Agent 交接，来源与推断状态可见。
- **身份和归因**：SPIFFE 身份格式、主体/来源/动作/资源/策略版本/Trace ID 审计；支持 SPIFFE mTLS 证书。
- **风险与出口**：只读放行、私有写入合批、对外动作审批、不可逆操作拒绝；污染内容撤销自主外网。
- **凭据治理**：Go 服务使用 AES-256-GCM 保存 API Key/OAuth/Bearer 凭据，并签发 60 秒一次性出口能力令牌。
- **同步与观测**：PostgreSQL SSE 增量同步，Node/Go/Python 通过 OpenTelemetry Collector 上报 Trace。

## 快速开始

环境要求：Node 24、pnpm 11、Python 3.12+、Docker Desktop。当前机器还需要启动 Docker 引擎。

```powershell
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

## 双模边界

`fake` 只模拟机器生命周期、快照和命令回执，绝不在 Windows 宿主机执行命令。`docker` 使用非 root、只读根文件系统、无网络、无宿主目录挂载的 Linux 容器。Cloud Hypervisor 需要 Linux、`/dev/kvm`、内核、根盘和 `cloud-hypervisor` 二进制，不能在当前 Windows 主机上真实启动。

真实 VM 的启动/恢复参数、验证流程和限制见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 与 [docs/OPERATIONS.md](docs/OPERATIONS.md)。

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

本机已验证 8,000 条归因写入、2,400 条合成风险样例、12 类故障契约、120 个 fake 实例生命周期，以及合成长页从约 19,223 token 压缩到 419 token 的上下文预算。Cloud Hypervisor 容量、400ms 恢复和 500 轮缓存指标没有在这台 Windows 机器上实测，不能视为已达成。结果和复现命令见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)。

## 源码交付

生成不含密钥、依赖、数据库、浏览器 profile 和运行数据的源码 ZIP：

```powershell
pnpm package:source
```

脚本会执行密钥模式扫描，并在输出中给出 ZIP 路径、大小、SHA-256 和文件清单。接收者只需解压即可阅读源码，不需要安装 Node.js、Python、Docker 或 PostgreSQL。

## 文档

- [手动功能验收](docs/MANUAL_TEST_zh.md)
- [源码阅读指南](docs/SOURCE_REVIEW_zh.md)
- [安装与配置](docs/SETUP.md)
- [架构与接口](docs/ARCHITECTURE.md)
- [安全模型](docs/SECURITY.md)
- [运维与恢复](docs/OPERATIONS.md)
- [Benchmark 与结果口径](docs/BENCHMARKS.md)

## 许可证

代码遵循 [MIT License](LICENSE)。上游版权和衍生关系保留在 [NOTICE](NOTICE)；依赖与素材各自保留原许可证。
