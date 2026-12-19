# Optional login-session watchdog. Enable only for a bounded pilot.
param([datetime]$Until)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'MyMuse\daily'
$expiry = Join-Path $dir 'recovery.until'
if ($Until) {
  if ($Until -le (Get-Date) -or $Until -gt (Get-Date).AddDays(7)) { throw 'Choose an end time within seven days' }
  $Until.ToUniversalTime().ToString('o') | Set-Content -LiteralPath $expiry
}
if (!(Test-Path $expiry)) { return }
$limit = [datetimeoffset]::Parse((Get-Content -LiteralPath $expiry -Raw).Trim())
if ($limit -gt [datetimeoffset]::Now.AddDays(7)) { throw 'Invalid recovery window' }
$lock = [Threading.Mutex]::new($false,'Local\MyMuseDailyRecoveryV1')
try { $owned = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }
if (!$owned) { $lock.Dispose(); return }
try {
  $service = Join-Path $PSScriptRoot 'daily-service.ps1'
  while ([datetimeoffset]::Now -lt $limit -and (Test-Path $expiry) -and (Test-Path "$dir\daily.env")) {
    if (Test-Path "$dir\stop") { break }
    $guard = $null
    if ([Threading.Mutex]::TryOpenExisting('Local\MyMuseDailyV1',[ref]$guard)) {
      $guard.Dispose()
      $state = 'supervised'
    } else {
      $state = 'starting'
      Start-Process -FilePath (Get-Process -Id $PID).Path -ArgumentList @('-NoProfile','-WindowStyle','Hidden','-File',('"'+$service+'"')) -WindowStyle Hidden
    }
    "$(Get-Date -Format o) $PID $state" | Set-Content -LiteralPath "$dir\recovery.status"
    Start-Sleep -Seconds 20
  }
} finally { $lock.ReleaseMutex(); $lock.Dispose() }
