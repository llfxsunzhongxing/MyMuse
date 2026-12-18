param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$hint = '请检查 MyMuse 手机连接脚本与本地配置。'
$stage = 'setup'
try {
  $dialog = New-Object -ComObject WScript.Shell
  $adb = Join-Path $env:LOCALAPPDATA 'MyMuse\android\platform-tools\adb.exe'
  $daily = Join-Path $env:LOCALAPPDATA 'MyMuse\daily\daily.env'
  $hint = '未找到 Android 调试工具，请检查 MyMuse 的 platform-tools 目录。'
  if (!(Test-Path $adb)) { throw 'adb' }
  $stage = 'usb'
  $hint = '请只连接一台手机，解锁、打开 USB 调试并允许这台电脑，然后再次双击快捷方式。'
  $devices = @(& $adb devices 2>$null)
  if ($devices -match '\sunauthorized\s*$') {
    $hint = '请在手机上点「允许 USB 调试」，再双击快捷方式。'
    throw 'unauthorized'
  }
  if ((& $adb -d get-state 2>$null) -ne 'device') { throw 'offline' }
  $stage = 'api'
  $hint = '日常服务尚未就绪。请确认 Docker Desktop 已启动，稍等 30 秒再试。'
  $ready = $false
  for ($i=0; $i -lt 4; $i++) {
    try {
      $ready = (Invoke-RestMethod http://127.0.0.1:8787/api/health -TimeoutSec 3).mode -eq 'live'
    } catch { $ready = $false }
    if ($ready) { break }
    if ($i -lt 3) { Start-Sleep 2 }
  }
  if (!$ready) { throw 'offline' }
  $stage = 'apk'
  $hint = '没有检测到 MyMuse 安卓应用，请检查安装状态。'
  if (!(& $adb -d shell pm path app.mymuse.mobile 2>$null)) { throw 'missing' }
  $stage = 'reverse'
  $hint = 'USB 转发失败，请结束旧版测试脚本，重新插拔数据线后再试。'
  $ports = & $adb -d reverse --list
  if ($LASTEXITCODE) { throw 'list' }
  if (!($ports -match 'tcp:18787\s+tcp:8787\s*$')) {
    if ($ports -match '\btcp:18787\b') { throw 'conflict' }
    if (!$CheckOnly) {
      & $adb -d reverse --no-rebind tcp:18787 tcp:8787 | Out-Null
      if ($LASTEXITCODE) { throw 'reverse' }
    }
  }
  $stage = 'code'
  $hint = '访问码生成失败。请确认 Node.js 和 MyMuse 数据库可用。'
  Push-Location (Join-Path $PSScriptRoot '..')
  try {
    if (!(Test-Path $daily) -or !(Test-Path .env) -or !(Get-Command node.exe)) { throw 'config' }
    if ($CheckOnly) { Write-Output 'USB preflight OK'; return }
    $code = node.exe --env-file=.env --env-file="$daily" scripts/daily-code.mjs 2>$null
    if ($LASTEXITCODE -or $code -notmatch '^\d{12}$') { throw 'code' }
    $stage = 'launch'
    $hint = '请解锁手机并手动打开 MyMuse。'
    $launch = & $adb -d shell am start -S -n app.mymuse.mobile/.MainActivity 2>&1
    $title = if ($LASTEXITCODE -or $launch -match 'Error:') { $hint } else { '请在手机「工作区访问码」输入以下数字' }
    $digits = $code -replace '(.{4})(.{4})(.{4})','$1  $2  $3'
    $null = $dialog.Popup("$title`r`n`r`n$digits`r`n`r`n五分钟内有效，仅限一次。登录后请关闭本窗口。",290,'MyMuse USB',0x50040)
  } finally { Pop-Location }
} catch {
  if ($CheckOnly) { throw $hint }
  if ($dialog) { $null = $dialog.Popup("$hint`r`n`r`n检查步骤：$stage",0,'MyMuse USB',0x50030) }
  else { Write-Warning $hint; $null = Read-Host '按回车关闭' }
  exit 1
}
