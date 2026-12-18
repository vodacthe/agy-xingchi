[CmdletBinding()]
param(
  [string]$ApiKey,
  [string]$Provider,
  [string]$Target = 'all',
  [switch]$Wait,
  [string]$Version = 'latest',
  [string]$ArchivePath
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js >= 22 is required. Install from https://nodejs.org/ and retry.'
}
$nodeMajor = [int]((node -p "process.versions.node.split('.')[0]") | Out-String).Trim()
if ($nodeMajor -lt 22) {
  throw "Node.js >= 22 is required (found v$nodeMajor)."
}

if (-not $Provider) {
  if ($env:AGY_PROVIDER) {
    $Provider = $env:AGY_PROVIDER
  } elseif ($env:BEEKNOEE_API_KEY -and -not $env:XINGCHI_API_KEY) {
    $Provider = 'beeknoee'
  } else {
    $Provider = 'xingchi'
  }
}
$Provider = $Provider.ToLowerInvariant()
if ($Provider -notin @('xingchi', 'beeknoee')) {
  throw "Unknown provider '$Provider'. Use xingchi (XingchiAPI) or beeknoee (Beeknoee)."
}
if (-not $ApiKey) {
  $ApiKey = if ($Provider -eq 'beeknoee') { $env:BEEKNOEE_API_KEY } else { $env:XINGCHI_API_KEY }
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
$TempExtract = Join-Path ([System.IO.Path]::GetTempPath()) "agy-xingchi-extract-$([guid]::NewGuid())"

try {
  if ($ArchivePath) {
    Write-Host "Installing agy-xingchi from local archive..."
    Copy-Item -Path $ArchivePath -Destination $TempZip -Force
  } else {
    Write-Host "Downloading agy-xingchi ($Version)..."
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $TempZip -UseBasicParsing
  }
  New-Item -ItemType Directory -Force -Path $TempExtract | Out-Null
  Expand-Archive -Path $TempZip -DestinationPath $TempExtract -Force

  $StageCli = Join-Path $TempExtract 'bin\agy-xingchi.mjs'
  if (Test-Path $StageCli) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & node $StageCli proxy stop *>$null } catch {}
    $ErrorActionPreference = $prevEap
    $global:LASTEXITCODE = 0
  }
  if (Test-Path $InstallDir) {
    $removed = $false
    for ($i = 1; $i -le 6; $i++) {
      try {
        Remove-Item -Recurse -Force $InstallDir -ErrorAction Stop
        $removed = $true
        break
      } catch {
        if ($i -lt 6) { Start-Sleep -Milliseconds 500 }
      }
    }
    if (-not $removed) {
      Get-ChildItem -Force -Path $InstallDir | Remove-Item -Recurse -Force -ErrorAction Stop
    }
  }
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  Get-ChildItem -Force -Path $TempExtract | Copy-Item -Destination $InstallDir -Recurse -Force

  $CmdWrapper = "@echo off`r`nnode `"%~dp0agy-xingchi.mjs`" %*`r`n"
  Set-Content -Path (Join-Path $BinDir 'agy-xingchi.cmd') -Value $CmdWrapper -Encoding Ascii
  $BeeWrapper = "@echo off`r`nnode `"%~dp0agy-xingchi.mjs`" beeknoee %*`r`n"
  Set-Content -Path (Join-Path $BinDir 'agy-beeknoee.cmd') -Value $BeeWrapper -Encoding Ascii

  $UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $Parts = @()
  if ($UserPath) { $Parts = $UserPath -split ';' | Where-Object { $_ -and $_ -ne $BinDir } }
  $NewPath = (@($Parts) + $BinDir) -join ';'
  [Environment]::SetEnvironmentVariable('Path', $NewPath, 'User')
  $env:Path = "$BinDir;$env:Path"

  $InstallArgs = @()
  if ($Provider -eq 'beeknoee') { $InstallArgs += 'beeknoee' }
  $InstallArgs += @('install', '--target', $Target)
  if ($ApiKey) { $InstallArgs += @('--api-key', $ApiKey) }
  if ($Wait) { $InstallArgs += '--wait' }

  & node (Join-Path $BinDir 'agy-xingchi.mjs') @InstallArgs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  if (Test-Path $TempZip) { Remove-Item -Force $TempZip -ErrorAction SilentlyContinue }
  if (Test-Path $TempExtract) { Remove-Item -Recurse -Force $TempExtract -ErrorAction SilentlyContinue }
}
