[CmdletBinding()]
param(
  [string]$Version = 'patch',
  [string]$Message = '',
  [switch]$DryRun,
  [switch]$NoWatch
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $RepoRoot

function Invoke-Step {
  param([string]$Label, [scriptblock]$Action)
  Write-Host "==> $Label" -ForegroundColor Cyan
  & $Action
  if ($LASTEXITCODE -ne 0) {
    throw "$Label failed (exit code $LASTEXITCODE)"
  }
}

try {
  Invoke-Step 'Typecheck' { npm run typecheck }
  Invoke-Step 'Build' { npm run build }
  Invoke-Step 'Test' { npm test }

  $current = (Get-Content 'package.json' -Raw | ConvertFrom-Json).version
  if ($DryRun) {
    Write-Host "[DryRun] Current version: v$current -> bump target: $Version (no files or git state changed)." -ForegroundColor Yellow
    return
  }

  Invoke-Step "Bump version ($Version)" { npm version $Version --no-git-tag-version | Out-Null }
  $newVersion = (Get-Content 'package.json' -Raw | ConvertFrom-Json).version
  $tag = "v$newVersion"
  if (-not $Message) { $Message = "release: $tag" }

  git rev-parse -q --verify "refs/tags/$tag" *> $null
  if ($LASTEXITCODE -eq 0) {
    throw "Tag $tag already exists."
  }
  $global:LASTEXITCODE = 0

  Invoke-Step 'Stage changes' { git add -A }
  Invoke-Step "Commit ($Message)" { git commit -m $Message }
  Invoke-Step 'Push main' { git -c http.sslBackend=openssl push origin main }
  Invoke-Step "Create tag $tag" { git tag -a $tag -m $tag }
  Invoke-Step "Push tag $tag" { git -c http.sslBackend=openssl push origin $tag }

  Write-Host "`nTriggered release $tag." -ForegroundColor Green

  if (-not $NoWatch -and (Get-Command gh -ErrorAction SilentlyContinue)) {
    Start-Sleep -Seconds 3
    $run = gh run list --limit 5 --json databaseId,workflowName,headBranch | ConvertFrom-Json |
      Where-Object { $_.workflowName -eq 'Release' -and $_.headBranch -eq $tag } |
      Select-Object -First 1
    if ($run) {
      Invoke-Step "Watch Release workflow ($($run.databaseId))" { gh run watch $run.databaseId --exit-status }
    } else {
      Write-Host "Release workflow not listed yet — check GitHub Actions." -ForegroundColor Yellow
    }
  }
} finally {
  Pop-Location
}
