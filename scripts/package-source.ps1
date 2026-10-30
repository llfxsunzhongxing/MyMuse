param(
  [string]$OutputPath = ""
)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if (-not $OutputPath) {
  $OutputPath = Join-Path $root ("MyMuse-source-" + (Get-Date -Format "yyyyMMdd") + ".zip")
}
$OutputPath = [System.IO.Path]::GetFullPath($OutputPath)
$tempBase = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$stage = Join-Path $tempBase ("mymuse-source-" + [guid]::NewGuid().ToString("N"))
if (-not $stage.StartsWith($tempBase, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Temporary staging path escaped the system temp directory"
}
New-Item -ItemType Directory -Path $stage | Out-Null

function Get-RootRelativePath([string]$Base, [string]$Target) {
  $baseUri = [Uri]($Base.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar)
  $targetUri = [Uri]$Target
  return [Uri]::UnescapeDataString($baseUri.MakeRelativeUri($targetUri).ToString()).Replace("\", "/")
}

$excludedDirs = @(
  ".git", ".data", ".venv", "node_modules", "dist", "build", ".expo",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "*.egg-info"
)
$copyArgs = @($root, $stage, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP")
$copyArgs += "/XD"
$copyArgs += $excludedDirs
$copyArgs += "/XF"
$copyArgs += @(".env", "*.pyc", "*.tsbuildinfo", "MyMuse-source-*.zip")
& robocopy @copyArgs | Out-Null
if ($LASTEXITCODE -gt 7) {
  throw "robocopy failed with exit code $LASTEXITCODE"
}

$forbidden = Get-ChildItem -LiteralPath $stage -File -Recurse | Where-Object {
  $_.Name -eq ".env" -or
  $_.FullName -match '[\\/](node_modules|\.venv|\.data|\.git)[\\/]'
}
if ($forbidden) {
  throw "Forbidden files entered the source package: $($forbidden.FullName -join ', ')"
}

$secretPatterns = @(
  'DEEPSEEK_API_KEY=[A-Za-z0-9]',
  'MYMUSE_ACCESS_KEY=[A-Za-z0-9]',
  'MYMUSE_ENCRYPTION_KEY=[A-Za-z0-9]',
  'MYMUSE_CREDENTIAL_SECRET=[A-Za-z0-9]',
  'WORKER_TOKEN=[A-Za-z0-9]',
  'cpk-[A-Za-z0-9]',
  'e2b_[A-Za-z0-9]'
)
foreach ($pattern in $secretPatterns) {
  $matches = Get-ChildItem -LiteralPath $stage -File -Recurse |
    Select-String -Pattern $pattern -CaseSensitive -ErrorAction SilentlyContinue
  if ($matches) {
    throw "Potential secret matched '$pattern' in $($matches[0].Path)"
  }
}

$commit = (git -C $root rev-parse --short HEAD 2>$null)
if (-not $commit) { $commit = "uncommitted" }
@"
MyMuse source snapshot
Created: $(Get-Date -Format o)
Git commit: $commit
This archive excludes secrets, runtime data, dependencies and build output.
Start with README.md and docs/SOURCE_REVIEW_zh.md.
"@ | Set-Content -LiteralPath (Join-Path $stage "SOURCE_PACKAGE.txt") -Encoding utf8

$inventoryBeforeManifest = Get-ChildItem -LiteralPath $stage -File -Recurse |
  ForEach-Object {
    Get-RootRelativePath $stage $_.FullName
  }
$inventory = @($inventoryBeforeManifest + "SOURCE_PACKAGE_FILES.txt" | Sort-Object -Unique)
$inventory | Set-Content -LiteralPath (Join-Path $stage "SOURCE_PACKAGE_FILES.txt") -Encoding utf8

$parent = Split-Path -Parent $OutputPath
New-Item -ItemType Directory -Path $parent -Force | Out-Null
if (Test-Path -LiteralPath $OutputPath) {
  Remove-Item -LiteralPath $OutputPath -Force
}
Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $OutputPath -CompressionLevel Optimal
$stream = [IO.File]::OpenRead($OutputPath)
try {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace("-", "")
  } finally {
    $sha.Dispose()
  }
} finally {
  $stream.Dispose()
}
$finalFiles = Get-ChildItem -LiteralPath $stage -File -Recurse |
  ForEach-Object {
    Get-RootRelativePath $stage $_.FullName
  } |
  Sort-Object

$resolvedStage = [System.IO.Path]::GetFullPath($stage)
if (-not $resolvedStage.StartsWith($tempBase, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Refusing to remove staging path outside temp"
}
Remove-Item -LiteralPath $resolvedStage -Recurse -Force

[pscustomobject]@{
  Path = $OutputPath
  Size = (Get-Item -LiteralPath $OutputPath).Length
  SHA256 = $hash
  FileCount = $finalFiles.Count
  Files = $finalFiles
} | ConvertTo-Json -Compress
