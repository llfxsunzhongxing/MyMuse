# Upgrade a separately verified, single-APK USB build. Never uninstall or clear data.
param(
  [Parameter(Mandatory)][string]$Apk,
  [Parameter(Mandatory)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$ExpectedHash,
  [Parameter(Mandatory)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string[]]$PreviousHash,
  [switch]$CheckOnly,
  [switch]$Interactive
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'android-common.ps1')
try {
  $Apk = (Resolve-Path -LiteralPath $Apk).ProviderPath
  if (!$Apk.EndsWith('.apk',[StringComparison]::OrdinalIgnoreCase)) { throw '请选择安卓安装包。' }
  if ((Get-FileHash -LiteralPath $Apk -Algorithm SHA256).Hash -ne $ExpectedHash) { throw '安装文件已变化，已停止。' }
  if ($CheckOnly) { Write-Output 'APK checksum OK'; return }
  $device = Get-MuseSerial
  Write-Output '正在核对版本。如手机询问是否保留数据更新，请点更新。'
  Install-MuseUpdate -Device $device -Apk $Apk -ExpectedHash $ExpectedHash -PreviousHash $PreviousHash
  if ($Interactive) {
    $dialog = New-Object -ComObject WScript.Shell
    $null = $dialog.Popup('新版已安装并校验通过。请双击桌面的「MyMuse 手机连接」登录。',60,'MyMuse',64)
  }
  Write-Output 'MyMuse installed APK checksum OK'
} catch {
  if ($Interactive) {
    $dialog = New-Object -ComObject WScript.Shell
    $null = $dialog.Popup($_.Exception.Message,90,'MyMuse',48)
  }
  throw
}
