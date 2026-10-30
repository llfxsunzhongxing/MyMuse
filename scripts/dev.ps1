param(
  [ValidateSet("fake", "docker", "cloud-hypervisor")]
  [string]$Provider = "fake"
)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $root
if (-not (Test-Path -LiteralPath ".env")) {
  & (Join-Path $PSScriptRoot "bootstrap.ps1")
}
pnpm build:web
docker info --format '{{.ServerVersion}}' | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw "Docker Desktop is not running. Start it, then run this command again."
}
docker build --tag mymuse-computer:local apps/computer
if ($LASTEXITCODE -ne 0) {
  throw "The isolated Docker computer image could not be built."
}
$env:MACHINE_PROVIDER = $Provider
docker compose --env-file .env -f infra/compose.yaml up --build
