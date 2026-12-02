@echo off
rem AssppWeb launcher - double-click to start, or run: start.bat -Port 9000 -Rebuild
setlocal
cd /d "%~dp0"

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
if errorlevel 1 (
  echo.
  echo Startup failed. Read the message above.
  pause
)
