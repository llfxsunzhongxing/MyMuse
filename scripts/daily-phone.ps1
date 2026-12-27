param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$hint = '请检查 MyMuse 手机连接脚本与本地配置。'
$stage = 'setup'
try {
  if (!$CheckOnly) { $dialog = New-Object -ComObject WScript.Shell }
  . (Join-Path $PSScriptRoot 'android-common.ps1')
  $daily = Join-Path $env:LOCALAPPDATA 'MyMuse\daily\daily.env'
  $stage = 'usb'
  try { $device = Get-MuseSerial } catch { $hint = $_.Exception.Message; throw }
  $stage = 'api'
  $hint = '日常服务尚未就绪。请确认 Docker Desktop 已启动，稍等 30 秒再试。'
  $ready = $false
  $attempts = if ($CheckOnly) { 1 } else { 18 }
  for ($i=0; $i -lt $attempts; $i++) {
    try {
      $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/api/health' -TimeoutSec 3 -MaximumRedirection 0
      $ready = $health.ok -is [bool] -and $health.ok -and $health.mode -ceq 'live'
      if (!$ready) { break }
    } catch {
      if (!$CheckOnly -and $i -eq 0) {
        $stop = Join-Path (Split-Path $daily) 'stop'
        if (Test-Path $stop) {
          $hint = '日常服务处于手动停用状态，请先确认是否要恢复服务。'
          throw 'stopped'
        }
        if (!(Test-Path $daily)) { throw 'config' }
        # The service's named mutex rejects concurrent starts.
        $service = Join-Path $PSScriptRoot 'daily-service.ps1'
        Start-Process -FilePath (Get-Process -Id $PID).Path -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"'+$service+'"'))
      }
    }
    if ($ready) { break }
    if ($i -lt $attempts-1) { Start-Sleep -Seconds 2 }
  }

  if (!$ready) { throw 'offline' }
  $stage = 'apk'
  $hint = '没有检测到 MyMuse 安卓应用，请检查安装状态。'
  $null = Get-MusePackagePath $device
  $stage = 'reverse'
  try { $bound = Connect-MuseReverse $device -CheckOnly:$CheckOnly }
  catch { $hint = $_.Exception.Message; throw }
  $stage = 'code'
  $hint = '访问码生成失败。请确认 Node.js 和 MyMuse 数据库可用。'
  Push-Location (Join-Path $PSScriptRoot '..')
  try {
    if (!(Test-Path $daily) -or !(Test-Path .env) -or !(Get-Command node.exe)) { throw 'config' }
    if ($CheckOnly) {
      if ($bound) { Write-Output 'USB preflight OK, forwarding verified' }
      else { Write-Output 'USB preflight OK, forwarding not created in check mode' }
      return
    }
    $code = node.exe --env-file=.env --env-file="$daily" scripts/daily-code.mjs 2>$null
    if ($LASTEXITCODE -or $code -isnot [string] -or $code -notmatch '^[0-9]{12}$') { throw 'code' }
    $stage = 'launch'
    $hint = '请解锁手机并手动打开 MyMuse。'
    # Bring the app forward without force-stopping an active draft or its offline queue.
    $title = $hint
    try {
      $launch = Invoke-MuseBridge -Command @('-s',$device,'shell','am','start','-n','app.mymuse.mobile/.MainActivity')
      if (!$launch.Exit -and ($launch.Text + $launch.Error) -notmatch 'Error:|Exception') {
        $title = '请在手机「工作区访问码」输入以下数字'
      }
    } catch { $title = $hint }
    $digits = $code -replace '(.{4})(.{4})(.{4})','$1  $2  $3'
    $null = $dialog.Popup("$title`r`n`r`n$digits`r`n`r`n五分钟内有效，仅限一次。登录后请关闭本窗口。",290,'MyMuse USB',0x50040)
  } finally { $code = $null; $digits = $null; Pop-Location }
} catch {
  if ($CheckOnly) { throw $hint }
  if ($dialog) { $null = $dialog.Popup("$hint`r`n`r`n检查步骤：$stage",0,'MyMuse USB',0x50030) }
  else { Write-Warning $hint; $null = Read-Host '按回车关闭' }
  exit 1
}
