#Requires -Version 5.1
<#
.SYNOPSIS
  Start local-agents-mcp in a visible console for debugging.

  The window title is "Local Agents MCP". The background is yellow and the text is black.
  The logon task does not use this script. It starts the server with no window.
#>
$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ConfigFile = Join-Path $env:APPDATA "local-agents-mcp\config.json"
$Entry = Join-Path $RepoRoot "dist\index.js"

$Host.UI.RawUI.WindowTitle = "Local Agents MCP"
try {
  $Host.UI.RawUI.BackgroundColor = "Yellow"
  $Host.UI.RawUI.ForegroundColor = "Black"
  Clear-Host
} catch {
  Write-Host "This host has no console colors. Continuing."
}

if (-not (Test-Path $Entry)) {
  throw "Build the server first: powershell -File `"$RepoRoot\scripts\install.ps1`""
}
if (-not (Test-Path $ConfigFile)) {
  throw "Missing $ConfigFile. Run scripts\install.ps1 first."
}

& node $Entry --http --config $ConfigFile
exit $LASTEXITCODE
