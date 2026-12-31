# Publishes the site, or undoes it, when GitHub is down or the account is locked.
# Takes the newest main from the GitLab copy, runs the checks and every test, then uses
# the same publish script GitHub uses. Keys come from Oilgate Keys and are never printed.
#   .\publish-without-github.ps1              publish the GitLab copy's main
#   .\publish-without-github.ps1 -Resume      the same, after an undo, once main is fixed
#   .\publish-without-github.ps1 -Check       show what is live, change nothing
#   .\publish-without-github.ps1 -Undo <id>   put an earlier version back
[CmdletBinding(DefaultParameterSetName = 'Publish')]
param(
  [Parameter(ParameterSetName = 'Publish')][switch]$Resume,
  [Parameter(ParameterSetName = 'Undo', Mandatory)][ValidateNotNullOrEmpty()][string]$Undo,
  [Parameter(ParameterSetName = 'Check', Mandatory)][switch]$Check
)

$ErrorActionPreference = 'Stop'
Import-Module "$env:USERPROFILE\OilgateLocalTools\secrets\OilgateSecrets.psm1" -Force
$work = Join-Path $env:TEMP "ovr-publish-$([guid]::NewGuid().ToString('N'))"
$repo = 'https://gitlab.com/oilgate-ai-group/oilgate-mirrors/oilgate-vacation-rentals.git'
$start = Get-Location
$gitNames = 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'

function Invoke-Checked([string]$Problem, [scriptblock]$Run) {
  # Node and git write notes to stderr, which must not count as a failure by itself.
  $ErrorActionPreference = 'Continue'
  & $Run
  if ($LASTEXITCODE) { throw $Problem }
}

try {
  try {
    # Git reads the key from the environment, so it never shows in a command line.
    $pair = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("oauth2:$(Get-OilgateSecret 'gitlab-mirror-pat')"))
    $env:GIT_CONFIG_COUNT = '1'
    $env:GIT_CONFIG_KEY_0 = 'http.https://gitlab.com/.extraHeader'
    $env:GIT_CONFIG_VALUE_0 = "AUTHORIZATION: Basic $pair"
    # github-main is used when the GitLab copy's own main had drifted from GitHub.
    $branch = 'main'
    if (git -c credential.helper= ls-remote --heads $repo github-main) { $branch = 'github-main' }
    Invoke-Checked 'The GitLab copy could not be downloaded.' {
      git -c credential.helper= -c core.autocrlf=false clone --quiet --branch $branch $repo $work
    }
  } finally {
    $pair = $null
    foreach ($name in $gitNames) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
  }
  Set-Location $work
  git config core.autocrlf false
  Write-Host "GitLab copy: $(git log -1 --format='%h %cd %s')"

  if ($PSCmdlet.ParameterSetName -eq 'Publish') {
    Invoke-Checked 'The security check failed. Nothing was published.' { node .github/scripts/oilgate-security-gate-check.mjs }
    $tests = @('.github/scripts/stitch-loop-path-guard.test.mjs') + (Get-ChildItem tests -Filter *.test.mjs | ForEach-Object { "tests/$($_.Name)" })
    Invoke-Checked 'Tests failed. Nothing was published.' { node --test @tests | Select-Object -Last 9 }
  }

  $publisherArgs = switch ($PSCmdlet.ParameterSetName) {
    'Check' { , @('status') }
    'Undo' { , @('undo', $Undo) }
    'Publish' { if ($Resume) { , @('publish', '--resume') } else { , @('publish') } }
  }
  $env:CLOUDFLARE_API_TOKEN = Get-OilgateSecret 'cloudflare-realty-pages-token'
  Invoke-Checked 'It did not finish. Read the message above.' { node scripts/publish-site.mjs @publisherArgs }
} finally {
  Remove-Item Env:CLOUDFLARE_API_TOKEN -ErrorAction SilentlyContinue
  Set-Location $start
  if (Test-Path $work) { Remove-Item -LiteralPath $work -Recurse -Force }
}
