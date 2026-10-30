param(
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$envPath = Join-Path $root ".env"
if ((Test-Path -LiteralPath $envPath) -and -not $Force) {
  Write-Host "Keeping existing $envPath"
  exit 0
}

function New-HexSecret([int]$bytes) {
  $buffer = New-Object byte[] $bytes
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($buffer)
  return [Convert]::ToHexString($buffer).ToLowerInvariant()
}

function New-Base64Secret([int]$bytes) {
  $buffer = New-Object byte[] $bytes
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($buffer)
  return [Convert]::ToBase64String($buffer)
}

$accessKey = New-HexSecret 32
$encryptionKey = New-Base64Secret 32
$workerToken = New-HexSecret 32
$normalizedRoot = $root.Replace("\", "/")
$dataDir = "$normalizedRoot/.data"
$template = Get-Content -LiteralPath (Join-Path $root ".env.example") -Raw
$content = $template.
  Replace("MYMUSE_ROOT=.", "MYMUSE_ROOT=$normalizedRoot").
  Replace("DATA_DIR=.data", "DATA_DIR=$dataDir").
  Replace("MYMUSE_ACCESS_KEY=", "MYMUSE_ACCESS_KEY=$accessKey").
  Replace("MYMUSE_ENCRYPTION_KEY=", "MYMUSE_ENCRYPTION_KEY=$encryptionKey").
  Replace("WORKER_TOKEN=", "WORKER_TOKEN=$workerToken")
[System.IO.File]::WriteAllText($envPath, $content, [System.Text.UTF8Encoding]::new($false))
New-Item -ItemType Directory -Path (Join-Path $dataDir "benchmarks") -Force | Out-Null
Write-Host "Created $envPath with generated local secrets."
Write-Host "Add DEEPSEEK_API_KEY, then set WORKSPACE_MODE=live and AGENT_BACKEND=model for live chat."
