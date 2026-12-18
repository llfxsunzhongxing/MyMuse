param([switch]$CheckOnly, [int]$LocalProxyPort = 0)
if ($LocalProxyPort -lt 0 -or $LocalProxyPort -gt 65535) { throw "Invalid proxy port." }
$ErrorActionPreference = "Stop"
$adb = Join-Path $env:LOCALAPPDATA "MyMuse\android\platform-tools\adb.exe"
if (!(Test-Path -LiteralPath $adb)) {
  $adb = (Get-Command adb.exe -ErrorAction Stop).Source
}
$state = & $adb -d get-state
if ($LASTEXITCODE -ne 0 -or $state -ne "device") {
  throw "Connect one USB phone, unlock it, allow USB debugging, then retry."
}
$package = & $adb -d shell pm path app.mymuse.mobile
if ($LASTEXITCODE -ne 0 -or !$package) { throw "Install the MyMuse USB APK first." }
$port = "tcp:18787"
$existing = & $adb -d reverse --list
if ($LASTEXITCODE -ne 0 -or ($existing -match "\btcp:18787\b")) {
  throw "Cannot reserve the USB port. Check adb reverse --list."
}
if ($CheckOnly) { Write-Host "USB device and MyMuse detected."; return }
& $adb -d reverse --no-rebind $port $port
if ($LASTEXITCODE -ne 0) { throw "USB reverse failed." }
try {
  Push-Location (Join-Path $PSScriptRoot "..")
  try {
    $prior = @($env:HTTPS_PROXY, $env:NO_PROXY, $env:NODE_USE_ENV_PROXY)
    try {
      if ($LocalProxyPort) {
        $env:HTTPS_PROXY = "http://127.0.0.1:$LocalProxyPort"
        $env:NO_PROXY = "localhost,127.0.0.1"
        $env:NODE_USE_ENV_PROXY = "1"
      }
      node --experimental-transform-types --import ./tests/setup.ts benchmarks/android-usb.ts --send
    } finally {
      $env:HTTPS_PROXY, $env:NO_PROXY, $env:NODE_USE_ENV_PROXY = $prior
    }
    if ($LASTEXITCODE -ne 0) { throw "USB session ended unexpectedly." }
  } finally { Pop-Location }
} finally {
  & $adb -d reverse --remove $port
}
