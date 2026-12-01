# Virtual Machines (Windows): which VM software this host has, whether Bosun can use it as this account, and the host
# capabilities later stages need. Read-only; every probe is wrapped so a missing tool or a denied cmdlet never stops the
# scan. One JSON object: {"scanned_at":ISO,"backends":[{...}],"usable":[ids],"usable_count":n,"host":{...}}
$ErrorActionPreference = 'SilentlyContinue'

function State($installed, $usable) {
  if (-not $installed) { return 'absent' }
  if ($usable) { return 'usable' }
  return 'installed'
}

$backends = New-Object System.Collections.ArrayList
$usable = New-Object System.Collections.ArrayList
$usableCsv = New-Object System.Collections.ArrayList

function Add-Backend($id, $name, $installed, $running, $isUsable, $version, $vmCount, $note, $state) {
  [void]$backends.Add([ordered]@{
    id = $id; name = $name; installed = [bool]$installed; running = [bool]$running; usable = [bool]$isUsable
    version = [string]$version; vm_count = [int]$vmCount; note = [string]$note; state = $state
  })
  if ($isUsable) { [void]$usable.Add($id); [void]$usableCsv.Add($id) }
}

$os = Get-CimInstance Win32_OperatingSystem
$caption = if ($os) { [string]$os.Caption } else { '' }
$edition = 'Windows'
if ($caption -match 'Server') { $edition = 'Server' }
elseif ($caption -match 'Enterprise|Education') { $edition = 'Enterprise' }
elseif ($caption -match '\bPro\b|Professional') { $edition = 'Pro' }
elseif ($caption -match 'Home') { $edition = 'Home' }
$supportsHyperV = $edition -in @('Pro', 'Enterprise', 'Server')

$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$firmwareVirt = $null
if ($cpu -and $null -ne $cpu.VirtualizationFirmwareEnabled) { $firmwareVirt = [bool]$cpu.VirtualizationFirmwareEnabled }
# While a hypervisor already runs (Hyper-V, VBS, WSL 2) Windows reports VirtualizationFirmwareEnabled as False even though
# virtualization is on in the firmware: a running hypervisor proves it is enabled.
$hypervisorPresent = $false
try { $hypervisorPresent = [bool](Get-CimInstance Win32_ComputerSystem).HypervisorPresent } catch { }
if ($hypervisorPresent) { $firmwareVirt = $true }

# ---- Hyper-V -----------------------------------------------------------------------------------------------------
$vmms = Get-Service -Name vmms -ErrorAction SilentlyContinue
$feature = $null
try { $feature = Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -ErrorAction Stop } catch { }
$hypervEnabled = [bool]($vmms -or ($feature -and $feature.State -eq 'Enabled'))
$getVm = Get-Command Get-VM -ErrorAction SilentlyContinue
$hypervUsable = $false
$hypervCount = 0
$hypervNote = ''
$running = $false
if ($getVm) {
  try {
    $vms = @(Get-VM -ErrorAction Stop)
    $hypervUsable = $true
    $hypervCount = $vms.Count
    $running = @($vms | Where-Object { $_.State -eq 'Running' }).Count -gt 0
  } catch {
    $hypervNote = 'Hyper-V is installed but this account cannot list its VMs (not an administrator and not in the Hyper-V Administrators group)'
  }
} else {
  $hypervNote = if ($hypervEnabled) { 'Hyper-V is enabled but its PowerShell module (Get-VM) is not available' } else { 'Hyper-V is not installed' }
}
Add-Backend 'hyperv' 'Hyper-V' ([bool]($hypervEnabled -or $getVm)) ([bool]$running) $hypervUsable '' $hypervCount $hypervNote (State ([bool]($hypervEnabled -or $getVm)) $hypervUsable)

# ---- VirtualBox --------------------------------------------------------------------------------------------------
$vbox = $null
foreach ($p in @(
  (Join-Path ${env:ProgramFiles} 'Oracle\VirtualBox\VBoxManage.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'Oracle\VirtualBox\VBoxManage.exe')
)) { if ($p -and (Test-Path $p)) { $vbox = $p; break } }
if (-not $vbox) { $c = Get-Command VBoxManage.exe -ErrorAction SilentlyContinue; if ($c) { $vbox = $c.Source } }
if ($vbox) {
  $vboxVersion = (& $vbox --version 2>$null | Select-Object -First 1)
  $vms = @(& $vbox list vms 2>$null)
  $vboxUsable = $LASTEXITCODE -eq 0
  $vboxCount = if ($vboxUsable) { @($vms | Where-Object { $_.Trim() }).Count } else { 0 }
  $runningVms = if ($vboxUsable) { @(& $vbox list runningvms 2>$null | Where-Object { $_.Trim() }).Count } else { 0 }
  $note = if ($vboxUsable) { '' } else { 'VirtualBox is installed but this account cannot list its VMs' }
  Add-Backend 'virtualbox' 'VirtualBox' $true ($runningVms -gt 0) $vboxUsable $vboxVersion $vboxCount $note (State $true $vboxUsable)
} else {
  Add-Backend 'virtualbox' 'VirtualBox' $false $false $false '' 0 'VirtualBox (VBoxManage.exe) is not installed' 'absent'
}

# ---- VMware (vmrun) ----------------------------------------------------------------------------------------------
$vmrun = $null
foreach ($p in @(
  (Join-Path ${env:ProgramFiles} 'VMware\VMware Workstation\vmrun.exe'),
  (Join-Path ${env:ProgramFiles} 'VMware\VMware Player\vmrun.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'VMware\VMware Workstation\vmrun.exe')
)) { if ($p -and (Test-Path $p)) { $vmrun = $p; break } }
if (-not $vmrun) { $c = Get-Command vmrun.exe -ErrorAction SilentlyContinue; if ($c) { $vmrun = $c.Source } }
if ($vmrun) {
  $lines = @(& $vmrun list 2>$null)
  $vmrunUsable = $LASTEXITCODE -eq 0
  $runningVms = if ($vmrunUsable) { @($lines | Select-Object -Skip 1 | Where-Object { $_.Trim() }).Count } else { 0 }
  $note = if ($vmrunUsable) { '' } else { 'vmrun is installed but this account cannot list its VMs' }
  Add-Backend 'vmware' 'VMware (vmrun)' $true ($runningVms -gt 0) $vmrunUsable '' $runningVms $note (State $true $vmrunUsable)
} else {
  Add-Backend 'vmware' 'VMware (vmrun)' $false $false $false '' 0 'VMware (vmrun.exe) is not installed' 'absent'
}

# ---- WSL ---------------------------------------------------------------------------------------------------------
$wsl = Get-Command wsl.exe -ErrorAction SilentlyContinue
if ($wsl) {
  $distros = @(& wsl.exe -l -q 2>$null | Where-Object { $_.Trim() -and $_.Trim() -notmatch 'Windows Subsystem' })
  $wslUsable = $LASTEXITCODE -eq 0
  $note = if ($wslUsable) { '' } else { 'WSL is installed but it is not set up for this account' }
  Add-Backend 'wsl' 'WSL' $true ($distros.Count -gt 0) $wslUsable '' $distros.Count $note (State $true $wslUsable)
} else {
  Add-Backend 'wsl' 'WSL' $false $false $false '' 0 'WSL is not installed' 'absent'
}

$hostInfo = [ordered]@{
  os = $caption
  edition = $edition
  hyperv_capable = [bool]($supportsHyperV -and ($firmwareVirt -ne $false))
  hyperv_enabled = $hypervEnabled
  virtualization_firmware_enabled = $firmwareVirt
  hypervisor_present = $hypervisorPresent
}

$doc = [ordered]@{
  scanned_at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  backends = @($backends)
  usable = @($usable)
  usable_count = $usable.Count
  usable_csv = ($usableCsv -join ',')
  host = $hostInfo
}
$doc | ConvertTo-Json -Depth 8 -Compress
