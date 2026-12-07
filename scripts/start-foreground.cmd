@echo off
title Local Agents MCP
color 60
cd /d "%~dp0\.."
if not exist "dist\index.js" (
  echo Build the server first by running scripts\install.ps1
  exit /b 1
)
if not exist "%APPDATA%\local-agents-mcp\config.json" (
  echo Missing %%APPDATA%%\local-agents-mcp\config.json. Run scripts\install.ps1 first.
  exit /b 1
)
node "dist\index.js" --http --config "%APPDATA%\local-agents-mcp\config.json"
