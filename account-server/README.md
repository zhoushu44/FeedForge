# 搜推图文 · 账户、积分和任务日志服务

这是独立的账户服务，不替换原平台 API，不代理 AI 任务，不保存第三方账号 Cookie、商品素材或提示词。个人中心 `/`，管理员入口 `/admin`，健康检查 `/healthz`。生产默认不开放注册、不提供支付；账号由部署人员创建。积分余额来自订单入账、管理员的增减流水，以及服务器端模型任务的成功结算；客户端上报的任务日志不会触发扣费。真实支付、历史日志导入尚未接入。

## 服务器端模型与积分

对话、生图、视频都在本服务内执行，插件只提交任务并轮询结果，永远拿不到上游地址、模型名或密钥。`/api/generation/capabilities` 只返回「哪种能力可用 + 每次多少点」。

| 能力 | 协议 | 说明 |
|---|---|---|
| chat | `openai-chat` | 任意 OpenAI 兼容的 `/v1/chat/completions` |
| image | `openai-images`（推荐）或 `trusted-media-v1` | `openai-images` 对应 `/v1/images/generations`，返回的图片字节存在服务器上 |
| video | `trusted-media-v1` | 自建桥接协议，桥接返回不透明 `asset_id`，字节由桥接方保管 |

管理员在 `/admin` 顶部「模型与积分价格」里按能力填写接口地址、模型 ID、每次扣点和密钥；密钥只写入、永不回显，以 AES-256-GCM 加密后存在数据库里，主密钥在 `MODEL_KEY_FILE`（默认 `/data/model-config.key`，权限 0600）。**这个文件和数据库必须一起备份**：丢了主密钥，已保存的密钥全部无法解密，相关能力会变成未启用，需要重新填写。

计费规则：提交时按配置的点数**预留**，成功才真正扣除，上游明确拒绝（`definitive`）则释放；超时、网络中断等结果未知的情况保留预扣并进入 `review` 待人工核对，绝不自动重试或自动退款。重启时没有派发记录的运行中任务会释放，有派发记录的转为 `review`。同一 `request_id` 重复提交返回同一任务，不会二次扣费。生成结果保存 7 天，之后清理字节，任务与积分记录保留。

### 参考图（图生图 / 改图）

改图是插件最常用的流程，所以参考图也走服务器：`POST /api/generation/uploads` 把图片以 base64 交上来（PNG / JPEG / WebP，≤6MB，服务端按文件头校验真实格式），返回 `upload_id`；随后创建任务时用 `input.reference_upload_id` 引用它，一次上传可以支撑多个任务，一小时后自动清理。配置成 `openai-images-edit` 时上游收到的是 multipart（`image` 字段 + `model/prompt/size`），不配置改图接口地址时复用出图地址。

### 结果图片怎么给插件

插件页面环境拿不到会话 Cookie，也不应该拿到。所以任务成功时返回的 `result.url` 是一条**带签名的一次性下载链接**（`/api/generation/assets/<id>?t=<签名>`），一小时内有效、只能读这一个文件、伪造或换 id 都会失败，用普通 `fetch` 即可下载，不需要任何凭证。签名密钥在 `DATA_DIR/asset-links.key`（0600），同样要和数据库一起备份。

### 结果不明的任务

结果未知（超时、断线、上游异常）的任务会进入 `review` 并保留预扣：既不自动退款，也不自动重试，避免「钱退了图却出来了」或重复扣费。管理员在 `/admin` 顶部「待核对任务」里，确认上游其实已执行就选「确认扣费」，确认没执行就选「退回点数」，一单只能处理一次。

## 本地演示（Node.js 24）

在此目录启动一个独立本地实例（PowerShell）：

```powershell
$env:DEMO_BILLING='1'; $env:PORT='8015'; $env:PUBLIC_ORIGIN='http://127.0.0.1:8015'; $env:DB_PATH='./data/demo.sqlite'; node server.mjs
```

访问 `http://127.0.0.1:8015/`，注册并登录，创建测试订单后点「模拟到账」。解包插件测试时把 `../plugin-lite/account_service_config.js` 配成同一个 origin（不可用不同端口、主机名混用），重新加载扩展。测试数据不应迁移到正式数据库。运行测试：`node --test *.test.mjs`。

## Linux 服务器部署（单实例）

1. 先确认 SSH 主机指纹，使用密钥连接。部署使用独立目录（例如 `/opt/soutui-account`）；不要覆盖同机其他应用。需 Docker 和 Compose v2，以及已有的 HTTPS 反向代理或私有 HTTPS 入口。不要把登录端口直接暴露到公网 HTTP。
2. 将本目录代码上传至服务器（不包含 `data/` 或任何凭证）；在部署目录设置正确的 `PUBLIC_ORIGIN`：

```sh
export PUBLIC_ORIGIN=https://account.example.com
docker compose config --quiet
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:18000/healthz
```

3. 在服务器现有 HTTPS 反向代理添加此域名的独立站点，仅转发至 `127.0.0.1:18000`。先检查域名解析、证书和端口占用，验证代理配置后再重载。建议管理员页与 `/api/admin/` 再加 VPN 或入口访问限制；目前应用登录限流按直连地址，若有反代会共享应用限额，可在代理层添加按真实来源的保护，不要直接信任外部转发头。验证 `https://account.example.com/healthz`，然后浏览器验收。
4. 通过服务器终端创建首个管理员和测试用户；不要把密码写进参数、仓库或聊天记录。以下使用 Bash，`read -s` 避免回显：

```bash
read -rsp '管理员密码：' ADMIN_PASSWORD; printf '\n'
printf '%s\n' "$ADMIN_PASSWORD" | docker compose exec -T account node create-user.mjs admin --admin
unset ADMIN_PASSWORD
```

账号就是登录名：小写字母/数字开头，允许 `_.-`，3~64 位，**不收发邮件，也不用邮箱**。普通用户创建命令去掉 `--admin`。成功后访问首页登录，再进入 `/admin`，检查用户余额和审计，可以先用普通测试账号完成一次增减。账号重复不会给已有用户授予管理员角色。
5. 将插件配置为正式 HTTPS origin，重新打包后验收账户余额和一条任务日志。配置留空则保留原插件账户服务，任务上报关闭。任务日志是客户端上报的运营诊断数据，不是独立审计或真实计费依据。未登录、离线或插件被关闭可能没有完整记录。

### 已部署的私有实例

`45.205.27.41` 上的项目目录为 `/opt/soutui-account`，Compose 项目名为 `soutui-account`，配置为 `compose.private.yaml`。当前按「IP + 端口」暴露在 `0.0.0.0:18457`（防火墙已放行），也可改回 `ACCOUNT_HOST=127.0.0.1` 只走隧道或反代。它使用独立数据卷；不要在同一目录并行启动第二个 Compose 实例。

需要只走隧道时（更安全）：`ACCOUNT_HOST=127.0.0.1 PUBLIC_ORIGIN=http://127.0.0.1:18457`，然后

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18457:127.0.0.1:18457 <部署账号>@45.205.27.41
```

隧道保持运行时打开 `http://127.0.0.1:18457/`。内测专用插件可以配置同一个 origin；不要把这个地址打进公开发行包。创建账号时，在服务器的部署目录使用上文命令，但把 `docker compose` 替换为 `docker compose -p soutui-account -f compose.private.yaml`。正式域名确定后，继续使用此 Compose 项目和数据卷，配置 `PUBLIC_ORIGIN` 为正式 HTTPS 源、`ACCOUNT_HOST=127.0.0.1` 并重建容器，再接入现有反代。

Windows 单人使用：先运行 [初始化私有管理员](<../初始化私有管理员.cmd>)，在终端自行输入后台密码，登录名固定为 `zhoushu`。脚本可接受一个 SSH 登录用户名作为可选参数，默认使用 `root`。请先轮换曾明文共享的 SSH 密码，推荐配置 SSH 密钥。

### 持久化与备份

只运行一个账户服务实例，SQLite 文件位于 `accounts` 命名卷。停止服务后对整个数据卷做一致性快照，或通过 SQLite 在线备份 API 导出；不要在运行中只复制主数据库文件忽略 WAL。备份应加密、限制访问、验证可恢复，不执行 `docker compose down -v`。正式开放前还应确定任务日志保留期、管理员权限和恢复流程，以及真实支付的对账和退款方案。

## 产品站点（官网 / 控制台 / 后台）

| 路由 | 内容 |
| --- | --- |
| `/` | 官网首页：介绍、六个功能、三步上手、价格、常见问题、下载 |
| `/login` `/register` | 邮箱登录 / 邮箱验证码注册（同一个 `auth.html`） |
| `/console` | 用户控制台：余额、充值与二维码轮询、订单记录、点数明细 |
| `/payment-done` | 支付网关同步跳回的落地页 |
| `/admin` | 管理后台：概览 / 用户 / 订单 / 待核对 / 模型配置 |
| `/download/plugin.zip` | 插件安装包（含 `version.json`，构建时随 `web/download/` 打进镜像） |

页面脚本一律外链（CSP 禁止内联），图片只允许本服务与支付网关域名。

## 邮箱验证码注册

- `POST /api/auth/code` 发码，`POST /api/auth/register` 校验码后建号并自动登录。
- 注册只收常用邮箱：默认放行 `qq.com`、`foxmail.com`、`163.com`、`126.com`、`yeah.net`、`sina.com`、`sohu.com`、`gmail.com`、`googlemail.com`，由 `ALLOWED_EMAIL_DOMAINS`（逗号分隔，留空=不限制）覆盖。按**后缀**匹配，所以 `qq.com` 也含 `vip.qq.com`，但 `qq.com.evil.net` 不放行；发码和注册两步都校验，**登录不校验**（老的非邮箱登录名照常可用），管理员建号也不校验。拒绝时直接回 400 并列出支持的邮箱，不消耗冷却、不发信。
- 验证码只存 HMAC（密钥 `email-codes.key`，与数据库同卷必须一起备份），10 分钟有效、最多 5 次尝试、同邮箱 60 秒冷却、每日 10 次。
- SMTP 走 `smtp.qq.com:465` 隐式 TLS，客户端是自己实现的 `mail.mjs`（镜像不装 npm 依赖）。

## 支付（ZPAY / 易支付协议）

- `POST /api/pay/create` 服务端签名后调 `mapi.php`，浏览器只拿到收银台地址；密钥不出服务器。
- `POST /api/pay/notify` 由网关回调：验签 → 校验金额 → 幂等入账（`orders.status` 从 `pending` 变 `credited` 时写 `ledger`），重复回调不会重复加点。
- 凭证放在 `/opt/soutui-account/app.env`（0600），由 compose 的 `env_file` 注入，仓库里只有 `app.env.example`。
- 商户账户需要有余额（抵扣手续费），否则网关会回「ZPAY账户余额不足」——这个错误会原样显示在控制台。

## 计价（1 点 = 0.01 元）

| 能力 | 单价 | 计费口径 |
| --- | --- | --- |
| 主图 / 详情图 | 5 点/张 = ¥0.05 | 一张一结，成功才扣 |
| 视频 | 10 点/秒 = ¥0.10 | 按 `duration_seconds` 结算，缺省按 5 秒报价并按 5 秒生成 |
| 文案 | 1 点/次 = ¥0.01 | 一次一结 |

- 唯一口径在 `pricing.mjs`：`POINTS_PER_YUAN`、`unitLabels`、`defaultUnitPoints`、`chargeFor`。
- 注册礼：自助注册成功一次性送 **3150 点**（7 天 × 每天 10 套，一套 9 张 × 5 点 = 45 点 = 70 × 45），记成一笔 `reason=promotion` 的调账，进用户「点数明细」，显示为「注册赠送 / 活动赠送」。管理员建号与 `create-user.mjs` 不发。套数与点数在 `pricing.mjs` 的 `imagesPerSet` / `signupGift` / `signupGiftPoints`，`SIGNUP_BONUS_POINTS` 可覆盖（填 0 关闭），首页与注册页按 `/api/billing/config` 的 `signup_bonus_points` / `signup_bonus_sets` 显示，改活动不用改页面。
- 扣点发生在建任务时（先占位），成功转正式扣费，明确失败释放，结果未知留在「待核对」。
- `/api/billing/config` 对外发 `points_per_yuan` 与 `price_rules`，所以首页、控制台、后台的价格都由服务端算，改价不用改页面。
- 套餐：500 点 ¥5 / 1000 点 ¥10 / 3000 点 ¥30，与 1 点 = 1 分对齐。
