@echo off
rem Starts ScreenMeet and opens a temporary public https address so people elsewhere can join.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Public
