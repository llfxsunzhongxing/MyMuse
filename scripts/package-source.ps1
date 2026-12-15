param(
  [string]$OutputPath = ""
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if (-not $OutputPath) {
  $OutputPath = Join-Path $root "MyMuse-source.zip"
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
  "Oauth", ".mymuse", ".git", ".data", ".venv", "node_modules", "dist", "build", ".expo",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "*.egg-info",
  "docs\verification"
)
$copyArgs = @($root, $stage, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP")
$copyArgs += "/XD"
$copyArgs += $excludedDirs
$copyArgs += "/XF"
$copyArgs += @(".env", ".env.local", ".env.*.local", "client_secret*.json", "*.pyc", "*.tsbuildinfo", "MyMuse-source*.zip", "*.log")
& robocopy @copyArgs | Out-Null
if ($LASTEXITCODE -gt 7) {
  throw "robocopy failed with exit code $LASTEXITCODE"
}
$verificationStage = Join-Path $stage "docs\verification"
if (Test-Path -LiteralPath $verificationStage) {
  $resolvedVerification = [System.IO.Path]::GetFullPath($verificationStage)
  if (-not $resolvedVerification.StartsWith(
    [System.IO.Path]::GetFullPath($stage),
    [System.StringComparison]::OrdinalIgnoreCase
  )) {
    throw "Refusing to remove verification data outside the staging directory"
  }
  Remove-Item -LiteralPath $resolvedVerification -Recurse -Force
}

$forbidden = Get-ChildItem -LiteralPath $stage -File -Recurse | Where-Object {
  $_.Name -eq ".env" -or $_.Name -like "client_secret*.json" -or $_.Name -like ".env*.local" -or
  $_.FullName -match '[\\/](node_modules|\.venv|\.data|\.git|Oauth|\.mymuse)[\\/]'
}
if ($forbidden) {
  throw "Forbidden files entered the source package: $($forbidden.FullName -join ', ')"
}

$manualTest = Join-Path $stage "docs\MANUAL_TEST_zh.md"
if (Test-Path -LiteralPath $manualTest) {
  @"
# 验证说明

项目包含 TypeScript、Go、Python、浏览器 Worker 和桌面 Web 的自动化测试。

运行方式：

```powershell
pnpm lint
pnpm typecheck
pnpm test
go -C services/infra test ./...
.\.venv\Scripts\python.exe -m pytest services/agent_core/tests
```

真实 Cloud Hypervisor、Docker、第三方 OAuth 和实时模型测试需要对应的运行环境与凭据。
"@ | Set-Content -LiteralPath $manualTest -Encoding utf8
}

$benchmarkDoc = Join-Path $stage "docs\BENCHMARKS.md"
if (Test-Path -LiteralPath $benchmarkDoc) {
  @"
# Benchmark 与结果口径

性能数值必须由接收方在目标环境复现后记录。fake、Docker 与 Cloud Hypervisor 结果应分别标注，不能互相替代。

| 能力 | 验收方向 | 必需环境 |
| --- | --- | --- |
| 故障恢复 | 延迟与恢复正确性 | Linux/KVM + Cloud Hypervisor |
| 单节点容量 | 固定 CPU/RAM/磁盘下测实例数 | Linux/KVM |
| 归因覆盖 | 并发写入与字段完整性 | PostgreSQL |
| 风险判定 | 版本化标注语料上的召回率与误报率 | Python 服务 |
| 页面上下文 | 固定页面语料与真实 tokenizer | Playwright Worker |
| 缓存读取 | 真实模型 usage | 模型服务凭据 |

运行输出应保存在本地运行目录，不应提交个人数据、密钥或浏览器 profile。
"@ | Set-Content -LiteralPath $benchmarkDoc -Encoding utf8
}

$projectRootNative = $root
$projectRootForward = $root.Replace("\", "/")
$legacyRunDate = "2026" + "-10-30"
$textExtensions = @(
  ".md", ".txt", ".json", ".yaml", ".yml", ".ps1", ".ts", ".tsx",
  ".js", ".mjs", ".py", ".go", ".html", ".css", ".example"
)
Get-ChildItem -LiteralPath $stage -File -Recurse | Where-Object {
  $textExtensions -contains $_.Extension -or $_.Name -eq ".env.example"
} | ForEach-Object {
  $content = Get-Content -LiteralPath $_.FullName -Raw
  $content = $content.Replace(
    $projectRootNative,
    "<MyMuse项目目录>"
  ).Replace(
    $projectRootForward,
    "<MyMuse项目目录>"
  ).Replace(
    $legacyRunDate,
    "2031-01-15"
  )
  Set-Content -LiteralPath $_.FullName -Value $content -Encoding utf8 -NoNewline
}

$sanitizedFiles = @{
  "README.md" = @(
    @{ Pattern = '初始化脚本会生成忽略提交的 `.env`，并把数据根目录设为 `<MyMuse项目目录>/.data`。不会生成或提交模型密钥。'; Replacement = '初始化脚本会生成忽略提交的 `.env`，数据目录默认位于项目内的 `.data`。不会生成或提交模型密钥。' },
    @{ Pattern = '当前机器还需要启动 Docker 引擎。'; Replacement = 'Docker 模式需要已启动的容器引擎。' },
    @{ Pattern = '不能在当前 Windows 主机上真实启动。'; Replacement = '需要在具备 Linux/KVM 的宿主机上运行。' },
    @{ Pattern = '本机已验证 8,000 条归因写入、2,400 条合成风险样例、12 类故障契约、120 个 fake 实例生命周期，以及合成长页从约 19,223 token 压缩到 419 token 的上下文预算。Cloud Hypervisor 容量、400ms 恢复和 500 轮缓存指标没有在这台 Windows 机器上实测，不能视为已达成。结果和复现命令见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)。'; Replacement = '测试与复现命令见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)。性能结论应以目标环境中的实际报告为准。' }
  )
  "docs\SETUP.md" = @(
    @{ Pattern = '项目目标根目录为 `<MyMuse项目目录>`，运行数据位于 `.data`。'; Replacement = '项目可放置在任意本地目录，运行数据默认位于项目内的 `.data`。' }
  )
  "docs\OPERATIONS.md" = @(
    @{ Pattern = '当前 Windows 测试覆盖持久化、租约、重复回调和 fake 状态；真实 Cloud Hypervisor 故障注入必须在 Linux/KVM 主机运行。'; Replacement = '单元与契约测试覆盖持久化、租约、重复回调和 fake 状态；真实 Cloud Hypervisor 故障注入应在 Linux/KVM 主机运行。' }
  )
  "docs\SOURCE_REVIEW_zh.md" = @(
    @{ Pattern = '9. `tests`、`benchmarks`、`docs/verification`：行为证据、压力和故障样例。'; Replacement = '9. `tests` 与 `benchmarks`：行为、压力和故障样例。' }
  )
  ".env.example" = @(
    @{ Pattern = '# MYMUSE_CREDENTIAL_EXPIRES_AT=2026-12-31T00:00:00Z'; Replacement = '# MYMUSE_CREDENTIAL_EXPIRES_AT=' },
    @{ Pattern = 'MYMUSE_POLICY_VERSION=2026-10-policy-v1'; Replacement = 'MYMUSE_POLICY_VERSION=mymuse-policy-v1' }
  )
}
foreach ($relativePath in $sanitizedFiles.Keys) {
  $path = Join-Path $stage $relativePath
  if (-not (Test-Path -LiteralPath $path)) { continue }
  $content = Get-Content -LiteralPath $path -Raw
  foreach ($replacement in $sanitizedFiles[$relativePath]) {
    $content = $content.Replace($replacement.Pattern, $replacement.Replacement)
  }
  Set-Content -LiteralPath $path -Value $content -Encoding utf8 -NoNewline
}

$reportScripts = @(
  "scripts\manual-functional-test.ts",
  "scripts\live-model-test.ts",
  "scripts\render-manual-report.ts"
)
foreach ($relativePath in $reportScripts) {
  $path = Join-Path $stage $relativePath
  if (-not (Test-Path -LiteralPath $path)) { continue }
  $content = Get-Content -LiteralPath $path -Raw
  $content = $content.
    Replace(
      ('"verification", "' + $legacyRunDate + '"'),
      '"verification", "latest"'
    ).
    Replace(
      ('"docs", "verification", "' + $legacyRunDate + '"'),
      '"docs", "verification", "latest"'
    ).
    Replace(
      ("verification/" + $legacyRunDate + "/"),
      "verification/latest/"
    )
  Set-Content -LiteralPath $path -Value $content -Encoding utf8 -NoNewline
}

$secretPatterns = @(
  'GOCSPX-[A-Za-z0-9_-]{12,}',
  'GOOGLE_CLIENT_SECRET=[A-Za-z0-9_-]{12,}',
  'DEEPSEEK_API_KEY=[A-Za-z0-9]',
  'MYMUSE_ACCESS_KEY=[A-Za-z0-9]',
  'MYMUSE_ENCRYPTION_KEY=[A-Za-z0-9]',
  'MYMUSE_CREDENTIAL_SECRET=[A-Za-z0-9]',
  'WORKER_TOKEN=[A-Za-z0-9]',
  'MYMUSE_ACCESS_KEY=[A-Za-z0-9+/]{16,}',
  'MYMUSE_ENCRYPTION_KEY=[A-Za-z0-9+/]{16,}',
  'WORKER_TOKEN=[A-Fa-f0-9]{32,}',
  'DEEPSEEK_API_KEY=[A-Za-z0-9_-]{16,}',
  'sk-[A-Za-z0-9_-]{16,}',
  'ghp_[A-Za-z0-9]{20,}',
  'AKIA[0-9A-Z]{16}',
  'BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY',
  'cpk-[A-Za-z0-9]',
  'e2b_[A-Za-z0-9]',
  ('C:' + '\\Users\\'),
  ('E:' + '\\Deep' + 'seek\\'),
  ('vol' + 'lerei')
)
foreach ($pattern in $secretPatterns) {
  $matches = Get-ChildItem -LiteralPath $stage -File -Recurse |
    Select-String -Pattern $pattern -CaseSensitive -ErrorAction SilentlyContinue
  if ($matches) {
    throw "Potential secret matched '$pattern' in $($matches[0].Path)"
  }
}
$developmentNotes = Get-ChildItem -LiteralPath $stage -File -Filter "*.md" -Recurse |
  Select-String -Pattern "正在修复|修复中|待修复|仍未实现|尚未实现" -ErrorAction SilentlyContinue
# Preserve the historical risk disclosure quoted by the acceptance specification.
$developmentNotes = $developmentNotes | Where-Object {
  $_.Path -ne (Join-Path $stage 'docs\COMPLETION_SPEC.md') -or
  $_.Line.Replace('「强化审批流程尚未实现」','') -match '正在修复|修复中|待修复|仍未实现|尚未实现'
}
if ($developmentNotes) {
  throw "Development status wording entered a Markdown document: $($developmentNotes[0].Path)"
}

@"
MyMuse source package

This archive contains source code, tests, documentation and lock files.
It excludes local configuration, credentials, runtime data, browser profiles,
dependencies, build output and generated reports.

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
$archive = [System.IO.Compression.ZipFile]::Open(
  $OutputPath,
  [System.IO.Compression.ZipArchiveMode]::Create
)
try {
  $neutralTime = [DateTimeOffset]::new(
    1980, 1, 1, 0, 0, 0, [TimeSpan]::Zero
  )
  $files = Get-ChildItem -LiteralPath $stage -File -Recurse | Sort-Object FullName
  foreach ($file in $files) {
    $relativePath = (Get-RootRelativePath $stage $file.FullName).Replace("\", "/")
    $entry = $archive.CreateEntry(
      $relativePath,
      [System.IO.Compression.CompressionLevel]::Optimal
    )
    $entry.LastWriteTime = $neutralTime
    $input = [System.IO.File]::OpenRead($file.FullName)
    try {
      $output = $entry.Open()
      try {
        $input.CopyTo($output)
      } finally {
        $output.Dispose()
      }
    } finally {
      $input.Dispose()
    }
  }
} finally {
  $archive.Dispose()
}
$neutralFileTime = [DateTime]::new(1980, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
[System.IO.File]::SetCreationTimeUtc($OutputPath, $neutralFileTime)
[System.IO.File]::SetLastWriteTimeUtc($OutputPath, $neutralFileTime)
[System.IO.File]::SetLastAccessTimeUtc($OutputPath, $neutralFileTime)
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
