# Hyper-V (list and power; included by vms.ps1 and control.ps1). The SSH account must be an Administrator or in the
# "Hyper-V Administrators" group. Only Get-VM takes -Id; the power cmdlets take the VM object (never a name).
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
  $memMb = [int]($m / 1MB)
  $dash = [string][char]0x2014
  $memText = if ($memMb -gt 0) { "$memMb MiB" } else { $dash }
  $diskText = if ($gb -gt 0) { '{0:0.0} GB' -f $gb } else { $dash }
  $d = @('Hyper-V', "$([int]$v.ProcessorCount) vCPU", $memText, $diskText)
  if ($null -ne $up) { $d += "up $(FmtUp $up)" }
  $d += "autostart $a"
  if ($os) { $d += $os }
  $consoleNote = if ($s -in @('running', 'paused')) { '' } else { 'Start the VM to open its console' }
  $nics = @(Get-VMNetworkAdapter -VM $v -ErrorAction SilentlyContinue | ForEach-Object {
    $net = if ($_.SwitchName) { 'switch=' + $_.SwitchName } else { '' }
    $mac = [string]$_.MacAddress
    $label = [string]$_.Name
    if ($net) { $label += ' (' + $net + ')' }
    if ($mac) { $label += ' ' + $mac }
    [ordered]@{ id = [string]$_.Name; name = [string]$_.Name; mac = $mac; network = $net; label = $label }
  })
  $nicsText = if ($nics.Count -eq 1) { '1 adapter' } elseif ($nics.Count -gt 1) { "$($nics.Count) adapters" } else { '' }
  $snaps = @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue)
  $curSnap = ''
  foreach ($snap in $snaps) {
    $isCurrent = $false
    if ($snap.PSObject.Properties.Name -contains 'IsCurrentSnapshot') { $isCurrent = [bool]$snap.IsCurrentSnapshot }
    elseif ($v.ParentSnapshotId) { $isCurrent = ([string]$v.ParentSnapshotId -eq [string]$snap.Id) }
    if ($isCurrent) { $curSnap = [string]$snap.Name; break }
  }
  if (-not $curSnap) { try { if ($v.ParentSnapshot) { $curSnap = [string]$v.ParentSnapshot.Name } } catch {} }
  [ordered]@{ backend = 'hyperv'; backend_name = 'Hyper-V'; id = [string]$v.Id; name = [string]$v.Name; state = $s
    vcpus = [int]$v.ProcessorCount; memory_mb = [int]($m / 1MB); memory_text = $memText
    disk_gb = $gb; disk_text = $diskText; uptime = $up; uptime_text = (FmtUp $up)
    detail_text = ($d -join ' · '); autostart = $a; os = $os; kind = 'vm'; access = ''
    dynamic_memory = [bool]$v.DynamicMemoryEnabled; nics = @($nics); nics_text = $nicsText
    snapshot_count = $snaps.Count; current_snapshot = $curSnap
    console = 'snapshot'; console_available = $true; console_note = $consoleNote }
}

function HVList($id) {
  $gv = Get-Command Get-VM -ErrorAction SilentlyContinue
  $svc = Get-Service vmms -ErrorAction SilentlyContinue
  if (-not $gv -or -not $svc) { Fail $id 'Hyper-V is no longer installed; Rescan to look again'; return }
  if ([string]$svc.Status -ne 'Running') { Fail $id 'Hyper-V is not running; Rescan to look again'; return }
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
