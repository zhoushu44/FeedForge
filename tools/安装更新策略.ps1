#requires -Version 5.1
<#
  给 Chromium 浏览器写「强制安装 + 自动更新」策略。
  写完之后 Chrome 会自己去 update_url 拉 CRX、装上，之后每次发版自动升级，
  用户不用点任何东西，也不允许手动删掉（这是产品化的取舍，见末尾说明）。

  用法：
    pwsh -File tools\安装更新策略.ps1                     # 当前用户，Chrome
    pwsh -File tools\安装更新策略.ps1 -Machine            # 全机器（需要管理员）
    pwsh -File tools\安装更新策略.ps1 -Browser edge       # 给 Edge 写
    pwsh -File tools\安装更新策略.ps1 -Browser both
    pwsh -File tools\安装更新策略.ps1 -Remove             # 移除策略（不删已安装的扩展）
#>
[CmdletBinding()]
param(
  [string]$ExtensionId = 'eecpmigidbpljebokkkcnanomphfapcp',
  [string]$UpdateUrl = 'https://st.86969678.xyz/update.xml',
  [ValidateSet('chrome', 'edge', 'both')][string]$Browser = 'chrome',
  [switch]$Machine,
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'

if ($ExtensionId -notmatch '^[a-p]{32}$') {
  throw "扩展 ID 不合法：$ExtensionId（应为 32 个 a~p 的字符）"
}
if (-not $Remove -and $UpdateUrl -notmatch '^https?://') {
  throw "UpdateUrl 必须以 http(s):// 开头：$UpdateUrl"
}

$root = if ($Machine) { 'HKLM:' } else { 'HKCU:' }
$targets = @()
if ($Browser -in @('chrome', 'both')) {
  $targets += [pscustomobject]@{ Name = 'Chrome'; Path = "$root\Software\Policies\Google\Chrome\ExtensionInstallForcelist" }
}
if ($Browser -in @('edge', 'both')) {
  $targets += [pscustomobject]@{ Name = 'Edge'; Path = "$root\Software\Policies\Microsoft\Edge\ExtensionInstallForcelist" }
}

$needAdmin = $Machine -and -not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($needAdmin) { throw '-Machine 需要管理员权限的终端，或者去掉 -Machine 只给当前用户写（HKCU）。' }

$entry = "$ExtensionId;$UpdateUrl"

foreach ($t in $targets) {
  if ($Remove) {
    if (Test-Path $t.Path) {
      # 只删我们这一条，别把客户机上别的策略一起清了
      $existing = Get-ItemProperty -Path $t.Path -ErrorAction SilentlyContinue
      $removed = 0
      foreach ($name in ($existing.PSObject.Properties | Where-Object { $_.Name -match '^\d+$' } | Select-Object -ExpandProperty Name)) {
        if (($existing.$name) -like "$ExtensionId;*") {
          Remove-ItemProperty -Path $t.Path -Name $name
          $removed++
        }
      }
      Write-Host "$($t.Name): 已移除 $removed 条策略（$ExtensionId）"
      if ($removed -eq 0) { Write-Host "$($t.Name): $($t.Path) 下没有找到 $ExtensionId 的策略" }
    } else {
      Write-Host "$($t.Name): 没有策略项（$($t.Path) 不存在），无需移除"
    }
    Write-Host "  提示：策略移除后扩展不会自动消失，还要到 chrome://extensions 手动「移除」。"
    continue
  }

  if (-not (Test-Path $t.Path)) { New-Item -Path $t.Path -Force | Out-Null }
  # forcelist 的键名就是序号，值形如 <id>;<update_url>
  $existing = Get-ItemProperty -Path $t.Path -ErrorAction SilentlyContinue
  $slot = $null
  foreach ($name in ($existing.PSObject.Properties | Where-Object { $_.Name -match '^\d+$' } | Select-Object -ExpandProperty Name)) {
    if (($existing.$name) -like "$ExtensionId;*") { $slot = $name; break }
  }
  if (-not $slot) {
    $used = @($existing.PSObject.Properties | Where-Object { $_.Name -match '^\d+$' } | Select-Object -ExpandProperty Name)
    $i = 1
    while ($used -contains [string]$i) { $i++ }
    $slot = [string]$i
  }
  New-ItemProperty -Path $t.Path -Name $slot -Value $entry -PropertyType String -Force | Out-Null
  Write-Host "$($t.Name): 已写入 $($t.Path) [$slot] = $entry"
}

if (-not $Remove) {
  Write-Host ''
  Write-Host '接下来：'
  Write-Host '  1) 完全退出浏览器（任务栏图标也要退出），重新打开；'
  Write-Host '  2) 打开 chrome://policy 点「重新加载政策」，确认 ExtensionInstallForcelist 里能看到这一条；'
  Write-Host '  3) 打开 chrome://extensions，等它自动装上（首次可能要 1~2 分钟，也可能要等一次浏览器更新检查）。'
  Write-Host ''
  Write-Host '⚠ 策略装的扩展用户不能禁用/删除，这是「删不掉」的产品效果，也是它必须靠策略装的原因；'
  Write-Host '   要彻底撤掉：先跑本脚本 -Remove，再到 chrome://extensions 手动移除。'
}
