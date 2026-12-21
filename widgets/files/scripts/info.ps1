# File Manager (Windows): the widget's main data. The browser loads its folder through the list dataset, so this only
# says the package answered on a Windows host.
$ErrorActionPreference = 'Stop'
try {
  Write-BosunJson (ConvertTo-BosunJson ([ordered]@{ ok = $true; platform = 'windows'; pathStyle = 'windows' }))
} catch {
  Exit-BosunError $_.Exception.Message
}
