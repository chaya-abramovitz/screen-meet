@echo off
rem Stops ScreenMeet (its public address, server and ScreenMeet.exe) if it is still running in the background.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop.ps1"
pause
