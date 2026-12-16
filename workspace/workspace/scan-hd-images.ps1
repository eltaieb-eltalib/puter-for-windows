$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing
$dirs = @("$env:USERPROFILE\Pictures", "$env:USERPROFILE\Downloads", "$env:USERPROFILE\Desktop")
$rows = foreach ($d in $dirs) {
  Get-ChildItem -Path $d -Recurse -Force -Include *.jpg, *.jpeg, *.png -File |
    ForEach-Object {
      $img = $null
      try { $img = [System.Drawing.Image]::FromFile($_.FullName) } catch { }
      if ($img) {
        if ($img.Width -ge 1600) {
          [pscustomobject]@{ W = $img.Width; H = $img.Height; KB = [int]($_.Length/1KB); Path = $_.FullName }
        }
        $img.Dispose()
      }
    }
}
$rows | Sort-Object W -Descending | Select-Object -First 25 | ForEach-Object {
  "{0}x{1}  {2}KB  {3}" -f $_.W, $_.H, $_.KB, $_.Path
}
"total HD candidates: " + @($rows).Count
