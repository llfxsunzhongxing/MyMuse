# MyMuse 源码阅读指南

MyMuse 是一个单所有者、自托管的 Personal Agent 与个人云电脑最小实现。阅读源码不需要安装 Node.js、Python、Docker 或数据库；本指南用于理解代码结构和真实能力边界。

## 五分钟架构

1. `apps/mobile` 是桌面 Web 工作区，包含对话、任务、电脑、日历、记忆和安全六个入口。
2. `apps/server` 是 TypeScript BFF 与 Agent 编排层，负责认证、会话、任务、浏览器、文件和对外 API。
3. `services/infra` 是 Go 基础设施控制面，负责 `fake`、Docker、Cloud Hypervisor、凭据加密和出口能力令牌。
4. `services/agent_core` 是 Python 上下文、风险、污染检测与记忆压缩服务。
5. `apps/worker` 是 Playwright 浏览器执行器，提供持久 profile 和 ARIA 页面快照。
6. `infra` 包含 Compose、OpenTelemetry Collector、Nginx、PostgreSQL 和 SPIFFE 运维材料。

## 推荐阅读顺序

1. 根目录 `README.md`：产品能力、启动方式与限制。
2. `apps/server/src/app.ts`：所有公开 HTTP/SSE 路由的入口。
3. `packages/domain/src`：任务、风险、交接、记忆和同步的数据契约。
4. `apps/server/src/engine`：对话、任务租约、模型调用和恢复。
5. `services/infra/internal/machine`：三种云电脑 provider 的生命周期实现。
6. `services/infra/internal/credentials`：AES-GCM 凭据与短时出口能力。
7. `services/agent_core/app`：上下文预算、分层记忆和确定性风险策略。
8. `apps/worker/src/browser.ts`：ARIA 快照、`mN` 元素引用和页面操作。
9. `tests`、`benchmarks`、`docs/verification`：行为证据、压力和故障样例。

## 已真实实现

- PostgreSQL 持久任务、计划、审批、同步游标和四字段 Agent 交接。
- 本地日历 CRUD 与 ICS 导入导出。
- Playwright 持久 Chromium、页面读取、结构化引用和浏览器会话。
- fake、Docker、Cloud Hypervisor 三种执行器接口；Docker 终端已实际运行验证。
- 凭据环境变量/界面导入、AES-GCM 加密和一次性出口能力令牌。
- Python 风险分级、内容污染撤销自主外网、上下文 token 预算。
- OpenTelemetry Trace、SPIFFE URI 与可选 mTLS 证书校验。
- 中文桌面 UI 与多标签页增量同步。

## 仍需真实环境验证

- Cloud Hypervisor 的启动、RAM/磁盘联合快照和恢复需要 Linux `/dev/kvm`，当前 Windows 主机不能真机验收。
- Cloud Hypervisor guest 内的浏览器/终端 vsock agent 仍需 Linux guest 镜像联调。
- DeepSeek 实时模型、实时后台任务和外部出口需用户配置密钥后验收。
- 120 实例与 400ms 恢复是 benchmark 目标，不是本机实测承诺。

## 数据与安全

- `.env`、`.data`、数据库、浏览器 profile、虚拟环境和依赖不会进入源码 ZIP。
- 生产环境不要把 Docker socket、PostgreSQL 或内部服务暴露给不受信网络。
- 网页、终端输出、文件和第三方内容都是不可信数据。
- 外部写入不自动重试；`outcome_unknown` 必须人工核对。

## 学习建议

先沿一次“用户消息 → AG-UI 事件 → 任务/工具 → 审计记录”的路径阅读，再分别沿 Docker 终端和浏览器页面读取路径阅读。不要把 fake provider、模拟快照或 benchmark 目标误认为 Cloud Hypervisor 真机能力。
