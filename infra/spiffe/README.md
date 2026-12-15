# 双 VM 身份与 Google Calendar 凭据

使用 SPIRE Server 提供信任域 `mymuse.local`。打开 `MYMUSE_REQUIRE_SPIFFE=true` 后，Go 服务根据经 TLS 校验的证书 URI SAN 授权。控制面写入和令牌签发只接受 `spiffe://mymuse.local/runtime/api`。代理要求与令牌匹配的 Agent SVID。其他 Agent 无法消耗该令牌。

## Linux 验收部署

以下示例使用系统上的 `spire-server`、`spire-agent` 和 `spiffe-helper`。在 Linux 宿主机上用 [server.conf](server.conf) 启动 Server。配置默认只绑定回环，管理 socket 和数据目录仅对运行 Server 的账户开放。

```bash
spire-server run -config infra/spiffe/server.conf
spire-server bundle show -socketPath /run/spire/server/server.sock -format pem
spire-server token generate -socketPath /run/spire/server/server.sock \
  -spiffeID spiffe://mymuse.local/node/host -ttl 600
```

把根信任包写到 `/etc/spire/bootstrap-bundle.pem`。宿主 [Agent 配置](agent.conf) 使用该信任包。首次加入时，把生成的 token 放在仅对 SPIRE Agent 开放的临时文件里，并通过 agent 配置的 `join_token_file` 指向它。成功加入后删除临时文件和对应配置行。Agent 后续从自己的私有数据目录恢复。用专用且互不共用的 Linux UID 运行 API 和 Infra。

```bash
spire-agent run -config infra/spiffe/agent.conf
export SPIRE_PARENT_ID=spiffe://mymuse.local/node/host
bash infra/spiffe/register-unix-workload.sh runtime/api "$(id -u mymuse-api)"
bash infra/spiffe/register-unix-workload.sh runtime/infra "$(id -u mymuse-infra)"
```

为每个工作负载复制 [helper.conf](helper.conf)，把 `cert_dir` 指向该 UID 独用的 0700 目录。用相同 UID 执行 `spiffe-helper -config <helper.conf>`，持续运行，并在证书文件出现后启动应用。Go Infra 在每次新 TLS 握手读取证书和信任包，BFF 为新的服务请求读取客户端材料。替换文件时如果密钥与证书暂时不匹配，握手会失败，下一次连接会重新读文件。

## 容器 workload

```bash
export SPIRE_PARENT_ID=spiffe://mymuse.local/node/host
./register-workload.sh default <container-id>
./register-workload.sh runtime/api <api-container-id>
./register-workload.sh runtime/infra <infra-container-id>
```

证书由 SPIFFE helper/SPIRE Workload API 写入文件，并配置：

```dotenv
SERVICE_TLS_CERT_PATH=/run/spiffe/certs/svid.pem
SERVICE_TLS_KEY_PATH=/run/spiffe/certs/svid.key
SERVICE_CA_CERT_PATH=/run/spiffe/certs/bundle.pem
```

为 API 客户端分别配置 `SERVICE_CLIENT_CERT_PATH`、`SERVICE_CLIENT_KEY_PATH`、`SERVICE_CA_CERT_PATH` 和 `SERVICE_INFRA_SPIFFE_ID=spiffe://mymuse.local/runtime/infra`，并通过 HTTPS 访问 Infra。Compose 可用 `MYMUSE_COMPOSE_INFRA_URL` 配置 URL。挂载各工作负载独有的 SVID **目录**，这样原子替换后的证书仍能在容器里读取。

## Cloud Hypervisor guest

为两台 guest 分别运行 `bash infra/spiffe/issue-agent-join-token.sh <agent-id>`。每台 guest 使用自己的 join token、SPIRE Agent 数据目录和 UID 对应的工作负载配置。把 `agent.conf` 的 `server_address` 改为经受控网络可达的 Server 私网地址，把 Server 的监听地址改为该私网接口。VM 默认无 NIC 时，需先经受控 TAP 或已有管理网络接通该端口。将管理 socket 保留在宿主机。每台 guest 仅注册自己的身份。

```bash
# 在宿主机把 1001 替换为该 guest 内独用账户的数字 UID。
SPIRE_PARENT_ID=spiffe://mymuse.local/node/agent/alpha \
  bash infra/spiffe/register-unix-workload.sh alpha 1001
SPIRE_PARENT_ID=spiffe://mymuse.local/node/agent/beta \
  bash infra/spiffe/register-unix-workload.sh beta 1001
```

现有持久 guest 快照可能保留旧 SVID。恢复后由 Helper 从 SPIRE 刷新，成功续签后才进行外部调用。销毁 VM 后删除对应 workload entry，并撤销对应 attested node。

## Google Calendar OAuth

在 Google Cloud Console 启用 Calendar API，为测试用户建立独立 OAuth 客户端，注册回环回调 `http://127.0.0.1:8798/oauth/google-calendar`。把客户端 ID 和 Secret 配到 Go Infra 的 `MYMUSE_GOOGLE_READONLY_CLIENT_ID` 和 `MYMUSE_GOOGLE_READONLY_CLIENT_SECRET`。浏览器、guest、API/BFF 均不需要接收这两个 Go 环境变量。

```bash
python scripts/register-google-calendar.py --agent-id alpha --api https://mymuse.example
```

命令用回环回调、state 和 PKCE 请求单个 `https://www.googleapis.com/auth/calendar.readonly` scope。它通过已认证的 BFF 把 refresh token 注册为 `google_calendar_readonly`，输出凭据 ID。可以输入客户端配置与 MyMuse 访问码，或者在当前 shell 提供相应环境变量。

准备一条批准的 `GET https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=5` 请求。填写该凭据 ID、准确的 scope 和空正文的 SHA-256。严格模式下只允许凭据所属 Agent 的 SVID 使用对应的 60 秒令牌。Go 在消费令牌时刷新 access token 并核对提供方显式回执中的 scope 和有效期，随后由 Go 请求 Calendar。MyMuse 不存储该 access token。Go 只接受主要日历的事件查询，拒绝写操作和其他 OAuth 资源。

在 MyMuse 执行 `POST /api/security/credentials/revoke`，参数为 `agentId` 和 `credentialId`。这会删除该 Agent 的凭据记录，使未使用的出口令牌失效。需要 Google 同时撤销授权时，在 Google 账户的第三方连接页面移除该专用应用的授权。

## 验收

本地 Go 验收覆盖真实 TLS 握手和证书及信任包替换、Agent 间令牌隔离、真实 PostgreSQL 的审批和凭据撤销，以及模拟 OAuth 提供方的刷新和范围校验。有 Linux/SPIRE 和 Google 专用 OAuth 客户端后，执行真实双 guest 的签发与轮换，确认 A 的令牌只有 A 可用。在 Google 测试日历中新建一条测试事件，读取并核对 ID，随后撤销本地凭据并确认旧令牌失效。

## 2026-11-27 笔记本实测

两台 Cloud Hypervisor guest 在各自的 TAP 子网上独立入网，40 秒 SVID 自动轮换，证书序列号改变且各自的 SPIFFE ID 保持。断开 A 的 TAP 时，B 仍可达。恢复后 A 重新可达并取得自己的身份。真实日历授权与生产部署另需联调。见 [原始报告](../../docs/verification/2026-11-27-laptop/guest-spire-network.json)。
