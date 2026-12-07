#Requires -Version 5.1
<#
.SYNOPSIS
  Remove the LocalAgentsMcp logon task. Does not delete the config or token.
#>
$ErrorActionPreference = "Stop"
$TaskName = "LocalAgentsMcp"
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
Write-Host "Removed scheduled task $TaskName if it existed."
Write-Host "Config and token are still in $env:APPDATA\local-agents-mcp."
Write-Host "Stop a running server from Task Manager if one is still open (node.exe running dist\index.js)."
