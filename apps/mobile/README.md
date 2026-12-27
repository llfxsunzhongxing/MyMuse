# MyMuse 客户端

使用 Expo 和 React Native。打开「记忆 → 我的日程」安排任务、改期和确认完成。Web 支持站内提醒，原生版可选择开启手机推送。参见[安卓 0.1.1 验收记录](../../docs/MOBILE_B_20261227_zh.md)和[日常连接与离线反馈](../../docs/DAILY_USB_zh.md)。

## 页面

- Chat：本地持久化会话、AG-UI 事件和任务委派。
- Activity：后台任务、审批、暂停、恢复、取消和重试。
- Computer：Go 基础设施 provider、Browser、Terminal、Files。
- Calendar：PostgreSQL 本地日程和 ICS 导入。
- Memory：查找当前事实，按日期与版本点选。支持管理时可查看日程、分层记忆和四字段交接。
- Security：风险决定、自主外网状态和归因审计。

## 运行

从仓库根目录：

```powershell
pnpm --dir apps/mobile web
```

默认连接 `http://localhost:8787`。可设置 `EXPO_PUBLIC_API_URL`，但只能配置公开 API 地址，不能放模型或服务凭据。

## 检查

```powershell
pnpm --dir apps/mobile typecheck
pnpm --dir apps/mobile build:web
```

## 安卓 USB 构建前检查

在 `apps/mobile` 运行 `eas build:inspect --platform android --profile usb --stage archive --output <仓库外的新目录>`，然后回仓库根目录运行 `node scripts/check-mobile-archive.mjs <同一目录>`。脚本使用 Git 索引中的源码清单，新增文件需先纳入索引。源码包只含共享域代码、手机端和工作区构建所需文件。更新依赖或增加资源时同步检查根目录的 `.easignore` 和校验脚本。

USB 版只放行 `127.0.0.1` 的明文连接。签名和推送文件由构建环境提供。使用 Expo Go 或 Web 无法验收原生 FCM 推送。
