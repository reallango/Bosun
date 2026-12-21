# File Manager (Windows): what this host can do. Cheap checks only; the dataset caches the answer.
# No write, link-creation, permission or terminal operation is offered on Windows, so those are all false.
$ErrorActionPreference = 'Stop'
try {
  $tar = $false
  if (Get-Command tar.exe -ErrorAction SilentlyContinue) { $tar = $true }
  elseif ($env:SystemRoot -and (Test-Path -LiteralPath (Join-Path $env:SystemRoot 'System32\tar.exe'))) { $tar = $true }
  $zip = $false
  if (Get-Command Compress-Archive -ErrorAction SilentlyContinue) { $zip = $true }
  $unzip = $false
  if (Get-Command Expand-Archive -ErrorAction SilentlyContinue) { $unzip = $true }
  $result = [ordered]@{
    ok = $true
    platform = 'windows'
    pathStyle = 'windows'
    family = 'powershell'
    zip = $zip
    unzip = $unzip
    tar = $tar
    gzip = $tar
    acl = $true
    linkCreate = $false
    chmod = $false
    chown = $false
    terminal = $false
  }
  Write-BosunJson (ConvertTo-BosunJson $result)
} catch {
  Exit-BosunError $_.Exception.Message
}
