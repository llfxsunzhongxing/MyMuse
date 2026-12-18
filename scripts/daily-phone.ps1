$ErrorActionPreference = "Stop"
$adb = Join-Path $env:LOCALAPPDATA "MyMuse\android\platform-tools\adb.exe"
$daily = Join-Path $env:LOCALAPPDATA "MyMuse\daily\daily.env"
if ((& $adb -d get-state) -ne 'device') { throw "Connect one authorized USB device" }
if ((Invoke-RestMethod http://127.0.0.1:8787/api/health).mode -ne 'live') { throw "Daily service is offline" }
if (!(& $adb -d shell pm path app.mymuse.mobile)) { throw "MyMuse is not installed" }
$ports = & $adb -d reverse --list
if (!($ports -match 'tcp:18787 tcp:8787$')) {
  & $adb -d reverse --no-rebind tcp:18787 tcp:8787 | Out-Null
  if ($LASTEXITCODE) { throw "USB port already in use" }
}
Push-Location (Join-Path $PSScriptRoot '..')
try {
  $code = node --env-file=.env --env-file="$daily" scripts/daily-code.mjs
  if ($LASTEXITCODE -or $code -notmatch '^\d{12}$') { throw "Code unavailable" }
  & $adb -d shell am start -S -W -n app.mymuse.mobile/.MainActivity | Out-Null
  if ($LASTEXITCODE) { throw "Cannot start mobile app" }
  $dialog = New-Object -ComObject WScript.Shell
  $null = $dialog.Popup(($code -replace '(.{4})(.{4})(.{4})','$1  $2  $3') + "    (5 min)",290,'MyMuse USB',64)
} finally { Pop-Location }
