# FeedForge · 搜推图文

**把一张商品主图，变成一套能直接提交的搜推图文素材。**

喂一张主图进去，出来一套：9 张 3:4 新图 + 标题 + 正文，自动传图片空间、填进千牛素材中心、提交。
一套实测 57 秒，单张 5 点（¥0.05）。跑在你自己的浏览器里，用你自己登录的千牛。

---

## 这是什么

搜推图文进的是搜索与推荐的内容分发，素材越全，能参与分到的商品越多。问题从来不是不会做，
是一个店几百上千款，一款一款做做不完。

这个仓库是整套系统，两半：

| 目录 | 是什么 | 跑在哪 |
|---|---|---|
| `plugin-lite/` | Chrome 扩展（MV3），面板就是操作台 | 使用者自己的浏览器 |
| `account-server/` | 私有后台：账号、点数、订单、模型网关、官网 | 一台 Docker 机器 |

插件里 **0 密钥**：模型地址与令牌都存在服务器，插件只跟自己的后台说话。

## 目录

```
plugin-lite/            Chrome 扩展（加载这个目录即装）
  manifest.json          MV3 清单（注意 update_url 指向下面那个 update.xml）
  background.js          主进程：任务编排、平台接口、自动操作
  popup.html/js          右侧面板 UI
  internal_updater.js    版本检查（方案 A：横幅提示更新）
  update_banner.js       面板顶部的"有新版"横幅
  local_ai_patch.js      把模型请求转给自己的后台（源码里不含任何 Key）
  business/              各功能模块（搜推图文、白底图、场景图……）
account-server/         私有后台
  server.mjs             HTTP 入口：账号 / 点数 / 订单 / 模型网关 / 静态页
  store.mjs              数据持久化（JSON 落盘，卷挂在 /data）
  payments.mjs           支付对接
  model-config.mjs       模型与密钥配置
  web/                   官网 + 控制台 + 管理后台（home/console/admin/auth）
  web/download/          发布包出口（zip / crx / update.xml，构建产物，不入库）
tools/
  pack-plugin.py         打包扩展 → web/download/plugin.zip
  crx_pack.mjs           打 CRX3 签名包 + update.xml（Chrome 原生更新用）
  crx_verify.py          独立校验 CRX3 结构 / 签名 / ID / 版本一致性
  安装更新策略.ps1        用企业策略把扩展装进 Chrome/Edge（强制安装 + 更新地址）
  deploy_ssh.py          带密码的免交互部署（备份 → 上传 → 校验 → 重建）
deploy.ps1               一键部署脚本（走 ssh，需要本机已配好免密）
```

## 本地跑起来

```powershell
# 1. 后台
cd account-server
$env:HOST='127.0.0.1'; $env:PORT='8099'; $env:DATA_DIR="$env:TEMP\soutui-data"
node server.mjs
# 打开 http://127.0.0.1:8099/

# 2. 插件
# Chrome → chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → 选 plugin-lite/
```

`web/download/` 里的发布包不在仓库里，需要先构建：

```powershell
python tools/pack-plugin.py                 # → web/download/plugin.zip + version.json
node tools/crx_pack.mjs                     # → web/download/plugin.crx + update.xml（需要签名私钥，见安全须知）
python tools/crx_verify.py                  # 校验签名、扩展 ID、版本是否一致（不需要私钥）
```

发版前记得同时改 `plugin-lite/manifest.json` 的 `version` 和 `version_name`，
否则打包脚本会提示"版本号没变"，客户端也永远看不到更新。

## 更新机制

两条通道，正常使用走第一条：

1. **横幅提示（已上线）**：面板定期问 `/api/version`，发现新版本就在顶部显示"有新版 v1.1.x"，
   点一下下载新 zip。用户解压覆盖 + 重新加载即可。
   ⚠️ 只有装了带 `internal_updater.js` 的版本之后才会有这个能力，第一次必须手动升级。
2. **原生 CRX（已暂停）**：`update.xml` + `update_url` + 企业策略强制安装，
   Chrome 自己比对版本、自己下载替换，用户无感。需要管理员权限把策略写进 HKLM。
   **当前状态：**签名私钥已删除，不会再签新包，`/update.xml` 停留在 1.1.24；
   重启这条路要先 `node tools/crx_pack.mjs --init` 生成新密钥（新扩展 ID）。
   详见 `自动更新说明.md`。

## 安全须知

- **CRX 签名私钥已移除。** 原来那把 `tools/keys/plugin-key.pem`（扩展 ID
  `eecpmigidbpljebokkkcnanomphfapcp`）出于安全考虑已删除，本机与仓库里都不再存在。
  影响：`crx_pack.mjs` 现在只能校验、不能再签发新包；**方案 C（原生 CRX 自动更新）暂停**。
  日后要重启它，重新生成一把即可：`node tools/crx_pack.mjs --init` —— 会得到**新的扩展 ID**，
  届时只有用策略重新安装过的客户端才认这个 ID。
- 签名私钥一旦泄露，别人可以给自己的包签成同一个 ID、通过更新通道推给所有已装客户，
  且无法撤销。所以它永远不进仓库（`.gitignore` 已挡 `*.pem` / `tools/keys/`）。
- `app.env`（线上环境变量）同样不入库，仓库里只有 `app.env.example`。
- 签完的 `plugin.crx` 是构建产物，也不入库，每次部署现打现传。
- `tools/` 是白名单：只发布打包、CRX 校验、部署、策略安装这 5 个脚本。其余本地探针脚本
  曾包含服务器密码与管理员账号，一律不发布；新增工具脚本需要手动在 `.gitignore` 里放行。

## 文档

| 文件 | 讲什么 |
|---|---|
| `自动更新说明.md` | 三条更新路线（A/B/C）的取舍、CRX 打包与验证、策略安装步骤 |
| `私有后台使用说明.md` | 后台初始化、管理员、订单与点数 |
| `开发热更新说明.md` | 改代码后的热更新与调试方式 |
| `测试报告-功能全量验证.md` | 各功能的全量验证记录 |
