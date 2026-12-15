param(
  [string]$OutputPath = "D:/MyMuse-work/reports/two-vm-preflight.json",
  [string]$Distro = "docker-desktop",
  [string]$VmmContainer
)

$ErrorActionPreference = "Stop"
$report = [ordered]@{
  checkedAt = [DateTimeOffset]::UtcNow.ToString("o")
  host = "Windows"
  distro = $Distro
  linux = $false
  kvmUsable = $false
  cloudHypervisor = $null
  dockerAvailable = $false
  volumes = @()
}

if (Get-Command wsl.exe -ErrorAction SilentlyContinue) {
  $probe = & wsl.exe -d $Distro -- sh -c 'printf "linux-probe\n"; if test -c /dev/kvm && test -r /dev/kvm && test -w /dev/kvm; then printf "kvm-accessible\n"; fi; if command -v cloud-hypervisor >/dev/null 2>&1; then cloud-hypervisor --version; fi' 2>$null
  $lines = (($probe -join [char]10).Replace([string][char]0, "")).Split([char]10).Trim()
  $report.linux = $lines -contains "linux-probe"
  $report.kvmUsable = $lines -contains "kvm-accessible"
  $report.cloudHypervisor = $lines | Where-Object { $_ -match '(?i)cloud.hypervisor' } | Select-Object -First 1
}
if (Get-Command docker.exe -ErrorAction SilentlyContinue) {
  & docker.exe version --format '{{.Server.Version}}' 2>$null | Out-Null
  $report.dockerAvailable = $LASTEXITCODE -eq 0
  if ($report.dockerAvailable -and $VmmContainer) {
    $version = & docker.exe exec $VmmContainer sh -c 'test -r /dev/kvm && test -w /dev/kvm && "$CLOUD_HYPERVISOR_BIN" --version' 2>$null
    if ($LASTEXITCODE -eq 0) {
      $report.cloudHypervisor = $version
      $report.kvmUsable = $true
    }
  }
}
$report.volumes = @(Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Name -in "D", "E" } | ForEach-Object {
  @{ drive = $_.Name; freeBytes = $_.Free }
})

$destination = [IO.Path]::GetFullPath($OutputPath)
New-Item -ItemType Directory -Force ([IO.Path]::GetDirectoryName($destination)) | Out-Null
$json = $report | ConvertTo-Json -Depth 4
$json | Set-Content -LiteralPath $destination -Encoding utf8
$json

if (!$report.kvmUsable -or !$report.cloudHypervisor) {
  Write-Host "Cloud Hypervisor live verification needs a Linux host with KVM and the VMM installed."
  exit 1
}
