# Hyper-V detection and install helpers (included by detect.ps1 and install.ps1). Kept apart from hyperv.ps1 (list and
# power) so the scan and the install stay small enough for a Windows command line.
function HVDetect {
  $gv = Get-Command Get-VM
  $en = [bool](Get-Service vmms)
  $u = $false; $c = 0; $note = ''
  if ($gv) { try { $l = @(Get-VM -ErrorAction Stop); $u = $true; $c = $l.Count } catch { $note = 'Hyper-V is installed but not reachable' } }
  elseif ($en) { $note = 'Hyper-V is enabled but Get-VM is missing' }
  else { $note = 'Hyper-V is not installed' }
  $ver = if ($en) { [string](Get-Item "$env:SystemRoot\System32\vmms.exe").VersionInfo.ProductVersion } else { '' }
  Add 'hyperv' 'Hyper-V' ([bool]($en -or $gv)) $u $ver $c $note
}

# The Stage 2 install command: Windows Server installs the role, a Pro/Enterprise/Education client enables the optional
# feature. Windows Home is refused before this is called.
function HypervInstallCommand($edition) {
  if ($edition -eq 'Server') { 'Install-WindowsFeature Hyper-V -IncludeManagementTools' }
  else { 'Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart' }
}

# What the install job says at the end. A client install needs a restart before vmms runs; Bosun never restarts on its own.
function HypervOutcome($restart, $usable) {
  if ($usable) { 'Hyper-V was installed and is running.' }
  elseif ($restart) { 'Hyper-V was installed. Restart required to finish: use Restart now, then Rescan.' }
  else { 'Hyper-V was installed but is not running yet; Rescan in a moment.' }
}

# AutomaticStartAction is Nothing, StartIfRunning or Start (older documentation also writes Always): the row reports the
# real value, not just "on". The words are the ones libvirt uses too: always, if-running, never.
