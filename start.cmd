@echo off
rem Chess Review launcher: starts the local server (if needed) and opens the app window.
start "" /min powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
exit /b 0
