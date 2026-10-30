# MyMuse

MyMuse 是一个单所有者、自托管的 Personal Agent 与个人云电脑最小实现。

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
- 本地多会话、固定主对话、分页、归档/恢复、消息乐观锁和多标签同步。
- Playwright 持久 Chromium、页面读取、结构化引用和浏览器会话。
- fake、Docker、Cloud Hypervisor 三种执行器接口；Docker 终端已实际运行验证。
- 凭据环境变量/界面导入、AES-GCM 加密和一次性出口能力令牌。
- Python 风险分级、内容污染撤销自主外网、上下文 token 预算。
- 线程级任务/历史记忆与四字段交接，稳定偏好作为显式共享背景。
- OpenTelemetry Trace、SPIFFE URI 与可选 mTLS 证书校验。
- 中文桌面 UI 与多标签页增量同步。
