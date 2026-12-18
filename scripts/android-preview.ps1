param(
  [Parameter(Mandatory)][guid]$ProjectId,
  [Parameter(Mandatory)][uri]$ApiUrl,
  [string]$Firebase = "$HOME\Downloads\google-services.json",
  [ValidateSet("Check","Link","Build")][string]$Step = "Check"
)
$ErrorActionPreference = "Stop"
if ($ProjectId -eq [guid]::Empty) { throw "Missing Expo project ID" }
if (!$ApiUrl.IsAbsoluteUri -or $ApiUrl.Scheme -ne "https" -or $ApiUrl.IsLoopback -or
    $ApiUrl.Host -in @("10.0.2.2","0.0.0.0") -or $ApiUrl.UserInfo -or
    $ApiUrl.PathAndQuery -ne "/" -or $ApiUrl.Fragment) {
  throw "Use the phone-accessible HTTPS origin without a path or credentials"
}
$file = (Resolve-Path -LiteralPath $Firebase).Path
$data = Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json
if ($data.private_key -or $data.type -eq "service_account" -or !$data.project_info.project_number) {
  throw "Expected Android google-services.json. Never supply a service account key here."
}
$package = "app.mymuse.mobile"
$clients = @($data.client | Where-Object {
  $_.client_info.android_client_info.package_name -eq $package -and $_.client_info.mobilesdk_app_id
})
if (!$clients.Count) { throw "Firebase Android package mismatch. Expected app.mymuse.mobile" }
function Invoke-MuseEas {
  & npx.cmd --yes eas-cli@28.5.0 @args
  if ($LASTEXITCODE -ne 0) { throw "EAS failed. Check the preceding message." }
}
Push-Location (Join-Path $PSScriptRoot "..\apps\mobile")
$old = @($env:EXPO_PUBLIC_EAS_PROJECT_ID,$env:EXPO_PUBLIC_API_URL,$env:GOOGLE_SERVICES_JSON)
try {
  $env:EXPO_PUBLIC_EAS_PROJECT_ID = $ProjectId.ToString()
  $env:EXPO_PUBLIC_API_URL = $ApiUrl.GetLeftPart([UriPartial]::Authority)
  $env:GOOGLE_SERVICES_JSON = $file
  node -e "const c=require('./app.config.js')({config:require('./app.json').expo}); if(c.slug!=='mymuse'||c.android.package!=='app.mymuse.mobile'||c.extra.eas.projectId!==process.env.EXPO_PUBLIC_EAS_PROJECT_ID||c.android.googleServicesFile!==process.env.GOOGLE_SERVICES_JSON) process.exit(1)"
  if ($LASTEXITCODE) { throw "Expo app configuration mismatch" }
  Write-Host "Local config OK. Firebase project:" $data.project_info.project_id
  if ($Step -eq "Check") { return }
  Invoke-MuseEas project:info
  if ($Step -eq "Link") {
    if ((Read-Host "Check the Expo account and project above. Type LINK to set the three preview variables") -cne "LINK") { return }
    foreach ($name in @("EXPO_PUBLIC_EAS_PROJECT_ID","EXPO_PUBLIC_API_URL","GOOGLE_SERVICES_JSON")) {
      $kind = "string"
      $visibility = "plaintext"
      if ($name -eq "GOOGLE_SERVICES_JSON") { $kind = "file"; $visibility = "secret" }
      Invoke-MuseEas env:create preview --scope project --name $name --value ([Environment]::GetEnvironmentVariable($name)) --type $kind --visibility $visibility --non-interactive
    }
    Invoke-MuseEas credentials --platform android
    return
  }
  $health = Invoke-RestMethod -Uri "$env:EXPO_PUBLIC_API_URL/api/health" -TimeoutSec 10 -MaximumRedirection 0
  if (!$health.ok -or $health.mode -ne "live") { throw "Expected live MyMuse API" }
  Invoke-MuseEas build --platform android --profile preview
} finally {
  $env:EXPO_PUBLIC_EAS_PROJECT_ID,$env:EXPO_PUBLIC_API_URL,$env:GOOGLE_SERVICES_JSON = $old
  Pop-Location
}
