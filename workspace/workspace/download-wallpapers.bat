@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0download-wallpapers.ps1" > "%~dp0download.log" 2>&1
echo exit=%ERRORLEVEL% >> "%~dp0download.log"
