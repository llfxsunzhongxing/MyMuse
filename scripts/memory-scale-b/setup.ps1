# Prepare the isolated scale-B workspace on D: without touching the daily database.
# Default mode only creates directories and prints checks. Use -StartDatabase to create
# the loopback-only pgvector instance on port 55489 with a generated local password.
param(
  [string]$Root = 'D:\MyMuse-work\memory-scale-b',
  [int]$Port = 55489,
  [string]$Container = 'mymuse-scale-b-db',
  [switch]$StartDatabase
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$dirs = @('corpus', 'postgres', 'index', 'checkpoints', 'reports', 'tmp')
New-Item -ItemType Directory -Force -Path $Root | Out-Null
foreach ($name in $dirs) {
  New-Item -ItemType Directory -Force -Path (Join-Path $Root $name) | Out-Null
}

$drive = Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Root -eq ([System.IO.Path]::GetPathRoot($Root)) }
$os = Get-CimInstance Win32_OperatingSystem
$gitHead = (& git -C $repo rev-parse HEAD).Trim()
$gitTag = (& git -C $repo tag --points-at HEAD) -join ','
$summary = [ordered]@{
  root = $Root
  dirs = $dirs
  repo = $repo
  gitHead = $gitHead
  gitTags = $gitTag
  diskFreeGiB = if ($drive) { [math]::Round($drive.Free / 1GB, 2) } else { $null }
  memoryFreeGiB = [math]::Round($os.FreePhysicalMemory / 1MB, 2)
  memoryTotalGiB = [math]::Round($os.TotalVisibleMemorySize / 1MB, 2)
  port = $Port
  container = $Container
  startDatabase = [bool]$StartDatabase
}
$summary | ConvertTo-Json -Depth 4

if (-not $StartDatabase) {
  Write-Output 'Directory check complete. Re-run with -StartDatabase to create the isolated pgvector instance.'
  exit 0
}

$docker = Get-Command docker -ErrorAction SilentlyContinue
if (-not $docker) { throw 'Docker CLI not found.' }
$existing = (& docker ps -a --filter "name=^/$Container$" --format '{{.Names}}') 2>$null
if (-not $existing) {
  $passwordFile = Join-Path $Root 'tmp\pg-password.txt'
  if (Test-Path $passwordFile) {
    $password = (Get-Content -Raw $passwordFile).Trim()
  } else {
    $bytes = New-Object byte[] 24
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $password = [Convert]::ToBase64String($bytes).Replace('+', 'A').Replace('/', 'B').TrimEnd('=')
    Set-Content -Path $passwordFile -Value $password -NoNewline
  }
  & docker run -d --name $Container `
    -e "POSTGRES_USER=mymuse_scale_b" `
    -e "POSTGRES_PASSWORD=$password" `
    -e "POSTGRES_DB=mymuse_scale_b" `
    -p "127.0.0.1:${Port}:5432" `
    -v "${Root}\postgres:/var/lib/postgresql/data" `
    pgvector/pgvector:pg16 | Out-Null
} else {
  $running = (& docker ps --filter "name=^/$Container$" --format '{{.Names}}') 2>$null
  if (-not $running) { & docker start $Container | Out-Null }
}

$ready = $false
$pollErrorAction = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
for ($i = 0; $i -lt 60; $i++) {
  $check = (& docker exec $Container psql -U mymuse_scale_b -d mymuse_scale_b -tAc 'SELECT 1' 2>$null)
  if ($LASTEXITCODE -eq 0 -and "$check".Trim() -eq '1') { $ready = $true; break }
  Start-Sleep -Seconds 1
}
$ErrorActionPreference = $pollErrorAction
if (-not $ready) { throw 'Isolated PostgreSQL did not become ready.' }

$extension = (& docker exec $Container psql -U mymuse_scale_b -d mymuse_scale_b -tAc "SELECT default_version FROM pg_available_extensions WHERE name='vector'") 2>$null
if (-not $extension) { throw 'pgvector extension is not available in the isolated image.' }
& docker exec $Container psql -U mymuse_scale_b -d mymuse_scale_b -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS vector' | Out-Null
$vectorVersion = (& docker exec $Container psql -U mymuse_scale_b -d mymuse_scale_b -tAc "SELECT extversion FROM pg_extension WHERE extname='vector'").Trim()
$dockerRoot = (& docker info --format '{{.DockerRootDir}}') 2>$null
[ordered]@{
  container = $Container
  port = $Port
  database = 'mymuse_scale_b'
  volume = (Join-Path $Root 'postgres')
  pgvector = $vectorVersion
  dockerRootDir = $dockerRoot
  connectionHint = "postgresql://mymuse_scale_b:<password from $Root\tmp\pg-password.txt>@127.0.0.1:$Port/mymuse_scale_b"
  encryptionPrerequisite = 'Synthetic acceptance only unless the host volume and backups are encrypted.'
} | ConvertTo-Json -Depth 4
