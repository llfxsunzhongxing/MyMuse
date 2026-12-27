# This rehearsal is intentionally device-free. No daemon, service or APK write.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'android-common.ps1')
$script:events = [Collections.Generic.List[string]]::new()
$script:installed = '1' * 64
$script:old = $script:installed
$file = $PSCommandPath
$script:new = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
$script:ports = ''
$script:mode = ''
function Invoke-MuseBridge {
  param([string[]]$Command, [int]$Timeout)
  $line = $Command -join ' '
  $script:events.Add($line)
  $result = [pscustomobject]@{ Exit = 0; Text = ''; Error = '' }
  if ($line -eq '-d get-serialno') {
    $result.Text = 'unit_1'
    if ($script:mode -eq 'unauthorized') { $result.Exit = 1; $result.Error = 'device unauthorized' }
    if ($script:mode -eq 'multiple') { $result.Exit = 1; $result.Error = 'more than one device' }
    if ($script:mode -eq 'invalid') { $result.Text = '127.0.0.1:5555' }
  } elseif ($line -eq '-s unit_1 get-state') {
    $result.Text = if ($script:mode -eq 'offline') { 'offline' } else { 'device' }
  } elseif ($line -eq '-s unit_1 reverse --list') {
    $result.Text = $script:ports
  } elseif ($line -eq '-s unit_1 reverse --no-rebind tcp:18787 tcp:8787') {
    if ($script:mode -ne 'no-reverse') { $script:ports = 'UsbFfs tcp:18787 tcp:8787' }
  } elseif ($line -eq '-s unit_1 shell pm path app.mymuse.mobile') {
    $result.Text = 'package:/data/app/~~ab12==/app.mymuse.mobile-_1==/base.apk'
    if ($script:mode -eq 'split') { $result.Text += [char]10 + 'package:/data/app/additional.apk' }
    if ($script:mode -eq 'missing') { $result.Text = '' }
  } elseif ($line -eq '-s unit_1 shell sha256sum /data/app/~~ab12==/app.mymuse.mobile-_1==/base.apk') {
    $result.Text = $script:installed + '  /data/app/~~ab12==/app.mymuse.mobile-_1==/base.apk'
  } elseif ($line -eq "-s unit_1 install -r $file") {
    $result.Text = 'Success'
    if ($script:mode -ne 'same') { $script:installed = $script:new }
  } else { throw "Unexpected bridge command: $line" }
  return $result
}
function Assert-MuseUsb {
  param([bool]$Result, [string]$Check)
  if (!$Result) { throw "Failed: $Check" }
  $script:passed++
}
function Assert-MuseUsbRejected {
  param([scriptblock]$Action, [string]$Pattern)
  $rejected = $false
  try { $null = & $Action } catch { $rejected = $_.Exception.Message -match $Pattern }
  Assert-MuseUsb $rejected $Pattern
}

$script:passed = 0
foreach ($mode in @('unauthorized','multiple','invalid','offline')) {
  Assert-MuseUsbRejected { Get-MuseSerial } 'USB|手机'
}
$mode = ''
$serial = Get-MuseSerial
Assert-MuseUsb ($serial -ceq 'unit_1') 'physical serial'
$ports = 'UsbFfs tcp:1234 tcp:18787'
Assert-MuseUsb (!(Connect-MuseReverse $serial -CheckOnly)) 'check only is read-only'
Assert-MuseUsb ((!($events -match '--no-rebind'))) 'no forwarding in check mode'
$ports = 'UsbFfs tcp:18787 tcp:8000'
Assert-MuseUsbRejected { Connect-MuseReverse $serial } '未覆盖'
$ports = ''
$mode = 'no-reverse'
Assert-MuseUsbRejected { Connect-MuseReverse $serial } '没有生效'
$mode = ''
Assert-MuseUsb (Connect-MuseReverse $serial) 'create verified forwarding'
$ports = 'UsbFfs tcp:1111 tcp:2222' + [char]10 + $ports
Assert-MuseUsb (Connect-MuseReverse $serial) 'reuse forwarding'
Assert-MuseUsb (@($events -match '--no-rebind').Count -eq 2) 'no replacement'
foreach ($mode in @('missing','split')) { Assert-MuseUsbRejected { Get-MuseInstalledHash $serial } '单包安装' }
$mode = ''
Assert-MuseUsbRejected { Install-MuseUpdate $serial $file $new @('2' * 64) } '预期'
Assert-MuseUsbRejected { Install-MuseUpdate $serial $file ('3' * 64) $old } '已变化'
Assert-MuseUsb (!($events -match 'install ')) 'no install on a mismatch'
$mode = 'same'
Assert-MuseUsbRejected { Install-MuseUpdate $serial $file $new $old } '确认更新'
$mode = ''
Install-MuseUpdate $serial $file $new $old
Install-MuseUpdate $serial $file $new $old
Assert-MuseUsb ($installed -eq $new) 'verified version'
Assert-MuseUsb (@($events -match 'install -r').Count -eq 2) 'idempotent update'
Assert-MuseUsb (!($events -match 'uninstall|pm clear|kill-server|--remove|am force-stop| -S ')) 'no destructive command'
Write-Output "USB simulated assertions: $passed passed. Hardware commands: 0."
