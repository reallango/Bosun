# File Manager (Windows): what this host can do. Cheap checks only; the dataset caches the answer.
# zip and unzip come from System.IO.Compression (.NET Framework 4.5), which every supported Windows host has; tar and
# gzip come from tar.exe (bsdtar) when it is installed. No write, link-creation, permission or terminal operation is
# offered on Windows, so those are all false.
$ErrorActionPreference = 'Stop'
try {
  $zip = $false
  try { Add-BosunZipAssembly; $zip = $true } catch { $zip = $false }
  $tar = $false
  if (-not [string]::IsNullOrEmpty((Get-BosunTarPath))) { $tar = $true }
  $result = [ordered]@{
    ok = $true
    platform = 'windows'
    pathStyle = 'windows'
    family = 'powershell'
    zip = $zip
    unzip = $zip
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
  Exit-BosunFailure $_
}
