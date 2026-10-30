# 架构与接口

## 进程

- **Web**：React Native Web 构建的桌面工作区，入口为 Chat、Activity、Computer、Calendar、Memory、Security。
- **BFF / Agent**：Hono API 与 TypeScript Agent 编排，负责认证、任务、会话、浏览器和 UI 接口。
- **Go Infra**：统一机器生命周期、Docker/Cloud Hypervisor provider、凭据加密和出口能力令牌。
- **Python Agent Core**：上下文预算、分层记忆、四字段交接、内容污染和确定性风险策略。
- **Playwright Worker**：持久 Chromium profile、ARIA 快照、页面引用和受控网络出口。
- **PostgreSQL**：唯一产品数据库。
- **SPIFFE**：workload 证书和 Agent URI 身份；没有证书时开发模式会显式标记。
- **OpenTelemetry**：Node、Go、Python 和出口请求共享 W3C Trace Context。

## 主要接口

前端只访问 BFF：

- `GET /api/sync?after=<seq>`：从同步游标恢复 SSE。
- `GET/POST /api/chat/threads`、`GET/PATCH /api/chat/threads/:id`：本地会话列表和元数据。
- `GET/PUT /api/chat/threads/:id/messages`：会话消息快照和乐观锁 revision。
- `GET/POST/PUT/DELETE /api/calendar/events`：本地日历。
- `GET/POST /api/memory`、`PATCH /api/memory/handoff`：分层记忆和交接。
- `POST /api/security/risk`、`POST /api/security/content`：风险与污染。
- `GET /api/security`：审批、身份、审计和 policy version。
- `POST /api/platform/machines/:agent/:action`：Go provider 代理。
- `POST /api/security/credentials`：只写凭据，响应不返回密文或明文。

Go 内部接口：

- `POST /v1/machines/:agentId/{status,start,stop,snapshot,restore,exec}`
- `POST /v1/credentials`
- `POST /v1/egress/token`
- `POST /v1/egress/proxy`

Python 内部接口：

- `/v1/context/assemble`
- `/v1/risk/evaluate`
- `/v1/content/classify`
- `/v1/memory/compact`

## 统一状态

`HandoffState` 固定为 `lastProcessed`、`filesChanged`、`unfinished`、`openConclusions`。`Provenance` 固定记录来源、抓取时间、SHA-256 和 `untrusted=true`。每个风险/审计记录包含 actor SPIFFE ID、人类/Agent/计划来源、原始请求 ID、动作、资源、policy version 和 Trace ID。

## 本地会话

`conversation_threads` 保存固定主会话和侧边会话元数据，`conversation_snapshots` 保存每个线程的 AG-UI 消息快照。消息写入必须携带 `expectedRevision`；并发冲突返回 409，不能覆盖另一标签页的更新。旧 `conversations/default` 记录保留但不再读取。

`thread_memories` 是新的唯一记忆来源：`shared/background` 对全部会话可见，`thread/task` 与 `thread/history` 只进入所属会话。`thread_handoffs` 按 owner、agent 和 thread 隔离。旧记忆与旧交接保留但不再查询或注入模型。

## Cloud Hypervisor

Linux/KVM 路径为每个 Agent 创建独立 qcow2 状态盘和 Unix API socket。快照顺序为：暂停 VM -> 复制状态盘 -> 调用 `/vm.snapshot` 保存 RAM/进程/设备状态 -> 恢复运行 -> 写入 manifest 哈希。恢复先校验 manifest，暂停并替换状态盘，再尝试 `memory_restore_mode=copyonwrite` 恢复；失败必须报告，不得声称恢复成功。真实浏览器/终端工作器应由 guest 内的隔离 workload 承担，开发 fake 模式不代表同等隔离。

## 数据不变量

- 所有业务查询带 owner；记忆和交接再带 agent ID。
- 生效中的外部写不自动重试；不确定结果标记 `outcome_unknown`。
- 同步写入使用自增 sequence，断线客户端从最后 cursor 重放。
- 不把原网页全文或长期凭据放进模型上下文。
