# 我的日程 · 移动端验收

从「记忆 → 我的日程」输入任务，选搜索范围，查看可用时间后确认。当前按北京时间安排 30 分钟。确认时重新检查日历，冲突后重新预览。改期需要用户确认，完成后停止后续提醒。安排保存在 MyMuse，不向 Google 写事件。

## 本次覆盖

- 浏览器运行个人面板，接真实处理函数、隔离数据库和模拟日历。390 像素宽度下录入、[预览](preview18.png)、确认、[改期](moved18.png)、[完成](done18.png)后查看记录，另检查了 [900 像素布局](wide18.png)。一次创建加一次改期计两次排期操作。
- 真实时钟测试用合成任务运行 122.946 秒，首次站内提醒晚于到期时间 50.020 秒，共生成一条，完成后可见数为零。后台按分钟轮询。这是一次观测，不代表延迟上限。
- 回归 426 通过，4 跳过，0 失败。推送服务测试模拟 Expo 响应。Android 和 iOS 均已导出 Hermes 包。Android 后续真机测试见下文，iOS 仍待签名安装。
- 仓库根目录复测，计时测试请在北京时间 08:00 至 22:58 运行。

```powershell
node --experimental-transform-types --import ./tests/setup.ts --test --test-concurrency=3 tests/*.test.ts apps/mobile/test/*.test.ts
node --experimental-transform-types --import ./tests/setup.ts benchmarks/mobile-clock.ts
```

## 接入真机

1. 在可持续运行的环境启动 API 和后台 worker，使用同一持久化数据库、访问密钥和稳定的 MYMUSE_ENCRYPTION_KEY（32 随机字节的 Base64）。启用 MYMUSE_PUSH=true。若启用了 Expo 推送访问保护，仅在服务端配置 EXPO_ACCESS_TOKEN。日常账号需在这个环境连接 Google Calendar，先确认能读到真实忙闲。临时验收会话的授权不会自动迁移。
2. 在 apps/mobile 使用 EAS 登录并关联自己的项目。为构建环境设置 EXPO_PUBLIC_EAS_PROJECT_ID 和手机可达的 EXPO_PUBLIC_API_URL（HTTPS）。公开变量里不能放密钥。核对应用标识 app.mymuse.mobile 与自己的注册信息一致。
3. Android 在 EAS 配置 FCM v1 服务凭据，构建时用文件变量 GOOGLE_SERVICES_JSON 指向对应 google-services.json。iOS 需 Apple 签名、APNs 密钥及内部分发设备注册。执行 eas build --platform android --profile preview 或 eas build --platform ios --profile preview。使用安装包在真机测试，勿用 Expo Go。不要提交凭据、推送令牌和个人日历。
4. 登录后展开「提醒与记录」，开启推送并允许系统通知。检查设备绑定数。锁屏等待一项真实任务到期，核对锁屏不含任务正文，点开后确认完成，跨两个轮询周期检查没有新增提醒。关闭推送后再验证站内提醒仍可见。
5. 连续七天每天按需记录实际任务。至少一次在预览与确认之间改变日历忙闲，检查旧时段被拒绝。另测改期、断网恢复、重启服务和撤销通知权限。按天核对「近 30 天」操作天数、排期次数、完成次数、推送尝试、平台接收、点开及失败数。平台接收仅说明推送服务回执成功，真机展示需人工核对。回执可能延迟 15 分钟以上，未知结果不自动重发以防重复。只记录匿名汇总，未使用的日期留空。

## Android 首次联调

在电脑浏览器登录 Expo，选择自己的账号，创建 slug 为 mymuse 的项目，复制 Project ID。Firebase 控制台添加包名 app.mymuse.mobile，下载 google-services.json 到用户下载目录。另在 Firebase 项目设置的服务账号页生成 FCM v1 所需的服务账号密钥，保存在仓库外，仅交给 EAS 凭据管理器。两份 JSON 不能混用。

在仓库根目录打开 PowerShell。准备手机可访问的 HTTPS 服务地址，建议用仅本人设备可访问的私有网络。手机浏览器先检查 /api/health。后端需要 live 模式、MYMUSE_PUSH=true、持久数据库和运行中的任务处理器。

```powershell
npx.cmd --yes eas-cli@28.5.0 login --browser
$project = Read-Host 'Expo Project ID'
$api = Read-Host 'HTTPS API origin'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\android-preview.ps1 -ProjectId $project -ApiUrl $api -Step Check
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\android-preview.ps1 -ProjectId $project -ApiUrl $api -Step Link
```

Check 仅检查本地配置。Link 核对账号后输入 LINK，写入 EAS 项目的三个 preview 变量。在凭据菜单选择 preview，找到 Google Service Account，选择管理 Android Push Notifications (FCM V1) 并上传服务账号密钥。已配置过变量时先检查控制台，避免覆盖已有值。脚本只在执行期间注入本机环境变量，每次构建都要传入相同的项目 ID 和地址。

确认 EAS 构建额度、代码上传范围和凭据后在同一个窗口执行下方命令。首次构建可让 EAS 生成 Android Keystore。下载并安装 APK，登录后在记忆页开启本机推送。若手机缺少可正常运行的 Google Play 服务，需另行评估厂商推送。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\android-preview.ps1 -ProjectId $project -ApiUrl $api -Step Build
```

## USB 真机通知测试

仅安装 EAS 的 usb 构建。手机需联网并允许本机 USB 调试。使用 Google Platform Tools，adb.exe 可在 PATH 或本机 LocalAppData 下的 MyMuse/android/platform-tools 目录。仓库根目录执行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\android-usb.ps1
```

只连接一台 USB 手机。脚本仅反向转发 TCP 18787，遇到已有转发会停止。等出现 USB API ready 后打开 MyMuse，在「记忆 → 我的日程 → 提醒与记录」开启本机推送，允许系统通知。使用独立的临时样例会话，不输入日常密钥或个人数据。注册后自动生成一条 30 秒后到期的测试任务，锁屏并保持 USB 连接。后台按分钟扫描，建议北京时间 08:00 至 22:55 操作。

点开通知，必要时点「刷新记录」，完成测试任务。终端显示 devices、attempts、opened、completed 等匿名计数。accepted 依赖异步回执，至少等 15 分钟，不能用它推断手机已展示。服务限时 30 分钟，Ctrl+C 可提前停止。断线后如需清理，仅移除本次建立的转发 adb -d reverse --remove tcp:18787。完成后关闭 USB 调试。此版本断开 USB 后无法访问测试后端。

## Android 真机记录

2026-12-18 使用 caaeeb0 的签名 USB 构建，在一台 Android 实机上注册通知。仅使用临时样例数据库和一条合成任务，网络链路经过真实 Expo 和 FCM。系统休眠时检测到一条 MyMuse 活动通知，点开后服务端记录 1 次打开、1 次完成，系统活动通知归零。完成后跨两个轮询周期没有重复推送。北京时间 18:27 核对 Expo 异步回执，发送 1、平台接收 1、点开 1、完成 1、待确认 0、失败 0。没有记录个人任务、令牌或服务账号。系统通知记录不能证明锁屏样式、声音或振动。

当日网络下，Expo 空回执查询约 6 秒才返回，原来的 5 秒超时不足。服务端请求超时改为 15 秒，仍不自动重发结果不明的通知。如果直连不通，且本机有可信的 HTTP 代理，可在上面的脚本命令末尾追加 -LocalProxyPort 和实际端口号。使用支持 NODE_USE_ENV_PROXY 的 Node 24.5+，代理设置仅在测试进程中生效，回环访问保持直连。

这次验证覆盖真机收件、点击和完成操作。USB 会话结束后数据库和绑定失效。日常使用需要独立 HTTPS 构建、持久数据库和常驻后端，仍需验证脱离电脑的收件及多日稳定性。
