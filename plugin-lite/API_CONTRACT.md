# 搜推图文·自建版 — API 对接文档

精简版插件只保留搜推图文功能。所有请求发往 `platform_entry.js` 中配置的 origin（默认 `http://127.0.0.1:8000`）。

## 通用约定

| 项 | 说明 |
|---|---|
| 根地址 | `platform_entry.js` 里的 `origin`，默认 `http://127.0.0.1:8000` |
| 鉴权 | 除特别标注外，全部带 `Authorization: Bearer <ps_token>` |
| Token 来源 | 插件从**你自己域名下**的 cookie `ps_token` 读取。你需要在自己的站点登录后种这个 cookie |
| 登录过期 | 服务端返回 `401` 时插件提示"登录已过期，请重新登录" |
| 内容类型 | 除上传接口外，请求体为 JSON；响应为 JSON |

## 必做接口（6 个）

### 1. `GET /api/me` — 登录态与余额

请求头：`Authorization: Bearer <token>`

```json
{
  "id": "user-001",
  "balance_points": 1000,
  "search_material_points": 4,
  "unlimited": true,
  "display_name": "我的账号",
  "email": "me@example.com"
}
```

`unlimited: true` 可跳过余额检查，自建服务建议直接开。

### 2. `POST /api/upload?classify=false` — 上传主图

- `Content-Type: multipart/form-data`
- 字段名：`file`，文件名 `main.jpg`

```json
{ "input_oss_key": "abc123def456" }
```

`input_oss_key` 是后续生成接口的输入标识，由你自己定义（文件路径、数据库 ID 均可）。

### 3. `POST /api/search-material/copy` — 提文案 / 拆场景

请求体：

```json
{
  "image_oss_key": "abc123def456",
  "product_hint": "可选，商品提示词"
}
```

响应：

```json
{
  "variants": ["文案方案一", "文案方案二"],
  "scenes": ["场景一", "场景二"],
  "product": {
    "features": "纯棉 透气",
    "wearer": "women",
    "is_intimate": false
  }
}
```

`variants` 是候选文案，`scenes` 是候选场景。`product` 可省略。这个接口失败时插件会走本地兜底，不影响主流程。

### 4. `POST /api/search-material/generate` — 提交生成任务

**关键：这是 legacy 通道**。插件会先请求 `GET /api/soutui/v1/protocol?feature=search-material&supports=submission-v1`，你的服务**返回 404** 即可走这条路，绕开 submission-v1 的 nonce / 哈希 / submissions 端点。

请求体（可选字段按需）：

```json
{
  "input_oss_key": "abc123def456",
  "aspect_ratio": "3:4",
  "extra_prompt": "用户自定义提示词",
  "user_image_prompts": ["图1提示词", "图2提示词"],
  "reference_oss_key": "参考图key",
  "variation": "变体描述",
  "item_id": "商品ID",
  "product": { "features": "纯棉", "wearer": "women" }
}
```

响应：

```json
{ "task_id": "task-20261129-001" }
```

**核价保护坑**：如果请求体里出现 `expected_points` 字段，插件会抛 `PRICE_GUARD_UNAVAILABLE` 并终止。自建服务不要返回需要核价的字段，让这个字段不出现即可。

### 5. `GET /api/tasks/{task_id}` — 轮询任务

插件每 4 秒轮询一次，最多 5 分钟。

进行中：

```json
{ "status": "queued" }
```

或 `{ "status": "running" }`

完成：

```json
{
  "status": "done",
  "output_image_oss_keys": ["img-001", "img-002", "img-003", "img-004"],
  "engine_used": "my-model",
  "image_total": 4
}
```

失败：`{ "status": "failed", "error_message": "失败原因" }`

取消：`{ "status": "cancelled" }`

### 6. `GET /api/image/{key}` — 取回生成的图片

- 请求头带 `Authorization: Bearer <token>`
- 响应：图片二进制（`image/jpeg` 或 `image/png`）

这是插件把图填进淘宝发布框的最后一步。

## 可选接口（有兜底，可空实现）

| 接口 | 作用 | 空实现后果 |
|---|---|---|
| `GET /api/public/generated-media/{key}` | 解析公有媒体 URL，返回 `{ "url": "..." }` | 部分场景取图失败 |
| `GET /api/engines?scene=video` | 模型目录 | 只影响视频功能 |
| `POST /api/search-material/polish-extra` | AI 润色提示词 | 润色按钮报错，主流程不受影响 |
| `POST /api/search-material/split-scenes` | AI 拆场景 | 拆场景按钮报错，主流程不受影响 |
| `POST /api/plugin/shops/bind` | 店铺绑定 | 无影响 |
| `POST /api/material-publish-report` | 日报上报 | 无影响 |
| `POST /api/dashboard/beat` | 心跳 | 无影响 |
| `POST /api/soutui/set-publish` | 发布标记 | 无影响 |

## 已禁用（不用实现）

- `/api/soutui/v1/protocol` — 返回 404 走 legacy
- `/api/soutui/v1/submissions/*` — submission-v1 全套
- `/api/plugin/automation/bundle` — 热更新（精简版已禁用）
- `/api/public/plugin-release` — 插件更新检查（精简版已禁用）
- 白底图、场景图、试穿、视频、买家秀、 fission 等所有其他功能接口

## 最小实现清单（按顺序做）

1. 先在自有站点实现登录，种下 cookie `ps_token`
2. `GET /api/me` 返回 `unlimited: true`
3. `POST /api/upload` 存图并返回 key
4. `POST /api/search-material/copy` 先返回固定的一组文案/场景即可跑通
5. `POST /api/search-material/generate` 建任务返回 `task_id`
6. `GET /api/tasks/{id}` 先固定返回 `done` + 图片 key
7. `GET /api/image/{key}` 返回一张测试图

跑通全链路后再把 4、5、6 换成真实的 AI 生图逻辑。
