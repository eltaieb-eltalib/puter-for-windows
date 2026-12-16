@echo off
cd /d "%~dp0"
(
powershell -NoProfile -Command "foreach($f in @('scan-hd-images.ps1','download-wallpapers.ps1','set-wallpaper.ps1')){ $e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path '%~dp0' $f),[ref]$null,[ref]$e); if($e.Count){ $f + ': SYNTAX ERRORS'; $e | ForEach-Object { '  ' + $_.Message } } else { $f + ': SYNTAX OK' } }"
) > "%~dp0syntax-check.log" 2>&1
