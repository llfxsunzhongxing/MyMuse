# User-session supervisor. Docker Desktop must be running for the daily database.
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$dir = Join-Path $env:LOCALAPPDATA 'MyMuse\daily'
$file = Join-Path $dir 'daily.env'
if (!(Test-Path $file)) { throw 'Daily configuration missing' }
$lock = [Threading.Mutex]::new($false,'Local\MyMuseDailyV1')
try { $owned = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }
if (!$owned) { exit 0 }
try {
  $PID | Set-Content "$dir\supervisor.pid"
  if (Test-Path "$dir\recovery.until") {
    $watch = Join-Path $PSScriptRoot 'daily-recovery.ps1'
    Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList @('-NoProfile','-WindowStyle','Hidden','-File',('"'+$watch+'"')) -WindowStyle Hidden
  }
  # A supervisor crash can leave its Node child alive. Adopt only our exact daily API.
  if (Test-Path "$dir\api.pid") {
    $apiId = [int](Get-Content "$dir\api.pid")
    $existing = Get-CimInstance Win32_Process -Filter "ProcessId=$apiId" -ErrorAction SilentlyContinue
    if ($existing -and $existing.Name -eq 'node.exe' -and $existing.CommandLine.Contains('apps/server/src/index.ts') -and $existing.CommandLine.Contains($file)) {
      $api = Get-Process -Id $apiId -ErrorAction SilentlyContinue
      if ($api -and [Math]::Abs(($api.StartTime - $existing.CreationDate).TotalMilliseconds) -lt 1) {
        while (!$api.WaitForExit(5000)) {
          if (Test-Path "$dir\stop") { $api.Kill(); break }
        }
      }
    }
  }
  while (!(Test-Path "$dir\stop")) {
    try {
      & docker.exe exec mymuse-daily-db pg_isready -U mymuse 2>$null | Out-Null
      if ($LASTEXITCODE) { Start-Sleep 20; continue }
      $log = "$dir\api.log"
      if ((Test-Path $log) -and (Get-Item $log).Length -gt 2000000) {
        Copy-Item $log "$log.previous" -Force
        Clear-Content $log
      }
      $proc = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @(('--env-file="'+$file+'"'),"--experimental-transform-types","apps/server/src/index.ts") -WorkingDirectory (Get-Location).Path -WindowStyle Hidden -RedirectStandardOutput "$dir\out.log" -RedirectStandardError "$dir\api.log" -PassThru
      $proc.Id | Set-Content "$dir\api.pid"
      while (!$proc.WaitForExit(5000)) {
        if (Test-Path "$dir\stop") { $proc.Kill(); break }
      }
    } catch { $_.Exception.GetType().Name | Set-Content "$dir\last-error" }
    Start-Sleep 8
  }
} finally { $lock.ReleaseMutex(); $lock.Dispose() }
