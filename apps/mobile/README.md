# MyMuse Web Client

该目录保留 React Native Web 组件结构，但 MyMuse 首版只构建和验收桌面 Web。原生 iOS/Android 构建入口已移除。

## 页面

- Chat：本地持久化会话、AG-UI 事件和任务委派。
- Activity：后台任务、审批、暂停、恢复、取消和重试。
- Computer：Go 基础设施 provider、Browser、Terminal、Files。
- Calendar：PostgreSQL 本地日程和 ICS 导入。
- Memory：背景/任务/历史记忆和四字段交接。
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
