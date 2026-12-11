[CmdletBinding()]
param(
  [string]$ApiKey = $env:XINGCHI_API_KEY,
  [string]$Target = 'all',
  [switch]$Wait,
  [string]$Version = 'latest'
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js >= 22 is required. Install from https://nodejs.org/ and retry.'
}
$nodeMajor = [int]((node -p "process.versions.node.split('.')[0]") | Out-String).Trim()
if ($nodeMajor -lt 22) {
  throw "Node.js >= 22 is required (found v$nodeMajor)."
}

$Repo = 'vodacthe/agy-xingchi'
$DownloadUrl = if ($Version -eq 'latest') {
  "https://github.com/$Repo/releases/latest/download/agy-xingchi-bundle.zip"
} else {
  "https://github.com/$Repo/releases/download/$Version/agy-xingchi-bundle.zip"
}

$InstallDir = Join-Path ($env:LOCALAPPDATA) 'agy-xingchi\app'
$BinDir = Join-Path $InstallDir 'bin'
$TempZip = Join-Path ([System.IO.Path]::GetTempPath()) "agy-xingchi-$([guid]::NewGuid()).zip"

try {
  Write-Host "Downloading agy-xingchi ($Version)..."
  Invoke-WebRequest -Uri $DownloadUrl -OutFile $TempZip -UseBasicParsing
  if (Test-Path $InstallDir) {
    Remove-Item -Recurse -Force $InstallDir
  }
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  Expand-Archive -Path $TempZip -DestinationPath $InstallDir -Force

  $CmdWrapper = "@echo off`r`nnode `"%~dp0agy-xingchi.mjs`" %*`r`n"
  Set-Content -Path (Join-Path $BinDir 'agy-xingchi.cmd') -Value $CmdWrapper -Encoding Ascii

  $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $Parts = @()
  if ($UserPath) { $Parts = $UserPath -split ';' | Where-Object { $_ -and $_ -ne $BinDir } }
  $NewPath = (@($Parts) + $BinDir) -join ';'
  [Environment]::SetEnvironmentVariable('Path', $NewPath, 'User')
  $env:Path = "$BinDir;$env:Path"

  $InstallArgs = @((Join-Path $BinDir 'agy-xingchi.mjs'), 'install', '--target', $Target)
  if ($ApiKey) { $InstallArgs += @('--api-key', $ApiKey) }
  if ($Wait) { $InstallArgs += '--wait' }

  & node @InstallArgs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  if (Test-Path $TempZip) { Remove-Item -Force $TempZip -ErrorAction SilentlyContinue }
}
