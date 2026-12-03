# Virtual Machines (Windows): what the create forms read from a Hyper-V host: the .iso files in C:\ISOs and the default
# VHD folder, the virtual switches, and the default VM and VHD paths. Read-only; a missing Hyper-V is reported instead of
# failing the screen.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$access = $env:BOSUN_PARAM_access
$usable = $false
$note = ''
$vmPath = ''; $vhdPath = ''; $switches = @(); $networkRows = @()
try {
  $h = Get-VMHost -ErrorAction Stop
  $usable = $true
  $vmPath = [string]$h.VirtualMachinePath
  $vhdPath = [string]$h.VirtualHardDiskPath
  $switches = @(Get-VMSwitch -ErrorAction SilentlyContinue | Sort-Object Name | ForEach-Object {
    [ordered]@{ value = 'switch=' + $_.Name; label = $_.Name + ' (' + $_.SwitchType + ')'; name = [string]$_.Name; type = 'Hyper-V switch'; details = [string]$_.SwitchType }
  })
  $networkRows = @($switches | ForEach-Object { [ordered]@{ name = $_.name; type = $_.type; details = $_.details } })
} catch {
  $note = 'Hyper-V is not installed or this account cannot manage it'
}
$nets = @([ordered]@{ value = 'none'; label = 'None (no network)' }) + $switches
$isos = @()
foreach ($d in @('C:\ISOs', $vhdPath)) {
  if (-not $d -or -not (Test-Path -LiteralPath $d)) { continue }
  foreach ($f in @(Get-ChildItem -LiteralPath $d -Filter *.iso -Recurse -Depth 2 -File -ErrorAction SilentlyContinue | Select-Object -First 200)) {
    $isos += [ordered]@{ path = $f.FullName; name = $f.Name; size_gb = [math]::Round($f.Length / 1GB, 1) }
  }
}
$out = [ordered]@{
  backend = 'hyperv'; usable = $usable; note = $note; isos = @($isos); networks = @($nets); network_rows = @($networkRows); pools = @()
  vm_path = $vmPath; cloud_folder = 'C:\ISOs'; swtpm = $false; cloud_supported = $false; cloud_images = @()
}
$out | ConvertTo-Json -Depth 6 -Compress
