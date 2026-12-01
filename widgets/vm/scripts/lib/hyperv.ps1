# Hyper-V (included by detect.ps1, vms.ps1 and control.ps1). The SSH account must be an Administrator or in the
# "Hyper-V Administrators" group. Only Get-VM takes -Id; the power cmdlets take the VM object (never a name).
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
function HVStart($v) {
  switch -Regex ([string]$v.AutomaticStartAction) { '^(Start|Always)$' { 'always' } '^StartIfRunning$' { 'if-running' } default { 'never' } }
}

function HVRow($v) {
  $s = switch -Regex ([string]$v.State) { '^Running$' { 'running' } '^Off$' { 'shut off' } '^Saved' { 'saved' } '^Paused' { 'paused' } default { 'other' } }
  $a = HVStart $v
  $b = 0
  foreach ($d in @(Get-VMHardDiskDrive -VM $v)) { try { $b += (Get-VHD -Path $d.Path).Size } catch {} }
  $os = ''; $k = @($v.KVPItems | Where-Object { $_.Name -eq 'OSName' })
  if ($k.Count) { $os = [string]$k[0].Data }
  $m = if ($v.MemoryAssigned -gt 0) { $v.MemoryAssigned } else { $v.MemoryStartup }
  $up = if ($s -eq 'running') { [int]$v.Uptime.TotalSeconds } else { $null }
  $gb = if ($b -gt 0) { [math]::Round($b / 1GB, 1) } else { 0 }
  $d = @('Hyper-V', "$([int]$v.ProcessorCount) vCPU", "$([int]($m / 1MB)) MiB", "$gb GB")
  if ($null -ne $up) { $d += "up $(FmtUp $up)" }
  $d += "autostart $a"
  if ($os) { $d += $os }
  [ordered]@{ backend = 'hyperv'; backend_name = 'Hyper-V'; id = [string]$v.Id; name = [string]$v.Name; state = $s
    vcpus = [int]$v.ProcessorCount; memory_mb = [int]($m / 1MB); disk_gb = $gb; uptime = $up; uptime_text = (FmtUp $up)
    detail_text = ($d -join ' · '); autostart = $a; os = $os; kind = 'vm'; access = '' }
}

function HVList($id) {
  if (-not (Get-Command Get-VM -ErrorAction SilentlyContinue)) { Fail $id 'Hyper-V is no longer installed; Rescan to look again'; return }
  try { $list = @(Get-VM -ErrorAction Stop) } catch { Fail $id 'Hyper-V no longer answers for this account; Rescan to look again'; return }
  $n = 0; $r = 0
  foreach ($v in $list) {
    $row = HVRow $v
    $script:vms += $row
    $n += 1
    if ($row.state -eq 'running') { $r += 1; $script:run += $row }
  }
  $script:total += $n; $script:nr += $r
  $script:back += [ordered]@{ id = $id; name = 'Hyper-V'; ok = $true; vm_count = $n; note = '' }
  $script:sum += "Hyper-V $r/$n running"
}

function HVControl($op) {
  $vm = [guid]$env:BOSUN_PARAM_id
  $done = @{
    start = 'Start requested.'; shutdown = 'Shutdown requested. The guest may take a moment to stop.'
    reboot = 'Reboot requested.'; suspend = 'Suspend requested.'; resume = 'Resume requested.'
    destroy = 'The VM was forced off.'; reset = 'Reset requested.'
  }
  $ErrorActionPreference = 'Stop'
  try {
    $v = Get-VM -Id $vm
    if ($op -in @('shutdown', 'reboot')) {
      # A graceful shutdown or reboot needs the guest's shutdown integration service (matched by its id: names are
      # localised). Without it Stop-VM would cut the power, so refuse instead of silently forcing the VM off.
      $ic = Get-VMIntegrationService -VM $v | Where-Object { $_.Id -like '*9F8233AC-BE49-4C79-8EE3-E7E1985B2077*' }
      if (-not $ic -or -not $ic.Enabled -or $ic.PrimaryStatusDescription -ne 'OK') {
        Write-Output 'ERROR: The guest does not answer graceful shutdown requests (Hyper-V integration services are not running in it). Use Force off instead.'
        exit 1
      }
    }
    switch ($op) {
      'start' { Start-VM -VM $v }
      'shutdown' { Stop-VM -VM $v -Force }
      'reboot' { Restart-VM -VM $v -Type Reboot -Force }
      'suspend' { Suspend-VM -VM $v }
      'resume' { Resume-VM -VM $v }
      'destroy' { Stop-VM -VM $v -TurnOff -Force }
      'reset' { Restart-VM -VM $v -Force }
    }
    Write-Output ('DONE ' + $done[$op])
  } catch {
    Write-Output ('ERROR: ' + $_.Exception.Message)
    exit 1
  }
}
