$ErrorActionPreference = 'Stop'
$image = Join-Path $PSScriptRoot 'wallpapers\wallpaper-1.jpg'
if (-not (Test-Path $image)) { throw "missing image: $image" }

Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public class PuterWallpaper {
    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern int SystemParametersInfo(int uAction, int uParam, string lpvParam, int fuWinIni);
}
'@

# persist in the user's desktop settings
Set-ItemProperty -Path 'HKCU:\Control Panel\Desktop' -Name Wallpaper -Value $image
Set-ItemProperty -Path 'HKCU:\Control Panel\Desktop' -Name WallpaperStyle -Value '10'
Set-ItemProperty -Path 'HKCU:\Control Panel\Desktop' -Name TileWallpaper -Value '0'

# SPI_SETDESKWALLPAPER = 20, flags 0x01 (update ini) + 0x02 (broadcast change)
$ok = [PuterWallpaper]::SystemParametersInfo(20, 0, $image, 3)
"SystemParametersInfo returned: $ok"
if ($ok -eq 0) { throw 'SystemParametersInfo failed' }
"Wallpaper set to: $image"
