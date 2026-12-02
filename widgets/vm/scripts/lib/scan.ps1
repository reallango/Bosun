# Virtual Machines (Windows): the host scan and the Stage 2 install offer. Included by detect.ps1 (the Scan/Rescan
# action) and by install.ps1, which runs it again at the end so a successful install stores a fresh result.
# The Hyper-V fragment (hyperv.ps1) is included next to this file.
function InstallPlan($usableCount, $hvInstalled, $hvUsable, $edition, $capable, $enabled, $restart, $os) {
  $offer = $false; $target = ''; $reason = ''; $blocker = ''; $summary = ''
  if ($usableCount -gt 0) {
  } elseif ($hvInstalled) {
    if ($restart) { $reason = 'Hyper-V is installed; a restart is required to finish.' }
    else { $reason = 'Hyper-V is already installed on this host but is not usable yet; fix the reason the scan gives instead of installing it again.' }
  } elseif ($edition -eq 'Home') {
    $blocker = 'Windows Home does not include Hyper-V, and Bosun does not install another hypervisor on it.'
    $reason = "Bosun can install libvirt on Debian/Ubuntu and Hyper-V on Windows Pro/Server; this host is $os."
  } elseif (-not $capable) {
    $blocker = 'Virtualization is off in the BIOS, or this PC cannot run Hyper-V (the CPU or firmware does not support it).'
    $reason = "Bosun cannot install Hyper-V here: $blocker"
  } else {
    $offer = $true; $target = 'hyperv'
    $reason = "This is $os with hardware virtualization; Hyper-V is the supported choice."
    if ($edition -eq 'Server') {
      $summary = 'Installs the Hyper-V server role and its management tools with Install-WindowsFeature Hyper-V -IncludeManagementTools. A restart is needed to finish.'
    } else {
      $summary = 'Enables Microsoft-Hyper-V-All with Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart. A restart is needed to finish.'
    }
  }
  $message = $reason
  [ordered]@{ offer = $offer; target = $target; reason = $reason; blocker = $blocker; summary = $summary; message = $message }
}

function ScanHost {
  $ErrorActionPreference = 'SilentlyContinue'
  $B = New-Object System.Collections.ArrayList
  $Uids = New-Object System.Collections.ArrayList
  function Add($i, $n, $ins, $use, $v, $c, $note) {
    $s = if ($ins) { if ($use) { 'usable' } else { 'installed' } } else { 'absent' }
    [void]$B.Add(@{ id = $i; name = $n; installed = [bool]$ins; running = [bool]$use; usable = [bool]$use; version = [string]$v; vm_count = [int]$c; note = $note; state = $s })
    if ($use) { [void]$Uids.Add($i) }
  }
  function Find($n, $p) { foreach ($x in $p) { if (Test-Path $x) { return $x } }; $g = Get-Command $n; if ($g) { return $g.Source } }
  $pf = $env:ProgramFiles; $p86 = ${env:ProgramFiles(x86)}
  $cap = [string](Get-CimInstance Win32_OperatingSystem).Caption
  $ed = if ($cap -match 'Server') { 'Server' } elseif ($cap -match 'Enterprise|Education') { 'Enterprise' } elseif ($cap -match 'Home') { 'Home' } else { 'Pro' }
  HVDetect
  foreach ($o in @(
    @('virtualbox', 'VirtualBox', 'VBoxManage.exe', @("$pf\Oracle\VirtualBox\VBoxManage.exe", "$p86\Oracle\VirtualBox\VBoxManage.exe")),
    @('vmware', 'VMware (vmrun)', 'vmrun.exe', @("$pf\VMware\VMware Workstation\vmrun.exe", "$pf\VMware\VMware Player\vmrun.exe", "$p86\VMware\VMware Workstation\vmrun.exe")))) {
    $x = Find $o[2] $o[3]
    Add $o[0] $o[1] ([bool]$x) $false '' 0 $(if ($x) { "$($o[1]) was detected, not supported yet" } else { "$($o[1]) is not installed" })
  }
  $d = @(Get-ChildItem HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss | Where-Object { $_.GetValue('DistributionName') })
  Add 'wsl' 'WSL' ([bool]$d.Count) $false '' $d.Count $(if ($d.Count) { 'WSL is not managed yet' } else { 'WSL has no distribution for this account' })
  $hp = [bool](Get-CimInstance Win32_ComputerSystem).HypervisorPresent
  $fv = if ($hp) { $true } else { [bool](Get-CimInstance Win32_Processor).VirtualizationFirmwareEnabled }
  $hvCapable = (($ed -in @('Pro', 'Enterprise', 'Server')) -and $fv)
  $svc = Get-Service vmms
  $svcRunning = ($svc -and ([string]$svc.Status -eq 'Running'))
  $featureState = ''
  if (Get-Command Get-WindowsOptionalFeature -ErrorAction SilentlyContinue) {
    foreach ($fn in @('Microsoft-Hyper-V-All', 'Microsoft-Hyper-V')) {
      $f = Get-WindowsOptionalFeature -Online -FeatureName $fn -ErrorAction SilentlyContinue
      if ($f) { $featureState = [string]$f.State; break }
    }
  }
  $pending = $featureState -match 'Pending'
  $restart = (($ed -ne 'Home') -and $hvCapable -and (($svc -and -not $svcRunning) -or $pending))
  $hv = @($B | Where-Object { $_.id -eq 'hyperv' })[0]
  $plan = InstallPlan $Uids.Count ([bool]$hv.installed) ([bool]$hv.usable) $ed $hvCapable ([bool]$svc) $restart $cap
  [ordered]@{
    scanned_at = (Get-Date).ToUniversalTime().ToString('s') + 'Z'; backends = @($B); usable = @($Uids); usable_count = $Uids.Count
    usable_csv = ($Uids -join ','); creatable = ($Uids -contains 'hyperv'); access = ''
    host = @{ os = $cap; edition = $ed; hyperv_capable = $hvCapable; hyperv_enabled = [bool]$svc; virtualization_firmware_enabled = $fv; hypervisor_present = $hp }
    install = $plan; restart_required = $restart; install_result = $null
  }
}
