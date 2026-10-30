# 安全设计

## 风险等级

| 等级 | 默认动作 | 适用场景 |
| --- | --- | --- |
| `read` | 自动允许 | 读取已授权来源 |
| `private_write` | 自动允许、合批审计 | Agent 私有工作区写入 |
| `external_write` | 逐条审批 | 发送、提交、外部 API 写 |
| `irreversible` | 强制审批；污染时拒绝 | 删除、支付、不可恢复变更 |

模型不能批准自己的动作。审批记录绑定动作哈希、目标、风险和 policy version。

## 凭据与出口

- 凭据只在 Go 服务端使用 AES-256-GCM 加解密，AAD 绑定凭据 ID。
- 出口 token 默认 60 秒、单次使用，绑定 owner、Agent、目标、方法、作用域和动作哈希。
- 出口网关阻止 loopback、私网和 link-local 目标，拒绝自动重定向。
- 浏览器 Worker 仍需要网络隔离和代理边界；fake 模式不提供安全保证。

## 内容污染

所有网页、终端输出、文件和第三方响应默认是不可信数据。命中指令覆盖、令牌泄漏、隐藏外发或编码 payload 规则时，记录 `contaminated=true` 并撤销自主外网。人类恢复操作写入审计事件；Agent 不能自行恢复。

## 审计

审计记录至少包含：

```text
actor_spiffe_id, origin, human_request_id, action, resource,
policy_version, trace_id, result, detail, created_at
```

生产部署应开启 SPIFFE mTLS、TLS 终止、数据库备份加密和最小网络暴露。不要在 `.env` 或日志中写真实密钥。
