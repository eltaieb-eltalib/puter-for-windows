@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scan-hd-images.ps1" > "%~dp0hd-scan.log" 2>&1
