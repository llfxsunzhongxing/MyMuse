# 安装与配置

## 前置条件

- Node.js 24、pnpm 11
- Python 3.12+
- Docker Desktop 与可用的 Linux 容器引擎
- Go 1.24（编译/测试 Go 服务时需要）
- Linux/KVM（仅真实 Cloud Hypervisor）

项目目标根目录为 `E:\Deepseek\work\MyMuse`，运行数据位于 `.data`。

## 初始化

```powershell
.\scripts\bootstrap.ps1
pnpm install
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e "services/agent_core[test]"
pnpm build:web
docker compose --env-file .env -f infra/compose.yaml up --build
```

`bootstrap.ps1` 会生成 `MYMUSE_ACCESS_KEY`、32 字节 `MYMUSE_ENCRYPTION_KEY` 和浏览器 Worker Token。已经存在 `.env` 时默认不覆盖；明确需要重建开发密钥时使用 `-Force`，并先备份需要保留的凭据。

## 模型

默认使用 DeepSeek 的 OpenAI 兼容 API。示例：

```dotenv
DEEPSEEK_API_KEY=
WORKSPACE_MODE=live
AGENT_BACKEND=model
MODEL=openai/deepseek-chat
OPENAI_BASE_URL=https://api.deepseek.com
OPENAI_CHAT_COMPLETIONS=true
```

无密钥时使用 `WORKSPACE_MODE=sample` 和 `AGENT_BACKEND=sample`。不要把密钥写入前端 `EXPO_PUBLIC_*` 变量。

## 多会话与记忆范围

启动后主对话自动创建并固定保留。侧边会话可以新建、重命名、归档和恢复，但不提供永久删除。旧单会话消息、旧记忆和旧交接不会自动迁移或注入新模型上下文。

记忆页默认显示当前会话；可以切换到“共享背景”或“全部”。共享范围只保存稳定偏好，线程范围保存任务和历史事实。多标签页编辑同一会话时使用 revision 检测，冲突会重新加载并暂停待发消息。

### Credential Broker 环境变量

页面上的 Credential broker 是可选的手动导入方式。环境变量方式适合由 Docker Compose、systemd 或秘密管理器注入：

```dotenv
MYMUSE_CREDENTIAL_SECRET=
MYMUSE_CREDENTIAL_TARGET=https://api.example.com
MYMUSE_CREDENTIAL_KIND=bearer
MYMUSE_CREDENTIAL_AGENT_ID=default
MYMUSE_CREDENTIAL_OWNER=local-user
# MYMUSE_CREDENTIAL_EXPIRES_AT=2026-12-31T00:00:00Z
```

`MYMUSE_CREDENTIAL_KIND` 支持 `bearer`、`api_key`、`oauth`。目标必须是绝对 HTTP(S) URL；出口能力只允许同一 scheme 和 host。修改后执行：

```powershell
docker compose --env-file .env -f infra/compose.yaml up -d --force-recreate infra
```

服务启动时会 upsert 一条稳定 ID 的凭据，不会因重启产生重复记录；日志只输出凭据 ID 和目标，不输出密钥。生产环境应优先通过 Docker secrets、系统 secret store 或云 Secret Manager 注入，不要把真实密钥发给前端或提交到 Git。

## 机器 Provider

- `MACHINE_PROVIDER=fake`：默认开发模式，验证状态和快照接口，不执行宿主机命令。
- `MACHINE_PROVIDER=docker`：需要 Docker Engine；终端运行在受限容器。
- `MACHINE_PROVIDER=cloud-hypervisor`：只在 Linux/KVM 主机运行，需要设置 `MYMUSE_GUEST_KERNEL`、`MYMUSE_GUEST_DISK` 与可选 TAP。

Compose 中的 Go 服务挂载 Docker socket，仅用于本机自托管控制面。不要把这个服务暴露到不可信网络。

## SPIFFE / mTLS

开发模式使用 `X-MyMuse-Spiffe-ID` 和显式的 `MYMUSE_REQUIRE_SPIFFE=false`。生产模式应由 SPIRE 或 SPIFFE helper 为每个 workload 写入证书，并设置：

```dotenv
SERVICE_TLS_CERT_PATH=/run/spiffe/certs/svid.pem
SERVICE_TLS_KEY_PATH=/run/spiffe/certs/svid.key
SERVICE_CA_CERT_PATH=/run/spiffe/certs/bundle.pem
MYMUSE_REQUIRE_SPIFFE=true
```

证书 URI SAN 使用 `spiffe://mymuse.local/...`。没有 SPIFFE 证书时不要把服务端口暴露到公网。

SPIRE workload/join-token 注册示例位于 [infra/spiffe](../infra/spiffe/README.md)。

## 本地检查

```powershell
pnpm lint
pnpm typecheck
pnpm test
go -C services/infra test ./...
.\.venv\Scripts\python.exe -m pytest services/agent_core/tests
```

Docker 未启动时，Docker/provider smoke 检查会失败或跳过；这不会被解释为 Cloud Hypervisor 真机成功。
