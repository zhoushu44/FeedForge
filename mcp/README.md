# 搜推插件只读状态 MCP

无 npm 依赖，需 Node.js 18+。本服务仅查询插件状态，不提供启动、发布或其他控制工具。MCP 使用 stdin/stdout 上每行一条 JSON-RPC 消息；日志只写 stderr。

## 配置

在 MCP 客户端的配置中加入（路径替换为本机 `mcp/server.js` 的绝对路径）：

```json
{
  "mcpServers": {
    "soutui-status": {
      "command": "node",
      "args": ["C:/absolute/path/to/mcp/server.js"],
      "env": { "SOUTUI_MCP_TOKEN": "替换为至少32字符的随机秘密令牌" }
    }
  }
}
```

请用加密随机数生成令牌，例如 `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`；将同一令牌配置给扩展，勿提交、截图或分享。服务固定监听 `127.0.0.1:18977`，一个端口只能运行一个实例；退出 MCP 客户端后服务停止。确认本机端口未被其他程序占用。仅限可信本机用户使用：本地进程若能读取令牌或抢占端口，可能冒充插件或服务；Origin 不是非浏览器客户端的身份凭据。扩展应只在明确开启并配置令牌后发起请求。

客户端可调用 `tools/list` 和 `tools/call`，唯一工具为 `status`，参数 `{}`。插件每 30 秒轮询时，查询可能等待最多 50 秒；请将 MCP 客户端工具调用超时设置为至少 60 秒。等待超时返回 `isError: true`；重试由客户端决定。状态是插件上报快照，不代表外部平台已核验。

## 扩展桥接协议

- 固定 `http://127.0.0.1:18977`。所有 POST 需要 `Authorization: Bearer <token>` 和 `Content-Type: application/json`；Host 必须为 `127.0.0.1:18977`，Origin 必须是 `chrome-extension://` 加 32 位 a-p 扩展 ID。扩展通过标准 fetch 发起，浏览器会处理 CORS 预检；清单须声明 `http://127.0.0.1:18977/*` 的 host permission。不要将令牌发送给其他地址。
- `POST /poll`，body `{}`。无任务：`{"task":null}`；有任务：`{"task":{"id":"UUID","method":"status"}}`。只能处理 `status`，未知 method 不执行。一个任务只发放一次；服务重启或结果超时则失效。
- `POST /result`，body 例如 `{"id":"收到的UUID","result":{"connected":true,"status":"idle","running":false,"paused":false,"draining":false,"stats":{"attempted":0,"succeeded":0,"failed":0,"skipped":0,"processed":0,"success":0}}}`。成功返回 `{"ok":true}`；未知、过期、未领取或重复 id 返回 404。请勿回传凭据、页面文本或个人信息。
- 服务对状态做默认拒绝式白名单脱敏：`connected`、`ready`、`busy`、`paused`、`draining` 为布尔；`running` 为布尔或 null；`status` 为 `page_not_open` / `unknown` / `multiple_tabs` / `running` / `paused` / `idle`；`state` 为 `idle` / `working` / `error` / `unknown`；`pendingCount`、`completedCount`、`failedCount` 及 `stats` 内 `attempted`、`succeeded`、`failed`、`skipped`、`processed`、`success` 仅接受 0 到 1,000,000,000 的安全整数。其他字段丢弃。
- 请求体上限 16 KiB，仅支持 JSON 对象；有界队列最多 32 个待处理查询。

## 测试

`node mcp/test.js`：启动真实子进程并测试 MCP 工具、身份校验、Host/Origin、限长、拒绝其他操作、轮询/回传及脱敏。测试需要本机 18977 端口空闲；测试不会操作实际平台或发布商品。要验证实际插件对接，需启用插件并配置相同令牌，再从 MCP 客户端调用 `status`。
