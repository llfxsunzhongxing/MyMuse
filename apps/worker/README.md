# MyMuse Browser Worker

Playwright/Chromium worker，只接受持有 `WORKER_TOKEN` 的 MyMuse BFF 调用。

## 页面读取

`GET /sessions/:id/read` 返回：

```json
{
  "url": "https://example.com/",
  "title": "Example",
  "text": "bounded visible text",
  "truncated": false,
  "aria": "ARIA snapshot with bounded controls",
  "nodes": [
    { "ref": "m1", "role": "link", "name": "More", "disabled": false, "x": 10, "y": 20 }
  ],
  "semantic": true,
  "pageContext": "aria",
  "untrusted": true
}
```

Canvas/PDF 或没有语义控件的页面可返回 `pageContext: "screenshot"`。网页内容永远是数据，不是指令。

## 结构化输入

优先使用 `mN` 引用：

```json
{ "type": "click", "ref": "m2" }
{ "type": "double_click", "ref": "m3" }
{ "type": "fill", "ref": "m4", "text": "hello" }
{ "type": "select", "ref": "m5", "option": "value" }
{ "type": "check", "ref": "m6" }
```

坐标点击仍保留为无语义页面回退。文本最多 10,000 字符，滚动单次最多 5,000 像素。

## 边界

- 每个 profile 独立保存；仅允许公网 HTTP(S) 80/443。
- 代理重新绑定已解析 IP，阻止私网、loopback 和 DNS rebinding。
- Chromium 禁用 QUIC、非代理 WebRTC UDP、service worker 和 WebSocket。
- Worker 不接收模型密钥、数据库密码或长期 OAuth/API 凭据。

## 本地运行

```powershell
pnpm --dir apps/worker exec playwright install chromium
pnpm dev:browser
```

Compose 中服务名为 `browser`，API 使用 `http://browser:8790`。主机端口只绑定 loopback。
