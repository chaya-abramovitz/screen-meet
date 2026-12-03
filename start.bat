@echo off
rem Starts ScreenMeet on this PC only (http://localhost:3000).
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"
pause
