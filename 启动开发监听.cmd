@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js not found. Please install Node.js and reopen this script.
  pause
  exit /b 1
)
node dev-watch.js
pause
