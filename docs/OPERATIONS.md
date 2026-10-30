# 运维与恢复

## 数据

产品数据位于 PostgreSQL。`.data` 保存浏览器 profile、fake 状态、Cloud Hypervisor 快照和 benchmark 报告。备份需要同时覆盖数据库和快照 manifest/状态盘。

## 启动与停止

```powershell
docker compose --env-file .env -f infra/compose.yaml up --build -d
docker compose --env-file .env -f infra/compose.yaml ps
docker compose --env-file .env -f infra/compose.yaml logs --tail=200
docker compose --env-file .env -f infra/compose.yaml down
```

`down` 不删除数据卷；不要使用带 `-v` 的命令，除非已经确认要清空数据库和浏览器 profile。

## 故障恢复

- BFF 重启：PostgreSQL 中的会话、任务、审批和同步事件保留。
- Go 重启：fake/Docker/VM 状态从状态文件或 Docker/Cloud Hypervisor 重新发现。
- Python 重启：风险策略有本地确定性回退；恢复后继续上报 OTel。
- 浏览器崩溃：关闭并重新打开同一 profile；不把失败读当作页面内容。
- 外部写不确定：保留 `outcome_unknown`，先核对 provider，再创建新动作。
- 快照损坏：manifest/哈希或恢复 API 失败时拒绝挂载，不覆盖原状态盘。

## 12 类故障覆盖

维护回归应覆盖：进程异常退出、BFF 重启、Go 重启、Python 重启、丢失租约、数据库断连、浏览器崩溃、VM 崩溃、网络中断、provider 超时、重复回调和快照/恢复中断。当前 Windows 测试覆盖持久化、租约、重复回调和 fake 状态；真实 Cloud Hypervisor 故障注入必须在 Linux/KVM 主机运行。

## 可观测性

Compose 启动 OpenTelemetry Collector，默认输出到容器日志。生产环境应把 `debug` exporter 替换为受控后端，并保留 Trace ID 与审计记录关联。安全审计不依赖日志采样。

## Cloud Hypervisor 真机

在 Linux/KVM 主机安装 Cloud Hypervisor 和 `qemu-img`，准备固定内核/根盘，设置 `MACHINE_PROVIDER=cloud-hypervisor`、`MYMUSE_GUEST_KERNEL`、`MYMUSE_GUEST_DISK`。先执行单 Agent snapshot/restore smoke，再执行容量和故障 benchmark。没有 `/dev/kvm` 时服务会返回明确 503。
