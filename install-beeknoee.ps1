# Beeknoee one-liner installer (Windows).
# Usage: $env:BEEKNOEE_API_KEY="sk-bee-..."; irm https://github.com/vodacthe/agy-xingchi/releases/latest/download/install-beeknoee.ps1 | iex
$ErrorActionPreference = 'Stop'
$installer = Join-Path ([System.IO.Path]::GetTempPath()) "agy-xingchi-install-$([guid]::NewGuid()).ps1"
try {
  Invoke-WebRequest -Uri 'https://github.com/vodacthe/agy-xingchi/releases/latest/download/install.ps1' -OutFile $installer -UseBasicParsing
  $extra = @{}
  if ($env:BEEKNOEE_API_KEY) { $extra['ApiKey'] = $env:BEEKNOEE_API_KEY }
  if ($env:AGY_INSTALL_TARGET) { $extra['Target'] = $env:AGY_INSTALL_TARGET }
  & $installer -Provider 'beeknoee' @extra
} finally {
  if (Test-Path $installer) { Remove-Item -Force $installer -ErrorAction SilentlyContinue }
}
