$ErrorActionPreference = "Stop"
$dir = Join-Path $env:LOCALAPPDATA 'MyMuse\daily'
if (!(Test-Path "$dir\daily.env")) { throw "Daily configuration missing" }
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$pw = (Get-Command pwsh.exe).Source
$shell = New-Object -ComObject WScript.Shell
function Set-MuseShortcut($folder, $name, $script, $hidden) {
  $path = Join-Path $folder ($name+'.lnk')
  $shortcut = $shell.CreateShortcut($path)
  if ((Test-Path $path) -and !$shortcut.Arguments.Contains($script)) { throw "Shortcut conflict" }
  $shortcut.TargetPath = $pw
  $shortcut.WorkingDirectory = $root
  $shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass ' + $(if ($hidden) {'-WindowStyle Hidden '} else {''}) + '-File "' + (Join-Path $PSScriptRoot $script) + '"'
  if ($hidden) { $shortcut.WindowStyle = 7 }
  $shortcut.Save()
  if ($shell.CreateShortcut($path).TargetPath -ne $pw) { throw "Shortcut verification failed" }
  Write-Output $path
}
Set-MuseShortcut ([Environment]::GetFolderPath('Startup')) 'MyMuse Daily' 'daily-service.ps1' $true
Set-MuseShortcut ([Environment]::GetFolderPath('Desktop')) 'MyMuse 手机连接' 'daily-phone.ps1' $false
