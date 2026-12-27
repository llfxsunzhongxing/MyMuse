# Common USB client. Always pin every subsequent command to the one physical
# serial chosen by adb -d. Do not select an emulator or a wireless transport.
function Invoke-MuseBridge {
  param([string[]]$Command, [int]$Timeout = 18000)
  $path = Join-Path $env:LOCALAPPDATA 'MyMuse\android\platform-tools\adb.exe'
  if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw '缺少 MyMuse 的 Android 平台工具。' }
  $info = [Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $path
  $info.Arguments = ($Command | ForEach-Object {
    if ([string]::IsNullOrEmpty($_) -or $_ -match '[\r\n"]' -or $_.EndsWith('\')) { throw 'ADB 参数异常。' }
    '"' + $_ + '"'
  }) -join ' '
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $child = [Diagnostics.Process]::Start($info)
  try {
    $out = $child.StandardOutput.ReadToEndAsync()
    $err = $child.StandardError.ReadToEndAsync()
    if (!$child.WaitForExit($Timeout)) {
      # Only the client process we launched. Never kill the shared ADB server.
      try { $child.Kill() } catch {}
      throw 'ADB 等待超时。请检查 USB 连接和手机授权，不要卸载应用。'
    }
    if (!$out.Wait(3000) -or !$err.Wait(3000)) { throw '无法获取 ADB 结果。' }
    [pscustomobject]@{ Exit = $child.ExitCode; Text = $out.Result.Trim(); Error = $err.Result.Trim() }
  } finally { $child.Dispose() }
}

function Get-MuseSerial {
  $result = Invoke-MuseBridge -Command @('-d','get-serialno')
  if ($result.Error -match 'unauthorized') { throw '请在手机上点「允许 USB 调试」，再双击快捷方式。' }
  if ($result.Exit -or $result.Text -eq 'unknown' -or $result.Text -notmatch '^[a-zA-Z0-9_.-]{1,128}$') {
    throw '请只连接一台安卓手机，解锁并允许 USB 调试。'
  }
  $id = $result.Text
  $state = Invoke-MuseBridge -Command @('-s',$id,'get-state')
  if ($state.Error -match 'unauthorized') { throw '请在手机上点「允许 USB 调试」，再双击快捷方式。' }
  if ($state.Exit -or $state.Text -ne 'device') { throw '手机尚未就绪，请解锁并重新连接。' }
  return $id
}

function Get-MusePackagePath {
  param([string]$Device)
  $r = Invoke-MuseBridge -Command @('-s',$Device,'shell','pm','path','app.mymuse.mobile')
  if ($r.Exit -or $r.Text -notmatch '^package:(/data/app/[a-zA-Z0-9_./=+~-]+/base\.apk)$' -or $r.Text.Contains('..')) {
    throw '未找到 MyMuse 的单包安装，已停止。'
  }
  return $Matches[1]
}

function Get-MuseInstalledHash {
  param([string]$Device)
  $path = Get-MusePackagePath $Device
  $r = Invoke-MuseBridge -Command @('-s',$Device,'shell','sha256sum',$path) -Timeout 60000
  if ($r.Exit -or $r.Text -notmatch '^([a-fA-F0-9]{64})[ \t]+(\S+)$' -or $Matches[2] -cne $path) {
    throw '手机上的安装包校验失败。'
  }
  return $Matches[1]
}

function Test-MuseReverse {
  param([string]$Device)
  $ports = Invoke-MuseBridge -Command @('-s',$Device,'reverse','--list')
  if ($ports.Exit) { throw '读取 USB 端口失败。' }
  $assigned = @($ports.Text -split '\r?\n' | Where-Object { $_ -match '^\s*(?:\S+\s+)?tcp:18787\s+\S+\s*$' })
  if (!$assigned.Count) { return $false }
  if ($assigned.Count -ne 1 -or $assigned[0] -notmatch '(?:^|\s)tcp:18787\s+tcp:8787\s*$') {
    throw '手机端口 18787 已用于其他服务。已停止，未覆盖已有转发。'
  }
  return $true
}

function Connect-MuseReverse {
  param([string]$Device, [switch]$CheckOnly)
  if (Test-MuseReverse $Device) { return $true }
  if ($CheckOnly) { return $false }
  $r = Invoke-MuseBridge -Command @('-s',$Device,'reverse','--no-rebind','tcp:18787','tcp:8787')
  if (!(Test-MuseReverse $Device)) { throw 'USB 转发没有生效，请重新连接手机。' }
  return $true
}

function Install-MuseUpdate {
  param([string]$Device, [string]$Apk, [string]$ExpectedHash, [string[]]$PreviousHash)
  $current = Get-MuseInstalledHash $Device
  if ($current -eq $ExpectedHash) { return }
  if ($current -notin $PreviousHash) { throw '手机上的版本与预期不符，已停止，未卸载。' }
  if ((Get-FileHash -LiteralPath $Apk -Algorithm SHA256).Hash -ne $ExpectedHash) { throw '安装文件已变化，已停止。' }
  $result = Invoke-MuseBridge -Command @('-s',$Device,'install','-r',$Apk) -Timeout 210000
  if ($result.Exit -or $result.Text -notmatch '(?m)^Success\s*$' -or (Get-MuseInstalledHash $Device) -ne $ExpectedHash) {
    throw '未能确认更新成功，请检查手机安装提示。不要卸载原应用。'
  }
}
