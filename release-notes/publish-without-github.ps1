# Publishes the site, or undoes it, when GitHub is down or the account is locked.
# Takes the newest main from the GitLab copy, runs every test, then uses the same
# publish script GitHub uses. Keys come from Oilgate Keys and are never printed.
#   .\publish-without-github.ps1              publish the GitLab copy's main
#   .\publish-without-github.ps1 -Check       show what is live, change nothing
#   .\publish-without-github.ps1 -Undo <id>   put an earlier version back
param([string]$Undo, [switch]$Check)

$ErrorActionPreference = 'Stop'
Import-Module "$env:USERPROFILE\OilgateLocalTools\secrets\OilgateSecrets.psm1" -Force
$work = Join-Path $env:TEMP "ovr-publish-$(Get-Date -Format yyyyMMddHHmmss)"
$repo = 'https://gitlab.com/oilgate-ai-group/oilgate-mirrors/oilgate-vacation-rentals.git'
$pair = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("oauth2:$(Get-OilgateSecret 'gitlab-mirror-pat')"))

try {
  # Git reads these settings from the environment, so the key never shows in a command line.
  $env:GIT_CONFIG_COUNT = '3'
  $env:GIT_CONFIG_KEY_0 = 'http.https://gitlab.com/.extraHeader'; $env:GIT_CONFIG_VALUE_0 = "AUTHORIZATION: Basic $pair"
  $env:GIT_CONFIG_KEY_1 = 'credential.helper'; $env:GIT_CONFIG_VALUE_1 = ''
  $env:GIT_CONFIG_KEY_2 = 'core.autocrlf'; $env:GIT_CONFIG_VALUE_2 = 'false'
  git clone --quiet --branch main $repo $work
  if ($LASTEXITCODE) { throw 'The GitLab copy could not be downloaded.' }
  Remove-Item Env:GIT_CONFIG_KEY_0, Env:GIT_CONFIG_VALUE_0
  $env:GIT_CONFIG_COUNT = '0'
  Set-Location $work
  Write-Host "GitLab copy: $(git log -1 --format='%h %cd %s')"

  if (-not $Undo -and -not $Check) {
    node .github/scripts/oilgate-security-gate-check.mjs
    if ($LASTEXITCODE) { throw 'The security check failed. Nothing was published.' }
    node --test (Get-ChildItem tests -Filter *.test.mjs | ForEach-Object { "tests/$($_.Name)" }) | Select-Object -Last 9
    if ($LASTEXITCODE) { throw 'Tests failed. Nothing was published.' }
  }

  $env:CLOUDFLARE_API_TOKEN = Get-OilgateSecret 'cloudflare-realty-pages-token'
  if ($Check) { node scripts/publish-site.mjs status }
  elseif ($Undo) { node scripts/publish-site.mjs undo $Undo }
  else { node scripts/publish-site.mjs publish }
  if ($LASTEXITCODE) { throw 'It did not finish. Read the message above.' }
} finally {
  $env:CLOUDFLARE_API_TOKEN = $null
  $env:GIT_CONFIG_COUNT = $null
  Set-Location $env:USERPROFILE
  if (Test-Path $work) { Remove-Item -LiteralPath $work -Recurse -Force }
}
