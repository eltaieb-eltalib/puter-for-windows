$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$out = Join-Path $PSScriptRoot 'wallpapers'
New-Item -ItemType Directory -Force -Path $out | Out-Null

$query = 'landscape nature'
$url = "https://wallhaven.cc/api/v1/search?q=$([uri]::EscapeDataString($query))&atleast=1920x1080&ratios=16x9&categories=100&purity=100&sorting=toplist&topRange=1M&page=1"
"searching: $url"
$resp = Invoke-RestMethod -Uri $url -UserAgent 'Mozilla/5.0'

Add-Type -AssemblyName System.Drawing
$i = 0
foreach ($w in $resp.data | Select-Object -First 6) {
  $i++
  $dest = Join-Path $out ("wallpaper-{0}.jpg" -f $i)
  try {
    Invoke-WebRequest -Uri $w.path -OutFile $dest -UserAgent 'Mozilla/5.0'
    $img = [System.Drawing.Image]::FromFile($dest)
    "OK {0}: {1}x{2} {3}KB -> {4}" -f $i, $img.Width, $img.Height, [int]((Get-Item $dest).Length/1KB), $dest
    $img.Dispose()
  } catch { "failed $i : $_" }
}
"done"
