# 一键部署：把本地改动推到 45.205.27.41:/opt/soutui-account 并重建容器
#
# 用法（在 PowerShell 里，于本目录执行）：
#   powershell -ExecutionPolicy Bypass -File .\deploy.ps1
#   powershell -ExecutionPolicy Bypass -File .\deploy.ps1 -Target root@45.205.27.41
#
# 前置：本机能 ssh 到那台机器（密钥或密码都行，密码会提示输入）。
# 只重建，不动数据卷 accounts:/data，库里订单/用户/点数都在。

param(
  [string]$Target = "root@45.205.27.41",
  [string]$Remote = "/opt/soutui-account",
  [string]$Site   = "https://st.86969678.xyz"
)

$ErrorActionPreference = "Stop"
$here   = Split-Path -Parent $MyInvocation.MyCommand.Path
$server = Join-Path $here "account-server"

# 服务端模块：动了任何 .mjs 都必须 rebuild，所以这里一并上传
$rootFiles = @("server.mjs", "payments.mjs", "store.mjs", "operations.mjs", "model-config.mjs")
# 静态页面：镜像里是 COPY 进去的，因此也要 rebuild 才会生效
$webFiles  = @("home.html", "home.js", "site.css", "console.html", "console.js",
               "auth.html", "auth.js", "admin.html", "admin.js")
# 插件发布包与更新清单：由 tools/pack-plugin.py 与 tools/crx_pack.mjs 生成的产物。
# 这几个必须跟着一起上传，否则线上 /api/version 还是旧版本，客户端永远收不到更新提示；
# 只 build 镜像也不会带上它们（这里用 scp 覆盖远端目录，Dockerfile 的 COPY web 才会打进镜像）。
$downloadFiles = @("plugin.zip", "version.json", "plugin.crx", "update.xml")

foreach ($file in $rootFiles) {
  if (-not (Test-Path (Join-Path $server $file))) { throw "缺少文件：account-server\$file" }
}
foreach ($file in $webFiles) {
  if (-not (Test-Path (Join-Path $server "web" $file))) { throw "缺少文件：account-server\web\$file" }
}
foreach ($file in $downloadFiles) {
  if (-not (Test-Path (Join-Path $server "web\download" $file))) {
    Write-Host "⚠ 缺少发布包：account-server\web\download\$file（先跑 python tools/pack-plugin.py 和 node tools/crx_pack.mjs）" -ForegroundColor Yellow
  }
}

Write-Host "→ 上传服务端模块（$($rootFiles.Count) 个）" -ForegroundColor Cyan
scp ($rootFiles | ForEach-Object { Join-Path $server $_ }) "${Target}:$Remote/"
if ($LASTEXITCODE -ne 0) { throw "上传服务端模块失败（scp 退出码 $LASTEXITCODE）" }

Write-Host "→ 上传静态页面（$($webFiles.Count) 个）" -ForegroundColor Cyan
scp ($webFiles | ForEach-Object { Join-Path $server "web" $_ }) "${Target}:$Remote/web/"
if ($LASTEXITCODE -ne 0) { throw "上传静态页面失败（scp 退出码 $LASTEXITCODE）" }

Write-Host "→ 上传插件发布包（$($downloadFiles.Count) 个）" -ForegroundColor Cyan
ssh $Target "mkdir -p $Remote/web/download"
if ($LASTEXITCODE -ne 0) { throw "创建远端 download 目录失败（ssh 退出码 $LASTEXITCODE）" }
$localDownload = $downloadFiles | Where-Object { Test-Path (Join-Path $server "web\download" $_) }
scp ($localDownload | ForEach-Object { Join-Path $server "web\download" $_ }) "${Target}:$Remote/web/download/"
if ($LASTEXITCODE -ne 0) { throw "上传发布包失败（scp 退出码 $LASTEXITCODE）" }

Write-Host "→ 重建并启动容器" -ForegroundColor Cyan
ssh $Target "cd $Remote && docker compose -f compose.private.yaml up -d --build"
if ($LASTEXITCODE -ne 0) { throw "重建失败（ssh 退出码 $LASTEXITCODE）" }

Write-Host "→ 读取启动日志里的支付与监听信息" -ForegroundColor Cyan
ssh $Target "docker logs --since 3m `$(docker ps --format '{{.Names}}' | grep -i account | head -1) 2>&1 | grep -E '\[payments\]|\[model-config\]|Account server' || true"

Start-Sleep -Seconds 3

Write-Host "→ 校验线上页面" -ForegroundColor Cyan
$checks = @(
  @{ Url = "$Site/";          Expect = "长出一套搜推图文"; Name = "首页（搜推版）" },
  @{ Url = "$Site/";          Expect = "安装说明";          Name = "首页 · 安装说明" },
  @{ Url = "$Site/";          Expect = "使用说明";          Name = "首页 · 使用说明" },
  @{ Url = "$Site/login";     Expect = "data-auth-mode=`"login`"";  Name = "/login 登录模式" },
  @{ Url = "$Site/register";  Expect = "data-auth-mode=`"register`""; Name = "/register 注册模式" },
  @{ Url = "$Site/admin.js";  Expect = "orders/settle";     Name = "后台补单接口" },
  @{ Url = "$Site/api/version"; Expect = """version""";     Name = "更新检查接口" },
  @{ Url = "$Site/update.xml";  Expect = "gupdate";         Name = "CRX 更新清单" }
)
$failed = 0
foreach ($check in $checks) {
  try {
    $body = (Invoke-WebRequest -UseBasicParsing -Uri $check.Url -TimeoutSec 20).Content
    if ($body -like "*$($check.Expect)*") {
      Write-Host "✅ $($check.Name)" -ForegroundColor Green
    } else {
      Write-Host "❌ $($check.Name)：页面里没有 [$($check.Expect)]" -ForegroundColor Red
      $failed++
    }
  } catch {
    Write-Host "❌ $($check.Name)：请求失败 $($_.Exception.Message)" -ForegroundColor Red
    $failed++
  }
}

if ($failed -eq 0) {
  Write-Host "`n全部通过。接下来手动验两件事：" -ForegroundColor Green
  Write-Host "  1) 打开 $Site/register → 应直接是注册表单（标题「注册 · 搜推图文」）"
  Write-Host "  2) 控制台点充值 → 二维码弹窗居中、只有支付宝；弹窗里能看到「商户单号」"
} else {
  Write-Host "`n有 $failed 项没通过。先确认 scp 是不是把文件写进了 $Remote/web/（容器里是 COPY 的副本，只 docker cp 不改镜像会在下次 rebuild 时丢）。" -ForegroundColor Yellow
}
