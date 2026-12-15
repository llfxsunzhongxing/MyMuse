# 2026-11-26 双 VM 验收

本轮在 Windows 的 Docker Desktop WSL2 内加载已有 KVM 模块，运行 Cloud Hypervisor v55.0，实际启动两台各 1 GiB RAM、2 vCPU 的 VM。启动内核和 VMM 按官方 release 摘要核对，根盘包含 Ubuntu、无特权 guest 服务和带沙箱的 Chromium。主机和镜像信息见 [环境记录](environment.json)。

- [完整双 VM 冒烟](two-vm-smoke.json)通过四组断言，包含独立文件、浏览器、磁盘和 RAM 恢复、已有 Chromium 标签页及一次性接管。恢复到 guest 可执行命令的单次用时为 4,188 ms。
- [真实 guest 的任务接管](two-vm-task-handoff.json)让后台模型工具先在第一台写入文件并暂停，再在第二台从四字段检查点续做。第二台无法读取第一台的文件。模型使用回环协议夹具，文件和浏览器由真实 VM 执行。
- [网页操作](two-vm-ui.json)验证电脑切换、文件保存、guest 页面读取和任务交接，浏览器截图保存在 D 盘 reports 目录。
- [SPIRE 真实签发](spire-issuance.json)记录四个独立 SVID 及严格 mTLS 接口校验。测试使用容器中的独立 SPIRE 节点。guest 经管理网络加入及恢复后的持续续签仍需部署联调。
- [Go 回归](two-vm-go-tests.log)包含 PostgreSQL 的凭据撤销、OAuth 提供方夹具、SVID 换证和跨 Agent 权限。真实 Google 账户授权需要专用 OAuth 客户端和账户同意。
- TypeScript 在本轮前段通过 344 项、跳过 3 项。最后对话入口和镜像修复后的定向 25 项、类型检查及网页导出通过，真实 VM 任务接管另外单独通过。

本轮修复了 v55 的 qcow2 backing_files 选项和内核对 GPT 根盘的要求。已将 GPT 修复写入镜像构建程序。400 ms 恢复、120 台 VM 容量、真实网站成功率、真实风险集和人工接手耗时仍有独立验收要求。运行步骤见 [双 VM 验收](../../TWO_VM_VERIFICATION_zh.md)。
