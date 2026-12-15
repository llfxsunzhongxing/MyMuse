# MyMuse guest 工作区

在可由 Cloud Hypervisor 直接引导的 Linux 根镜像中安装 Chromium，并准备无特权用户 `mymuse`。启用发行版支持的 Chromium 用户命名空间沙箱。镜像内核需要支持 virtio vsock 和用户命名空间。将 guest-agent 二进制安装到 `/usr/local/bin/mymuse-guest-agent`，安装并启用本目录的 `mymuse-guest.service`。镜像准备流程见 [真机验收](../../docs/CLOUD_HYPERVISOR_VERIFICATION_zh.md)。

单个 guest 的终端默认进入 `/var/lib/mymuse-guest/workspace`。文件 API 支持现有子目录内的 UTF-8 文件，单文件最长 64 KiB。浏览器 profile 在同一 guest 磁盘的 `/var/lib/mymuse-guest/chromium-profile`。默认浏览器为 `/usr/bin/chromium`，发行版使用其他路径时通过 systemd drop-in 设置 `MYMUSE_CHROMIUM_BIN`。可在 guest 核对 Chromium 沙箱能由普通用户启动。

浏览器使用同一 Chromium 进程渲染各次读取，并保留当前标签页。访问工作区内文件使用 `workspace:/index.html` 这类地址。调用 `browser-read` 时省略 URL 可读取当前页面。文件在隔离的数据来源中渲染，内联 JavaScript 可运行，资源加载受页面策略约束。它支持在无网卡 guest 验证页面、文件和快照。公开网页读取继续走独立的 Playwright Worker。把公网访问接入 guest 需要部署单独的受控网络通道。

Go Infra 以 Agent ID 选择对应的私有 Unix socket，经 vsock 访问 guest。浏览器调试通道是 guest 内的私有管道。服务配置限制 guest 工作负载使用本地 Unix socket 和 vsock。

## 使用现有镜像制作验收磁盘

准备 `mcr.microsoft.com/playwright:v1.62.1-noble` 镜像和 amd64 Linux 版本的 `mymuse-guest-agent`。将 guest 程序与本目录的 systemd unit 放在磁盘产出目录。使用以下 PowerShell 示例创建带 GPT 分区的 约 3 GiB raw 磁盘。

```powershell
$guestAssets = 'D:/MyMuse-work/live-assets'
$guestBuilder = (Resolve-Path 'infra/ch').Path
Copy-Item -LiteralPath 'infra/ch/mymuse-guest.service' -Destination $guestAssets
docker run --rm --network none --tmpfs /stage:rw,nosuid,nodev,size=2300m `
  --tmpfs /image:rw,nosuid,nodev,size=2800m `
  -v "${guestAssets}:/out" -v "${guestBuilder}:/build:ro" `
  --entrypoint sh mcr.microsoft.com/playwright:v1.62.1-noble /build/build-lab-image.sh
```

输入的 guest 程序通过 `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go -C services/infra build -trimpath -o <output> ./cmd/guest-agent` 构建。脚本在 Docker 容器内存中暂存 Linux 文件和 ext4 分区，再顺序复制到产出目录。完成后将 `guest.raw` 作为 `MYMUSE_GUEST_DISK` 使用。匹配的 Linux kernel 需由 Cloud Hypervisor 装载并直接挂载 `/dev/vda1`，这与常规 BIOS 引导不同。
