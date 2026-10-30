# SPIFFE Provisioning

生产部署由现有 SPIRE Server 提供信任域 `mymuse.local`。开发模式允许带显式标签的 SPIFFE URI header；`MYMUSE_REQUIRE_SPIFFE=true` 时 Go 服务只接受经过 TLS 校验、且 URI SAN 匹配的客户端证书。

## 容器 workload

```bash
export SPIRE_PARENT_ID=spiffe://mymuse.local/node/host
./register-workload.sh default <container-id>
```

证书由 SPIFFE helper/SPIRE Workload API 写入文件，并配置：

```dotenv
SERVICE_TLS_CERT_PATH=/run/spiffe/certs/svid.pem
SERVICE_TLS_KEY_PATH=/run/spiffe/certs/svid.key
SERVICE_CA_CERT_PATH=/run/spiffe/certs/bundle.pem
```

## Cloud Hypervisor guest

使用 `issue-agent-join-token.sh <agent-id>` 为 guest 内的 SPIRE Agent 生成短时 join token。每个 VM 只注册自己的 `spiffe://mymuse.local/agent/<agent-id>`，不要把同一 SVID 证书复制给多个 Agent。

SPIRE Server 本身不放在本项目的数据网络中。生产部署应限制 Admin API、Workload API 和 join token 日志的访问，并用独立自动化撤销被销毁 VM 的 workload entry。
