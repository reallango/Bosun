# Virtual Machines (Windows): take a Hyper-V checkpoint of one VM. A Production checkpoint has no memory state; the
# DONE line says so. Bosun records the checkpoint id in its per-VM list, and keep_last removes only those oldest
# checkpoints, never one Bosun did not create. Notes carries the description where the host allows setting it.
# The Hyper-V fragment (hyperv_snapshots.ps1) is included above this comment by the package.
# ASCII only: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$id = $env:BOSUN_PARAM_id
$backend = $env:BOSUN_PARAM_backend
$name = $env:BOSUN_PARAM_name
$description = $env:BOSUN_PARAM_description
$memory = $env:BOSUN_PARAM_memory
$keep = $env:BOSUN_PARAM_keep_last
try {
  if ($id -notmatch '^[0-9a-fA-F-]{36}$') { throw 'invalid VM id' }
  if ($backend -ne 'hyperv') { throw 'this VM is not managed by Hyper-V' }
  if ($memory -and $memory -notin @('true', 'false')) { throw 'memory must be true or false' }
  if ($keep -and $keep -notmatch '^([1-9]|[1-4][0-9]|50)$') { throw 'keep_last must be 1-50, or empty to keep every snapshot' }
  if (-not $name) { $name = 'bosun-' + (Get-Date).ToString('yyyyMMdd-HHmmss') }
  if ($name -notmatch '^[A-Za-z0-9][A-Za-z0-9._ -]{0,99}$') { throw 'the snapshot name may use letters, digits, dots, dashes, underscores and spaces' }
  $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
  $type = HVCheckpointType $v
  if ($type -eq 'Disabled') { throw 'Checkpoints are disabled for this VM; enable them in Checkpoint settings first.' }
  if ($name -and @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue | Where-Object { [string]$_.Name -eq [string]$name }).Count) { throw ('a checkpoint named ' + $name + ' already exists on this VM') }
  $before = @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.Id })
  $snap = @(Checkpoint-VM -VM $v -SnapshotName $name -Passthru -ErrorAction Stop) | Select-Object -Last 1
  # A stale VM object (or the -Name filter) has returned no snapshot right after a successful Checkpoint-VM. Re-read
  # the VM and its checkpoint list, and fall back to the id that appeared since the call.
  if (-not $snap) {
    $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
    $snap = HVSnapFind $v $name
  }
  if (-not $snap) {
    # Hyper-V's WMI view can lag a moment behind Checkpoint-VM; give it a few short reads before giving up.
    for ($i = 0; ($i -lt 4) -and (-not $snap); $i++) {
      if ($i -gt 0) { Start-Sleep -Milliseconds 300 }
      $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
      $snap = HVSnapFind $v $name
      if (-not $snap) {
        $new = @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue | Where-Object { $before -notcontains [string]$_.Id } | Sort-Object CreationTime)
        if ($new.Count) { $snap = $new[$new.Count - 1] }
      }
    }
  }
  if (-not $snap) { throw 'Hyper-V created no checkpoint with that name' }
  $v = Get-VM -Id ([guid]$id) -ErrorAction Stop
  HVSnapMarkerAdd ([string]$v.Id) ([string]$snap.Id) | Out-Null
  $marker = 'bosun: ' + ([string]$description)
  HVSnapSetNotes $v $snap $marker | Out-Null
  $note = ''
  if ($memory -eq 'true' -and -not (HVSnapHasMemory $snap $v.State)) { $note = ' This checkpoint does not include memory state.' }
  elseif ($memory -eq 'true' -and (HVSnapHasMemory $snap $v.State)) { $note = ' The checkpoint includes memory state.' }
  if ($keep) {
    # Hyper-V merges a parent checkpoint into its child when it is removed without -IncludeAllChildSnapshots, so a
    # linear chain does not need leaves: remove the oldest Bosun checkpoints, but never the new one or the current one.
    $keepN = [int]$keep
    $snaps = @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue | Sort-Object CreationTime)
    $bosun = @($snaps | Where-Object { HVSnapIsBosun $_ ([string]$v.Id) })
    # Count the new checkpoint even when Get-VMSnapshot has not returned it yet, or keep_last removes one fewer.
    $bosunCount = $bosun.Count
    if (@($bosun | Where-Object { [string]$_.Id -eq [string]$snap.Id }).Count -eq 0) { $bosunCount++ }
    while ($bosunCount -gt $keepN) {
      $victim = $null
      foreach ($s in $bosun) {
        if ([string]$s.Id -eq [string]$snap.Id) { continue }
        if (HVSnapIsCurrent $s $v) { continue }
        $victim = $s
        break
      }
      if (-not $victim) { $note += ' Could not prune older checkpoints: only the new or current checkpoint is left.'; break }
      try { Remove-VMSnapshot -VMSnapshot $victim -Confirm:$false -ErrorAction Stop } catch { $note += ' Could not prune an older checkpoint.'; break }
      $bosun = @($bosun | Where-Object { [string]$_.Id -ne [string]$victim.Id })
      $bosunCount--
    }
    $remaining = @(Get-VMSnapshot -VM $v -ErrorAction SilentlyContinue | Where-Object { HVSnapIsBosun $_ ([string]$v.Id) })
    HVSnapMarkerWrite ([string]$v.Id) @($remaining | ForEach-Object { [string]$_.Id })
  }
  Write-Output ('DONE Snapshot ' + $name + ' created (' + $type + ').' + $note)
} catch {
  Write-Output ('ERROR: ' + (([string]$_.Exception.Message) -replace '[\r\n]+', ' '))
  exit 1
}
