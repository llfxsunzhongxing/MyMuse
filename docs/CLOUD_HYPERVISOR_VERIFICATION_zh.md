# Cloud Hypervisor 真机验收

Cloud Hypervisor 后端使用 v55.0 系列 API。用单台 Linux 主机安装固定版本的 Cloud Hypervisor、Go 1.24、qemu-img 和 GNU coreutils。运行 Go Infra 的普通用户必须可读写 /dev/kvm，能读固定内核与根盘，并独占数据目录。Windows 上的开发 Compose 仍使用 fake 或 Docker。真机后端以 Linux 宿主进程方式运行，其他服务按现有部署方式接入该 Infra 地址。

## 准备 guest 镜像

内核需要支持直接引导及目标体系架构，启用 virtio PCI、块设备、串口和 virtio vsock。根盘是带分区表的 raw 镜像，第一分区能作为 /dev/vda1 直接挂载。保留 /proc 和 /dev/shm，镜像内准备 systemd 和基础 shell 工具。用以下命令构建匹配 guest 架构的终端程序。

~~~sh
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go -C services/infra build -trimpath \
  -o /mnt/mymuse-assets/mymuse-guest-agent ./cmd/guest-agent
~~~

在专用镜像内创建无特权用户和组 mymuse，把二进制安装为 /usr/local/bin/mymuse-guest-agent，并把 [mymuse-guest.service](../infra/ch/mymuse-guest.service) 安装到 /etc/systemd/system/ 后启用。构建完成后卸载镜像，将内核和 raw 根盘设为运行账户只读。记录内核、根盘、Cloud Hypervisor 二进制的 SHA-256，不要原地替换 qcow2 所引用的 backing image。guest 的工作目录由 systemd 创建在 /var/lib/mymuse-guest。不要把模型密钥、OAuth 刷新凭据或宿主身份材料写进镜像。

默认 VM 没有 NIC，终端、guest 工作区及 guest 浏览器通过每台 VM 的私有 Unix socket 转到 guest vsock 10700。guest 服务只接受宿主的 CID，且以普通用户运行。可选的 MYMUSE_CH_TAP 是带一个 {id} 占位符的模板，例如 m-{id}。占位符是 Agent ID 的 SHA-256 前 12 位十六进制字符。每个 TAP 应使用专用防火墙、受控网关和独立二层边界。Provider 使用已配置的 TAP。启用 TAP 前先验证网络策略。公开网页通过独立 Playwright Worker 访问，guest 浏览器读取各自工作区的网页文件。参见 [双 VM 功能验收](TWO_VM_VERIFICATION_zh.md)。

## 建立固定环境

将镜像和实验目录放在有足够空间的挂载上。建议用可 reflink 的 XFS 或 Btrfs，数据目录保持短路径以满足 Unix socket 路径长度限制。生产数据和实验运行目录使用不同的 DATA_DIR。验证下列环境可用后再开始真机测试。

~~~sh
test -r /dev/kvm && test -w /dev/kvm
cloud-hypervisor --version
df -hT /mnt/mymuse-bench /mnt/mymuse-assets
sha256sum /mnt/mymuse-assets/vmlinux /mnt/mymuse-assets/root.raw
export MACHINE_PROVIDER=cloud-hypervisor
export DATA_DIR=/mnt/mymuse-bench
export MYMUSE_GUEST_KERNEL=/mnt/mymuse-assets/vmlinux
export MYMUSE_GUEST_DISK=/mnt/mymuse-assets/root.raw
export MYMUSE_CH_MEMORY=1G
export MYMUSE_CH_VCPUS=2
unset MYMUSE_CH_TAP
~~~

## 运行验收

1. 单机冒烟。启动一台新 VM，等待 guest 服务响应后保持运行 5 秒，并复查。
2. 恢复校验。在同一个快照里写入磁盘和内存标记，之后改写两种标记，再中断 VM。恢复完成后需要从 guest 读回原始标记，内核启动 ID 和 guest 服务进程 ID 也需保持一致。
3. 容量。固定机器规格，等 120 个 guest 全部就绪后再保持 60 秒，最后对每个实例发起就绪探测。报告包含启动、探测和清理结果。该验证衡量空闲 guest 容量，运行真实工作负载时需要使用代表性任务另测。

~~~sh
go -C services/infra run ./cmd/capacity -instances=1 -workers=1 -soak=5s
go -C services/infra run ./cmd/capacity -mode=restore -samples=20 -fault=graceful-stop -timeout=2m
go -C services/infra run ./cmd/capacity -mode=restore -samples=20 -fault=abrupt-vmm-exit -timeout=2m
go -C services/infra run ./cmd/capacity -instances=120 -workers=16 -soak=60s -timeout=2m
~~~

突然退出实验仅对该次实验新建、标识匹配的 VMM 发送信号。等待 guest 恢复并通过读回断言的时间计入恢复耗时，其中包括快照完整性校验和 qcow2 恢复。每种故障单独计算 p95，20 个有效样本、全部断言通过且 p95 小于 400 ms 时该场景才达标。只看到 VMM 进程启动不能记为恢复成功。该命令覆盖正常停止和 VMM 突然退出，完整故障矩阵还包括平台服务、数据库、浏览器和外部动作。

报告在 DATA_DIR/benchmarks。日志、快照和 overlay 保留在报告列出的专用运行目录，VM 在每次测试末尾被停止。容量和恢复报告带主机、版本、文件系统、guest 规格与逐次结果。清理实验文件前，先确认报告中对应的 VM 已全部停止，并保留需要归档的报告。不要在数据空间不足的卷上运行 120 实例测试。快照会额外写入内存文件和独立磁盘副本。

## 快照兼容与恢复行为

快照在 VM 暂停时采集。快照目录的清单覆盖配置、设备与进程状态、内存和磁盘文件。恢复先验证清单和设备归属，再替换停止状态的磁盘。恢复创建失败时回滚到原盘，控制面中断时可在下一次生命周期操作中整理未完成的磁盘切换。创建快照前应先让应用写完事务并按需要 sync。恢复依赖同一不可变根盘、受支持的 CPU 特征、覆盖依赖的主机路径，以及同一 Cloud Hypervisor 版本。旧适配器生成的清单缺少配置文件哈希，需要在新版本重新生成基线快照。完成版本升级后重新执行冒烟和回滚校验。

CopyOnWrite 由 Cloud Hypervisor API 显式请求，guest 默认使用普通私有内存。实际时延仍由文件系统、快照大小、完整性校验、宿主机缓存和 guest 初始工作量决定。无 Linux /dev/kvm 时只能验证代码和模拟服务契约。
