#Requires -Version 5.1
<#
.SYNOPSIS
  Install local-agents-mcp for the current Windows user and start it at logon.

.DESCRIPTION
  Installs npm dependencies, builds the server, generates a bearer token if one
  does not exist, copies config.example.json on first install, and registers a
  hidden scheduled task that starts the server when this user logs on.

  Re-running the script keeps an existing config.json and token. Pass -Restart
  to stop a server that is already running and start the new build.

.PARAMETER Restart
  Stop a running local-agents-mcp node process and start the scheduled task now.
#>
param(
  [switch]$Restart
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ConfigDir = Join-Path $env:APPDATA "local-agents-mcp"
$ConfigFile = Join-Path $ConfigDir "config.json"
$TokenFile = Join-Path $ConfigDir "token"
$TaskName = "LocalAgentsMcp"
$VbsPath = Join-Path $ConfigDir "run-hidden.vbs"

function Write-Step([string]$Message) {
  Write-Host ""
  Write-Host "== $Message" -ForegroundColor Black -BackgroundColor Yellow
}

Write-Step "Checking Node.js 22 or newer"
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  throw "Node.js is not on PATH. Install Node.js 22 LTS from https://nodejs.org and open a new PowerShell window."
}
$node = $nodeCommand.Source
$nodeVersion = & $node -p "process.versions.node"
$major = [int]($nodeVersion.Split(".")[0])
if ($major -lt 22) {
  throw "Node.js $nodeVersion is installed at $node. local-agents-mcp needs Node.js 22 or newer."
}
Write-Host "Using $node (v$nodeVersion)"

$npm = Get-Command npm -ErrorAction SilentlyContinue
if (-not $npm) {
  throw "npm is not on PATH. Reinstall Node.js 22 LTS, which includes npm."
}

Write-Step "Installing dependencies and building"
Push-Location $RepoRoot
try {
  if (Test-Path (Join-Path $RepoRoot "package-lock.json")) {
    & npm ci
  } else {
    & npm install
  }
  if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE." }
  & npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE." }
} finally {
  Pop-Location
}

$entry = Join-Path $RepoRoot "dist\index.js"
if (-not (Test-Path $entry)) {
  throw "Build did not produce $entry."
}

Write-Step "Writing config and bearer token"
New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
if (-not (Test-Path $TokenFile)) {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $token = [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
  Set-Content -Path $TokenFile -Value $token -Encoding ascii -NoNewline
  icacls $TokenFile /inheritance:r /grant:r "${env:USERNAME}:(R,W)" | Out-Null
  Write-Host "Generated a new token at $TokenFile"
} else {
  Write-Host "Keeping the existing token at $TokenFile"
}

if (-not (Test-Path $ConfigFile)) {
  Copy-Item (Join-Path $RepoRoot "config.example.json") $ConfigFile
  Write-Host "Copied config.example.json to $ConfigFile"
  Write-Host "Edit safety.directoryAllowlist and server.allowedHosts before exposing the tunnel."
} else {
  Write-Host "Keeping the existing config at $ConfigFile"
}

Write-Step "Registering the logon task (no console window)"
$run = "`"$node`" `"$entry`" --http --config `"$ConfigFile`""
$vbsRun = $run.Replace('"', '""')
@"
Set shell = CreateObject("Wscript.Shell")
shell.Run "$vbsRun", 0, False
"@ | Set-Content -Path $VbsPath -Encoding ASCII

$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\wscript.exe" -Argument "//B //Nologo `"$VbsPath`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Days 3650)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Scheduled task $TaskName starts at logon for $env:USERNAME, hidden."

if ($Restart) {
  Write-Step "Restarting a server that is already running"
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine -like "*$entry*"
  } | ForEach-Object {
    Write-Host "Stopping process $($_.ProcessId)"
    Stop-Process -Id $_.ProcessId -Force
  }
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "Started scheduled task $TaskName."
}

Write-Step "What to do next"
Write-Host @"
Local MCP URL:
  http://127.0.0.1:8787/mcp

Header the client must send (read the token yourself; this script does not print it):
  Authorization: Bearer <contents of $TokenFile>

After the Cloudflare Tunnel in docs/cloudflare-access.md, the remote URL is:
  https://<your-hostname>/mcp

Remote headers:
  Authorization: Bearer <contents of $TokenFile>
  CF-Access-Client-Id: <Access service token client id>
  CF-Access-Client-Secret: <Access service token client secret>

Logs:
  D:\DEBUGGING LOGS   (if that folder cannot be created, the server falls back under %LOCALAPPDATA%\local-agents-mcp\logs)

Foreground window, yellow background and black text, for debugging:
  powershell -NoProfile -ExecutionPolicy Bypass -File "$RepoRoot\scripts\start-foreground.ps1"

The logon task stays hidden. Sign out and back in, or re-run this script with -Restart, to pick up a new build.
"@
