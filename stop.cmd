@echo off
rem Chess Review stopper: shuts down the local server and the chess engine.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop.ps1" %*
exit /b %errorlevel%
