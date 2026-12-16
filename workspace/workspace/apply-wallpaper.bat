@echo off
cd /d "%~dp0"
(
powershell -NoProfile -Command "$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('%~dp0set-wallpaper.ps1',[ref]$null,[ref]$e); if($e.Count){ $e | ForEach-Object { $_.Message }; exit 1 } else { 'SYNTAX OK'; exit 0 }"
echo syntax-check exit=%ERRORLEVEL%
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0set-wallpaper.ps1"
echo run exit=%ERRORLEVEL%
) > "%~dp0wallpaper-apply.log" 2>&1
