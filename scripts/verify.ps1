$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $root
pnpm typecheck
pnpm test
pnpm --dir apps/worker typecheck
if (Get-Command go -ErrorAction SilentlyContinue) {
  Push-Location services/infra
  try {
    go test ./...
  } finally {
    Pop-Location
  }
} else {
  Write-Warning "Go is not installed; skipped services/infra tests."
}
if (Test-Path -LiteralPath ".venv\Scripts\python.exe") {
  & ".venv\Scripts\python.exe" -m pytest services/agent_core/tests
} elseif (Get-Command pytest -ErrorAction SilentlyContinue) {
  python -m pytest services/agent_core/tests
} else {
  Write-Warning "Python test dependencies are not installed; skipped agent_core tests."
}
Write-Host "Verification completed. Docker/KVM-only checks are reported separately."
