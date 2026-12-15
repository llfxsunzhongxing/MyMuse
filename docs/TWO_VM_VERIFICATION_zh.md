# 双 VM 验收

这个阶段验证同一个 MyMuse 所有者名下的两台电脑。用 `default` 和 `secondary` 两个固定 ID，在独立的数据库和 Infra 数据目录里执行。每个 ID 对应自己的磁盘、浏览器和工作区。任务转交保留检查点，由接手 Agent 在自己的电脑上继续。

## 启动环境

1. 准备有 KVM 的 Linux 环境、Cloud Hypervisor v55.0、qemu-img 及兼容内核。准备支持 virtio vsock、用户命名空间和 Chromium 沙箱的 guest 镜像。使用现有 Playwright 镜像制作实验 guest 的步骤见 [guest 镜像说明](../infra/ch/README.md)。
2. 启动接入同一个 PostgreSQL 的 Go Infra 和应用 API。Go 设置 `MACHINE_PROVIDER=cloud-hypervisor`、`MYMUSE_GUEST_KERNEL`、`MYMUSE_GUEST_DISK` 和独立的 `DATA_DIR`。应用设置 `MACHINE_PROVIDER=cloud-hypervisor`、`MYMUSE_VM_AGENTS=default,secondary` 和对应的 `INFRA_SERVICE_URL`。
3. 把根盘、实例卷和报告放在空间充足的盘。Windows 上本轮使用 D 盘，同时使用 Linux 文件系统存放 VMM 的 Unix socket 和实例状态。Docker Desktop 的虚拟磁盘物理位置可在其设置中确认。
4. 跑无网络的 guest 验收用例时留空 `MYMUSE_CH_TAP`，并设置应用 `TASK_WORKER_ENABLED=false`，让验收创建的待转交任务保持空闲。可另开带模型夹具的应用实例，验证接手后实际执行。

Windows 可以先运行 `pwsh -NoProfile -File scripts/two-vm-preflight.ps1`。脚本记录 WSL 的设备可访问性和磁盘空间。若 VMM 在容器内，版本应从对应容器读取，并用实例创建验证 KVM。

## 运行脚本

在仓库根目录执行。示例连接回环 API。需要登录的部署可在当前 shell 注入 `MYMUSE_TWO_VM_ACCESS_KEY` 或 `MYMUSE_TWO_VM_SESSION_TOKEN`。

~~~powershell
$env:MYMUSE_TWO_VM_API = 'http://127.0.0.1:48877'
$env:MYMUSE_TWO_VM_REPORT = 'D:/MyMuse-work/reports/two-vm-smoke.json'
node --import tsx scripts/two-vm-smoke.ts
~~~

脚本先检查两台电脑都是未创建状态，再执行以下断言。

- 两台 guest 各自执行就绪命令。
- 两台 guest 读取同名 HTML 时，只能看到各自工作区的内容。第二台在本地文件创建前无法访问它。
- 快照恢复会还原第一台 guest 的启动 ID、共享内存标记、磁盘文件和已有 Chromium 标签页。第二台在这一过程中保持自己的内容。
- 所有者可以转交已暂停的任务，原任务计划和四字段检查点继续可用。重复请求将因归属版本变化失败。

退出时会停止本次启动的机器、关闭本次创建的会话并取消验收任务。磁盘与快照保留在独立验收目录。恢复耗时从发起恢复请求计算到 guest 能执行就绪命令。单次结果用于功能验收。大规模容量与多样本恢复测量见 [真机性能验收](CLOUD_HYPERVISOR_VERIFICATION_zh.md)。

## 网页和任务使用方式

在「电脑」页切换 Agent。启动电脑后，在「文件」页保存 UTF-8 文件。浏览器读取该工作区自己的 `.html` 文件并保留当前标签页。任务详情支持把空闲的委派或计划任务交接给另一个已登记 Agent。任务恢复后使用接手方的 guest。旧 guest 的文件留在原盘，交接里的文件路径供人和接手方核对。

正在执行、仍持有租约或存在未决外部写入的任务不能转交。生产 SPIRE 有独立的身份发放与轮换步骤。要让 guest 调用凭据网关，另行配通受控 TAP 上的管理网络，然后运行 Google Calendar 只读测试。见 [身份与 OAuth 联调](../infra/spiffe/README.md)。

## 本机验收结果

2026-11-26 已完成两台真实 VM 的上述断言，单次恢复到 guest 可执行命令用时 4,188 ms。模型夹具驱动的后台任务也在真实 guest 间交接并完成，网页入口单独验收通过。环境和原始结果见 [本轮报告](verification/2026-11-26/README.md)。

本机 WSL 已带 kvm_intel 模块。初次启动前在 Docker Desktop 的 WSL 环境加载该模块后，/dev/kvm 可用。WSL 重启后应重新检查。VMM 放在容器内时预检可追加 -VmmContainer mymuse-two-vm-infra。普通 Linux 主机按其 KVM 设备权限部署。

镜像采用 GPT，第一分区从 1 MiB 开始。所用内核未启用 MBR 分区解析，使用同一内核时应按现有脚本生成 GPT 根盘。VMM 的 qcow2 overlay 配置显式启用 backing_files，才能访问只读根盘。

进一步验证任务实际续做时，可在专用数据库和已停止的两台 VM 上显式运行以下命令。此项使用真实 guest，模型回放由本地 HTTP 夹具提供。

~~~powershell
$env:MYMUSE_LIVE_INFRA_URL = 'http://127.0.0.1:48879'
$env:MYMUSE_LIVE_DATABASE_URL = '<isolated verification PostgreSQL URL>'
$env:MYMUSE_LIVE_REPORT_DIR = 'D:/MyMuse-work/reports'
node --no-wasm-tier-up --import tsx --import ./tests/setup.ts --test tests/two-vm-live.test.ts
~~~
